/**
 * Real-emulator exercise for the Bigtable adapter.
 *
 * Guarded on `BIGTABLE_EMULATOR_ENDPOINT` and declared with the BDD `ignore`
 * option rather than an early `return`, so an unset variable is reported as
 * **ignored** instead of as a passing test that exercised nothing (the M70c
 * trap, in test form).
 *
 * This is the only place the milestone's measured facts are proven against the
 * service rather than against a double: the lazy `npm:@google-cloud/bigtable`
 * import, the exclusive range boundary the SDK's shorthand gets wrong, the
 * byte-exact value filter that a regex would over-match, the `condition`
 * wrapper that returns a whole row where a bare chain returns one cell, the
 * conditional writes that make `create` and `update` refuse, the start-key
 * cursor walk over tied values, the single-row atomic transaction, and the
 * interop read of a row written by the raw SDK.
 *
 * Run it against the local emulator with:
 *
 * ```
 * docker run -d --name he-bigtable -p 127.0.0.1:8086:8086 \
 *   gcr.io/google.com/cloudsdktool/google-cloud-cli:emulators \
 *   gcloud beta emulators bigtable start --host-port=0.0.0.0:8086
 *
 * BIGTABLE_EMULATOR_ENDPOINT=127.0.0.1:8086 deno test -A \
 *   packages/database-plugin/test/integration/real-bigtable-adapter.test.ts
 * ```
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { conditionalContract } from '../fixtures/conditional-contract.ts';
import type { FilterExpression, IDataSource, NormalizedQuery } from '@setu-ts/common';
import { decodeCursor, DuplicateKeyError, httpStatusHintOf } from '@setu-ts/common';
import { NODE_SOURCE_ARGS, run as runProcess, tempDir } from '../../../../test/node-helpers.ts';
import { DatabaseService } from '../../src/services/database-service.ts';
import { DatabasePlugin } from '../../src/plugin/database-plugin.ts';
import { DatabaseTimeoutError } from '../../src/errors.ts';
import {
  readinessAcrossFreeze,
  relayTarget,
  startFrozenRelay,
  timed,
} from '../fixtures/frozen-relay.ts';
import { cleanupAll } from '../fixtures/cleanup-all.ts';
import { matchesFilter } from '../../src/query/query-builder.ts';
import { BigtableAdapter } from '../../src/adapters/bigtable/bigtable-adapter.ts';
import { createLazyBigtableLoader } from '../../src/adapters/bigtable/bigtable-client.ts';
import {
  BigtableTransactionScopeError,
  UnsupportedQueryFeatureError,
  UnsupportedRawQueryError,
} from '../../src/errors.ts';
import type { BigtableEntityMapping } from '../../src/adapters/bigtable/bigtable-mapping.ts';

/** The emulator address; absent, every case below is ignored. */
const endpoint = process.env['BIGTABLE_EMULATOR_ENDPOINT'];
const skipReal = endpoint === undefined;
/** The project and instance the emulator serves implicitly (it has no admin API). */
const projectId = 'setu-m82';
const instanceId = 'setu-m82-instance';
/** A per-run discriminator keeping this run's tables from any other's. */
const suffix = crypto.randomUUID().replaceAll('-', '').slice(0, 12);

/** Builds a fully-resolved query, so each case states only what it varies. */
function query(partial: Partial<NormalizedQuery> = {}): NormalizedQuery {
  return {
    where: partial.where ?? {},
    orderBy: partial.orderBy ?? {},
    limit: partial.limit ?? -1,
    offset: partial.offset ?? 0,
    select: partial.select ?? [],
    ...(partial.filter === undefined ? {} : { filter: partial.filter }),
    ...(partial.cursor === undefined ? {} : { cursor: partial.cursor }),
  };
}

/**
 * The raw SDK client, used ONLY to provision tables and to plant an interop
 * row. The adapter provisions nothing: throughput and garbage-collection
 * choices belong to the application, exactly as Cosmos containers do.
 *
 * @returns The native Bigtable client
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the native SDK is untyped at this boundary
async function rawClient(): Promise<any> {
  const { Bigtable } = await import('@google-cloud/bigtable');
  // Client-side metrics off: their exporter needs Google credentials and throws
  // unhandled on a host without them about a minute after the client is built.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- ditto
  return new (Bigtable as any)({ projectId, apiEndpoint: endpoint, metricsEnabled: false });
}

/**
 * Creates a table with the named families, tolerating a re-create.
 *
 * The emulator implements NO instance admin API (`instance.create()` answers
 * `12 UNIMPLEMENTED`), so instances are implicit and tables are created
 * directly.
 *
 * @param table - The table id
 * @param families - The column families to create
 * @returns The table id
 */
async function provision(table: string, families: readonly string[]): Promise<string> {
  const client = await rawClient();
  try {
    await client
      .instance(instanceId)
      .table(table)
      .create({ families: [...families] });
  } catch (error) {
    // `6 ALREADY_EXISTS` is the only tolerable failure here.
    if ((error as { code?: number }).code !== 6) throw error;
  }
  await client.close();
  return table;
}

/**
 * Builds a connected adapter over the lazy SDK arm.
 *
 * The lazy arm is deliberate: it is the only place the literal
 * `import('npm:@google-cloud/bigtable@^6')` actually runs.
 *
 * @param tables - The per-entity mapping
 * @returns The connected adapter
 */
async function connect(
  tables?: Readonly<Record<string, BigtableEntityMapping>>,
): Promise<BigtableAdapter> {
  const adapter = new BigtableAdapter({
    projectId,
    instance: instanceId,
    apiEndpoint: endpoint as string,
    ...(tables === undefined ? {} : { tables }),
  });
  await adapter.connect();
  return adapter;
}

