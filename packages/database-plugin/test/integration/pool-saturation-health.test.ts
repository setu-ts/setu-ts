/**
 * M101a V8-3 — a saturated pool keeps `/ready` at 200.
 *
 * Before this letter, a Drizzle probe queued its `SELECT 1` behind a
 * saturated pool, timed out at the 2 s bound, and the indicator answered
 * `degraded` — `/ready` 503 on every replica that was merely busy, the
 * cascading-failure shape. Saturation is data (M90b), so the indicator now
 * answers `up` with `reachable: 'unknown'` and the capacity beside it —
 * provided queries are still completing. A hung database behind a full pool
 * shows the same capacity snapshot and stops completing queries, so it reads
 * `degraded` and `/ready` fails, as an outage must.
 *
 * A real Drizzle instance over the `pg-proxy` driver (the real SQL
 * generator, a controllable transport, no server) inside a real kernel app
 * with the real HealthPlugin. Once the test saturates it, the transport BLOCKS
 * every query, so a probe that is run at all never answers: the saturated cell
 * can only pass because no `SELECT 1` was queued. Without `poolStats` only a
 * refused probe shows saturation: one that is never answered stays `degraded`,
 * unless a caller queued in a mysql2 pool since the probe started.
 *
 * @module
 */
import { describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { drizzle } from 'drizzle-orm/pg-proxy';
import { pgTable, text } from 'drizzle-orm/pg-core';
import { CAPABILITIES } from '@setu-ts/common';
import type { IDatabaseService } from '../../src/index.ts';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { HealthPlugin } from '@setu-ts/health-plugin';
import type { DatabasePoolCapacity } from '../../src/interfaces/index.ts';
import { createDrizzleDatabase, DatabasePlugin, getDrizzleDatabase } from '../../src/index.ts';

const tenants = pgTable('tenants', {
  id: text('id').primaryKey(),
});

interface DatabaseCheck {
  status: string;
  data?: { reachable?: unknown; capacity?: DatabasePoolCapacity };
}

async function boot(poolStats?: () => DatabasePoolCapacity, client?: EventEmitter) {
  const queries: string[] = [];
  const releases: Array<() => void> = [];
  let hang = false;
  let failure: Error | undefined;
  // While `hang` is set every query blocks until the test releases it — the
  // transport of a pool with no free connection, or of a database that has
  // stopped answering. Until then queries answer at once.
  const database = drizzle((sql) => {
    queries.push(sql);
    if (failure !== undefined) {
      return Promise.reject(failure);
    }
    if (!hang) {
      return Promise.resolve({ rows: [] });
    }
    return new Promise((resolve) => {
      releases.push(() => resolve({ rows: [] }));
    });
  });
  if (client !== undefined) Object.assign(database, { $client: client });
  const configured = createDrizzleDatabase(database, (instance, work) =>
    instance.transaction(work),
  );
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      DatabasePlugin({
        type: 'drizzle',
        options: {
          drizzleInstance: configured,
          drizzleTables: { Tenant: tenants },
          ...(poolStats !== undefined && { poolStats }),
        },
      }),
      HealthPlugin({ details: true }),
    ],
  });
  await app.start();
  return {
    app,
    configured,
    queries,
    /** Completes one repository read, then makes every later query block. */
    async serveThenBlock(): Promise<void> {
      const service = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
      await service.getRepository('Tenant').findAll();
      hang = true;
    },
    block(): void {
      hang = true;
    },
    /** Resolves once the reachability probe is waiting in the transport. */
    async probing(): Promise<void> {
      await vi.waitFor(() => expect(queries.at(-1)).toBe('SELECT 1'));
    },
    /** Makes every later query reject with this error text, optionally code-tagged. */
    failWith(message: string, code?: string): void {
      failure =
        code === undefined ? new Error(message) : Object.assign(new Error(message), { code });
    },
    async stop(): Promise<void> {
      for (const release of releases) release();
      await app.stop();
    },
  };
}

