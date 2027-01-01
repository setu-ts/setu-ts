/**
 * Drizzle adapter `onClose` and an empty `drizzleTables` registry: option
 * validation, one-time close after disconnect, failed-start cleanup, the
 * receiver the callback runs on, empty-registry startup and per-tenant
 * connections.
 *
 * @module
 */
import { describe, expect, it, vi } from 'vitest';
import {
  CAPABILITIES,
  createFieldKeyring,
  PLUGIN_PRIORITY,
  type IAdapterTransaction,
  type IDatabaseAdapter,
  type IDataChangeSource,
  type IDataSource,
} from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

import {
  createDatabaseTenantDataStore,
  createDrizzleDatabase,
  DatabasePlugin,
  DrizzleAdapter,
  FieldEncryptionConfigError,
} from '../../src/index.ts';
import type {
  DatabasePluginOptions,
  DatabaseService,
  DrizzleAdapterOptions,
  IDatabaseService,
} from '../../src/index.ts';
import type { DatabaseTenantDataStore } from '../../src/tenancy/database-tenant-data-store.ts';
import {
  createFakeDrizzleInstance,
  createFakeDrizzleTable,
} from '../fixtures/fake-drizzle-instance.ts';

const KEY = 'k1-secret-0123456789-0123456789-0123';
const BLIND = 'blind-secret-0123456789-0123456789-01';

/** A drizzle-orm-shaped table carrying the symbols `DrizzleAdapter.entityKey` reads. */
function drizzleTable(name: string, schema?: string): Record<symbol, unknown> {
  const table: Record<symbol, unknown> = { [Symbol.for('drizzle:Name')]: name };
  return schema === undefined ? table : { ...table, [Symbol.for('drizzle:Schema')]: schema };
}

/** The fake Drizzle instance, its configured identity and a table registry. */
function createDrizzleSetup(
  tables: Record<string, unknown> = { user: createFakeDrizzleTable('user') },
) {
  const fake = createFakeDrizzleInstance();
  const drizzleInstance = createDrizzleDatabase(fake, (database, work) =>
    database.transaction(work),
  );
  return { fake, drizzleInstance, drizzleTables: tables };
}

/** Resolves an expected rejected promise to its Error, failing when it fulfils or rejects with another value. */
async function rejectionOf(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof Error) return error;
    throw new Error(`expected an Error rejection, received ${String(error)}`, { cause: error });
  }
  throw new Error('expected the promise to reject');
}

/** A custom adapter whose connect() can refuse, recording disconnects. */
class TestCustomAdapter implements IDatabaseAdapter {
  disconnects = 0;
  readonly #refuseConnect: boolean;
  #ready = false;

  constructor(refuseConnect: boolean) {
    this.#refuseConnect = refuseConnect;
  }