describe('BigtableAdapter against a real Bigtable emulator (guarded)', () => {
  it(
    'M105 conditional writes ignore retained historical matches and persist current matches',
    {
      skip: skipReal,
    },
    async () => {
      const tableId = await provision(`conditional_${suffix}`, ['cf']);
      const adapter = await connect({ Row: { table: tableId } });
      const raw = await rawClient();
      try {
        const source = adapter.createDataSource('Row');
        await conditionalContract(
          source,
          'simple',
          'missing',
          { id: 'simple', tenant_id: 'a', name: 'old' },
          { tenant_id: 'a' },
          { name: 'new' },
        );
        const table = raw.instance(instanceId).table(tableId);
        for (const operation of ['update', 'delete'] as const) {
          await table.insert([
            {
              key: operation,
              data: {
                cf: {
                  id: { value: `s:${operation}`, timestamp: new Date(1000) },
                  tenant_id: { value: 's:a', timestamp: new Date(1000) },
                  status: { value: 's:pending', timestamp: new Date(1000) },
                  name: { value: 's:secret', timestamp: new Date(1000) },
                },
              },
            },
          ]);
          await table.insert([
            {
              key: operation,
              data: {
                cf: {
                  tenant_id: { value: 's:b', timestamp: new Date(2000) },
                  status: { value: 's:sent', timestamp: new Date(2000) },
                },
              },
            },
          ]);
          const [native] = await table.row(operation).get();
          expect(native.data.cf.tenant_id).toHaveLength(2);
          const before = await source.findById(operation);
          const result =
            operation === 'update'
              ? await source.updateWhere!(
                  operation,
                  { tenant_id: 'a', status: 'pending' },
                  {
                    name: 'historical-write',
                  },
                )
              : await source.deleteWhere!(operation, { tenant_id: 'a', status: 'pending' });
          const readBack = await source.findById(operation);
          expect({ result, readBack }).toEqual({
            result: operation === 'update' ? null : false,
            readBack: before,
          });
          expect(
            operation === 'update'
              ? await source.updateWhere!(
                  operation,
                  { tenant_id: 'b', status: 'sent' },
                  {
                    name: 'current-write',
                  },
                )
              : await source.deleteWhere!(operation, { tenant_id: 'b', status: 'sent' }),
          ).toBeTruthy();
          expect(await source.findById(operation)).toEqual(
            operation === 'update' ? { ...before, name: 'current-write' } : null,
          );
        }
      } finally {
        await adapter.disconnect();
        await raw.close();
      }
    },
  );
  it('lazily imports the SDK and reads every CRUD write back', { skip: skipReal }, async () => {
    const table = await provision(`crud_${suffix}`, ['cf']);
    const adapter = await connect({ User: { table } });
    try {
      expect(adapter.isReady()).toBe(true);
      const users = adapter.createDataSource('User');
      const when = new Date('2026-08-31T10:11:12.000Z');
      await users.create({
        id: 'u1',
        name: 'ada',
        age: 36,
        active: true,
        joined: when,
        tags: ['x', 'y'],
        note: null,
      });

      const read = await users.findById('u1');
      expect(read).toEqual({
        id: 'u1',
        name: 'ada',
        age: 36,
        active: true,
        joined: when,
        tags: ['x', 'y'],
        note: null,
      });

      expect(await users.update('u1', { age: 37 })).toMatchObject({ id: 'u1', age: 37 });
      expect((await users.findById('u1'))?.age).toBe(37);
      expect(await users.delete('u1')).toBe(true);
      expect(await users.findById('u1')).toBe(null);
      expect(await users.delete('u1')).toBe(false);
    } finally {
      await adapter.disconnect();
    }
  });

  it('addresses a row by a key COMPOSED from several fields', { skip: skipReal }, async () => {
    const table = await provision(`composed_${suffix}`, ['cf']);
    const adapter = await connect({
      Order: { table, rowKey: { fields: ['tenantId', 'orderId'], prefix: 'o/' } },
    });
    try {
      const orders = adapter.createDataSource('Order');
      await orders.create({ tenantId: 't1', orderId: 'a9', total: 42 });
      expect(await orders.findById({ tenantId: 't1', orderId: 'a9' })).toEqual({
        tenantId: 't1',
        orderId: 'a9',
        total: 42,
      });

      // The PHYSICAL row key, read through the raw SDK: the composition is a
      // wire fact, not an internal detail, because an existing table's keys
      // have to line up with it.
      const client = await rawClient();
      const [rows] = await client.instance(instanceId).table(table).getRows({});
      expect(rows.map((row: { id: string }) => row.id)).toEqual(['o/t1#a9']);
      await client.close();

      // A scalar cannot say which of two fields it is.
      await expect(orders.findById('a9')).rejects.toThrow(/needs a record naming every field/);
      // And a value carrying the separator would collide with another key.
      await expect(orders.create({ tenantId: 't#1', orderId: 'b', total: 1 })).rejects.toThrow(
        /contains the '#' separator/,
      );
    } finally {
      await adapter.disconnect();
    }
  });

  it(
    'honours the EXCLUSIVE range boundary the SDK shorthand gets wrong',
    {
      skip: skipReal,
    },
    async () => {
      const table = await provision(`range_${suffix}`, ['cf']);
      const adapter = await connect({
        Item: { table, rowKey: { fields: ['tenant', 'id'] } },
      });
      try {
        const items = adapter.createDataSource('Item');
        for (const tenant of ['t1', 't2']) {
          for (const id of ['a', 'b']) await items.create({ tenant, id, n: `${tenant}-${id}` });
        }
        // The prefix range for `t1` ends at the EXCLUSIVE successor of `t1#`, so
        // it must not spill into `t2`.
        const rows = await items.findAll(query({ where: { tenant: 't1' } }));
        expect(rows.map((r) => r.n)).toEqual(['t1-a', 't1-b']);

        // And the boundary itself, pinned against the service. This is the P4
        // trap in the sharpest form available: the SAME logical range, expressed
        // through the SDK's `{ start, end }` SHORTHAND, returns one row too many
        // because that form is inclusive at BOTH ends. The adapter never builds
        // it, and this is what proves the explicit form is the one that works.
        const loader = createLazyBigtableLoader({
          projectId,
          apiEndpoint: endpoint as string,
        });
        const facade = await loader.load();
        try {
          const table_ = facade.instance(instanceId).table(table);
          const exclusive = await table_.readRows({
            ranges: [
              {
                start: { value: 't1#a', inclusive: true },
                end: { value: 't2#a', inclusive: false },
              },
            ],
          });
          expect(exclusive.map((row) => row.key)).toEqual(['t1#a', 't1#b']);
          const inclusive = await table_.readRows({
            ranges: [
              {
                start: { value: 't1#a', inclusive: true },
                end: { value: 't2#a', inclusive: true },
              },
            ],
          });
          expect(inclusive.map((row) => row.key)).toEqual(['t1#a', 't1#b', 't2#a']);
        } finally {
          await facade.close();
        }

        const raw = await rawClient();
        try {
          const [shorthand] = await raw.instance(instanceId).table(table).getRows({
            start: 't1#a',
            end: 't2#a',
          });
          // Three rows, not two: the shorthand's upper bound is inclusive.
          expect(shorthand.map((row: { id: string }) => row.id)).toEqual(['t1#a', 't1#b', 't2#a']);
        } finally {
          await raw.close();
        }
      } finally {
        await adapter.disconnect();
      }
    },
  );

  it(
    'keeps a numeric key field a NUMBER by reading its cell, not the row key',
    {
      skip: skipReal,
    },
    async () => {
      // The row key is bytes and records no type, so the key field's CELL is what
      // preserves it — which is why the projection always keeps the key
      // qualifiers even when the caller's `select` names none.
      //
      // The key field is named `zid` deliberately: cells come back in
      // lexicographic qualifier order, so a key sorting FIRST would be rescued by
      // the projection's one-cell arm and the assertion would hold whether the
      // key qualifiers were kept or not. Observable through
      // the minted cursor, which carries the key values from the unprojected row.
      const table = await provision(`numkey_${suffix}`, ['cf']);
      const adapter = await connect({ Row: { table, rowKey: { fields: ['zid'] } } });
      try {
        const rows = adapter.createDataSource('Row');
        await rows.create({ zid: 7, name: 'ada' });
        await rows.create({ zid: 8, name: 'bob' });
        const page = await rows.findPage?.(query({ limit: 1, select: ['name'] }));
        expect(page?.rows).toEqual([{ name: 'ada' }]);
        const decoded = decodeCursor(page?.nextCursor as string);
        expect(decoded?.keyValues).toEqual([7]);
      } finally {
        await adapter.disconnect();
      }
    },
  );

  it(
    "excludes the row that sits exactly on a prefix range's exclusive end",
    {
      skip: skipReal,
    },
    async () => {
      // The prefix range for `o/` ends at its successor, `o0` — and a row keyed
      // exactly `o0` is the one row an inclusive upper bound would wrongly
      // include. Planted through the raw SDK, because the mapped entity cannot
      // compose that key itself.
      const table = await provision(`bound_${suffix}`, ['cf']);
      const raw = await rawClient();
      await raw
        .instance(instanceId)
        .table(table)
        .insert([
          { key: 'o/1', data: { cf: { id: 's:1' } } },
          { key: 'o/2', data: { cf: { id: 's:2' } } },
          { key: 'o0', data: { cf: { id: 's:outside' } } },
        ]);
      await raw.close();

      const adapter = await connect({ Order: { table, rowKey: { fields: ['id'], prefix: 'o/' } } });
      try {
        const rows = await adapter.createDataSource('Order').findAll(query());
        expect(rows.map((row) => row.id)).toEqual(['1', '2']);
      } finally {
        await adapter.disconnect();
      }
    },
  );

  it(
    'matches a value by EXACT BYTES, so a regex metacharacter is data',
    {
      skip: skipReal,
    },
    async () => {
      const table = await provision(`bytes_${suffix}`, ['cf']);
      const adapter = await connect({ Code: { table } });
      try {
        const codes = adapter.createDataSource('Code');
        await codes.create({ id: 'c1', pattern: 'a.*b' });
        // The row a REGEX would also match. The SDK's string value form IS a
        // regex — measured, `{ value: 'a.*b' }` matched both of these.
        await codes.create({ id: 'c2', pattern: 'axxb' });

        const rows = await codes.findAll(query({ where: { pattern: 'a.*b' } }));
        expect(rows.map((r) => r.id)).toEqual(['c1']);
      } finally {
        await adapter.disconnect();
      }
    },
  );

  it(
    'answers a pushed-down predicate with the WHOLE row, not the matching cell',
    {
      skip: skipReal,
    },
    async () => {
      const table = await provision(`whole_${suffix}`, ['cf', 'meta']);
      const adapter = await connect({
        Person: { table, columns: { city: 'meta:city', tier: 'meta:tier' } },
      });
      try {
        const people = adapter.createDataSource('Person');
        await people.create({ id: 'p1', name: 'ada', city: 'london', tier: 'gold' });
        await people.create({ id: 'p2', name: 'bob', city: 'paris', tier: 'gold' });

        // A bare value chain would strip every non-matching cell and answer with
        // `{ city }` alone; the `condition` wrapper is what returns the row.
        const rows = await people.findAll(query({ where: { city: 'london' } }));
        expect(rows).toEqual([{ id: 'p1', name: 'ada', city: 'london', tier: 'gold' }]);

        // Two conjunctive equalities nest as two conditions and still return whole rows.
        const both = await people.findAll(query({ where: { city: 'paris', tier: 'gold' } }));
        expect(both).toEqual([{ id: 'p2', name: 'bob', city: 'paris', tier: 'gold' }]);
      } finally {
        await adapter.disconnect();
      }
    },
  );

  it(
    'projects across column families while keeping the key field',
    {
      skip: skipReal,
    },
    async () => {
      const table = await provision(`project_${suffix}`, ['cf', 'meta']);
      const adapter = await connect({
        Person: { table, columns: { city: 'meta:city' } },
      });
      try {
        const people = adapter.createDataSource('Person');
        await people.create({ id: 'p1', name: 'ada', city: 'london', age: 36 });
        const rows = await people.findAll(
          query({
            select: ['name', 'city'],
            filter: { type: 'comparison', field: 'age', operator: 'gt', value: 30 },
          }),
        );
        // `age` was READ (the client-side filter needs it) but not returned, and
        // `id` was read so the key field's cell — not the row key — supplies it.
        expect(rows).toEqual([{ name: 'ada', city: 'london' }]);
      } finally {
        await adapter.disconnect();
      }
    },
  );

  it('keeps a row carrying NONE of the projected columns', { skip: skipReal }, async () => {
    // A filter that removes every cell of a row removes the ROW — measured, the
    // service does not answer with an empty row — so a bare column projection
    // silently drops a row that has none of the projected columns. The
    // projection is interleaved with a one-cell arm for exactly this. Only
    // reachable on a table this adapter did not write, whose rows carry no key
    // cell, so the rows are planted through the raw SDK.
    const table = await provision(`sparseproject_${suffix}`, ['cf']);
    const client = await rawClient();
    await client
      .instance(instanceId)
      .table(table)
      .insert([
        { key: 'o1', data: { cf: { name: 'ada' } } },
        { key: 'o2', data: { cf: { other: 'x' } } },
      ]);
    await client.close();

    const adapter = await connect({ Order: { table, valueEncoding: 'raw' } });
    try {
      const rows = await adapter.createDataSource('Order').findAll(query({ select: ['name'] }));
      expect(rows).toEqual([{ name: 'ada' }, {}]);
    } finally {
      await adapter.disconnect();
    }
  });

  it(
    'refuses to overwrite on create and to fabricate on update',
    {
      skip: skipReal,
    },
    async () => {
      const table = await provision(`conditional_${suffix}`, ['cf']);
      const adapter = await connect({ User: { table } });
      try {
        const users = adapter.createDataSource('User');
        await users.create({ id: 'u1', name: 'ada' });
        await expect(users.create({ id: 'u1', name: 'bob' })).rejects.toThrow(/does not overwrite/);
        expect((await users.findById('u1'))?.name).toBe('ada');
        await expect(users.update('nope', { name: 'x' })).rejects.toThrow(
          "The 'User' record does not exist.",
        );
        expect(await users.findById('nope')).toBe(null);
      } finally {
        await adapter.disconnect();
      }
    },
  );

  it('walks a start-key cursor over deliberately TIED values', { skip: skipReal }, async () => {
    const table = await provision(`page_${suffix}`, ['cf']);
    const adapter = await connect({ Row: { table } });
    try {
      const rows = adapter.createDataSource('Row');
      // Six rows carrying only two distinct `rank` values: a walk that lost the
      // key tiebreaker returns four of six and reports success.
      for (let i = 1; i <= 6; i += 1) {
        await rows.create({ id: `r${i}`, rank: i <= 3 ? 1 : 2 });
      }
      const seen = await walkPages(rows, { limit: 2 });
      expect(seen).toEqual(['r1', 'r2', 'r3', 'r4', 'r5', 'r6']);
      expect(new Set(seen).size).toBe(6);
    } finally {
      await adapter.disconnect();
    }
  });

  it(
    'reports a filtered page non-terminal even when it carries zero rows',
    {
      skip: skipReal,
    },
    async () => {
      const table = await provision(`sparse_${suffix}`, ['cf']);
      const adapter = await connect({ Row: { table, rowKey: { fields: ['id'] } } });
      try {
        const rows = adapter.createDataSource('Row');
        for (let i = 1; i <= 6; i += 1) await rows.create({ id: `r${i}`, rank: i });
        // An ORDERED comparison is not pushed down, so the first raw batch can
        // match nothing at all — the case a `rows.length`-derived cursor gets
        // wrong.
        const filter: FilterExpression = {
          type: 'comparison',
          field: 'rank',
          operator: 'gt',
          value: 5,
        };
        const seen = await walkPages(rows, { limit: 2, filter });
        expect(seen).toEqual(['r6']);
      } finally {
        await adapter.disconnect();
      }
    },
  );

  it(
    'walks a key set whose keys carry non-BMP characters, in the SERVICE order',
    {
      skip: skipReal,
    },
    async () => {
      // Bigtable orders row keys as UTF-8 BYTES, and `'\u{1F600}y' < '\uFF21x'`
      // is true in JavaScript while false as UTF-8. A cursor filtered with `>`
      // therefore dropped the emoji-keyed row: the service placed it after the
      // cursor and the comparison placed it before.
      const table = await provision(`utf8_${suffix}`, ['cf']);
      const adapter = await connect({ Row: { table } });
      try {
        const rows = adapter.createDataSource('Row');
        for (const id of ['\uFF21x', '\u{1F600}y']) await rows.create({ id, n: id });
        // The service's own order, for the record.
        expect((await rows.findAll(query())).map((r) => r.id)).toEqual(['\uFF21x', '\u{1F600}y']);
        const seen = await walkPages(rows, {
          limit: 1,
          filter: {
            type: 'comparison',
            field: 'id',
            operator: 'in',
            value: ['\uFF21x', '\u{1F600}y'],
          },
        });
        expect(seen).toEqual(['\uFF21x', '\u{1F600}y']);
      } finally {
        await adapter.disconnect();
      }
    },
  );

  it(
    'expands an `in` on the final key field into an explicit key read',
    {
      skip: skipReal,
    },
    async () => {
      const table = await provision(`inlist_${suffix}`, ['cf']);
      const adapter = await connect({ Item: { table, rowKey: { fields: ['tenant', 'id'] } } });
      try {
        const items = adapter.createDataSource('Item');
        for (const id of ['a', 'b', 'c']) await items.create({ tenant: 't1', id, n: id });
        const rows = await items.findAll(
          query({
            where: { tenant: 't1' },
            filter: { type: 'comparison', field: 'id', operator: 'in', value: ['a', 'c'] },
          }),
        );
        expect(rows.map((r) => r.id)).toEqual(['a', 'c']);
      } finally {
        await adapter.disconnect();
      }
    },
  );

  it(
    'applies a conditional update in a unit of work through the real SDK filter',
    { skip: skipReal },
    async () => {
      const table = await provision(`txcond_${suffix}`, ['cf']);
      const adapter = await connect({ User: { table } });
      try {
        const users = adapter.createDataSource('User');
        await users.create({ id: 'c1', name: 'ada', version: 1 });
        const tx = await adapter.beginTransaction();
        const scoped = tx.createDataSource('User');
        // The pre-read sends a chain inside the latest-cell chain; the SDK must accept it.
        expect(await scoped.updateWhere!('c1', { version: 1 }, { version: 2 })).toMatchObject({
          version: 2,
        });
        await tx.commit();
        expect(await users.findById('c1')).toMatchObject({ name: 'ada', version: 2 });
      } finally {
        await adapter.disconnect();
      }
    },
  );

  it('commits delete-then-write as ONE atomic mutation list', { skip: skipReal }, async () => {
    const table = await provision(`tx_${suffix}`, ['cf']);
    const adapter = await connect({ User: { table } });
    try {
      const users = adapter.createDataSource('User');
      await users.create({ id: 'u1', name: 'ada', stale: 'yes' });

      const tx = await adapter.beginTransaction();
      const scoped = tx.createDataSource('User');
      expect(await scoped.delete('u1')).toBe(true);
      await scoped.create({ id: 'u1', name: 'bob' });
      // Nothing has landed yet: reads observe committed state only.
      expect((await users.findById('u1'))?.name).toBe('ada');
      await tx.commit();
      // The delete ran first, so the qualifier the insert did not name is gone.
      expect(await users.findById('u1')).toEqual({ id: 'u1', name: 'bob' });
    } finally {
      await adapter.disconnect();
    }
  });

  it(
    'rolls back without sending anything, and refuses a second row',
    {
      skip: skipReal,
    },
    async () => {
      const table = await provision(`txscope_${suffix}`, ['cf']);
      const adapter = await connect({ User: { table } });
      try {
        const users = adapter.createDataSource('User');

        const rolled = await adapter.beginTransaction();
        await rolled.createDataSource('User').create({ id: 'r1', name: 'ada' });
        await rolled.rollback();
        expect(await users.findById('r1')).toBe(null);

        const scoped = await adapter.beginTransaction();
        const source = scoped.createDataSource('User');
        await source.create({ id: 's1' });
        await expect(source.create({ id: 's2' })).rejects.toThrow(BigtableTransactionScopeError);
        await scoped.commit();
        expect(await users.findById('s1')).toEqual({ id: 's1' });
        expect(await users.findById('s2')).toBe(null);
      } finally {
        await adapter.disconnect();
      }
    },
  );

  it(
    'refuses a buffered update whose row is deleted before commit',
    {
      skip: skipReal,
    },
    async () => {
      // The commit used to apply its mutations on BOTH CheckAndMutateRow
      // branches, so a row deleted after the pre-read was RECREATED through
      // `onNoMatch` — a transaction-scoped update degrading to an upsert exactly
      // where the non-transactional path refuses.
      const table = await provision(`txupsert_${suffix}`, ['cf']);
      const adapter = await connect({ User: { table } });
      try {
        const users = adapter.createDataSource('User');
        await users.create({ id: 'u1', name: 'ada' });
        const tx = await adapter.beginTransaction();
        await tx.createDataSource('User').update('u1', { name: 'bob' });
        // The concurrent delete, through the committed data source.
        expect(await users.delete('u1')).toBe(true);
        await expect(tx.commit()).rejects.toThrow(/no longer exists/);
        expect(await users.findById('u1')).toBe(null);
      } finally {
        await adapter.disconnect();
      }
    },
  );

  it(
    'round-trips a non-finite number and refuses a relabelling write',
    {
      skip: skipReal,
    },
    async () => {
      const table = await provision(`shapes_${suffix}`, ['cf']);
      const adapter = await connect({ Row: { table, columns: { foo: 'cf:bar' } } });
      try {
        const rows = adapter.createDataSource('Row');
        // `String(NaN)` is `'NaN'`, which the decoder refused — so a stored NaN
        // came back as the STRING 'n:NaN'.
        await rows.create({ id: 'r1', ratio: Number.NaN, cap: Number.POSITIVE_INFINITY });
        const read = await rows.findById('r1');
        expect(read?.ratio).toBeNaN();
        expect(read?.cap).toBe(Number.POSITIVE_INFINITY);
        // An unmapped `bar` lands on the address the mapping reserves for `foo`,
        // so it would have been read back under the wrong field name.
        await expect(rows.create({ id: 'r2', bar: 'x' })).rejects.toThrow(/reserves for 'foo'/);
      } finally {
        await adapter.disconnect();
      }
    },
  );

  it('counts with and without a residual predicate', { skip: skipReal }, async () => {
    const table = await provision(`count_${suffix}`, ['cf']);
    const adapter = await connect({ Row: { table } });
    try {
      const rows = adapter.createDataSource('Row');
      for (let i = 1; i <= 4; i += 1) await rows.create({ id: `r${i}`, rank: i });
      // No predicate: the read strips every cell value and counts rows.
      expect(await rows.count({})).toBe(4);
      expect(
        await rows.count({}, { type: 'comparison', field: 'rank', operator: 'gt', value: 2 }),
      ).toBe(2);
      expect(await rows.count({ rank: 1 })).toBe(1);
    } finally {
      await adapter.disconnect();
    }
  });

  it(
    'reads a row written by the RAW SDK, recovering key fields from the row key',
    {
      skip: skipReal,
    },
    async () => {
      const table = await provision(`interop_${suffix}`, ['cf']);
      // The interop shape: untagged values, and no key cell at all.
      const client = await rawClient();
      await client
        .instance(instanceId)
        .table(table)
        .insert([{ key: 't1#o9', data: { cf: { total: '42', label: 'legacy' } } }]);
      await client.close();

      const adapter = await connect({
        Order: { table, rowKey: { fields: ['tenantId', 'orderId'] }, valueEncoding: 'raw' },
      });
      try {
        const orders = adapter.createDataSource('Order');
        expect(await orders.findById({ tenantId: 't1', orderId: 'o9' })).toEqual({
          tenantId: 't1',
          orderId: 'o9',
          total: '42',
          label: 'legacy',
        });
      } finally {
        await adapter.disconnect();
      }
    },
  );

  it('refuses by name what Bigtable cannot serve', { skip: skipReal }, async () => {
    const table = await provision(`refuse_${suffix}`, ['cf']);
    const adapter = await connect({ Row: { table } });
    try {
      const rows = adapter.createDataSource('Row');
      await rows.create({ id: 'r1', name: 'ada' });

      // Descending is refused rather than shipped on `reversed: true`, which
      // this emulator SILENTLY IGNORES — measured, it answered ascending with
      // no error, so a descending path could never be verified here.
      await expect(rows.findAll(query({ orderBy: { id: 'desc' } }))).rejects.toThrow(
        UnsupportedQueryFeatureError,
      );
      await expect(rows.findAll(query({ orderBy: { name: 'asc' } }))).rejects.toThrow(
        /only be ordered by its row key/,
      );
      await expect(rows.findAll(query({ offset: 1 }))).rejects.toThrow(/no row offset/);
      await expect(adapter.rawQuery('SELECT 1')).rejects.toThrow(UnsupportedRawQueryError);

      // The full key ascending IS the scan order and is honoured.
      expect((await rows.findAll(query({ orderBy: { id: 'asc' } }))).map((r) => r.id)).toEqual([
        'r1',
      ]);
    } finally {
      await adapter.disconnect();
    }
  });

  it(
    'names a missing table rather than failing with a bare error',
    {
      skip: skipReal,
    },
    async () => {
      // No connect-time probe exists precisely because this diagnostic already
      // quotes the full resource path — and an admin probe would refuse a
      // data-plane service account that cannot list tables.
      const adapter = await connect({ Ghost: { table: `absent_${suffix}` } });
      try {
        let caught: unknown;
        try {
          await adapter.createDataSource('Ghost').findById('x');
        } catch (error) {
          caught = error;
        }
        expect(String((caught as Error).message)).toContain(`absent_${suffix}`);
      } finally {
        await adapter.disconnect();
      }
    },
  );

  it(
    'agrees with the memory reference on every portable filter operator',
    {
      skip: skipReal,
    },
    async () => {
      const table = await provision(`conform_${suffix}`, ['cf']);
      const adapter = await connect({ Row: { table } });
      try {
        const rows = adapter.createDataSource('Row');
        const seed = [
          { id: 'r1', name: '50% off bracket', rank: 1 },
          { id: 'r2', name: '50x off', rank: 2 },
          { id: 'r3', name: 'a.*b glob', rank: 3 },
          { id: 'r4', name: 'axxb glob', rank: 4 },
          { id: 'r5', name: 'plain text', rank: 5 },
        ];
        for (const row of seed) await rows.create(row);

        const cases: FilterExpression[] = [
          { type: 'comparison', field: 'name', operator: 'eq', value: 'a.*b glob' },
          { type: 'comparison', field: 'name', operator: 'contains', value: '50% off' },
          { type: 'comparison', field: 'rank', operator: 'gt', value: 3 },
          { type: 'comparison', field: 'rank', operator: 'lte', value: 2 },
          { type: 'comparison', field: 'id', operator: 'in', value: ['r1', 'r5'] },
          { type: 'comparison', field: 'id', operator: 'in', value: [] },
          {
            type: 'or',
            filters: [
              { type: 'comparison', field: 'rank', operator: 'eq', value: 1 },
              { type: 'comparison', field: 'name', operator: 'contains', value: 'plain' },
            ],
          },
          {
            type: 'and',
            filters: [
              { type: 'comparison', field: 'rank', operator: 'gte', value: 2 },
              { type: 'comparison', field: 'rank', operator: 'lt', value: 4 },
            ],
          },
        ];
        for (const filter of cases) {
          const expected = seed.filter((row) => matchesFilter(row, filter)).map((row) => row.id);
          const actual = (await rows.findAll(query({ filter }))).map((row) => String(row.id));
          expect(actual.sort(), JSON.stringify(filter)).toEqual([...expected].sort());
        }
      } finally {
        await adapter.disconnect();
      }
    },
  );
});

