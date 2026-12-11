/**
 * Automatic recording and keyed integrity over live PostgreSQL (M148 D6/D7),
 * through a real kernel app on the Drizzle adapter: a change rolled back by a
 * failing later step in the same `transaction()` leaves NO audit row; a
 * committed change leaves one whose read-back verifies; and a direct
 * `UPDATE audit_logs SET action = 'x'` — an edit that bypasses the repository
 * and cannot re-sign — makes `verifyAuditEntries` report `mac-mismatch` for
 * it. The ROADMAP gate "an audit chain that fails verification after an edit"
 * is met here.
 *
 * The tenant case (M148 D16(c)): a create through a tenant's schema-isolated
 * store lands its audit row in THAT TENANT'S schema audit table — the audit
 * write joins the tenant's own transaction, whose first statement binds the
 * tenant's `search_path` — and in neither the other tenant's nor `public`'s.
 *
 * Guarded on `POSTGRES_URL` exactly like `nested-transaction-postgres.test.ts`
 * — `skip:` on each case, never an early return inside a test body, so an
 * unset variable is reported as IGNORED (the M70c trap).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import {
  createDatabaseTenantDataStore,
  createDrizzleDatabase,
  DatabasePlugin,
} from '@setu-ts/database-plugin';
import type { DatabaseTenantDataStore, IDatabaseService } from '@setu-ts/database-plugin';
import { CAPABILITIES } from '@setu-ts/common';
import type { IApplication } from '@setu-ts/common';
import { AuditPlugin, DatabaseAuditStorage, verifyAuditEntries } from '../../src/index.ts';
import type { AuditIntegrityOptions, IAuditDbClient } from '../../src/index.ts';

const livePgUrl = process.env['POSTGRES_URL'];
const skipLivePg = livePgUrl === undefined;

const SECRET = 'postgres-audit-secret-that-is-at-least-32-bytes';
const KEYS: AuditIntegrityOptions['keys'] = { k1: SECRET };

/**
 * The two tenant schemas of the tenant case (D16(c)), named uniquely per run
 * so a case never adopts, empties or drops a pre-existing schema — and
 * inside the identifier grammar the tenant store enforces. Created in
 * `beforeAll`, dropped in `afterAll`.
 */
const runSuffix = crypto.randomUUID().replaceAll('-', '');
const tenantSchemaA = `audit_pg_${runSuffix}_a`;
const tenantSchemaB = `audit_pg_${runSuffix}_b`;

/** The fixture's re-exported driver shapes, typed without a direct dependency. */
type PostgresClientFixture =
  typeof import('../../../database-plugin/test/fixtures/postgres-client.ts');

let pool: InstanceType<PostgresClientFixture['Pool']>;
let app: IApplication;
let db: IDatabaseService;
let auditStorage: DatabaseAuditStorage;

beforeAll(async () => {
  if (skipLivePg) return;
  const { Pool, drizzle, pgTable, text, bigint } =
    await import('../../../database-plugin/test/fixtures/postgres-client.ts');
  pool = new Pool({ connectionString: livePgUrl! });
  // Dropped first so a previous failed run cannot make this run's CREATE
  // adopt a stale table; created here, dropped in `afterAll`.
  await pool.query('DROP TABLE IF EXISTS orders');
  await pool.query('DROP TABLE IF EXISTS audit_logs');
  await pool.query('CREATE TABLE orders (id text primary key, total bigint)');
  await pool.query(
    'CREATE TABLE audit_logs (id text primary key, timestamp bigint, action text, ' +
      'resource text, resource_id text, user_id text, result text, before text, ' +
      'after text, metadata text, integrity text)',
  );
  // D16(c): the two tenant schemas, each holding the entity table AND the
  // audit table — the audit row a tenant write records must land in the
  // tenant's own schema. No IF NOT EXISTS: the names are fresh, so creating
  // them fails loudly rather than adopting someone else's schema.
  for (const schema of [tenantSchemaA, tenantSchemaB]) {
    await pool.query(`CREATE SCHEMA "${schema}"`);
    await pool.query(`CREATE TABLE "${schema}"."orders" (id text primary key, total bigint)`);
    await pool.query(
      `CREATE TABLE "${schema}"."audit_logs" (id text primary key, timestamp bigint, ` +
        `action text, resource text, resource_id text, user_id text, result text, ` +
        `before text, after text, metadata text, integrity text)`,
    );
  }
  const orders = pgTable('orders', {
    id: text('id').primaryKey(),
    total: bigint('total', { mode: 'number' }),
  });
  const auditLogs = pgTable('audit_logs', {
    id: text('id').primaryKey(),
    timestamp: bigint('timestamp', { mode: 'number' }),
    action: text('action'),
    resource: text('resource'),
    resource_id: text('resource_id'),
    user_id: text('user_id'),
    result: text('result'),
    before: text('before'),
    after: text('after'),
    metadata: text('metadata'),
    integrity: text('integrity'),
  });
  const client: IAuditDbClient = {
    insert: async (entity, row) => {
      await db.getRepository(entity).create(row);
    },
    select: async (entity, criteria) => {
      const rows = (await db.getRepository(entity).findAll()) as Record<string, unknown>[];
      // The storage delegates its equality filters to the client's WHERE, so
      // the client applies them exactly as the real database would.
      if (criteria === undefined) return rows;
      return rows.filter((row) =>
        Object.entries(criteria).every(([key, value]) => row[key] === value),
      );
    },
  };
  app = createApplication({
    plugins: [
      RuntimePlugin(),
      DatabasePlugin({
        type: 'drizzle',
        options: {
          drizzleInstance: createDrizzleDatabase(drizzle(pool), (database, work) =>
            database.transaction(work),
          ),
          drizzleTables: { orders, audit_logs: auditLogs },
        },
      }),
      AuditPlugin({
        storage: 'database',
        options: { client, table: 'audit_logs' },
        integrity: { keys: KEYS, current: 'k1' },
        record: { dataChanges: { entities: ['orders'] } },
      }),
    ],
  });
  await app.start();
  db = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
  auditStorage = new DatabaseAuditStorage({ client, table: 'audit_logs' });
});

