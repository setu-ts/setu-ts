/**
 * Real-driver exercise for the Mongo adapter.
 *
 * This is intentionally guarded for local development and enabled by the CI
 * Mongo service. It drives the lazy import path and reads each write back
 * through the public adapter contract, which a structural double cannot prove.
 *
 * M79 §6.1 added the behavioural commit of the §1A probes: flat and compound
 * composite keys with the P4/P5 order-sensitivity guard, the dotted nested
 * path (P8), the `Date` range (P9), the tied-fixture cursor walk (P10/P11)
 * and the P11 negative control. §1B carries the container command (a
 * single-node replica set — the transaction case below needs it).
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { conditionalContract } from '../fixtures/conditional-contract.ts';
import { MongoClient } from 'mongodb';
import { MongoAdapter } from '../../src/adapters/mongo/mongo-adapter.ts';
import type { IMongoDatabase } from '../../src/adapters/mongo/mongo-client-types.ts';
import { DatabaseService, DatabaseTenantDataStore } from '../../src/index.ts';
import { classifyDriverError } from '../../src/errors/classify.ts';
import { SerializationConflictError } from '../../src/errors.ts';
import { DuplicateKeyError, PrimaryKeyChangeError } from '@setu-ts/common';
import type { FilterExpression, NormalizedQuery } from '@setu-ts/common';

/** `MONGO_URL` is the §7 gate variable; `MONGODB_URI` is the CI's name. */
const mongoUrl = process.env['MONGO_URL'] ?? process.env['MONGODB_URI'];
/**
 * Whether the real-server cases run. They are declared with the BDD `ignore`
 * option rather than an early `return`, so an unset `MONGODB_URI` is reported
 * as **ignored** instead of as a passing test that exercised nothing — the
 * distinction CI depends on (M37's exit-77 rule in test form).
 */
const skipReal = mongoUrl === undefined;
/** The URL, narrowed for the guarded bodies; unused when `skipReal`. */
const url = mongoUrl ?? '';
/** Transactions need a replica set; a standalone `mongod` refuses them. */
const skipTx = skipReal || !url.includes('replicaSet=');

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

/** A per-run discriminator keeping this run's documents from any other's. */
const suffix = crypto.randomUUID().replaceAll('-', '');

describe('IMongoDatabase facade static type fixture (M95b §3.5)', () => {
  it('the real driver satisfies command() — the member the probe reads', () => {
    // The plan's compile-time assertion, scoped to the member THIS letter
    // adds: the real `Db.command(command: Document, options?):
    // Promise<Document>` must stay assignable to the optional
    // `IMongoDatabase.command?` the reachability probe sends `{ ping: 1 }`
    // through. A driver-side signature change fails `deno check` HERE
    // rather than silently leaving every Mongo application probe-less.
    // (Whole-object assignability of `Db` to `IMongoDatabase` is the X47-1
    // facade-drift row M95c owns — `collection()`'s shape is its letter,
    // not this one.) Constructing a client performs no I/O, so this runs
    // unguarded.
    const driverDb = new MongoClient('mongodb://127.0.0.1:27017').db('setu_m95b');
    const command: IMongoDatabase['command'] = driverDb.command.bind(driverDb);
    expect(typeof command).toBe('function');
  });
});