/**
 * Walks every page of a cursor query, returning the ids seen in order.
 *
 * @param source - The data source to page
 * @param base - The page query, minus the cursor
 * @returns Every id, in page order
 */
async function walkPages(source: IDataSource, base: Partial<NormalizedQuery>): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 25; page += 1) {
    const result = await (
      source.findPage as (q: NormalizedQuery) => Promise<{
        rows: Record<string, unknown>[];
        nextCursor: string | null;
      }>
    )(query(cursor === undefined ? base : { ...base, cursor }));
    ids.push(...result.rows.map((row) => String(row.id)));
    if (result.nextCursor === null) return ids;
    cursor = result.nextCursor;
  }
  throw new Error('page walk did not terminate');
}

describe('BigtableAdapter against a real emulator — duplicate key', () => {
  it(
    'a create on an existing row is a DuplicateKeyError, directly and at commit',
    {
      skip: skipReal,
    },
    async () => {
      const table = await provision(`dupkey_${suffix}`, ['cf']);
      const adapter = await connect({ User: { table } });
      const service = new DatabaseService(adapter, (e) => adapter.createDataSource(e), 'bigtable');
      try {
        const repo = service.getRepository('User');
        await repo.create({ id: 'u1', name: 'ada' });

        const direct = await repo.create({ id: 'u1', name: 'eve' }).catch((e: unknown) => e);
        expect(direct).toBeInstanceOf(DuplicateKeyError);
        expect((direct as DuplicateKeyError).entity).toBe('User');

        const atCommit = await service
          .transaction(async (uow) => {
            await uow.getRepository('User').create({ id: 'u1', name: 'bob' });
          })
          .catch((e: unknown) => e);
        expect(atCommit).toBeInstanceOf(DuplicateKeyError);
        expect(await repo.findById('u1')).toMatchObject({ name: 'ada' });
      } finally {
        await service.close();
      }
    },
  );
});