afterAll(async () => {
  if (skipLivePg) return;
  await app.stop();
  await pool.query('DROP TABLE IF EXISTS orders');
  await pool.query('DROP TABLE IF EXISTS audit_logs');
  await pool.query(`DROP SCHEMA IF EXISTS "${tenantSchemaA}" CASCADE`);
  await pool.query(`DROP SCHEMA IF EXISTS "${tenantSchemaB}" CASCADE`);
  await pool.end();
});

describe('audit over live PostgreSQL (M148)', () => {
  it(
    'a change rolled back by a failing later step in the same transaction() leaves no audit row',
    { skip: skipLivePg },
    async () => {
      const stop = new Error('later step failed');
      await expect(
        db.transaction(async (uow) => {
          await uow.getRepository('orders').create({ id: 'o1', total: 5 });
          throw stop;
        }),
      ).rejects.toBe(stop);
      expect(await db.getRepository('orders').count()).toBe(0);
      expect(await auditStorage.query()).toHaveLength(0);
    },
  );

  it(
    'a committed change leaves one audit row whose read-back verifies, and a direct edit fails verification',
    { skip: skipLivePg },
    async () => {
      await db.getRepository('orders').create({ id: 'o2', total: 9 });
      const entries = await auditStorage.query({ resource: 'orders' });
      expect(entries).toHaveLength(1);
      expect(entries[0]?.action).toBe('create');
      expect(entries[0]?.resourceId).toBe('o2');
      const verified = await verifyAuditEntries(entries, KEYS);
      expect(verified.valid).toBe(true);

      // The edit: a direct UPDATE bypasses the repository, so it cannot
      // re-sign — the MAC no longer matches the edited body.
      const id = entries[0]!.id;
      await pool.query(`UPDATE audit_logs SET action = 'x' WHERE id = $1`, [id]);
      const edited = await auditStorage.query();
      expect(edited).toHaveLength(1);
      expect(edited[0]?.action).toBe('x');
      const result = await verifyAuditEntries(edited, KEYS);
      expect(result.valid).toBe(false);
      expect(result.failures).toEqual([{ id, reason: 'mac-mismatch' }]);
    },
  );

  it(
    'records a tenant schema write into that tenant schema audit table, and no other',
    { skip: skipLivePg },
    async () => {
      // D16(c): the tenant store over the APP's service, in the schema arm —
      // every operation runs in a transaction whose first statement binds the
      // tenant's `search_path`, and the audit row joins that SAME transaction
      // through the event's scope, so the unqualified `audit_logs` resolves
      // through the tenant's path.
      const store = createDatabaseTenantDataStore()(app.services) as DatabaseTenantDataStore;
      store.useIsolation({
        kind: 'schema',
        resolveSchema: (tenantId: string): string =>
          tenantId === 'a' ? tenantSchemaA : tenantId === 'b' ? tenantSchemaB : tenantId,
      });
      // A key no other case in this file writes, so the counts below can only
      // be about THIS create.
      const orderId = `tenant-a-${runSuffix}`;
      await store.create('a', 'orders', { id: orderId, total: 5 });

      const countIn = async (table: string): Promise<number> => {
        const result = await pool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM ${table} WHERE resource_id = $1`,
          [orderId],
        );
        return result.rows[0]!.n;
      };
      // The order row is in tenant a's schema…
      const ordersIn = await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM "${tenantSchemaA}"."orders" WHERE id = $1`,
        [orderId],
      );
      expect(ordersIn.rows[0]!.n).toBe(1);
      // …its audit row is in tenant a's audit table…
      expect(await countIn(`"${tenantSchemaA}"."audit_logs"`)).toBe(1);
      // …and in NEITHER tenant b's NOR public's audit table.
      expect(await countIn(`"${tenantSchemaB}"."audit_logs"`)).toBe(0);
      expect(await countIn('audit_logs')).toBe(0);
    },
  );
});
