/**
 * Live-backend exercise for the Prisma adapter against PostgreSQL 16 — the
 * §6.1 behavioural commit of the §1A probes (P1, P2, P6, P7, P9, P10, P11).
 *
 * Guarded on `POSTGRES_URL`. The guard is the BDD `ignore` option, never an
 * early return inside the test body: with the variable unset the suite is
 * reported as IGNORED, and the ignored count in the summary is the only tell
 * that nothing ran (the M70c trap). §1B carries the container command.
 *
 * Prisma 7 fixture layout (recorded per §6.1, all under `test/fixtures/`):
 * - Schema:           `test/fixtures/prisma/schema.prisma` — carries BOTH
 *                     compound-key models, because the two behave
 *                     differently (P2: the named `@@id` rejects the derived
 *                     name its unnamed sibling would derive).
 * - CLI config:       `test/fixtures/prisma.config.ts` — schema,
 *                     migrations.path and datasource.url (a `url` in the
 *                     schema file fails validation with P1012).
 * - Generated client: `test/fixtures/prisma-client-generated/` — GIT-IGNORED;
 *                     the M70j precedent commits no generated client.
 * - Setup, run from `test/fixtures`:
 *   `DATABASE_URL=<POSTGRES_URL> npx prisma@7.10.0 db push && npx prisma@7.10.0 generate`
 *
 * The generated client is imported through a RUNTIME path (a variable dynamic
 * import) so `deno check` passes on a fresh clone where it has not been
 * generated yet; `PrismaPg` arrives through the same driver-adapter seam the
 * plan records — `new PrismaClient({ adapter: new PrismaPg({ connectionString }) })`.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { conditionalContract } from '../fixtures/conditional-contract.ts';
import { postgresConditionCells } from '../fixtures/postgres-condition-cells.ts';
import { prismaDecimalCells } from '../fixtures/prisma-decimal-cells.ts';
import type { FilterExpression, NormalizedQuery } from '@setu-ts/common';
import { PrismaAdapter } from '../../src/adapters/prisma/prisma-adapter.ts';
import { PrismaRepository } from '../../src/adapters/prisma/prisma-repository.ts';
import { UnsupportedQueryFeatureError } from '../../src/errors.ts';
import { classifyDriverError } from '../../src/errors/classify.ts';
import { DatabaseService } from '../../src/services/database-service.ts';
import { DuplicateKeyError, PrimaryKeyChangeError } from '@setu-ts/common';
import type { PrismaAdapterOptions } from '../../src/interfaces/index.ts';

const postgresUrl = process.env['POSTGRES_URL'];
/**
 * Whether the live cases run. Declared with the BDD `ignore` option rather
 * than an early `return`, so an unset `POSTGRES_URL` is reported as
 * **ignored** instead of as a passing test that exercised nothing (§6.1).
 */
const skipReal = postgresUrl === undefined;
/** The URL, narrowed for the guarded bodies; unused when `skipReal`. */
const url = postgresUrl ?? '';

/** The generated client's output path (relative to THIS file). */
const GENERATED_CLIENT_URL = new URL(
  '../fixtures/prisma-client-generated/client.ts',
  import.meta.url,
);

it(
  'Prisma PostgreSQL serves FK, NOT NULL, length and lock timeout with rollback',
  { skip: skipReal },
  async () => {
    const { Pool } = await import('pg');
    const { PrismaPg } = await import('@prisma/adapter-pg');
    const generated = (await import(GENERATED_CLIENT_URL.href)) as GeneratedClientModule;
    const pool = new Pool({ connectionString: url });
    const schema = `condition_${crypto.randomUUID().replaceAll('-', '')}`;
    const client = new generated.PrismaClient({
      adapter: new PrismaPg(
        { connectionString: url, options: '-c lock_timeout=100ms' },
        { schema },
      ),
    });
    const adapter = new PrismaAdapter({ prismaClient: client, provider: 'postgresql' });
    const db = new DatabaseService(adapter, (entity) => adapter.createDataSource(entity), 'prisma');
    try {
      await pool.query(`CREATE SCHEMA "${schema}"`);
      await pool.query(`CREATE TABLE "${schema}".parent (id text PRIMARY KEY)`);
      await pool.query(
        `CREATE TABLE "${schema}".condition_rows (id text PRIMARY KEY, parent_id text REFERENCES "${schema}".parent(id), label varchar(8) NOT NULL)`,
      );
      await adapter.connect();
      await postgresConditionCells(
        db,
        pool,
        `"${schema}".condition_rows`,
        'ConditionRecord',
        { id: 'lock', label: 'before' },
        { id: 'long', label: '1234567890123456' },
      );
    } finally {
      await db.close();
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await pool.end();
    }
  },
);