// ---------------------------------------------------------------------------
// A frozen store: the adapter talks to the emulator through a TCP relay that
// stops forwarding while keeping every socket open, so a call hangs exactly as
// it would on a hung backend. The container itself is never touched.
// ---------------------------------------------------------------------------

/** The bound every outage cell configures, in milliseconds. */
const OUTAGE_BOUND_MS = 1000;
/** Allowed slack past the bound for the SDK to unwind the expired call. */
const OUTAGE_SLACK_MS = 1000;

describe('BigtableAdapter behind a frozen relay (guarded)', () => {
  it(
    'SDK ReadRows deadline with the plugin bound disabled serves 504 with reason bound',
    { skip: skipReal, timeout: 15_000 },
    async () => {
      const tableId = await provision(`sdk_timeout_${suffix}`, ['cf']);
      const relay = await startFrozenRelay(relayTarget(endpoint ?? ''));
      const adapter = new BigtableAdapter({
        projectId,
        instance: instanceId,
        apiEndpoint: `${relay.host}:${relay.port}`,
        requestTimeoutMs: 0,
        clientOptions: {
          clientConfig: {
            interfaces: {
              'google.bigtable.v2.Bigtable': {
                methods: { ReadRows: { timeout_millis: 200, retry_codes_name: 'non_idempotent' } },
              },
            },
          },
        },
        tables: { Outage: { table: tableId } },
      });
      const service = new DatabaseService(
        adapter,
        (entity) => adapter.createDataSource(entity),
        'bigtable',
      );
      try {
        await adapter.connect();
        const repository = service.getRepository('Outage');
        await expect(repository.findById('absent')).resolves.toBeNull();
        relay.freeze();
        const result = await timed(() => repository.findById('absent'));
        expect(result.outcome).toBe('rejected');
        if (result.outcome === 'rejected') {
          expect(result.error).toBeInstanceOf(DatabaseTimeoutError);
          expect(result.error).toHaveProperty('reason', 'bound');
          expect(httpStatusHintOf(result.error)?.status).toBe(504);
          expect((result.error as Error).cause).toHaveProperty('code', 4);
        }
        expect(result.elapsedMs).toBeLessThan(5_000);
      } finally {
        relay.thaw();
        await cleanupAll([() => service.close(), () => relay.close()]);
      }
    },
  );
  it(
    'ends a point read, a page, a write and a unit of work with 504 within requestTimeoutMs',
    { skip: skipReal, timeout: 60_000 },
    async () => {
      const tableId = await provision(`outage_${suffix}`, ['cf']);
      const relay = await startFrozenRelay(relayTarget(endpoint ?? ''));
      const adapter = new BigtableAdapter({
        projectId,
        instance: instanceId,
        apiEndpoint: `${relay.host}:${relay.port}`,
        requestTimeoutMs: OUTAGE_BOUND_MS,
        tables: { Outage: { table: tableId } },
      });
      const service = new DatabaseService(adapter, (e) => adapter.createDataSource(e), 'bigtable');
      try {
        await adapter.connect();
        const repository = service.getRepository<{ id: string; value: number }>('Outage');
        await repository.create({ id: 'before', value: 1 });
        await expect(adapter.isHealthy!()).resolves.toBe(true);

        relay.freeze();
        const calls: Readonly<Record<string, () => Promise<unknown>>> = {
          'point read': () => repository.findById('before'),
          page: () => repository.findPage({ limit: 2 }),
          write: () => repository.create({ id: 'during', value: 2 }),
          'unit of work': () =>
            service.transaction(async (uow) => {
              await uow.getRepository<{ id: string; value: number }>('Outage').create({
                id: 'in-unit',
                value: 3,
              });
            }),
        };
        for (const [name, call] of Object.entries(calls)) {
          const settled = await timed(call);
          expect({ name, outcome: settled.outcome }).toEqual({ name, outcome: 'rejected' });
          if (settled.outcome !== 'rejected') continue;
          expect(settled.error, name).toBeInstanceOf(DatabaseTimeoutError);
          expect(httpStatusHintOf(settled.error)?.status, name).toBe(504);
          expect(settled.elapsedMs, name).toBeLessThan(OUTAGE_BOUND_MS + OUTAGE_SLACK_MS);
        }

        // The probe's own bound is min(requestTimeoutMs, 2000): it rejects
        // (unknown) or answers false, never true, and does not outlive it.
        const probe = await timed(() => adapter.isHealthy!());
        expect(probe.outcome === 'resolved' ? probe.value : 'rejected').not.toBe(true);
        expect(probe.elapsedMs).toBeLessThan(OUTAGE_BOUND_MS + 500);

        relay.thaw();
        await expect(repository.findById('before')).resolves.toMatchObject({ value: 1 });
        await expect(adapter.isHealthy!()).resolves.toBe(true);
      } finally {
        relay.thaw();
        await cleanupAll([() => service.close(), () => relay.close()]);
      }
    },
  );

  it(
    'reports /ready as not ready within the indicator bound, and ready again once thawed',
    { skip: skipReal, timeout: 60_000 },
    async () => {
      const tableId = await provision(`ready_${suffix}`, ['cf']);
      const relay = await startFrozenRelay(relayTarget(endpoint ?? ''));
      try {
        const result = await readinessAcrossFreeze(
          relay,
          DatabasePlugin({
            type: 'bigtable',
            options: {
              projectId,
              instance: instanceId,
              apiEndpoint: `${relay.host}:${relay.port}`,
              requestTimeoutMs: OUTAGE_BOUND_MS,
              tables: { Ready: { table: tableId } },
            },
          }),
        );
        expect(result.baseline).toBe(200);
        expect(result.frozen.status).toBe(503);
        expect(result.frozen.elapsedMs).toBeLessThan(2000 + 500);
        expect(['down', 'degraded']).toContain(result.frozenCheck);
        expect(result.recovered).toBe(200);
      } finally {
        await relay.close();
      }
    },
  );
});