async function read(app: Awaited<ReturnType<typeof boot>>['app']) {
  const health = await app.inject({ method: 'GET', url: 'http://localhost/health' });
  const ready = await app.inject({ method: 'GET', url: 'http://localhost/ready' });
  const body = health.json() as { checks?: Record<string, DatabaseCheck> };
  return {
    health: health.statusCode,
    ready: ready.statusCode,
    database: body.checks?.['database'],
  };
}

describe('database indicator under pool saturation (M101a V8-3)', () => {
  it('reports up with reachable unknown and the capacity, keeping /ready at 200', async () => {
    const booted = await boot(() => ({ total: 3, idle: 0, waiting: 5 }));
    try {
      await booted.serveThenBlock();
      const { health, ready, database } = await read(booted.app);

      expect(health).toBe(200);
      expect(database?.status).toBe('up');
      expect(database?.data?.reachable).toBe('unknown');
      expect(database?.data?.capacity?.waiting).toBeGreaterThan(0);
      expect(ready).toBe(200);
      // The probe joined no queue: nothing reached the blocked transport.
      expect(booted.queries).not.toContain('SELECT 1');
    } finally {
      await booted.stop();
    }
  });

  it('a full pool whose queries never complete is a hung database: degraded, /ready 503', async () => {
    const booted = await boot(() => ({ total: 3, idle: 0, waiting: 5 }));
    booted.block();
    try {
      const { ready, database } = await read(booted.app);

      expect(database?.status).toBe('degraded');
      expect(database?.data?.reachable).toBe('unknown');
      expect(database?.data?.capacity?.waiting).toBeGreaterThan(0);
      expect(ready).toBe(503);
    } finally {
      await booted.stop();
    }
  });

  it('without poolStats an unanswered probe stays degraded and fails /ready (the documented limit)', async () => {
    const booted = await boot();
    booted.block();
    try {
      const { ready, database } = await read(booted.app);

      expect(database?.status).toBe('degraded');
      expect(database?.data?.reachable).toBe('unknown');
      expect(ready).toBe(503);
    } finally {
      await booted.stop();
    }
  });
});

describe('M139f V8-3: a pg acquire timeout under the probe bound is saturation', () => {
  // pg-pool drops the timed-out waiter before rejecting, so the snapshot reads
  // `waiting: 0` — the shape the 0.12.0 run measured with
  // `connectionTimeoutMillis: 1000`.
  const drained = (): DatabasePoolCapacity => ({ total: 3, idle: 0, waiting: 0 });
  const ACQUIRE = 'timeout exceeded when trying to connect';

  it('reads up with reachable unknown while queries are completing', async () => {
    const booted = await boot(drained);
    try {
      const service = booted.app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
      await service.getRepository('Tenant').findAll();
      booted.failWith(ACQUIRE);
      const { ready, database } = await read(booted.app);

      expect(database?.status).toBe('up');
      expect(database?.data?.reachable).toBe('unknown');
      expect(database?.data?.capacity?.waiting).toBe(0);
      expect(ready).toBe(200);
    } finally {
      await booted.stop();
    }
  });

  it('stays degraded when no query has completed: a hung database, not a busy one', async () => {
    const booted = await boot(drained);
    booted.failWith(ACQUIRE);
    try {
      const { ready, database } = await read(booted.app);

      expect(database?.status).toBe('degraded');
      expect(ready).toBe(503);
    } finally {
      await booted.stop();
    }
  });

  it('stays degraded for a new-connection handshake timeout', async () => {
    const booted = await boot(drained);
    try {
      const service = booted.app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
      await service.getRepository('Tenant').findAll();
      booted.failWith('Connection terminated due to connection timeout');
      const { ready, database } = await read(booted.app);

      expect(database?.status).toBe('degraded');
      expect(ready).toBe(503);
    } finally {
      await booted.stop();
    }
  });

  it('stays degraded when poolStats cannot be read, even with queries uncounted', async () => {
    for (const poolStats of [
      () => {
        throw new Error('pool closed');
      },
      () => ({ total: -1, idle: 0, waiting: 0 }) as DatabasePoolCapacity,
    ]) {
      const booted = await boot(poolStats);
      try {
        const service = booted.app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
        getDrizzleDatabase(service, booted.configured);
        await service.getRepository('Tenant').findAll();
        booted.failWith(ACQUIRE);
        const { ready, database } = await read(booted.app);

        expect(database?.status).toBe('degraded');
        expect(ready).toBe(503);
      } finally {
        await booted.stop();
      }
    }
  });

  it('reads the timeout itself as the evidence when there is no capacity source', async () => {
    const booted = await boot();
    try {
      const service = booted.app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
      await service.getRepository('Tenant').findAll();
      booted.failWith(ACQUIRE);
      const { ready, database } = await read(booted.app);

      expect(database?.status).toBe('up');
      expect(database?.data?.reachable).toBe('unknown');
      expect(ready).toBe(200);
    } finally {
      await booted.stop();
    }
  });
});

