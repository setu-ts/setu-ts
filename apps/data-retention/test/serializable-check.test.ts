/**
 * The startup check: the application refuses to start on a database that
 * cannot run serializable transactions, and starts on one that can.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CAPABILITIES } from '@setu-ts/common';
import type { ILogger, TransactionIsolationLevel } from '@setu-ts/common';
import {
  DatabasePlugin,
  MemoryAdapter,
  UnsupportedIsolationLevelError,
} from '@setu-ts/database-plugin';
import type { IDatabaseService } from '@setu-ts/database-plugin';
import { createTestApp, overrideCapability } from '@setu-ts/testing';
import { createApp } from '../setu.config.ts';
import { PROBE_TIMEOUT_MS } from '../src/plugins/serializable-check.plugin.ts';

/** The memory database, declaring no isolation level it can honour. */
class NoIsolationAdapter extends MemoryAdapter {
  override readonly transactionIsolationLevels: readonly TransactionIsolationLevel[] = [];
}

/** A logger that keeps its `error` calls and drops the rest. */
function recordingLogger(errors: unknown[][]): ILogger {
  const logger: ILogger = {
    trace: () => undefined,
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: (...args: unknown[]) => {
      errors.push(args);
    },
    fatal: () => undefined,
    child: () => logger,
  } as unknown as ILogger;
  return logger;
}

describe('serializable startup check', () => {
  it('refuses to start, naming the error, when the database cannot run serializable transactions', async () => {
    const errors: unknown[][] = [];
    await assert.rejects(
      createTestApp({
        app: createApp(),
        without: ['database-plugin'],
        overrides: [
          DatabasePlugin({ type: 'custom', adapter: new NoIsolationAdapter() }),
          overrideCapability(CAPABILITIES.LOGGER, recordingLogger(errors)),
        ],
      }),
      (error: unknown) => {
        // The kernel may wrap the hook's error; the named one is in the chain.
        let cause: unknown = error;
        while (cause instanceof Error && !(cause instanceof UnsupportedIsolationLevelError)) {
          cause = cause.cause;
        }
        assert.ok(cause instanceof UnsupportedIsolationLevelError, String(error));
        return true;
      },
    );
    assert.equal(errors.length, 1);
    assert.deepEqual(errors[0]?.[1], {
      error: 'UnsupportedIsolationLevelError',
      adapter: 'custom',
      level: 'serializable',
    });
  });

  it('starts on the memory database, which runs serializable transactions', async () => {
    const app = await createTestApp({ app: createApp() });
    try {
      assert.equal((await app.inject({ method: 'GET', url: '/health' })).statusCode, 200);
    } finally {
      await app.stop();
    }
  });

  it(
    'starts without waiting on a probe that never answers',
    { timeout: PROBE_TIMEOUT_MS + 5_000 },
    async () => {
      const hanging = DatabasePlugin({ type: 'memory' });
      const startedAt = performance.now();
      const app = await createTestApp({
        app: createApp(),
        without: ['database-plugin'],
        overrides: [
          {
            ...hanging,
            register: async (ctx) => {
              await hanging.register(ctx);
              const database = ctx.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
              const transaction = database.transaction.bind(database);
              database.transaction = (work, options) => {
                if (options?.isolation === 'serializable') {
                  // A connection that is never answered.
                  return new Promise<never>(() => undefined);
                }
                return transaction(work, options);
              };
            },
          },
        ],
      });
      try {
        const waited = performance.now() - startedAt;
        assert.ok(
          waited >= PROBE_TIMEOUT_MS - 50 && waited < PROBE_TIMEOUT_MS + 2_000,
          `${waited} ms`,
        );
        assert.equal((await app.inject({ method: 'GET', url: '/health' })).statusCode, 200);
      } finally {
        await app.stop();
      }
    },
  );

  /** The memory database, whose `transaction` throws `error` at once for a serializable request. */
  function throwingAtOnce(error: Error): ReturnType<typeof DatabasePlugin> {
    const plugin = DatabasePlugin({ type: 'memory' });
    return {
      ...plugin,
      register: async (ctx) => {
        await plugin.register(ctx);
        const database = ctx.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
        const transaction = database.transaction.bind(database);
        database.transaction = (work, options) => {
          if (options?.isolation === 'serializable') throw error;
          return transaction(work, options);
        };
      },
    };
  }

  it('reads a transaction that throws at once like one that rejects', async () => {
    // Another failure: startup goes on.
    const started = await createTestApp({
      app: createApp(),
      without: ['database-plugin'],
      overrides: [throwingAtOnce(new Error('pool closed'))],
    });
    await started.stop();
    // The refusal: startup stops, logged once by name.
    const errors: unknown[][] = [];
    await assert.rejects(
      createTestApp({
        app: createApp(),
        without: ['database-plugin'],
        overrides: [
          throwingAtOnce(new UnsupportedIsolationLevelError('custom', 'serializable')),
          overrideCapability(CAPABILITIES.LOGGER, recordingLogger(errors)),
        ],
      }),
    );
    assert.equal(errors.length, 1);
  });

  it('leaves any other failure of the probe to the health endpoints', async () => {
    const app = createApp();
    let probes = 0;
    const failing = DatabasePlugin({ type: 'memory' });
    const started = await createTestApp({
      app,
      without: ['database-plugin'],
      overrides: [
        {
          ...failing,
          register: async (ctx) => {
            await failing.register(ctx);
            const database = ctx.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
            const transaction = database.transaction.bind(database);
            database.transaction = (work, options) => {
              if (options?.isolation === 'serializable' && probes === 0) {
                probes += 1;
                return Promise.reject(new Error('database unreachable'));
              }
              return transaction(work, options);
            };
          },
        },
      ],
    });
    try {
      assert.equal(probes, 1);
    } finally {
      await started.stop();
    }
  });
});