describe('MongoAdapter against a real MongoDB server (guarded)', () => {
  it(
    'M105 conditional writes match, miss and conjoin mapped keys',
    {
      skip: skipReal,
    },
    async () => {
      const adapter = new MongoAdapter({
        url,
        database: 'setu_m78',
        collections: {
          Widget: {
            collection: `m105_${crypto.randomUUID().replaceAll('-', '')}`,
            primaryKey: 'id',
          },
        },
      });
      await adapter.connect();
      try {
        await conditionalContract(
          adapter.createDataSource('Widget'),
          'a',
          'missing',
          { id: 'a', role: 'owner', name: 'old' },
          { role: 'owner' },
          { name: 'new' },
        );
      } finally {
        await adapter.disconnect();
      }
    },
  );
  // A session needs a replica set; CI's `MONGODB_URI` is a standalone server,
  // so this half reports as ignored there rather than failing or passing vacuously.
  it(
    'M105 conditional writes match, miss and conjoin mapped keys inside a session',
    {
      skip: skipTx,
    },
    async () => {
      const adapter = new MongoAdapter({
        url,
        database: 'setu_m78',
        collections: {
          Widget: {
            collection: `m105_${crypto.randomUUID().replaceAll('-', '')}`,
            primaryKey: 'id',
          },
        },
      });
      await adapter.connect();
      try {
        const tx = await adapter.beginTransaction();
        try {
          await conditionalContract(
            tx.createDataSource('Widget'),
            'tx',
            'missing',
            { id: 'tx', role: 'owner', name: 'old' },
            { role: 'owner' },
            { name: 'new' },
          );
          await tx.commit();
        } catch (error) {
          await tx.rollback();
          throw error;
        }
      } finally {
        await adapter.disconnect();
      }
    },
  );
  it(
    'lazily imports the driver and reads CRUD operations back through IDataSource',
    {
      skip: skipReal,
    },
    async () => {
      const collection = `m78_widgets_${crypto.randomUUID().replaceAll('-', '')}`;
      const adapter = new MongoAdapter({
        url,
        database: 'setu_m78',
        collections: { Widget: { collection } },
      });

      await adapter.connect();
      try {
        const source = adapter.createDataSource('Widget');
        const created = await source.create({ name: 'Bolt', size: 10 });
        expect(typeof created.id).toBe('string');
        await expect(source.findById(String(created.id))).resolves.toEqual(created);
        await expect(source.findAll(query({ where: { id: created.id } }))).resolves.toEqual([
          created,
        ]);
        await expect(
          source.findAll(
            query({
              filter: { type: 'comparison', field: 'id', operator: 'eq', value: created.id },
            }),
          ),
        ).resolves.toEqual([created]);
        await expect(source.count({ id: created.id })).resolves.toBe(1);

        const updated = await source.update(String(created.id), { size: 20 });
        expect(updated).toEqual({ ...created, size: 20 });
        await expect(
          source.count({}, { type: 'comparison', field: 'size', operator: 'gte', value: 20 }),
        ).resolves.toBe(1);

        const selected = await source.findAll(query({ select: ['name'] }));
        expect(selected).toEqual([{ name: 'Bolt' }]);
        await expect(source.delete(String(created.id))).resolves.toBe(true);
        await expect(source.findById(String(created.id))).resolves.toBeNull();
      } finally {
        await adapter.disconnect();
      }
    },
  );

  it(
    'serves a numeric primary key through every IDataSource entry point',
    {
      skip: skipReal,
    },
    async () => {
      // The default `'auto'` mapping converted through `ObjectId.isValid`, which
      // the real driver answers `true` for on any number while its constructor
      // rejects one — so a collection keyed by application-assigned numbers threw
      // `BSONError` on create, findById, findAll, count and delete alike. Only a
      // real driver shows it: the structural double's `isValid` cannot.
      const collection = `m78_numeric_${crypto.randomUUID().replaceAll('-', '')}`;
      const adapter = new MongoAdapter({
        url,
        database: 'setu_m78',
        collections: { Widget: { collection } },
      });

      await adapter.connect();
      try {
        const source = adapter.createDataSource('Widget');
        const created = await source.create({ id: 7, name: 'numeric' });
        // The key keeps its own type, so the value `create()` returned is the
        // value `findById` accepts — the round trip a stringified key broke.
        expect(created).toEqual({ id: 7, name: 'numeric' });
        await expect(source.findById(created.id as number)).resolves.toEqual(created);
        await expect(source.findById(7)).resolves.toEqual({ id: 7, name: 'numeric' });
        await expect(source.findAll(query({ where: { id: 7 } }))).resolves.toEqual([
          { id: 7, name: 'numeric' },
        ]);
        await expect(source.count({ id: 7 })).resolves.toBe(1);
        await expect(source.update(7, { name: 'renamed' })).resolves.toEqual({
          id: 7,
          name: 'renamed',
        });
        await expect(source.delete(7)).resolves.toBe(true);
      } finally {
        await adapter.disconnect();
      }
    },
  );

  it(
    'serves the shapes a fake cannot prove: empty groups, `_id` as the key, pk in update',
    {
      skip: skipReal,
    },
    async () => {
      const collection = `m78_shapes_${crypto.randomUUID().replaceAll('-', '')}`;
      const adapter = new MongoAdapter({
        url,
        database: 'setu_m78',
        collections: { Widget: { collection } },
      });

      await adapter.connect();
      try {
        const source = adapter.createDataSource('Widget');
        await source.create({ id: 1, name: 'one' });
        await source.create({ id: 2, name: 'two' });

        // An empty group is a legal `FilterExpression`. Emitted verbatim the
        // server refuses it outright ("$and argument must be a non-empty
        // array"), so it compiles to its boolean identity instead.
        await expect(
          source.findAll(query({ filter: { type: 'and', filters: [] } })),
        ).resolves.toHaveLength(2);
        await expect(
          source.findAll(query({ filter: { type: 'or', filters: [] } })),
        ).resolves.toHaveLength(0);
        // …and composed with an equality half, which is the other emitted shape.
        await expect(
          source.findAll(query({ where: { id: 1 }, filter: { type: 'and', filters: [] } })),
        ).resolves.toHaveLength(1);
        await expect(source.count({}, { type: 'or', filters: [] })).resolves.toBe(0);

        await expect(source.update(1, { id: 99, name: 'renamed' })).rejects.toBeInstanceOf(
          PrimaryKeyChangeError,
        );
        await expect(source.update(1, { id: 1, name: 'renamed' })).resolves.toEqual({
          id: 1,
          name: 'renamed',
        });
        await expect(source.findById(1)).resolves.toEqual({ id: 1, name: 'renamed' });
      } finally {
        await adapter.disconnect();
      }
    },
  );

  it('round-trips a collection whose primary key IS `_id`', { skip: skipReal }, async () => {
    const collection = `m78_native_${crypto.randomUUID().replaceAll('-', '')}`;
    const adapter = new MongoAdapter({
      url,
      database: 'setu_m78',
      collections: { Widget: { collection, primaryKey: '_id', idType: 'raw' } },
    });

    await adapter.connect();
    try {
      const source = adapter.createDataSource('Widget');
      // Mapping the key onto the driver's own field name wrote it and then
      // deleted it — on read the row lost its key, and on write the caller's
      // key was dropped so the server generated a different one.
      const created = await source.create({ _id: 42, name: 'native' });
      expect(created).toEqual({ _id: 42, name: 'native' });
      await expect(source.findById(42)).resolves.toEqual({ _id: 42, name: 'native' });
      await expect(source.delete(42)).resolves.toBe(true);
    } finally {
      await adapter.disconnect();
    }
  });

  it(
    'commits and rolls back a real session transaction (replica set only)',
    {
      skip: skipTx,
    },
    async () => {
      // Transactions were proven by a fake whose session is inert, so neither
      // commit nor rollback was ever observed against a server. A standalone
      // `mongod` refuses `startTransaction` by design, so this case is guarded on
      // the deployment rather than only on the URL — CI's Mongo service is
      // standalone, while a `?replicaSet=` deployment runs it for real.
      const collection = `m78_tx_${crypto.randomUUID().replaceAll('-', '')}`;
      const adapter = new MongoAdapter({
        url,
        database: 'setu_m78',
        collections: { Widget: { collection } },
      });

      await adapter.connect();
      try {
        const source = adapter.createDataSource('Widget');

        const committed = await adapter.beginTransaction();
        await committed.createDataSource('Widget').create({ name: 'committed' });
        await committed.commit();
        expect((await source.findAll(query())).map((row) => row.name)).toEqual(['committed']);

        const abandoned = await adapter.beginTransaction();
        await abandoned.createDataSource('Widget').create({ name: 'rolled-back' });
        await abandoned.rollback();
        // The rolled-back write must be absent — the assertion a fake cannot make.
        expect((await source.findAll(query())).map((row) => row.name)).toEqual(['committed']);
      } finally {
        await adapter.disconnect();
      }
    },
  );

  // ---------------------------------------------------------------------------
  // M79 §6.1 — the §1A probes committed as behaviour against the real server.
  // ---------------------------------------------------------------------------

  it(
    'round-trips a flat composite key regardless of caller key-object order (P3)',
    {
      skip: skipReal,
    },
    async () => {
      const collection = `m79_flat_${suffix}`;
      const adapter = new MongoAdapter({
        url,
        database: 'setu_m79',
        collections: { Grant: { collection, primaryKey: ['tenantId', 'userId'] } },
      });

      await adapter.connect();
      try {
        const source = adapter.createDataSource('Grant');
        // A flat composite stores each named column as a top-level field — the
        // row reads back without the driver's `_id` at all.
        const created = await source.create({ tenantId: 'acme', userId: 'u1', role: 'admin' });
        expect(created).toEqual({ tenantId: 'acme', userId: 'u1', role: 'admin' });

        // Canonical key order…
        await expect(source.findById({ tenantId: 'acme', userId: 'u1' })).resolves.toEqual(created);
        // …and the REVERSED caller object: a flat composite filter is a field
        // map, so it is order-independent (P3 measured Prisma the same way —
        // the two backends agree here and disagree on compound `_id` below).
        await expect(source.findById({ userId: 'u1', tenantId: 'acme' })).resolves.toEqual(created);

        // update returns the updated row; delete reports true.
        const updated = await source.update({ userId: 'u1', tenantId: 'acme' }, { role: 'owner' });
        expect(updated).toEqual({ tenantId: 'acme', userId: 'u1', role: 'owner' });
        await expect(source.delete({ tenantId: 'acme', userId: 'u1' })).resolves.toBe(true);
        await expect(source.findById({ tenantId: 'acme', userId: 'u1' })).resolves.toBeNull();
      } finally {
        await adapter.disconnect();
      }
    },
  );

  it(
    'round-trips a compound-`_id` collection and matches a REVERSE-order key (P4/P5)',
    {
      skip: skipReal,
    },
    async () => {
      const collection = `m79_compound_${suffix}`;
      // A second, raw client drives the order-sensitivity probe directly against
      // the server; the driver import stays inside the guarded body.
      const { MongoClient } = await import('mongodb');
      const raw = new MongoClient(url);
      await raw.connect();
      const adapter = new MongoAdapter({
        url,
        database: 'setu_m79',
        collections: {
          Grant: { collection, primaryKey: ['tenantId', 'userId'], idType: 'compound' },
        },
      });

      try {
        // Inside the try: the `finally` below owns the raw client, so a throwing
        // connect() must not escape before it can close it.
        await adapter.connect();
        const source = adapter.createDataSource('Grant');
        const created = await source.create({ tenantId: 'acme', userId: 'u1', role: 'admin' });
        expect(created).toEqual({ tenantId: 'acme', userId: 'u1', role: 'admin' });

        // THE ORDER-SENSITIVITY GUARD (P4) — no fake can produce it. The raw
        // driver treats `_id` subdocument equality LITERALLY: the row is there,
        // its `_id` carries the mapping's declared order, and the same key
        // written in the reverse property order MISSES.
        const handle = raw.db('setu_m79').collection(collection);
        const stored = await handle.findOne({ role: 'admin' });
        expect(stored?._id).toEqual({ tenantId: 'acme', userId: 'u1' });
        await expect(
          handle.findOne({ _id: { userId: 'u1', tenantId: 'acme' } }),
        ).resolves.toBeNull();
        // The adapter's REVERSE-order caller key still matches (P5): the
        // adapter rebuilds the subdocument in the MAPPING's declared order,
        // never the caller's — the reason the `'compound'` arm is safe to ship.
        await expect(source.findById({ userId: 'u1', tenantId: 'acme' })).resolves.toEqual(created);

        // update returns the updated row; delete reports true — both through
        // the same imposed-order key builder.
        const updated = await source.update({ userId: 'u1', tenantId: 'acme' }, { role: 'owner' });
        expect(updated).toEqual({ tenantId: 'acme', userId: 'u1', role: 'owner' });
        await expect(source.delete({ userId: 'u1', tenantId: 'acme' })).resolves.toBe(true);
        await expect(source.findById({ tenantId: 'acme', userId: 'u1' })).resolves.toBeNull();
      } finally {
        await adapter.disconnect();
        await raw.close();
      }
    },
  );

  it(
    'matches a dotted nested-path filter against a real subdocument (P8)',
    {
      skip: skipReal,
    },
    async () => {
      const collection = `m79_nested_${suffix}`;
      const adapter = new MongoAdapter({
        url,
        database: 'setu_m79',
        collections: { Profile: { collection } },
      });

      await adapter.connect();
      try {
        const source = adapter.createDataSource('Profile');
        const run = `n-${suffix}`;
        const cities = ['Kolkata', 'Kolkata', 'Kolkata', 'Mumbai'];
        for (const [i, city] of cities.entries()) {
          await source.create({
            id: `${run}-${i + 1}`,
            run,
            profile: { address: { city } },
          });
        }

        // P8: the two-segment path joins to Mongo's native dotted key and
        // matches exactly the three Kolkata subdocuments.
        const found = await source.findAll(
          query({
            where: { run },
            filter: {
              type: 'comparison',
              field: ['profile', 'address', 'city'],
              operator: 'eq',
              value: 'Kolkata',
            },
          }),
        );
        expect(found.map((row) => row.id).sort()).toEqual([`${run}-1`, `${run}-2`, `${run}-3`]);
      } finally {
        await adapter.disconnect();
      }
    },
  );

  it('filters a Date range over real BSON dates (P9)', { skip: skipReal }, async () => {
    const collection = `m79_dates_${suffix}`;
    const adapter = new MongoAdapter({
      url,
      database: 'setu_m79',
      collections: { Event: { collection } },
    });

    await adapter.connect();
    try {
      const source = adapter.createDataSource('Event');
      const run = `d-${suffix}`;
      const times = [
        new Date('2026-03-01T00:00:00Z'),
        new Date('2026-03-02T00:00:00Z'),
        new Date('2026-03-03T00:00:00Z'),
      ];
      for (const [i, createdAt] of times.entries()) {
        await source.create({ id: `${run}-${i + 1}`, run, createdAt });
      }

      // P9: a `Date` reaches the driver natively — `gte` from day two…
      const from = await source.findAll(
        query({
          where: { run },
          filter: {
            type: 'comparison',
            field: 'createdAt',
            operator: 'gte',
            value: new Date('2026-03-02T00:00:00Z'),
          },
        }),
      );
      expect(from.map((row) => row.id).sort()).toEqual([`${run}-2`, `${run}-3`]);

      // …and strictly before day two.
      const before = await source.findAll(
        query({
          where: { run },
          filter: {
            type: 'comparison',
            field: 'createdAt',
            operator: 'lt',
            value: new Date('2026-03-02T00:00:00Z'),
          },
        }),
      );
      expect(before.map((row) => row.id)).toEqual([`${run}-1`]);
    } finally {
      await adapter.disconnect();
    }
  });

  it(
    'walks a tied fixture across three pages returning every row exactly once (P10/P11)',
    {
      skip: skipReal,
    },
    async () => {
      const collection = `m79_walk_${suffix}`;
      const adapter = new MongoAdapter({
        url,
        database: 'setu_m79',
        collections: { Walk: { collection } },
      });

      await adapter.connect();
      try {
        const source = adapter.createDataSource('Walk');
        const run = `w-${suffix}`;
        // The P11 fixture shape: six rows over only TWO distinct sort values.
        // The original P10 walk seeded distinct values, so the tiebreaker branch
        // never executed and the test would have passed against a builder that
        // omitted it entirely — the ties are deliberate. The sort key is the
        // numeric `score` (the P10 shape with a JSON-round-trip-stable value).
        const scores = [30, 30, 30, 10, 10, 10];
        const ids = scores.map((_, i) => `r${i + 1}-${suffix}`);
        for (const [i, score] of scores.entries()) {
          await source.create({ id: ids[i], run, score });
        }

        const seen: string[] = [];
        let cursor: string | null = null;
        let pages = 0;
        for (let page = 0; page < 10; page++) {
          const result = await source.findPage!(
            query({
              where: { run },
              orderBy: { score: 'desc' },
              limit: 2,
              ...(cursor === null ? {} : { cursor }),
            }),
          );
          pages += 1;
          seen.push(...result.rows.map((row) => String(row.id)));
          if (result.nextCursor === null) break;
          cursor = result.nextCursor;
        }

        // Every row exactly once: no duplicates, none skipped — 6 rows at limit
        // 2 is exactly 3 pages, and the last reports a null cursor.
        expect([...seen].sort()).toEqual([...ids].sort());
        expect(new Set(seen).size).toBe(6);
        expect(pages).toBe(3);
      } finally {
        await adapter.disconnect();
      }
    },
  );

  it(
    'walks tied BSON Date values across three pages without losing rows',
    {
      skip: skipReal,
    },
    async () => {
      const collection = `m79_date_walk_${suffix}`;
      const adapter = new MongoAdapter({
        url,
        database: 'setu_m79',
        collections: { Walk: { collection } },
      });

      await adapter.connect();
      try {
        const source = adapter.createDataSource('Walk');
        const run = `dw-${suffix}`;
        const createdAt = [
          new Date('2026-06-01T00:00:00Z'),
          new Date('2026-06-01T00:00:00Z'),
          new Date('2026-06-01T00:00:00Z'),
          new Date('2026-05-01T00:00:00Z'),
          new Date('2026-05-01T00:00:00Z'),
          new Date('2026-05-01T00:00:00Z'),
        ];
        const ids = createdAt.map((_, i) => `date-${i + 1}-${suffix}`);
        for (const [i, value] of createdAt.entries()) {
          await source.create({ id: ids[i], run, createdAt: value });
        }

        const seen: string[] = [];
        let cursor: string | null = null;
        let pages = 0;
        for (let page = 0; page < 10; page++) {
          const result = await source.findPage!(
            query({
              where: { run },
              orderBy: { createdAt: 'desc' },
              limit: 2,
              ...(cursor === null ? {} : { cursor }),
            }),
          );
          pages += 1;
          seen.push(...result.rows.map((row) => String(row.id)));
          if (result.nextCursor === null) break;
          cursor = result.nextCursor;
        }

        expect([...seen].sort()).toEqual([...ids].sort());
        expect(new Set(seen).size).toBe(6);
        expect(pages).toBe(3);
      } finally {
        await adapter.disconnect();
      }
    },
  );

  it(
    'LOSES rows on the tied fixture when the key tiebreaker is omitted (P11 negative control)',
    {
      skip: skipReal,
    },
    async () => {
      const collection = `m79_naive_${suffix}`;
      const adapter = new MongoAdapter({
        url,
        database: 'setu_m79',
        collections: { Walk: { collection } },
      });

      await adapter.connect();
      try {
        const source = adapter.createDataSource('Walk');
        const run = `x-${suffix}`;
        const scores = [30, 30, 30, 10, 10, 10];
        const ids = scores.map((_, i) => `x${i + 1}-${suffix}`);
        for (const [i, score] of scores.entries()) {
          await source.create({ id: ids[i], run, score });
        }

        // The naive walk a builder WITHOUT the key appendix would produce: one
        // `score < cursor` comparison per page, no key tiebreaker. P11's poison
        // is silence — the walk must complete without error AND lose rows,
        // asserted as a loss so a future change that makes the naive walk
        // correct by accident fails here.
        const seen: string[] = [];
        let cursorScore: number | null = null;
        for (let page = 0; page < 10; page++) {
          const found = await source.findAll(
            query({
              where: { run },
              orderBy: { score: 'desc' },
              limit: 2,
              ...(cursorScore === null
                ? {}
                : {
                    filter: {
                      type: 'comparison',
                      field: 'score',
                      operator: 'lt',
                      value: cursorScore,
                    } as FilterExpression,
                  }),
            }),
          );
          if (found.length === 0) break;
          seen.push(...found.map((row) => String(row.id)));
          cursorScore = found[found.length - 1].score as number;
        }

        // Three rows share the high score: page one takes two of them and
        // `score < 30` then hides the third forever. Page two takes two of the
        // three low rows, and `score < 10` hides the last one. Four seen, two
        // lost — one from each tie group.
        expect(seen.length).toBe(4);
        expect(new Set(seen).size).toBe(4);
        expect(ids.filter((id) => !seen.includes(id)).length).toBe(2);
      } finally {
        await adapter.disconnect();
      }
    },
  );
});