describe('mysql2 pool refusals under the probe are saturation', () => {
  // mysql2 exposes no default counters, so a snapshot comes only from an
  // explicit `poolStats` callback; without one the refusal is the evidence. The
  // pool refuses before anything is sent, so the
  // probe's `SELECT 1` rejects with the code and is rethrown as unanswered.
  const drained = (): DatabasePoolCapacity => ({ total: 3, idle: 0, waiting: 0 });

  for (const [code, message] of [
    ['POOL_ENQUEUELIMIT', 'Queue limit reached.'],
    ['POOL_CONNLIMIT', 'No connections available.'],
  ] as const) {
    it(`${code} reads up with reachable unknown while queries are completing`, async () => {
      const booted = await boot(drained);
      try {
        const service = booted.app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
        await service.getRepository('Tenant').findAll();
        booted.failWith(message, code);
        const { ready, database } = await read(booted.app);

        expect(database?.status).toBe('up');
        expect(database?.data?.reachable).toBe('unknown');
        expect(ready).toBe(200);
      } finally {
        await booted.stop();
      }
    });

    it(`"${message}" without a code, as mysql2 raised it before 3.26.7, keeps /ready at 200`, async () => {
      const booted = await boot();
      try {
        const service = booted.app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
        await service.getRepository('Tenant').findAll();
        booted.failWith(message);
        const { ready, database } = await read(booted.app);

        expect(database?.status).toBe('up');
        expect(database?.data?.reachable).toBe('unknown');
        expect(ready).toBe(200);
      } finally {
        await booted.stop();
      }
    });

    it(`${code} without poolStats keeps /ready at 200 while queries are completing`, async () => {
      const booted = await boot();
      try {
        const service = booted.app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
        await service.getRepository('Tenant').findAll();
        booted.failWith(message, code);
        const { ready, database } = await read(booted.app);

        expect(database?.status).toBe('up');
        expect(database?.data?.reachable).toBe('unknown');
        expect(database?.data).not.toHaveProperty('capacity');
        expect(ready).toBe(200);
      } finally {
        await booted.stop();
      }
    });

    it(`${code} without poolStats is degraded when no query has completed`, async () => {
      const booted = await boot();
      booted.failWith(message, code);
      try {
        const { ready, database } = await read(booted.app);

        expect(database?.status).toBe('degraded');
        expect(database?.data?.reachable).toBe('unknown');
        expect(ready).toBe(503);
      } finally {
        await booted.stop();
      }
    });

    it(`${code} after a native handle was taken still sees repository calls complete`, async () => {
      const booted = await boot();
      try {
        const service = booted.app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
        getDrizzleDatabase(service, booted.configured);
        await service.getRepository('Tenant').findAll();
        booted.failWith(message, code);
        const { ready, database } = await read(booted.app);

        expect(database?.status).toBe('up');
        expect(ready).toBe(200);
      } finally {
        await booted.stop();
      }
    });

    it(`${code} after a native handle was taken needs a capacity snapshot to stay ready`, async () => {
      // The handle hides the application's queries, and a pool full of them on a
      // frozen database refuses exactly like a busy one.
      for (const [stats, status, expectedReady] of [
        [undefined, 'degraded', 503],
        [drained, 'up', 200],
      ] as const) {
        const booted = await boot(stats);
        try {
          getDrizzleDatabase(
            booted.app.services.get<IDatabaseService>(CAPABILITIES.DATABASE),
            booted.configured,
          );
          booted.failWith(message, code);
          const { ready, database } = await read(booted.app);

          expect(database?.status).toBe(status);
          expect(ready).toBe(expectedReady);
        } finally {
          await booted.stop();
        }
      }
    });
  }
});