/**
 * The median wall time of `samples` reads of one row.
 *
 * @param read - One read
 * @param samples - How many reads to time
 * @returns The median, in milliseconds
 */
async function medianReadMs(read: () => Promise<unknown>, samples: number): Promise<number> {
  const times: number[] = [];
  for (let index = 0; index < samples; index += 1) {
    const start = performance.now();
    await read();
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  return times[Math.floor(times.length / 2)] as number;
}

describe('BigtableAdapter reads and first call on the emulator (guarded)', () => {
  it(
    "reads a row updated 2,000 times in under three times a new row's read",
    { skip: skipReal, timeout: 120_000 },
    async () => {
      const tableId = await provision(`versions_${suffix}`, ['cf']);
      const adapter = await connect({ Row: { table: tableId } });
      const raw = await rawClient();
      try {
        const source = adapter.createDataSource('Row');
        await source.create({ id: 'hot', n: 0 });
        for (let n = 1; n <= 2000; n += 1) await source.update('hot', { n });
        await source.create({ id: 'fresh', n: 0 });
        // The emulator keeps every version, so the row really carries them:
        // only the read's latest-cell filter keeps its cost flat.
        const [native] = await raw.instance(instanceId).table(tableId).row('hot').get();
        expect(native.data.cf.n.length).toBeGreaterThan(1000);
        await expect(source.findById('hot')).resolves.toMatchObject({ n: 2000 });

        const freshMs = await medianReadMs(() => source.findById('fresh'), 41);
        const hotMs = await medianReadMs(() => source.findById('hot'), 41);
        expect(hotMs).toBeLessThan(3 * freshMs);
      } finally {
        await raw.close();
        await adapter.disconnect();
      }
    },
  );

  it(
    'answers the first findById after connect() in under 500 ms and keeps serving past 90 s without Google credentials',
    { skip: skipReal, timeout: 180_000 },
    async () => {
      const tableId = await provision(`fresh_process_${suffix}`, ['cf']);
      // A fresh process: the SDK's first-use cost is per process, so it cannot
      // be observed after the cases above have already paid it here.
      const child = `
        import { BigtableAdapter } from ${JSON.stringify(
          new URL('../../src/adapters/bigtable/bigtable-adapter.ts', import.meta.url).href,
        )};
        const adapter = new BigtableAdapter({
          projectId: ${JSON.stringify(projectId)},
          instance: ${JSON.stringify(instanceId)},
          apiEndpoint: process.env.SETU_BIGTABLE_ENDPOINT,
          tables: { Row: { table: process.env.SETU_BIGTABLE_TABLE } },
        });
        await adapter.connect();
        const source = adapter.createDataSource('Row');
        const first = performance.now();
        await source.findById('absent');
        const firstCallMs = performance.now() - first;
        const start = performance.now();
        let reads = 0;
        while (performance.now() - start < 92000) {
          await new Promise((resolve) => setTimeout(resolve, 10000));
          await source.findById('absent');
          reads += 1;
        }
        console.log(JSON.stringify({ firstCallMs, servingMs: performance.now() - start, reads }));
        await adapter.disconnect();
      `;
      const home = await tempDir({ prefix: 'setu-bigtable-no-adc-' });
      const env: Record<string, string> = {};
      for (const [name, value] of Object.entries(process.env)) {
        if (value !== undefined) env[name] = value;
      }
      // No credentials of any kind: no ADC variable, no gcloud user file (a
      // fresh HOME), no emulator variable and no metadata-detection switch.
      delete env['GOOGLE_APPLICATION_CREDENTIALS'];
      delete env['BIGTABLE_EMULATOR_HOST'];
      delete env['METADATA_SERVER_DETECTION'];
      delete env['CLOUDSDK_CONFIG'];
      env['HOME'] = home;
      env['SETU_BIGTABLE_ENDPOINT'] = endpoint as string;
      env['SETU_BIGTABLE_TABLE'] = tableId;
      const output = await runProcess(process.execPath, {
        args: [...NODE_SOURCE_ARGS, '--input-type=module', '-e', child],
        env,
        clearEnv: true,
      });
      const stdout = new TextDecoder().decode(output.stdout);
      const stderr = new TextDecoder().decode(output.stderr);
      expect({ code: output.code, stderr }).toMatchObject({ code: 0 });
      expect(stderr).not.toMatch(/default credentials/i);
      const report = JSON.parse(stdout.trim().split('\n').at(-1) as string) as {
        firstCallMs: number;
        servingMs: number;
        reads: number;
      };
      expect(report.servingMs).toBeGreaterThanOrEqual(90_000);
      expect(report.reads).toBeGreaterThanOrEqual(9);
      expect(report.firstCallMs).toBeLessThan(500);
    },
  );
});