it(
  'Prisma PostgreSQL stores the members of a list as they are given',
  { skip: skipReal },
  async () => {
    const { Pool } = await import('pg');
    const { PrismaPg } = await import('@prisma/adapter-pg');
    const generated = (await import(GENERATED_CLIENT_URL.href)) as GeneratedClientModule;
    const pool = new Pool({ connectionString: url });
    const schema = `lists_${crypto.randomUUID().replaceAll('-', '')}`;
    const client = new generated.PrismaClient({
      adapter: new PrismaPg({ connectionString: url }, { schema }),
    });
    const adapter = new PrismaAdapter({ prismaClient: client, provider: 'postgresql' });
    try {
      await pool.query(`CREATE SCHEMA "${schema}"`);
      await pool.query(
        `CREATE TABLE "${schema}".scalar_list_rows (id integer PRIMARY KEY, bytes bytea[], times time(3)[], stamps timestamptz(3)[], decimals numeric[], wholes bigint[], amount numeric)`,
      );
      await adapter.connect();
      const rows = adapter.createDataSource('ScalarListRow');
      const time = '2024-01-02T22:04:05.123Z';
      const texts = {
        bytes: ['AQI=', 'Aw=='],
        times: [time],
        stamps: [time],
        decimals: ['1.50', 2],
        wholes: ['9007199254740993', 1],
      };
      const values = { ...texts, bytes: [new Uint8Array([1, 2]), new Uint8Array([3])] };
      const stored = {
        bytes: ['0102', '03'],
        times: '{22:04:05.123}',
        stamps: true,
        decimals: '{1.50,2}',
        wholes: '{9007199254740993,1}',
      };
      await rows.create({ id: 1, ...texts });
      await rows.create({ id: 2, ...values });
      await rows.create({ id: 3 });
      await rows.update(3, values);
      await rows.create({ id: 4 });
      await rows.update(4, {
        bytes: { push: texts.bytes },
        times: { set: texts.times },
        stamps: { push: time },
        decimals: { push: texts.decimals },
        wholes: { set: texts.wholes },
      });
      const { rows: read } = await pool.query(
        `SELECT ARRAY(SELECT encode(b, 'hex') FROM unnest(bytes) AS b) AS bytes, times::text, stamps = ARRAY[$1::timestamptz] AS stamps, decimals::text, wholes::text FROM "${schema}".scalar_list_rows ORDER BY id`,
        [time],
      );
      expect(read).toEqual([stored, stored, stored, stored]);
      for (const number of [NaN, Infinity, -Infinity]) {
        for (const data of [{ amount: number }, { decimals: [number] }]) {
          await expect(rows.create({ id: 5, ...data })).rejects.toMatchObject({
            name: 'PrismaClientValidationError',
          });
        }
      }
    } finally {
      await adapter.disconnect();
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await pool.end();
    }
  },
);

/** The structural surface of a generated model delegate this suite drives. */
interface ModelDelegate {
  findUnique(args: { where: Record<string, unknown> }): Promise<Record<string, unknown> | null>;
  create(args: { data: Record<string, unknown> }): Promise<Record<string, unknown>>;
}

/** The structural surface of the generated client this suite drives. */
interface GeneratedPrismaClient {
  $on(event: 'query', listener: (event: { query: string }) => void): void;
  tenantMember: ModelDelegate;
  enrollment: ModelDelegate;
  auditEvent: ModelDelegate;
  portableValue: ModelDelegate;
  $connect(): Promise<void>;
  $disconnect(): Promise<void>;
}

/** The generated module's export this suite constructs. */
interface GeneratedClientModule {
  PrismaClient: new (options: {
    adapter: unknown;
    log?: { emit: 'event'; level: 'query' }[];
  }) => GeneratedPrismaClient;
}

/** A per-run discriminator keeping rows of one run out of another's asserts. */
const suffix = crypto.randomUUID().replaceAll('-', '');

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
 * Construct and connect the REAL Prisma 7 client over the pg driver adapter.
 * Called inside each guarded body so a fresh clone (no generated client, no
 * container) never loads either import.
 */
