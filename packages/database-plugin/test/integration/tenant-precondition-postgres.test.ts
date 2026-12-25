/**
 * Tenant writes on real PostgreSQL, on columns that call different ids equal:
 * a type that ignores case, and a nondeterministic collation. Guarded by
 * `POSTGRES_URL`.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { customType, integer, pgTable, text, uuid } from 'drizzle-orm/pg-core';
import { createDrizzleDatabase, DatabaseService, DrizzleAdapter } from '../../src/index.ts';
import { DatabaseTenantDataStore } from '../../src/tenancy/database-tenant-data-store.ts';

const url = process.env['POSTGRES_URL'];
const citext = customType<{ data: string }>({ dataType: () => 'citext' });

describe('tenant writes on real PostgreSQL', { skip: url === undefined }, () => {
  /** Runs `work` over a table of its own, in a schema of its own. */
  async function withTable(
    ddl: string,
    column: unknown,
    work: (service: DatabaseService) => Promise<void>,
  ): Promise<void> {
    const schema = `tenant_exact_${crypto.randomUUID().replaceAll('-', '')}`;
    const pool = new Pool({ connectionString: url, options: `-c search_path=${schema},public` });
    try {
      await pool.query(`CREATE SCHEMA "${schema}"`);
      await pool.query(
        `CREATE COLLATION "${schema}".any_case (provider = icu, locale = 'und-u-ks-level2', deterministic = false)`,
      );
      await pool.query(
        `CREATE TABLE "${schema}".r (id text primary key, tenant_id ${ddl}, name text, version int)`,
      );
      const table = pgTable('r', {
        id: text('id').primaryKey(),
        tenant_id: column as ReturnType<typeof text>,
        name: text('name'),
        version: integer('version'),
      });
      const adapter = new DrizzleAdapter({
        drizzleInstance: createDrizzleDatabase(drizzle(pool), (db, run) => db.transaction(run)),
        drizzleTables: { Row: table },
      });
      await adapter.connect();
      const service = new DatabaseService(
        adapter,
        (entity) => adapter.createDataSource(entity),
        'drizzle',
      );
      await work(service);
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await pool.end();
    }
  }

  it.each([
    ['a nondeterministic collation', 'text COLLATE any_case', text('tenant_id')],
    ['citext', 'citext', citext('tenant_id')],
  ])('%s: a tenant whose id differs in case only writes nothing', async (kind, ddl, column) => {
    if (kind === 'citext') {
      const pool = new Pool({ connectionString: url });
      try {
        await pool.query('CREATE EXTENSION IF NOT EXISTS citext');
      } finally {
        await pool.end();
      }
    }
    await withTable(ddl, column, async (service) => {
      const repo = service.getRepository<Record<string, unknown>>('Row');
      const row = { id: '1', tenant_id: 'Acme', name: 'old', version: 1 };
      await repo.create(row);
      // The column itself calls the two ids equal.
      expect(await repo.count({ where: { tenant_id: 'acme' } })).toBe(1);
      const store = new DatabaseTenantDataStore(service);
      expect(await store.update('acme', 'Row', '1', { name: 'stolen' })).toBeNull();
      expect(await store.delete('acme', 'Row', '1')).toBe(false);
      expect(
        await store.updateWhere('acme', 'Row', '1', { version: 1 }, { name: 'stolen' }),
      ).toBeNull();
      expect(await store.deleteWhere('acme', 'Row', '1', { version: 1 })).toBe(false);
      expect(await repo.findById('1')).toEqual(row);
      expect(
        await store.updateWhere('Acme', 'Row', '1', { version: 1 }, { name: 'new' }),
      ).toMatchObject({ name: 'new' });
      await service.transaction(async (uow) => {
        const bound = store.withUnitOfWork(uow);
        expect(await bound.delete('acme', 'Row', '1')).toBe(false);
        expect(await bound.delete('Acme', 'Row', '1')).toBe(true);
      });
      expect(await repo.findById('1')).toBeNull();
    });
  });

  it('a uuid and an integer column keep working', async () => {
    const id = crypto.randomUUID();
    for (const [ddl, column, tenant] of [
      ['uuid', uuid('tenant_id'), id],
      ['int', integer('tenant_id'), '7'],
    ] as const) {
      await withTable(ddl, column, async (service) => {
        const store = new DatabaseTenantDataStore(service);
        await service
          .getRepository('Row')
          .create({ id: '1', tenant_id: tenant, name: 'a' } as never);
        if (ddl === 'uuid') {
          expect(await store.update(tenant, 'Row', '1', { name: 'b' })).toMatchObject({
            name: 'b',
          });
        }
        expect(await store.delete(tenant, 'Row', '1')).toBe(true);
      });
    }
  });
});