// ---------------------------------------------------------------------------
// M90f (X38-1/X35-2) — the classified statuses come from REAL driver signals.
// The closed-port case needs only the driver (its lazy import resolves on
// every machine), so it is UNGUARDED; the conflict case needs a replica set
// and is `ignore:`-guarded on the §7 gate variables like every live case.
// ---------------------------------------------------------------------------

describe('MongoAdapter — classified statuses (X38-1/X35-2)', () => {
  it('a client pointed at a CLOSED port emits the signal the classifier reads', async () => {
    const closed = new MongoAdapter({
      url: 'mongodb://127.0.0.1:1/?serverSelectionTimeoutMS=600&connectTimeoutMS=300',
      database: 'setu_x90f',
      collections: { Widget: { collection: 'x90f_closed' } },
    });
    let thrown: unknown = undefined;
    try {
      await closed.connect();
    } catch (error) {
      thrown = error;
    } finally {
      await closed.disconnect().catch(() => {
        /* never connected */
      });
    }
    // Measured: the driver answers `MongoServerSelectionError`, the name the
    // `unavailable` arm reads. A bare `Error` here would mean the driver
    // changed its shape and the signal is lost.
    expect((thrown as Error).name).toBe('MongoServerSelectionError');
    expect(classifyDriverError(thrown)).toBe('unavailable');
  });

  it(
    'a WriteConflict inside a real transaction reaches the caller as SerializationConflictError',
    {
      skip: skipTx,
    },
    async () => {
      const collection = `x90f_conflict_${crypto.randomUUID().replaceAll('-', '')}`;
      const adapter = new MongoAdapter({
        url,
        database: 'setu_x90f',
        collections: { Widget: { collection } },
      });
      await adapter.connect();
      const service = new DatabaseService(adapter, (e) => adapter.createDataSource(e), 'mongodb');
      await service.getRepository('Widget').create({ id: 'doc1', n: 0 });

      try {
        // Both transactions read before either writes, so the second write
        // conflicts: measured `MongoServerError code=112 codeName=WriteConflict,
        // errorLabels=["TransientTransactionError"]`.
        const conflict = (): Promise<unknown> =>
          service.transaction(async (uow) => {
            const repo = uow.getRepository('Widget');
            const row = await repo.findById('doc1');
            await new Promise((resolve) => setTimeout(resolve, 300));
            await repo.update('doc1', { n: ((row as { n: number }).n ?? 0) + 1 });
          });

        const first = conflict();
        await new Promise((resolve) => setTimeout(resolve, 100));
        const second = conflict();
        const results = await Promise.allSettled([first, second]);

        const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
        expect(rejected.length).toBeGreaterThanOrEqual(1);
        for (const rejection of rejected) {
          expect(rejection.reason).toBeInstanceOf(SerializationConflictError);
        }
      } finally {
        await service.close();
      }
    },
  );
});

