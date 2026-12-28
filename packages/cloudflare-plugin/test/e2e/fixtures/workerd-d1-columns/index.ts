/**
 * A tenant store kept in module scope, as a cached Setu app keeps it, so one
 * adapter serves many requests. The first column read of `slow_notes` takes
 * 500 ms, and every one of `burst_notes` 200 ms.
 *
 * Routes:
 * - `GET /setup`: creates both tables with one row each.
 * - `GET /early`: starts a tenant read of `slow_notes` and answers 504 after
 *   50 ms, before that read's column names arrive.
 * - `GET /notes?table=`: a tenant read, as JSON.
 * - `GET /reads?table=`: how many column reads this isolate has sent for a table.
 *
 * @module
 */
import { D1Adapter } from '@setu-ts/cloudflare-plugin';
import type { ID1Database, ID1PreparedStatement } from '@setu-ts/cloudflare-plugin';
import { DatabaseService, DatabaseTenantDataStore } from '@setu-ts/database-plugin';

interface Env {
  readonly DB: ID1Database;
}

const TABLES = ['slow_notes', 'burst_notes'];
const reads = new Map<string, number>();
let cached: DatabaseTenantDataStore | undefined;

/** Counts column reads and delays them, so that requests overlap. */
function watched(db: ID1Database): ID1Database {
  return {
    prepare(sql) {
      const statement = db.prepare(sql);
      const table = TABLES.find((name) => sql === `PRAGMA table_xinfo("${name}")`);
      if (table === undefined) return statement;
      const count = (reads.get(table) ?? 0) + 1;
      reads.set(table, count);
      if (table === 'slow_notes' && count > 1) return statement;
      const slow = {
        bind: () => slow,
        all: async () => {
          await new Promise((resolve) => setTimeout(resolve, table === 'slow_notes' ? 500 : 200));
          return statement.all();
        },
      } as ID1PreparedStatement;
      return slow;
    },
    batch: (statements) => db.batch(statements),
  };
}

async function tenantStore(env: Env): Promise<DatabaseTenantDataStore> {
  if (cached !== undefined) return cached;
  const adapter = new D1Adapter(watched(env.DB));
  await adapter.connect();
  const service = new DatabaseService(
    adapter,
    (entity) => adapter.createDataSource(entity),
    'custom',
  );
  return (cached ??= new DatabaseTenantDataStore(service, 'org'));
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const table = url.searchParams.get('table') ?? 'slow_notes';
    if (url.pathname === '/setup') {
      for (const name of TABLES) {
        await env.DB.prepare(`DROP TABLE IF EXISTS "${name}"`).run();
        await env.DB.prepare(`CREATE TABLE "${name}" (id TEXT PRIMARY KEY, org TEXT)`).run();
        await env.DB.prepare(`INSERT INTO "${name}" VALUES ('one', 'a')`).run();
      }
      return new Response('ok');
    }
    if (url.pathname === '/reads') return Response.json(reads.get(table) ?? 0);
    const store = await tenantStore(env);
    const rows = store.findAll('a', table).then((found) => Response.json(found));
    if (url.pathname !== '/early') return rows;
    const timeout = new Promise<Response>((resolve) => {
      setTimeout(() => resolve(new Response('timeout', { status: 504 })), 50);
    });
    return Promise.race([rows, timeout]);
  },
};
