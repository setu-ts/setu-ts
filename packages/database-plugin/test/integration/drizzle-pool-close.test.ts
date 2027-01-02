/**
 * Drizzle `onClose` over a real `pg` pool: a query works before stop, and
 * `app.stop()` ends the pool through the application's callback.
 *
 * Guarded on `POSTGRES_URL`, skipped without it like its neighbours.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { drizzle as nodePostgresDrizzle } from 'drizzle-orm/node-postgres';
import { CAPABILITIES } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

import { createDrizzleDatabase, DatabasePlugin } from '../../src/index.ts';
import type { IDatabaseService } from '../../src/index.ts';

const livePgUrl = process.env['POSTGRES_URL'];
const skipLivePg = livePgUrl === undefined;

describe('Drizzle onClose over a live PostgreSQL pool', () => {
  it(
    'ends the pool at app.stop() after a query on that pool succeeded',
    { skip: skipLivePg, timeout: 15_000 },
    async () => {
      const pool = new Pool({ connectionString: livePgUrl!, max: 1 });
      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          DatabasePlugin({
            type: 'drizzle',
            options: {
              drizzleInstance: createDrizzleDatabase(nodePostgresDrizzle(pool), (database, work) =>
                database.transaction(work),
              ),
              drizzleTables: {},
              onClose: () => pool.end(),
            },
          }),
        ],
      });
      try {
        await app.start();
        const db = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
        const rows = await db.query<{ answer: number }>('SELECT 1 AS answer');
        expect(rows).toEqual([{ answer: 1 }]);
        expect(pool.ended).toBe(false);
        await app.stop();
        expect(pool.ended).toBe(true);
      } finally {
        if (!pool.ended) await pool.end();
      }
    },
  );
});