describe('MongoAdapter against a real server — duplicate key', () => {
  it(
    'a duplicate _id reaches the caller as DuplicateKeyError (code 11000)',
    {
      skip: skipReal,
    },
    async () => {
      const collection = `dupkey_${crypto.randomUUID().replaceAll('-', '')}`;
      const adapter = new MongoAdapter({
        url,
        database: 'setu_dupkey',
        collections: { Widget: { collection } },
      });
      await adapter.connect();
      const service = new DatabaseService(adapter, (e) => adapter.createDataSource(e), 'mongodb');
      try {
        const repo = service.getRepository('Widget');
        await repo.create({ id: 'w1', n: 1 });

        const refusal = await repo.create({ id: 'w1', n: 2 }).catch((e: unknown) => e);
        expect(refusal).toBeInstanceOf(DuplicateKeyError);
        expect((refusal as DuplicateKeyError).entity).toBe('Widget');
        const cause = (refusal as Error).cause as Error & { code?: unknown };
        expect(cause.code).toBe(11000);
        expect(cause.message).toBe("Duplicate key for index '_id_' (MongoDB 11000)");
        expect(cause.stack).not.toContain('E11000');
        expect(Object.hasOwn(cause, 'keyValue')).toBe(false);
        expect(await repo.findById('w1')).toMatchObject({ n: 1 });
      } finally {
        await service.close();
      }
    },
  );
});