async function connectPrisma(queries?: string[]): Promise<GeneratedPrismaClient> {
  const [{ PrismaPg }, generated] = await Promise.all([
    import('@prisma/adapter-pg'),
    import(GENERATED_CLIENT_URL.href) as Promise<GeneratedClientModule>,
  ]);
  const client = new generated.PrismaClient({
    adapter: new PrismaPg({ connectionString: url }),
    ...(queries === undefined
      ? {}
      : { log: [{ emit: 'event' as const, level: 'query' as const }] }),
  });
  if (queries !== undefined) client.$on('query', (event) => queries.push(event.query));
  await client.$connect();
  return client;
}

describe('PrismaAdapter against live PostgreSQL (guarded)', () => {
  it(
    'M113g refuses a changed key through update and leaves the row unmoved',
    { skip: skipReal },
    async () => {
      const client = await connectPrisma();
      const adapter = new PrismaAdapter({ prismaClient: client });
      await adapter.connect();
      try {
        const source = adapter.createDataSource('AuditEvent');
        const id = `m113g-old-${suffix}`;
        const movedId = `m113g-new-${suffix}`;
        const row = {
          id,
          run: suffix,
          userId: 'before',
          createdAt: new Date(0),
          profile: {},
        };
        await source.create(row);
        const outcome: unknown = await source
          .update(id, { id: movedId, userId: 'after' })
          .catch((error: unknown) => error);
        // Read through the real delegate as well as a fresh adapter data source:
        // even a failed refusal assertion must leave evidence of the backend state.
        const oldRow = await client.auditEvent.findUnique({ where: { id } });
        const newRow = await client.auditEvent.findUnique({ where: { id: movedId } });
        expect({ outcome, oldRow, newRow }).toMatchObject({
          outcome: expect.any(PrimaryKeyChangeError),
          oldRow: row,
          newRow: null,
        });
        const fresh = adapter.createDataSource('AuditEvent');
        expect(await fresh.findById(id)).toEqual(row);
        expect(await fresh.findById(movedId)).toBeNull();
      } finally {
        await adapter.disconnect();
        await client.$disconnect();
      }
    },
  );
  it(
    'M105 emits one conjoined UPDATE or DELETE and carries conditionals into interactive transactions',
    { skip: skipReal },
    async () => {
      const queries: string[] = [];
      const client = await connectPrisma(queries);
      const adapter = new PrismaAdapter({ prismaClient: client });
      await adapter.connect();
      try {
        const source = adapter.createDataSource('AuditEvent');
        const id = `m105-${suffix}`;
        await source.create({
          id,
          run: suffix,
          userId: 'owner',
          createdAt: new Date(0),
          profile: {},
        });
        queries.length = 0;
        expect(
          await source.updateWhere!(id, { userId: 'owner' }, { profile: { changed: true } }),
        ).toMatchObject({ profile: { changed: true } });
        expect(queries).toHaveLength(1);
        expect(queries[0]).toMatch(/^UPDATE .* WHERE .*"id".* AND .*"userId".* RETURNING /);
        queries.length = 0;
        expect(
          await source.updateWhere!(id, { userId: 'other' }, { profile: { bad: true } }),
        ).toBeNull();
        expect(queries).toHaveLength(1);
        expect(await source.findById(id)).toMatchObject({ profile: { changed: true } });
        await expect(
          source.updateWhere!(id, { unknownColumn: 1 }, { profile: { bad: true } }),
        ).rejects.toThrow();
        await expect(source.deleteWhere!(id, { unknownColumn: 1 })).rejects.toThrow();
        queries.length = 0;
        expect(await source.deleteWhere!(id, { userId: 'other' })).toBe(false);
        expect(queries).toHaveLength(1);
        expect(await source.findById(id)).not.toBeNull();
        queries.length = 0;
        expect(await source.deleteWhere!(id, { userId: 'owner' })).toBe(true);
        expect(queries).toHaveLength(1);
        expect(queries[0]).toMatch(/^DELETE .* WHERE .*"id".* AND .*"userId".* RETURNING /);
        expect(await source.findById(id)).toBeNull();
        await conditionalContract(
          source,
          `${id}-second`,
          `${id}-missing`,
          { id: `${id}-second`, run: suffix, userId: 'owner', createdAt: new Date(0), profile: {} },
          { userId: 'owner' },
          { profile: { changed: true } },
        );
        const tx = await adapter.beginTransaction();
        try {
          await conditionalContract(
            tx.createDataSource('AuditEvent'),
            `${id}-tx`,
            `${id}-missing`,
            { id: `${id}-tx`, run: suffix, userId: 'owner', createdAt: new Date(0), profile: {} },
            { userId: 'owner' },
            { profile: { changed: true } },
          );
          await tx.commit();
        } catch (error) {
          await tx.rollback();
          throw error;
        }
      } finally {
        await adapter.disconnect();
        await client.$disconnect();
      }
    },
  );
  it(
    'round-trips a composite key through the repository surface on the unnamed-@@id model (P1/P6)',
    {
      skip: skipReal,
    },
    async () => {
      const client = await connectPrisma();
      // P1: the derived compound-key field for an unnamed @@id is the column
      // names joined by `_` — `tenantId_userId`. Naming that derived field in
      // the options IS the P1 assertion; any other name misses the model.
      const options: PrismaAdapterOptions = {
        prismaClient: client,
        entities: {
          TenantMember: {
            compositeKeyName: 'tenantId_userId',
            keyColumns: ['tenantId', 'userId'],
          },
        },
      };
      const adapter = new PrismaAdapter(options);
      await adapter.connect();
      try {
        type TenantMemberId = { tenantId: string; userId: string };
        const repo = new PrismaRepository<
          { tenantId: string; userId: string; role: string },
          TenantMemberId
        >(adapter.createDataSource('TenantMember'));

        const key: TenantMemberId = { tenantId: `t-${suffix}`, userId: 'u1' };
        await repo.create({ tenantId: key.tenantId, userId: key.userId, role: 'admin' });

        const found = await repo.findById(key);
        expect(found?.role).toBe('admin');
        expect(found?.tenantId).toBe(key.tenantId);

        // P6: update returns the UPDATED ROW — not a count and not the old row.
        const updated = await repo.update(key, { role: 'owner' });
        expect(updated.role).toBe('owner');
        expect(updated.tenantId).toBe(key.tenantId);
        expect(updated.userId).toBe(key.userId);
        const reread = await repo.findById(key);
        expect(reread?.role).toBe('owner');

        // …and delete reports true (P6's delete half).
        expect(await repo.delete(key)).toBe(true);
        expect(await repo.findById(key)).toBeNull();
      } finally {
        await adapter.disconnect();
        await client.$disconnect();
      }
    },
  );

  it(
    'refuses the named-@@id model without compositeKeyName and succeeds with it (P2)',
    {
      skip: skipReal,
    },
    async () => {
      const client = await connectPrisma();

      // The schema fact behind the refusal, probed on the raw delegate: the
      // derived `courseId_personId` field does not exist on the named-@@id
      // model, so addressing it that way is rejected by Prisma itself.
      await expect(
        client.enrollment.findUnique({
          where: { courseId_personId: { courseId: `c-${suffix}`, personId: 'p1' } },
        }),
      ).rejects.toThrow();

      // Without the override the adapter refuses BY NAME — the composite key
      // has no addressable field on this model.
      const bare = new PrismaAdapter({ prismaClient: client });
      await bare.connect();
      const bareSource = bare.createDataSource('Enrollment');
      await expect(
        bareSource.findById({ courseId: `c-${suffix}`, personId: 'p1' }),
      ).rejects.toThrow(UnsupportedQueryFeatureError);
      await bare.disconnect();

      // With the override the named key addresses the model — P2's fix.
      const configuredOptions: PrismaAdapterOptions = {
        prismaClient: client,
        entities: {
          Enrollment: { compositeKeyName: 'enrollmentKey', keyColumns: ['courseId', 'personId'] },
        },
      };
      const configured = new PrismaAdapter(configuredOptions);
      await configured.connect();
      try {
        type EnrollmentId = { courseId: string; personId: string };
        const repo = new PrismaRepository<
          { courseId: string; personId: string; grade: string },
          EnrollmentId
        >(configured.createDataSource('Enrollment'));
        const key: EnrollmentId = { courseId: `c-${suffix}`, personId: 'p1' };
        await repo.create({ courseId: key.courseId, personId: key.personId, grade: 'A' });
        expect((await repo.findById(key))?.grade).toBe('A');
        expect(await repo.delete(key)).toBe(true);
        expect(await repo.findById(key)).toBeNull();
      } finally {
        await configured.disconnect();
        await client.$disconnect();
      }
    },
  );

  it('matches a nested-path filter against real JSONB rows (P7)', { skip: skipReal }, async () => {
    const client = await connectPrisma();
    const adapter = new PrismaAdapter({ prismaClient: client });
    await adapter.connect();
    try {
      const source = adapter.createDataSource('AuditEvent');
      const run = `jsonb-${suffix}`;
      const cities = ['Kolkata', 'Kolkata', 'Kolkata', 'Mumbai'];
      for (const [i, city] of cities.entries()) {
        await source.create({
          id: `${run}-${i + 1}`,
          run,
          userId: `u${i + 1}`,
          createdAt: new Date('2026-01-15T10:00:00Z'),
          profile: { address: { city } },
        });
      }

      // P7: the two-segment path under the `profile` JSONB column matches the
      // three Kolkata rows and nothing else.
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
      await client.$disconnect();
    }
  });

  it(
    'stores JSON data with a marker key and 1,000 nested containers, and reads both back',
    { skip: skipReal },
    async () => {
      const client = await connectPrisma();
      const adapter = new PrismaAdapter({ prismaClient: client });
      await adapter.connect();
      try {
        const source = adapter.createDataSource('AuditEvent');
        const run = `depth-${suffix}`;
        const marked = { $type: 'Json', value: 'x' };
        let value: Record<string, unknown> = {};
        for (let level = 1; level < 1_000; level += 1) value = { a: value };
        const idMarked = `depth-marked-${suffix}`;
        const idDeep = `depth-deep-${suffix}`;
        await source.create({
          id: idMarked,
          run,
          userId: 'u1',
          createdAt: new Date(0),
          profile: marked,
        });
        await source.create({
          id: idDeep,
          run,
          userId: 'u2',
          createdAt: new Date(0),
          profile: value,
        });
        expect(await source.findById(idMarked)).toMatchObject({ profile: marked });
        expect(await source.findById(idDeep)).toMatchObject({ profile: value });
        // Read back through the delegate too, so the adapter's own mapping is
        // not the only reader.
        expect(await client.auditEvent.findUnique({ where: { id: idMarked } })).toMatchObject({
          profile: marked,
        });
        expect(await client.auditEvent.findUnique({ where: { id: idDeep } })).toMatchObject({
          profile: value,
        });
      } finally {
        await adapter.disconnect();
        await client.$disconnect();
      }
    },
  );

  it('filters a Date range over real timestamptz rows (P9)', { skip: skipReal }, async () => {
    const client = await connectPrisma();
    const adapter = new PrismaAdapter({ prismaClient: client });
    await adapter.connect();
    try {
      const source = adapter.createDataSource('AuditEvent');
      const run = `dates-${suffix}`;
      const times = [
        new Date('2026-03-01T00:00:00Z'),
        new Date('2026-03-02T00:00:00Z'),
        new Date('2026-03-03T00:00:00Z'),
      ];
      for (const [i, createdAt] of times.entries()) {
        await source.create({
          id: `${run}-${i + 1}`,
          run,
          userId: `u${i + 1}`,
          createdAt,
          profile: {},
        });
      }

      // P9: the ordered arm carries a Date natively — `gte` from day two.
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
      await client.$disconnect();
    }
  });

  it(
    'walks a tied fixture across three pages returning every row exactly once (P10/P11)',
    {
      skip: skipReal,
    },
    async () => {
      const client = await connectPrisma();
      const adapter = new PrismaAdapter({ prismaClient: client });
      await adapter.connect();
      try {
        const source = adapter.createDataSource('AuditEvent');
        const run = `walk-${suffix}`;
        // The P11 fixture shape: six rows over only TWO distinct createdAt
        // values. The original P10 walk seeded distinct values, so the
        // tiebreaker branch never executed and the test would have passed
        // against a builder that omitted it entirely — ties are deliberate.
        const createdAt = [
          new Date('2026-06-01T00:00:00Z'),
          new Date('2026-06-01T00:00:00Z'),
          new Date('2026-06-01T00:00:00Z'),
          new Date('2026-05-01T00:00:00Z'),
          new Date('2026-05-01T00:00:00Z'),
          new Date('2026-05-01T00:00:00Z'),
        ];
        const ids = createdAt.map((_, i) => `w${i + 1}-${suffix}`);
        for (const [i, when] of createdAt.entries()) {
          await source.create({
            id: ids[i],
            run,
            userId: `u${i + 1}`,
            createdAt: when,
            profile: {},
          });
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

        // Every row exactly once: no duplicates, none skipped — 6 rows at limit
        // 2 is exactly 3 pages, and the last reports a null cursor.
        expect([...seen].sort()).toEqual([...ids].sort());
        expect(new Set(seen).size).toBe(6);
        expect(pages).toBe(3);
      } finally {
        await adapter.disconnect();
        await client.$disconnect();
      }
    },
  );

  it(
    'LOSES rows on the tied fixture when the key tiebreaker is omitted (P11 negative control)',
    {
      skip: skipReal,
    },
    async () => {
      const client = await connectPrisma();
      const adapter = new PrismaAdapter({ prismaClient: client });
      await adapter.connect();
      try {
        const source = adapter.createDataSource('AuditEvent');
        const run = `naive-${suffix}`;
        const createdAt = [
          new Date('2026-06-01T00:00:00Z'),
          new Date('2026-06-01T00:00:00Z'),
          new Date('2026-06-01T00:00:00Z'),
          new Date('2026-05-01T00:00:00Z'),
          new Date('2026-05-01T00:00:00Z'),
          new Date('2026-05-01T00:00:00Z'),
        ];
        const ids = createdAt.map((_, i) => `n${i + 1}-${suffix}`);
        for (const [i, when] of createdAt.entries()) {
          await source.create({
            id: ids[i],
            run,
            userId: `u${i + 1}`,
            createdAt: when,
            profile: {},
          });
        }

        // The naive walk a builder WITHOUT the key appendix would produce: one
        // `createdAt < cursor` comparison per page, no key tiebreaker. P11's
        // poison is silence — the walk must complete without error AND lose
        // rows, asserted as a loss so a future change that makes the naive walk
        // correct by accident fails here.
        const seen: string[] = [];
        let cursorDate: Date | null = null;
        for (let page = 0; page < 10; page++) {
          const found = await source.findAll(
            query({
              where: { run },
              orderBy: { createdAt: 'desc' },
              limit: 2,
              ...(cursorDate === null
                ? {}
                : {
                    filter: {
                      type: 'comparison',
                      field: 'createdAt',
                      operator: 'lt',
                      value: cursorDate,
                    } as FilterExpression,
                  }),
            }),
          );
          if (found.length === 0) break;
          seen.push(...found.map((row) => String(row.id)));
          cursorDate = found[found.length - 1].createdAt as Date;
        }

        // Three late rows share one timestamp: page one takes two of them and
        // `createdAt < late` then hides the third forever. Page two takes two of
        // the three early rows, and `createdAt < early` hides the last one. Four
        // seen, two lost — one from each tie group.
        expect(seen.length).toBe(4);
        expect(new Set(seen).size).toBe(4);
        expect(ids.filter((id) => !seen.includes(id)).length).toBe(2);
      } finally {
        await adapter.disconnect();
        await client.$disconnect();
      }
    },
  );
});

// ---------------------------------------------------------------------------
// M90f (X38-1) — the conflict signal is REAL here, not synthetic: two
// concurrent SERIALIZABLE interactive transactions race on one row and the
// loser's rejection is what the classifier reads. Measured on Prisma 7: the
// backend's SQLSTATE `40001` reaches the application as Prisma's own code
// `P2034`, which is why the classifier reads that code.
// ---------------------------------------------------------------------------

/** The `$transaction` arm with the isolation level the race needs. */
interface TransactionalPrismaClient {
  $transaction<T>(
    work: (tx: {
      tenantMember: {
        findUnique(args: {
          where: { tenantId_userId: { tenantId: string; userId: string } };
        }): Promise<Record<string, unknown> | null>;
        update(args: {
          where: { tenantId_userId: { tenantId: string; userId: string } };
          data: { role: string };
        }): Promise<Record<string, unknown>>;
      };
    }) => Promise<T>,
    options: { isolationLevel: 'Serializable' },
  ): Promise<T>;
}

describe('PrismaAdapter against live PostgreSQL — classified conflict (X38-1)', () => {
  it('a real SERIALIZABLE write conflict classifies as conflict', { skip: skipReal }, async () => {
    const client = await connectPrisma();
    const transactional = client as unknown as GeneratedPrismaClient & TransactionalPrismaClient;
    const key = { tenantId: `t-${suffix}`, userId: 'x38' };

    try {
      // Seeded through the plain delegate the existing cases use.
      await client.tenantMember.create({
        data: { tenantId: key.tenantId, userId: key.userId, role: 'baseline' },
      });

      // Both transactions read the row before either writes, so under
      // SERIALIZABLE the second write must refuse — the canonical
      // "this did not happen, run it again".
      const race = (): Promise<unknown> =>
        transactional.$transaction(
          async (tx) => {
            // Prisma 7 hands the transaction the CLIENT — delegates hang off it.
            const row = await tx.tenantMember.findUnique({ where: { tenantId_userId: key } });
            await new Promise((resolve) => setTimeout(resolve, 400));
            await tx.tenantMember.update({
              where: { tenantId_userId: key },
              data: { role: `after-${String(row?.role)}` },
            });
          },
          { isolationLevel: 'Serializable' },
        );

      const first = race();
      await new Promise((resolve) => setTimeout(resolve, 120));
      const second = race();
      const results = await Promise.allSettled([first, second]);

      const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      expect(rejected.length).toBe(1);
      const reason = rejected[0].reason as { code?: unknown };
      expect(reason.code).toBe('P2034');
      expect(classifyDriverError(reason)).toBe('conflict');
    } finally {
      await client.$disconnect();
    }
  });
});

describe('PrismaAdapter against live PostgreSQL — duplicate key', () => {
  it(
    'a duplicate primary key reaches the caller as DuplicateKeyError (P2002)',
    {
      skip: skipReal,
    },
    async () => {
      const client = await connectPrisma();
      const adapter = new PrismaAdapter({ prismaClient: client });
      await adapter.connect();
      const service = new DatabaseService(adapter, (e) => adapter.createDataSource(e), 'prisma');
      try {
        const repo = service.getRepository('AuditEvent');
        const row = {
          id: `dup-${suffix}`,
          run: `dup-${suffix}`,
          userId: 'u1',
          createdAt: new Date('2026-01-15T10:00:00Z'),
          profile: {},
        };
        await repo.create(row);

        const refusal = await repo.create(row).catch((e: unknown) => e);
        expect(refusal).toBeInstanceOf(DuplicateKeyError);
        expect((refusal as DuplicateKeyError).entity).toBe('AuditEvent');
        // Prisma maps SQLSTATE 23505 onto its own P2002 before the app sees it.
        expect(((refusal as Error).cause as { code?: unknown }).code).toBe('P2002');
      } finally {
        await adapter.disconnect();
        await client.$disconnect();
      }
    },
  );
});

it(
  'bounds the digits of a Decimal field and keeps the values within it',
  { skip: skipReal },
  async () => {
    const { Pool } = await import('pg');
    const pool = new Pool({ connectionString: url });
    try {
      await pool.query(
        'CREATE TABLE IF NOT EXISTS "PortableValue" (id uuid PRIMARY KEY, age integer NOT NULL)',
      );
      await pool.query('ALTER TABLE "PortableValue" ADD COLUMN IF NOT EXISTS amount numeric');
    } finally {
      await pool.end();
    }
    const client = await connectPrisma();
    const adapter = new PrismaAdapter({ prismaClient: client });
    await adapter.connect();
    const service = new DatabaseService(adapter, (e) => adapter.createDataSource(e), 'prisma');
    const repo = service.getRepository<{ id: string; age: number; amount: unknown }>(
      'PortableValue',
    );
    const id = crypto.randomUUID();
    try {
      await repo.create({ id, age: 1, amount: '1.5' });
      const refused = { name: 'InvalidFieldValueError' };
      for (const amount of ['1e1000', '1'.repeat(1_001), '1e-1001']) {
        await expect(repo.count({ where: { amount } })).rejects.toMatchObject(refused);
        await expect(repo.update(id, { amount })).rejects.toMatchObject(refused);
        await expect(repo.update(id, { amount: { increment: amount } })).rejects.toMatchObject(
          refused,
        );
      }
      expect(await repo.count({ where: { id, amount: '1.50' } })).toBe(1);
      await prismaDecimalCells(service, 'PortableValue', { id: crypto.randomUUID(), age: 2 });
      const exact = `1.${'3'.repeat(20)}`;
      await repo.update(id, { amount: exact });
      expect(await repo.count({ where: { id, amount: exact } })).toBe(1);
    } finally {
      await repo.delete(id);
      await adapter.disconnect();
      await client.$disconnect();
    }
  },
);

it(
  'M119e maps all three measured Prisma input refusals and serves fixed 400 details',
  { skip: skipReal },
  async () => {
    const { createApplication } = await import('@setu-ts/kernel');
    const { RuntimePlugin } = await import('@setu-ts/runtime');
    const { errorHandler } = await import('@setu-ts/exceptions');
    const { InvalidFieldValueError, UnknownPayloadFieldError } = await import('@setu-ts/common');
    const { Pool } = await import('pg');
    const pool = new Pool({ connectionString: url });
    try {
      await pool.query(
        'CREATE TABLE IF NOT EXISTS "PortableValue" (id uuid PRIMARY KEY, age integer NOT NULL)',
      );
      await pool.query('ALTER TABLE "PortableValue" ADD COLUMN IF NOT EXISTS amount numeric');
    } finally {
      await pool.end();
    }
    const client = await connectPrisma();
    const adapter = new PrismaAdapter({ prismaClient: client });
    await adapter.connect();
    const service = new DatabaseService(
      adapter,
      (entity) => adapter.createDataSource(entity),
      'prisma',
    );
    const repo = service.getRepository('PortableValue');
    const app = createApplication({ plugins: [RuntimePlugin()] });
    app.middleware.add(errorHandler({ format: 'rfc9457' }), { priority: 0 });
    const cases = [
      {
        path: '/bad-key',
        work: () => repo.findById('abc'),
        errorClass: InvalidFieldValueError,
        causeMessage: 'Prisma refused the input (PrismaClientKnownRequestError P2007).',
        detail: 'A supplied value does not fit the type of its field.',
      },
      {
        path: '/bad-value',
        work: () => repo.create({ id: crypto.randomUUID(), age: 'canary-value' }),
        errorClass: InvalidFieldValueError,
        causeMessage: 'Prisma refused the input (PrismaClientValidationError).',
        detail: 'A supplied value does not fit the type of its field.',
      },
      {
        path: '/unknown-field',
        work: () => repo.create({ id: crypto.randomUUID(), age: 1, surprise: 'canary-value' }),
        errorClass: UnknownPayloadFieldError,
        // Refused before Prisma is asked, so no error of Prisma stands behind it.
        causeMessage: undefined,
        detail: 'The request names a field this resource does not have.',
      },
    ];
    for (const row of cases)
      app.router.get(row.path, async (ctx) => ctx.response.json(await row.work()));
    try {
      const source = adapter.createDataSource('PortableValue');
      const uuid: unknown = await source.findById('abc').catch((error: unknown) => error);
      expect(uuid).toMatchObject({ name: 'PrismaClientKnownRequestError', code: 'P2007' });
      expect((uuid as Error).message).toContain('invalid input syntax for type uuid');
      const integer: unknown = await source
        .create({ id: crypto.randomUUID(), age: 'canary-value' })
        .catch((error: unknown) => error);
      expect(integer).toHaveProperty('name', 'PrismaClientValidationError');
      expect(integer).not.toHaveProperty('code');
      expect((integer as Error).message).toContain('Expected Int, provided String');
      const field: unknown = await source
        .create({ id: crypto.randomUUID(), age: 1, surprise: 'canary-value' })
        .catch((error: unknown) => error);
      expect(field).toBeInstanceOf(UnknownPayloadFieldError);
      await app.start();
      for (const row of cases) {
        const mapped: unknown = await row.work().catch((error: unknown) => error);
        expect(mapped).toBeInstanceOf(row.errorClass);
        const cause = (mapped as Error).cause as Error | undefined;
        expect(cause?.message).toBe(row.causeMessage);
        expect(cause?.cause).toBeUndefined();
        const response = await app.inject({ method: 'GET', url: row.path });
        expect(response.statusCode).toBe(400);
        expect(response.json()).toEqual({
          type:
            row.errorClass === InvalidFieldValueError
              ? 'https://setu-ts.dev/errors/invalid-field-value'
              : 'about:blank',
          title: row.errorClass === InvalidFieldValueError ? 'Invalid Field Value' : 'Bad Request',
          status: 400,
          detail: row.detail,
          instance: row.path,
        });
        expect(response.body).not.toContain('canary-value');
      }
    } finally {
      await app.stop();
      await adapter.disconnect();
      await client.$disconnect();
    }
  },
);