describe('callers queueing in a mysql2 pool are saturation', () => {
  // mysql2's default pool queues without a limit, so the probe waits in it and
  // expires instead of being refused. `enqueue` is what the pool emits then.
  // `events` are emitted during the probe, `earlier` before it.
  class QueueingPool extends EventEmitter {
    getConnection(): void {}
  }

  for (const [name, prepare, stats, status, ready] of [
    [
      'keeps /ready at 200 while queries are completing',
      { serve: true, earlier: [], events: ['enqueue'] },
      undefined,
      'up',
      200,
    ],
    [
      'is degraded when no query has completed: a hung database',
      { serve: false, earlier: [], events: ['enqueue'] },
      undefined,
      'degraded',
      503,
    ],
    [
      'is degraded when nobody queues during the probe: the database did not answer',
      { serve: true, earlier: ['enqueue'], events: [] },
      undefined,
      'degraded',
      503,
    ],
    [
      'keeps /ready at 200 when the queue drains before the next probe',
      { serve: true, earlier: [], events: ['enqueue', 'acquire', 'release'] },
      undefined,
      'up',
      200,
    ],
    [
      'leaves the decision to an explicit poolStats',
      { serve: true, earlier: [], events: ['enqueue'] },
      () => ({ total: 3, idle: 1, waiting: 0 }),
      'degraded',
      503,
    ],
  ] as const) {
    it(name, async () => {
      const pool = new QueueingPool();
      const booted = await boot(stats, pool);
      try {
        if (prepare.serve) await booted.serveThenBlock();
        else booted.block();
        for (const event of prepare.earlier) pool.emit(event);
        const reading = read(booted.app);
        await booted.probing();
        for (const event of prepare.events) pool.emit(event);
        const result = await reading;

        expect(result.database?.status).toBe(status);
        expect(result.database?.data?.reachable).toBe('unknown');
        expect(result.ready).toBe(ready);
      } finally {
        await booted.stop();
      }
      expect(pool.listenerCount('enqueue')).toBe(0);
    });
  }
});

describe('a statement the database refuses is progress', () => {
  for (const [name, code, status, ready] of [
    ['a duplicate key', 'ER_DUP_ENTRY', 'up', 200],
    ['a PostgreSQL constraint', '23514', 'up', 200],
    ['a query timeout is not', 'PROTOCOL_SEQUENCE_TIMEOUT', 'degraded', 503],
  ] as const) {
    it(name, async () => {
      const booted = await boot();
      try {
        const service = booted.app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
        for (const call of [
          () => service.getRepository('Tenant').create({ id: 'a' }),
          () => service.query('SELECT 1'),
        ]) {
          booted.failWith('refused', code);
          await expect(call()).rejects.toThrow();
        }
        booted.failWith('No connections available.', 'POOL_CONNLIMIT');
        const result = await read(booted.app);

        expect(result.database?.status).toBe(status);
        expect(result.ready).toBe(ready);
      } finally {
        await booted.stop();
      }
    });
  }
});