it(
  'M113g real MongoDB refuses changed keys and keeps the stored document unchanged',
  { skip: skipReal },
  async () => {
    const adapter = new MongoAdapter({
      url,
      database: 'setu_m113g',
      collections: {
        User: { collection: `keys_${crypto.randomUUID().replaceAll('-', '')}`, primaryKey: 'id' },
      },
    });
    await adapter.connect();
    try {
      const source = adapter.createDataSource('User');
      await source.create({ id: 'old', name: 'before' });
      await expect(source.update('old', { id: 'new', name: 'after' })).rejects.toBeInstanceOf(
        PrimaryKeyChangeError,
      );
      await expect(
        source.updateWhere!('old', { name: 'before' }, { id: 'new' }),
      ).rejects.toBeInstanceOf(PrimaryKeyChangeError);
      expect(await source.findById('old')).toMatchObject({ id: 'old', name: 'before' });
      expect(await source.findById('new')).toBeNull();
    } finally {
      await adapter.disconnect();
    }
  },
);

it('M119e stores and returns unknown payload fields on MongoDB', { skip: skipReal }, async () => {
  const adapter = new MongoAdapter({
    url,
    database: 'm119e',
    collections: {
      User: { collection: `m119e_${crypto.randomUUID().replaceAll('-', '')}`, primaryKey: 'id' },
    },
  });
  await adapter.connect();
  try {
    const source = adapter.createDataSource('User');
    await source.create({ id: '1', extra: 'created' });
    expect(await source.findById('1')).toMatchObject({ extra: 'created' });
    await source.update('1', { extra: 'updated' });
    expect(await source.findById('1')).toMatchObject({ extra: 'updated' });
    await source.updateWhere!('1', { extra: 'updated' }, { extra: 'conditional' });
    expect(await source.findById('1')).toMatchObject({ extra: 'conditional' });
    await source.delete('1');
    expect(await source.findById('1')).toBeNull();
  } finally {
    await adapter.disconnect();
  }
});