  connect(): Promise<void> {
    if (this.#refuseConnect) return Promise.reject(new Error('custom adapter connect refused'));
    this.#ready = true;
    return Promise.resolve();
  }

  disconnect(): Promise<void> {
    this.disconnects += 1;
    this.#ready = false;
    return Promise.resolve();
  }

  isReady(): boolean {
    return this.#ready;
  }

  createDataSource(): IDataSource {
    throw new Error('not used');
  }

  beginTransaction(): Promise<IAdapterTransaction> {
    return Promise.reject(new Error('not used'));
  }

  rawQuery<T>(): Promise<T[]> {
    return Promise.reject(new Error('not used'));
  }
}

/** Per-tenant Drizzle options whose onClose records its tenant and checks its `this`. */
function createTenantOptions(tenantId: string, closed: string[]) {
  const fake = createFakeDrizzleInstance();
  const options = {
    drizzleInstance: createDrizzleDatabase(fake, (database, work) => database.transaction(work)),
    drizzleTables: { Note: createFakeDrizzleTable('note') },
    tenantTag: tenantId,
    closed: 0,
    onClose(): void {
      if (this.tenantTag !== tenantId) throw new Error('onClose was called on a copy');
      this.closed += 1;
      closed.push(tenantId);
    },
  };
  return options;
}

describe('DrizzleAdapter onClose and empty drizzleTables', () => {
  it('rule 1: onClose is optional, undefined means left out, and a non-function is a TypeError from DrizzleAdapter', async () => {
    const explicitUndefined = createDrizzleSetup();
    const undefinedOptions = {
      drizzleInstance: explicitUndefined.drizzleInstance,
      drizzleTables: explicitUndefined.drizzleTables,
      onClose: undefined,
    } as unknown as DrizzleAdapterOptions;
    const undefinedApp = createApplication({
      plugins: [RuntimePlugin(), DatabasePlugin({ type: 'drizzle', options: undefinedOptions })],
    });
    await undefinedApp.start();
    await undefinedApp.stop();

    const valid = createDrizzleSetup();
    const withCallback = new DrizzleAdapter({
      drizzleInstance: valid.drizzleInstance,
      drizzleTables: valid.drizzleTables,
      onClose: () => undefined,
    });
    await withCallback.connect();
    await withCallback.disconnect();

    const invalidValues = [
      { value: null, kind: 'null' },
      { value: 42, kind: 'a number' },
      { value: 'close', kind: 'a string' },
      { value: {}, kind: 'an object' },
      { value: [], kind: 'a list' },
    ] as const;
    const invalidSetup = createDrizzleSetup();
    for (const { value, kind } of invalidValues) {
      const invalidOptions = {
        drizzleInstance: invalidSetup.drizzleInstance,
        drizzleTables: invalidSetup.drizzleTables,
        onClose: value,
      } as unknown as DrizzleAdapterOptions;
      const message = `DrizzleAdapter: 'onClose' must be a function; received ${kind}. Supply a callback.`;
      expect(() => new DrizzleAdapter(invalidOptions)).toThrow(TypeError);
      expect(() => new DrizzleAdapter(invalidOptions)).toThrow(message);
    }

    const badApp = createApplication({
      plugins: [
        RuntimePlugin(),
        DatabasePlugin({
          type: 'drizzle',
          options: {
            drizzleInstance: invalidSetup.drizzleInstance,
            drizzleTables: invalidSetup.drizzleTables,
            onClose: 42 as unknown as () => void,
          },
        }),
      ],
    });
    const badFailure = await rejectionOf(badApp.start());
    expect(badFailure).toBeInstanceOf(TypeError);
    expect(badFailure.message).toBe(
      "DrizzleAdapter: 'onClose' must be a function; received a number. Supply a callback.",
    );
  });

  it('rule 2: onClose runs once at app.stop() after disconnect, app.stop() awaits it, and a second or overlapping disconnect() does not run it again', async () => {
    const events: string[] = [];
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let calls = 0;
    const started: { service: DatabaseService | undefined } = { service: undefined };
    const pool = {
      totalCount: 0,
      idleCount: 0,
      waitingCount: 0,
      on(event: string): void {
        events.push(`on:${event}`);
      },
      removeListener(event: string): void {
        events.push(`off:${event}`);
      },
    };
    const fake = Object.assign(createFakeDrizzleInstance(), { $client: pool });
    const drizzleInstance = createDrizzleDatabase(fake, (database, work) =>
      database.transaction(work),
    );
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DatabasePlugin({
          type: 'drizzle',
          options: {
            drizzleInstance,
            drizzleTables: { user: createFakeDrizzleTable('user') },
            onClose: async () => {
              calls += 1;
              const service = started.service;
              if (service === undefined) throw new Error('service was not started');
              expect(service.isClosed).toBe(true);
              await expect(service.query('SELECT 1')).rejects.toThrow('not connected');
              events.push('onClose');
              entered.resolve();
              await release.promise;
            },
          },
        }),
      ],
    });
    await app.start();
    started.service = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE) as DatabaseService;

    const stopping = app.stop();
    await entered.promise;
    let stopSettled = false;
    void stopping.then(
      () => {
        stopSettled = true;
      },
      () => {
        stopSettled = true;
      },
    );
    await new Promise((resolve) => setImmediate(resolve));
    expect(stopSettled).toBe(false);
    release.resolve();
    await stopping;
    expect(stopSettled).toBe(true);
    expect(calls).toBe(1);
    const removedAt = events.indexOf('off:release');
    const onCloseAt = events.indexOf('onClose');
    expect(removedAt).toBeGreaterThanOrEqual(0);
    expect(removedAt).toBeLessThan(onCloseAt);