it(
  'a collection that ignores case: a tenant whose id differs in case only writes nothing',
  { skip: skipReal },
  async () => {
    const client = new MongoClient(url);
    await client.connect();
    const db = client.db('setu_tenant_exact');
    const suffixed = (name: string): string => `${name}_${crypto.randomUUID().replaceAll('-', '')}`;
    const flat = suffixed('flat');
    const compound = suffixed('compound');
    try {
      for (const name of [flat, compound]) {
        await db.createCollection(name, { collation: { locale: 'en', strength: 2 } });
      }
      const adapter = new MongoAdapter({
        url,
        database: 'setu_tenant_exact',
        collections: {
          Flat: { collection: flat, primaryKey: 'id' },
          Compound: {
            collection: compound,
            primaryKey: ['tenant_id', 'id'],
            idType: 'compound',
          },
        },
      });
      await adapter.connect();
      const service = new DatabaseService(
        adapter,
        (entity) => adapter.createDataSource(entity),
        'mongodb',
      );
      try {
        const store = new DatabaseTenantDataStore(service);
        for (const owner of ['Acme', 'A.c*me(1)\\z', 'a\0B']) {
          const other = owner.toLowerCase();
          for (const [entity, id] of [
            ['Flat', '1'],
            ['Compound', { tenant_id: owner, id: '1' }],
          ] as const) {
            const repo = service.getRepository<Record<string, unknown>, typeof id>(entity);
            await repo.create({ id: '1', tenant_id: owner, name: 'old', version: 1 });
            // The collection itself calls the two ids equal.
            if (entity === 'Flat') {
              expect(await repo.count({ where: { tenant_id: other } })).toBe(1);
            }
            expect(await store.update(other, entity, id, { name: 'stolen' })).toBeNull();
            expect(await store.delete(other, entity, id)).toBe(false);
            expect(
              await store.updateWhere(other, entity, id, { version: 1 }, { name: 'stolen' }),
            ).toBeNull();
            expect(await store.deleteWhere(other, entity, id, { version: 1 })).toBe(false);
            expect(await repo.findById(id)).toMatchObject({ name: 'old' });
            expect(await store.update(owner, entity, id, { name: 'new' })).toMatchObject({
              name: 'new',
            });
            expect(await store.deleteWhere(owner, entity, id, { version: 1 })).toBe(true);
          }
        }
      } finally {
        await adapter.disconnect();
      }
    } finally {
      for (const name of [flat, compound]) await db.collection(name).drop();
      await client.close();
    }
  },
);

it(
  'a write concern the replica set cannot meet answers 504 unconfirmed, and the write is stored',
  { skip: skipTx },
  async () => {
    const adapter = new MongoAdapter({
      // The most members a replica set can have: no test server has them all.
      url: `${url}&w=50&wtimeoutMS=200`,
      database: 'setu_unconfirmed',
      collections: {
        Row: { collection: `rows_${crypto.randomUUID().replaceAll('-', '')}`, primaryKey: 'id' },
      },
    });
    await adapter.connect();
    const service = new DatabaseService(
      adapter,
      (entity) => adapter.createDataSource(entity),
      'mongodb',
    );
    try {
      const repo = service.getRepository<Record<string, unknown>>('Row');
      const unconfirmed = { name: 'DatabaseTimeoutError', reason: 'unconfirmed' };
      await expect(repo.create({ id: 'direct' })).rejects.toMatchObject(unconfirmed);
      expect(await repo.findById('direct')).toMatchObject({ id: 'direct' });
      await expect(
        service.transaction((uow) => uow.getRepository('Row').create({ id: 'commit' } as never)),
      ).rejects.toMatchObject(unconfirmed);
      expect(await repo.findById('commit')).toMatchObject({ id: 'commit' });
    } finally {
      await service.close();
    }
  },
);