    const overlapSetup = createDrizzleSetup();
    const gate = Promise.withResolvers<void>();
    let directCalls = 0;
    const adapter = new DrizzleAdapter({
      drizzleInstance: overlapSetup.drizzleInstance,
      drizzleTables: overlapSetup.drizzleTables,
      onClose: async () => {
        directCalls += 1;
        await gate.promise;
      },
    });
    await adapter.connect();
    const first = adapter.disconnect();
    const second = adapter.disconnect();
    expect(directCalls).toBe(1);
    gate.resolve();
    await Promise.all([first, second]);
    expect(directCalls).toBe(1);
    await adapter.disconnect();
    expect(directCalls).toBe(1);
  });

  it('rule 3: a start failure after the adapter was built runs onClose once and reports the original error, while other adapters whose connect() rejected are not disconnected', async () => {
    // A step before connect(): the encryption index refuses two names keyed to one table.
    const sharedTable = drizzleTable('shared');
    const beforeSetup = createDrizzleSetup({ User: sharedTable, user: sharedTable });
    let beforeCalls = 0;
    const beforeApp = createApplication({
      plugins: [
        RuntimePlugin(),
        DatabasePlugin({
          type: 'drizzle',
          options: {
            drizzleInstance: beforeSetup.drizzleInstance,
            drizzleTables: { User: sharedTable, user: sharedTable },
            onClose: () => {
              beforeCalls += 1;
            },
          },
          encryption: {
            entities: {
              User: { fields: { name: true } },
              user: { fields: { name: true } },
            },
            keyring: createFieldKeyring(globalThis.crypto.subtle, {
              current: 'v1',
              keys: { v1: KEY },
              blindIndex: BLIND,
            }),
          },
        }),
      ],
    });
    const beforeFailure = await rejectionOf(beforeApp.start());
    expect(beforeFailure).toBeInstanceOf(FieldEncryptionConfigError);
    expect(beforeFailure.message).toContain("'User'");
    expect(beforeCalls).toBe(1);

    // connect() itself fails: a registry entry that is not a table.
    const connectSetup = createDrizzleSetup();
    let connectCalls = 0;
    const connectApp = createApplication({
      plugins: [
        RuntimePlugin(),
        DatabasePlugin({
          type: 'drizzle',
          options: {
            drizzleInstance: connectSetup.drizzleInstance,
            drizzleTables: { Broken: null },
            onClose: () => {
              connectCalls += 1;
            },
          },
        }),
      ],
    });
    const connectFailure = await rejectionOf(connectApp.start());
    expect(connectFailure.message).toBe(
      "Drizzle table 'Broken' must be a table definition; provide a proper Drizzle table definition in options.drizzleTables.",
    );
    expect(connectCalls).toBe(1);

    // A later step fails after connect() succeeded: attaching the pool listener throws.
    const laterFake = createFakeDrizzleInstance();
    const throwingPool = {
      totalCount: 0,
      idleCount: 0,
      waitingCount: 0,
      listenerCount: () => 0,
      on(event: string): void {
        throw new Error(`pool listener refused ${event}`);
      },
      removeListener(): void {},
    };
    Object.assign(laterFake, { $client: throwingPool });
    const laterInstance = createDrizzleDatabase(laterFake, (database, work) =>
      database.transaction(work),
    );
    let laterCalls = 0;
    const laterApp = createApplication({
      plugins: [
        RuntimePlugin(),
        DatabasePlugin({
          type: 'drizzle',
          options: {
            drizzleInstance: laterInstance,
            drizzleTables: { user: createFakeDrizzleTable('user') },
            onClose: () => {
              laterCalls += 1;
            },
          },
        }),
      ],
    });
    const laterFailure = await rejectionOf(laterApp.start());
    expect(laterFailure.message).toBe('pool listener refused acquire');
    expect(laterCalls).toBe(1);

    // A step of the plugin after the connection opened fails: its token is taken.
    const takenSetup = createDrizzleSetup();
    let takenCalls = 0;
    const takenApp = createApplication({
      plugins: [
        RuntimePlugin(),
        {
          name: 'takes-data-changes',
          version: '1.0.0',
          priority: PLUGIN_PRIORITY.HIGH,
          register(ctx): void {
            ctx.services.register<IDataChangeSource>(CAPABILITIES.DATA_CHANGES, {
              onChange: () => () => undefined,
            } as unknown as IDataChangeSource);
          },
        },
        DatabasePlugin({
          type: 'drizzle',
          options: {
            drizzleInstance: takenSetup.drizzleInstance,
            drizzleTables: takenSetup.drizzleTables,
            onClose: () => {
              takenCalls += 1;
            },
          },
        }),
      ],
    });
    const takenFailure = await rejectionOf(takenApp.start());
    expect(takenFailure.message).toContain(
      `Capability '${CAPABILITIES.DATA_CHANGES}' is already registered.`,
    );
    expect(takenCalls).toBe(1);

    // Another adapter's rejected connect() is not followed by a disconnect.
    const customAdapter = new TestCustomAdapter(true);
    const customApp = createApplication({
      plugins: [RuntimePlugin(), DatabasePlugin({ type: 'custom', adapter: customAdapter })],
    });
    const customFailure = await rejectionOf(customApp.start());
    expect(customFailure.message).toBe('custom adapter connect refused');
    expect(customAdapter.disconnects).toBe(0);
    // Control: the same adapter disconnects once when its connect() succeeds.
    const connectedAdapter = new TestCustomAdapter(false);
    const connectedApp = createApplication({
      plugins: [RuntimePlugin(), DatabasePlugin({ type: 'custom', adapter: connectedAdapter })],
    });
    await connectedApp.start();
    await connectedApp.stop();
    expect(connectedAdapter.disconnects).toBe(1);
  });

  it('rule 4: onClose rejection or throw fails app.stop() as a disconnect failure does, and does not replace a failed start error', async () => {
    const stopFailures = [
      {
        message: 'onClose rejected',
        make: () => () => Promise.reject(new Error('onClose rejected')),
      },
      {
        message: 'onClose threw',
        make: () => () => {
          throw new Error('onClose threw');
        },
      },
    ] as const;
    for (const stopCase of stopFailures) {
      const setup = createDrizzleSetup();
      let calls = 0;
      const onClose = stopCase.make();
      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          DatabasePlugin({
            type: 'drizzle',
            options: {
              drizzleInstance: setup.drizzleInstance,
              drizzleTables: setup.drizzleTables,
              onClose: () => {
                calls += 1;
                return onClose();
              },
            },
          }),
        ],
      });
      await app.start();
      const stopFailure = await rejectionOf(app.stop());
      expect(stopFailure.message).toBe(stopCase.message);
      expect(calls).toBe(1);
    }

    const failedStartSetup = createDrizzleSetup();
    let failedStartCalls = 0;
    const failedStartApp = createApplication({
      plugins: [
        RuntimePlugin(),
        DatabasePlugin({
          type: 'drizzle',
          options: {
            drizzleInstance: failedStartSetup.drizzleInstance,
            drizzleTables: { Broken: null },
            onClose: () => {
              failedStartCalls += 1;
              return Promise.reject(new Error('onClose teardown failed'));
            },
          },
        }),
      ],
    });
    const startFailure = await rejectionOf(failedStartApp.start());
    expect(startFailure.message).toBe(
      "Drizzle table 'Broken' must be a table definition; provide a proper Drizzle table definition in options.drizzleTables.",
    );
    expect(startFailure.message).not.toContain('onClose teardown failed');
    expect(failedStartCalls).toBe(1);
  });

  it('rule 4: a failed start reports its own error after five seconds when onClose never settles', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { drizzleInstance } = createDrizzleSetup();
      const entered = Promise.withResolvers<void>();
      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          DatabasePlugin({
            type: 'drizzle',
            options: {
              drizzleInstance,
              drizzleTables: { user: 'not a table' },
              onClose: () => {
                entered.resolve();
                return new Promise<void>(() => {});
              },
            },
          }),
        ],
      });
      const failed = rejectionOf(app.start());
      let settled = false;
      void failed.then(() => (settled = true));
      await entered.promise;
      await vi.advanceTimersByTimeAsync(4_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect((await failed).message).toContain('drizzleTables');
    } finally {
      vi.useRealTimers();
    }
  });

  it('rule 3: a DrizzleAdapter given as a custom adapter also runs onClose when connect() fails', async () => {
    const { drizzleInstance } = createDrizzleSetup();
    let calls = 0;
    const adapter = new DrizzleAdapter({
      drizzleInstance,
      drizzleTables: { user: 'not a table' },
      onClose: () => {
        calls += 1;
      },
    });
    const app = createApplication({
      plugins: [RuntimePlugin(), DatabasePlugin({ type: 'custom', adapter })],
    });
    expect((await rejectionOf(app.start())).message).toContain('drizzleTables');
    expect(calls).toBe(1);
  });

  it('rule 5: onClose is called on the options object the application gave, so a method that uses this works', async () => {
    const appSetup = createDrizzleSetup();
    const appOptions = {
      drizzleInstance: appSetup.drizzleInstance,
      drizzleTables: appSetup.drizzleTables,
      tag: 'original',
      closed: 0,
      sawSelf: false,
      onClose(): void {
        this.closed += 1;
        this.sawSelf = this.tag === 'original';
      },
    };
    const app = createApplication({
      plugins: [RuntimePlugin(), DatabasePlugin({ type: 'drizzle', options: appOptions })],
    });
    await app.start();
    await app.stop();
    expect(appOptions.closed).toBe(1);
    expect(appOptions.sawSelf).toBe(true);

    const directSetup = createDrizzleSetup();
    const directOptions = {
      drizzleInstance: directSetup.drizzleInstance,
      drizzleTables: directSetup.drizzleTables,
      tag: 'original',
      closed: 0,
      sawSelf: false,
      onClose(): void {
        this.closed += 1;
        this.sawSelf = this.tag === 'original';
      },
    };
    const adapter = new DrizzleAdapter(directOptions);
    await adapter.connect();
    await adapter.disconnect();
    expect(directOptions.closed).toBe(1);
    expect(directOptions.sawSelf).toBe(true);
  });

  it("rule 6: drizzleTables: {} starts and getRepository('x') fails with the unknown-entity error", async () => {
    const emptySetup = createDrizzleSetup();
    const emptyApp = createApplication({
      plugins: [
        RuntimePlugin(),
        DatabasePlugin({
          type: 'drizzle',
          options: {
            drizzleInstance: emptySetup.drizzleInstance,
            drizzleTables: {},
          },
        }),
      ],
    });
    await emptyApp.start();
    try {
      const db = emptyApp.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
      expect(() => db.getRepository('x')).toThrow(
        "Unknown entity 'x' for Drizzle adapter — register it in options.drizzleTables.",
      );
    } finally {
      await emptyApp.stop();
    }

    const controlSetup = createDrizzleSetup();
    const controlApp = createApplication({
      plugins: [
        RuntimePlugin(),
        DatabasePlugin({
          type: 'drizzle',
          options: {
            drizzleInstance: controlSetup.drizzleInstance,
            drizzleTables: { x: createFakeDrizzleTable('x') },
          },
        }),
      ],
    });
    await controlApp.start();
    try {
      const db = controlApp.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
      expect(db.getRepository('x')).toBeDefined();
    } finally {
      await controlApp.stop();
    }
  });

  it('rule 7: absent drizzleTables, null, and entries that are not tables are still refused', async () => {
    const absentSetup = createDrizzleSetup();
    const absentOptions = {
      drizzleInstance: absentSetup.drizzleInstance,
    } as unknown as DrizzleAdapterOptions;
    const absentApp = createApplication({
      plugins: [RuntimePlugin(), DatabasePlugin({ type: 'drizzle', options: absentOptions })],
    });
    const absentFailure = await rejectionOf(absentApp.start());
    expect(absentFailure.message).toBe(
      'DrizzleAdapter requires options.drizzleTables, a registry of real Drizzle table definitions.',
    );

    const nullSetup = createDrizzleSetup();
    const nullAdapter = new DrizzleAdapter({
      drizzleInstance: nullSetup.drizzleInstance,
      drizzleTables: null,
    } as unknown as DrizzleAdapterOptions);
    const nullFailure = await rejectionOf(nullAdapter.connect());
    expect(nullFailure).toBeInstanceOf(TypeError);
    expect(nullFailure.message).toBe('Cannot convert undefined or null to object');

    for (const entry of [null, 'not a table', 42] as const) {
      const setup = createDrizzleSetup();
      const adapter = new DrizzleAdapter({
        drizzleInstance: setup.drizzleInstance,
        drizzleTables: { bad: entry },
      });
      const entryFailure = await rejectionOf(adapter.connect());
      expect(entryFailure.message).toBe(
        "Drizzle table 'bad' must be a table definition; provide a proper Drizzle table definition in options.drizzleTables.",
      );
    }

    const validSetup = createDrizzleSetup();
    const validAdapter = new DrizzleAdapter({
      drizzleInstance: validSetup.drizzleInstance,
      drizzleTables: { good: createFakeDrizzleTable('good') },
    });
    await validAdapter.connect();
    expect(validAdapter.isReady()).toBe(true);
    await validAdapter.disconnect();
  });

  it('rule 8: every per-tenant Drizzle connection runs its own onClose once when that connection closes', async () => {
    const app = createApplication({
      plugins: [RuntimePlugin(), DatabasePlugin({ type: 'memory' })],
    });
    await app.start();
    try {
      const closed: string[] = [];
      const byTenant = new Map<string, ReturnType<typeof createTenantOptions>>();
      const store = createDatabaseTenantDataStore({
        maxOpen: 1,
        minOpenMs: 0,
        databases: (tenantId): DatabasePluginOptions => {
          const options = createTenantOptions(tenantId, closed);
          byTenant.set(tenantId, options);
          return { type: 'drizzle', options };
        },
      })(app.services) as DatabaseTenantDataStore;
      store.useIsolation({
        kind: 'database',
        resolveDatabase: (tenantId) => `tenant_${tenantId}`,
      });

      await store.create('a', 'Note', { id: '1' });
      expect(byTenant.get('a')?.closed).toBe(0);
      await store.create('b', 'Note', { id: '2' });
      expect(closed).toEqual(['a']);
      expect(byTenant.get('a')?.closed).toBe(1);
      expect(byTenant.get('b')?.closed).toBe(0);

      await store.close();
      expect(closed).toEqual(['a', 'b']);
      expect(byTenant.get('a')?.closed).toBe(1);
      expect(byTenant.get('b')?.closed).toBe(1);
    } finally {
      await app.stop();
    }
  });

  it('rule 9: another adapter type ignores onClose at runtime as an unknown option and the union refuses it at compile time', async () => {
    let calls = 0;
    const plugin = DatabasePlugin({
      type: 'memory',
      options: {
        // @ts-expect-error onClose is a Drizzle-only option; another arm takes DatabaseAdapterOptions.
        onClose: (): void => {
          calls += 1;
        },
      },
    });
    const app = createApplication({
      plugins: [RuntimePlugin(), plugin],
    });
    await app.start();
    await app.stop();
    expect(calls).toBe(0);

    // Positive control: the Drizzle arm does call the same option at stop.
    const drizzleSetup = createDrizzleSetup();
    let drizzleCalls = 0;
    const drizzleApp = createApplication({
      plugins: [
        RuntimePlugin(),
        DatabasePlugin({
          type: 'drizzle',
          options: {
            drizzleInstance: drizzleSetup.drizzleInstance,
            drizzleTables: drizzleSetup.drizzleTables,
            onClose: () => {
              drizzleCalls += 1;
            },
          },
        }),
      ],
    });
    await drizzleApp.start();
    await drizzleApp.stop();
    expect(drizzleCalls).toBe(1);
  });
});
