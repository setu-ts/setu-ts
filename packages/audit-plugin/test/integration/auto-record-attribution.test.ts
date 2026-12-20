/**
 * Attribution of recorded data changes (`record.dataChanges.attribute`)
 * through a REAL kernel app: the plugin installs one global
 * `audit-attribution` middleware that carries the request context object in
 * an async context, and the recording listener calls the application's
 * synchronous hook once per recorded row — with that context object inside a
 * request (a principal set by later-running authentication middleware is
 * visible) and with `undefined` outside any request.
 *
 * Proven here: an authenticated write through a route carries the hook's
 * `userId` and `metadata`; two concurrent requests parked mid-handler each
 * carry their own actor; a nested in-process dispatch attributes its own
 * handler's write to itself and a write below its onion to the outer request;
 * a write outside a request attributes nothing; the
 * hook's extra keys never override the framework's `action`, `resource`,
 * `resourceId`, `before`, `after` or `result`; a throwing or bad-shape hook
 * fails the write exactly like a storage failure — the row rolls back with
 * its audit row; `integrity` still verifies attributed entries; without
 * `attribute` no middleware is registered and entries are byte-identical to
 * the un-attributed shape; a runtime without `createAsyncContext` refuses at
 * start with `AuditAttributionUnavailableError`, and a non-function
 * `attribute` refuses when the factory is called.
 */
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { DatabasePlugin } from '@setu-ts/database-plugin';
import type { IDatabaseService } from '@setu-ts/database-plugin';
import { CAPABILITIES, PLUGIN_PRIORITY } from '@setu-ts/common';
import type {
  AuditEntry,
  IAsyncContext,
  IMiddlewareApi,
  IPlugin,
  IPluginContext,
  IRequestContext,
  IRuntimeServices,
  MiddlewareFunction,
  MiddlewareOptions,
} from '@setu-ts/common';
import {
  AuditAttributionUnavailableError,
  AuditPlugin,
  DatabaseAuditStorage,
  verifyAuditEntries,
} from '../../src/index.ts';
import type {
  AuditAttribution,
  AuditAttributionResult,
  AuditIntegrityOptions,
  IAuditDbClient,
} from '../../src/index.ts';
import type { AuditAttributionCarrier } from '../../src/recording/auto-record.ts';
import { applyAttribution } from '../../src/recording/auto-record.ts';

const SECRET = 'attribution-secret-that-is-at-least-32-bytes';
const KEYS: AuditIntegrityOptions['keys'] = { k1: SECRET };

interface Deferred {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
}

/** A one-shot gate: the request parks on `promise` until `resolve` fires. */
function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

interface Harness {
  readonly app: IKernelApplication;
  readonly db: IDatabaseService;
  /** A sibling storage over the SAME client: the read-back path under test. */
  readonly audit: DatabaseAuditStorage;
  /**
   * Opens a write gate for the named order BEFORE injecting its request:
   * the request parks mid-handler until `release(order)`, and `arrived`
   * resolves when it has parked.
   */
  openGate(order: string): void;
  /** Resolves when the named order's request has parked on its write gate. */
  arrived(order: string): Promise<void>;
  /** Releases the named order's request past its write gate. */
  release(order: string): void;
}

interface HarnessOptions {
  readonly attribute?: AuditAttribution;
  readonly integrity?: AuditIntegrityOptions;
  /**
   * Adds a global middleware at priority 5 — OUTSIDE the priority-15
   * `audit-attribution` onion — that writes the order named by
   * `x-early-order` before calling `next()`.
   */
  readonly earlyWrites?: boolean;
}

/**
 * Starts the real app: RuntimePlugin + memory DatabasePlugin + AuditPlugin
 * over a database storage whose client writes through the SAME memory
 * database the audit rows live in. One stub authentication middleware
 * (priority 300, the real band) reads `x-user-id`, and one POST /orders
 * route writes a watched entity — parking on a per-order gate first when
 * the test opened one, so two requests can be held mid-handler at once.
 */
async function startHarness(options: HarnessOptions): Promise<Harness> {
  // The client resolves the database service at CALL time through `app`:
  // the audit rows are written after `start()`, by which point the service
  // exists. The storage delegates its equality filters to the client's
  // WHERE, so the fake applies them exactly as the real database would.
  const client: IAuditDbClient = {
    insert: async (entity, row) => {
      await db().getRepository(entity).create(row);
    },
    select: async (entity, criteria) => {
      const rows = (await db().getRepository(entity).findAll()) as Record<string, unknown>[];
      if (criteria === undefined) return rows;
      return rows.filter((row) =>
        Object.entries(criteria).every(([key, value]) => row[key] === value),
      );
    },
  };
  function db(): IDatabaseService {
    return app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
  }
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      DatabasePlugin({ type: 'memory' }),
      AuditPlugin({
        storage: 'database',
        options: { client },
        ...(options.integrity === undefined ? {} : { integrity: options.integrity }),
        record: {
          dataChanges: {
            entities: ['orders'],
            ...(options.attribute === undefined ? {} : { attribute: options.attribute }),
          },
        },
      }),
    ],
  });
  // A stub of authentication middleware: the principal a REAL auth
  // middleware writes (priority 300, the same band), set AFTER the
  // attribution middleware (15) has installed the context — the situation
  // the carrier must survive by holding the context OBJECT.
  app.middleware.add(
    (rctx, next) => {
      const userId = rctx.request.headers.get('x-user-id');
      if (userId !== null) rctx.request.user = { id: userId };
      return next();
    },
    { priority: 300, name: 'auth' },
  );
  if (options.earlyWrites === true) {
    app.middleware.add(
      async (rctx, next) => {
        const early = rctx.request.headers.get('x-early-order');
        if (early !== null) {
          await db().getRepository<Record<string, unknown>>('orders').create({ id: early });
        }
        return next();
      },
      { priority: 5, name: 'early-write' },
    );
  }
  await app.start();

  const gates = new Map<string, Deferred>();
  const arrivedNotify = new Map<string, Deferred>();
  app.router.post('/orders', async (rctx) => {
    const order = rctx.request.headers.get('x-order') ?? '';
    const database = rctx.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
    // Resolves the gate the test opened for this order; an order without a
    // gate writes straight through.
    arrivedNotify.get(order)?.resolve();
    await gates.get(order)?.promise;
    await database.getRepository<Record<string, unknown>>('orders').create({
      id: order,
      by: rctx.request.user?.id,
    });
    return rctx.response.json({ ok: true });
  });
  return {
    app,
    db: db(),
    audit: new DatabaseAuditStorage({ client }),
    openGate: (order) => {
      gates.set(order, deferred());
      arrivedNotify.set(order, deferred());
    },
    arrived: (order) => (arrivedNotify.get(order) ?? deferred()).promise,
    release: (order) => gates.get(order)?.resolve(),
  };
}

/** The compiled global pipeline's stage names — `app.middleware` IS the kernel pipeline. */
function compiledStageNames(app: IKernelApplication): readonly string[] {
  return (
    app.middleware as IMiddlewareApi & { compiledNames(): readonly string[] }
  ).compiledNames();
}

/** The hook most tests configure: attribute to the request's principal, with the request id. */
function principalAttribution(seen: Array<IRequestContext | undefined>): AuditAttribution {
  return (request) => {
    seen.push(request);
    const userId = request?.request.user?.id;
    return {
      ...(userId === undefined ? {} : { userId }),
      ...(request === undefined ? {} : { metadata: { requestId: request.id } }),
    };
  };
}

describe('AuditPlugin record.dataChanges.attribute — through a real kernel app', () => {
  it('an authenticated write through a route carries the hook userId and metadata', async () => {
    const seen: Array<IRequestContext | undefined> = [];
    const harness = await startHarness({ attribute: principalAttribution(seen) });
    try {
      // The middleware is registered, under its diagnostic name.
      expect(compiledStageNames(harness.app)).toContain('audit-attribution');
      const res = await harness.app.inject({
        method: 'POST',
        url: '/orders',
        headers: { 'x-user-id': 'user-1', 'x-order': 'o1' },
      });
      expect(res.statusCode).toBe(200);
      // The hook ran ONCE, inside the request, and saw the principal the
      // auth middleware (300) set after the attribution middleware (15)
      // installed the context: the context OBJECT is carried, not a
      // snapshot taken before authentication ran.
      expect(seen).toHaveLength(1);
      expect(seen[0]?.request.user?.id).toBe('user-1');
      const entries = await harness.audit.query({ resource: 'orders' });
      expect(entries).toHaveLength(1);
      expect(entries[0]?.userId).toBe('user-1');
      expect(entries[0]?.metadata).toEqual({ requestId: seen[0]?.id });
      // The framework's own fields are still the write's.
      expect(entries[0]).toMatchObject({
        action: 'create',
        resource: 'orders',
        resourceId: 'o1',
        result: 'success',
        after: { id: 'o1', by: 'user-1' },
      });
    } finally {
      await harness.app.stop();
    }
  });

  it('two concurrent requests parked mid-handler each carry their own actor', async () => {
    const principalsByRequestId = new Map<string, string>();
    const harness = await startHarness({
      attribute: (request) => {
        const userId = request?.request.user?.id;
        if (request !== undefined && userId !== undefined) {
          principalsByRequestId.set(request.id, userId);
        }
        return {
          ...(userId === undefined ? {} : { userId }),
          ...(request === undefined ? {} : { metadata: { requestId: request.id } }),
        };
      },
    });
    try {
      // Open both write gates BEFORE injecting, so the two requests park
      // mid-handler BEFORE their write: two live request contexts at once,
      // the interleaving a snapshot-based carrier would cross.
      harness.openGate('a1');
      harness.openGate('b1');
      const inFlight = [
        harness.app.inject({
          method: 'POST',
          url: '/orders',
          headers: { 'x-user-id': 'alice', 'x-order': 'a1' },
        }),
        harness.app.inject({
          method: 'POST',
          url: '/orders',
          headers: { 'x-user-id': 'bob', 'x-order': 'b1' },
        }),
      ];
      await Promise.all([harness.arrived('a1'), harness.arrived('b1')]);
      harness.release('a1');
      harness.release('b1');
      const responses = await Promise.all(inFlight);
      expect(responses.map((response) => response.statusCode)).toEqual([200, 200]);
      // The hook saw TWO distinct request contexts.
      expect(principalsByRequestId.size).toBe(2);
      const entries = await harness.audit.query({ resource: 'orders' });
      expect(entries).toHaveLength(2);
      const byOrder = new Map(entries.map((entry) => [entry.resourceId, entry]));
      expect(byOrder.get('a1')?.userId).toBe('alice');
      expect(byOrder.get('b1')?.userId).toBe('bob');
      // Each row's actor and request id come from the SAME request — no
      // crossover between the two interleaved contexts.
      for (const entry of entries) {
        const requestId = entry.metadata?.['requestId'];
        if (typeof requestId !== 'string') {
          throw new Error(`entry for ${entry.resourceId} carries no requestId metadata`);
        }
        expect(principalsByRequestId.get(requestId)).toBe(entry.userId);
      }
    } finally {
      await harness.app.stop();
    }
  });

  it('a nested in-process dispatch attributes inside its own onion and inherits outside it', async () => {
    const harness = await startHarness({
      attribute: (request) => {
        const userId = request?.request.user?.id;
        return userId === undefined ? {} : { userId };
      },
      earlyWrites: true,
    });
    try {
      // A route that dispatches a second request in-process from its
      // handler, as a different user, whose priority-5 middleware writes
      // `n-early` and whose handler writes `n-inner`.
      harness.app.router.post('/outer', async (rctx) => {
        if (harness.app.dispatch === undefined) throw new Error('the kernel app has no dispatch');
        const inner = await harness.app.dispatch(
          new Request('http://localhost/orders', {
            method: 'POST',
            headers: {
              'x-user-id': 'inner-user',
              'x-order': 'n-inner',
              'x-early-order': 'n-early',
            },
          }),
        );
        return rctx.response.json({ inner: inner.status });
      });
      const res = await harness.app.inject({
        method: 'POST',
        url: '/outer',
        headers: { 'x-user-id': 'outer-user' },
      });
      expect(res.statusCode).toBe(200);
      const entries = await harness.audit.query({ resource: 'orders' });
      const byOrder = new Map(entries.map((entry) => [entry.resourceId, entry]));
      // Inside the inner dispatch's own onion: its own request and actor.
      expect(byOrder.get('n-inner')?.userId).toBe('inner-user');
      // Outside it (priority 5, before the inner context is installed): the
      // OUTER request's context, still current in the outer handler.
      expect(byOrder.get('n-early')?.userId).toBe('outer-user');
    } finally {
      await harness.app.stop();
    }
  });

  it('a write outside any request hands the hook undefined and attributes nothing', async () => {
    const seen: Array<IRequestContext | undefined> = [];
    const harness = await startHarness({ attribute: principalAttribution(seen) });
    try {
      // A job, a script, a lifecycle-hook write: no request is in progress.
      await harness.db.getRepository<Record<string, unknown>>('orders').create({ id: 'o-direct' });
      expect(seen).toEqual([undefined]);
      const entries = await harness.audit.query({ resource: 'orders' });
      expect(entries).toHaveLength(1);
      expect(entries[0]?.userId).toBeUndefined();
      expect(entries[0]?.metadata).toBeUndefined();
    } finally {
      await harness.app.stop();
    }
  });

  it('the hook cannot override action, resource, resourceId, before, after or result', async () => {
    // Extra keys beside userId/metadata — what a hook that tries to take
    // over the entry returns. A non-literal object, so the extra keys pass
    // the declared return type exactly as they would from JavaScript.
    const hostile = {
      userId: 'hook-user',
      metadata: { requestId: 'hook-request' },
      action: 'hijacked',
      resource: 'hijacked',
      resourceId: 'hijacked',
      before: { hijacked: true },
      after: { hijacked: true },
      result: 'failure',
    };
    const harness = await startHarness({ attribute: () => hostile });
    try {
      await harness.db
        .getRepository<Record<string, unknown>>('orders')
        .create({ id: 'o1', total: 7 });
      const entries = await harness.audit.query({ resource: 'orders' });
      expect(entries).toHaveLength(1);
      // Every framework field is the write's, not the hook's.
      expect(entries[0]).toMatchObject({
        action: 'create',
        resource: 'orders',
        resourceId: 'o1',
        result: 'success',
        after: { id: 'o1', total: 7 },
      });
      // The hook's `before` never reaches the entry: a create carries none.
      expect(entries[0]?.before).toBeUndefined();
      // Only the two attributed fields are taken from the hook.
      expect(entries[0]?.userId).toBe('hook-user');
      expect(entries[0]?.metadata).toEqual({ requestId: 'hook-request' });
    } finally {
      await harness.app.stop();
    }
  });

  it('without attribute no middleware is registered and the entry shape is unchanged', async () => {
    const harness = await startHarness({});
    try {
      // No middleware at all: the compiled pipeline holds no
      // audit-attribution stage, and no async context was created.
      expect(compiledStageNames(harness.app)).not.toContain('audit-attribution');
      const res = await harness.app.inject({
        method: 'POST',
        url: '/orders',
        headers: { 'x-user-id': 'carol', 'x-order': 'o1' },
      });
      expect(res.statusCode).toBe(200);
      const entries = await harness.audit.query({ resource: 'orders' });
      expect(entries).toHaveLength(1);
      const entry = entries[0];
      if (entry === undefined) throw new Error('no entry was recorded');
      // Byte-identical to the un-attributed shape: exactly the create
      // fields — no userId (even though the request WAS authenticated), no
      // metadata, no integrity stamp. The JSON round trip drops the
      // undefined-valued keys the database read-back maps in, so the key
      // set here is exactly what the record carries.
      const stored: Record<string, unknown> = JSON.parse(JSON.stringify(entry)) as Record<
        string,
        unknown
      >;
      expect(Object.keys(stored).sort()).toEqual([
        'action',
        'after',
        'id',
        'resource',
        'resourceId',
        'result',
        'timestamp',
      ]);
      const { id, timestamp, ...rest } = entry;
      expect(id).toBeTruthy();
      expect(typeof timestamp).toBe('number');
      expect(rest).toEqual({
        action: 'create',
        resource: 'orders',
        resourceId: 'o1',
        result: 'success',
        after: { id: 'o1', by: 'carol' },
      });
    } finally {
      await harness.app.stop();
    }
  });

  it('an attributed entry still verifies with integrity configured', async () => {
    const seen: Array<IRequestContext | undefined> = [];
    const harness = await startHarness({
      attribute: principalAttribution(seen),
      integrity: { keys: KEYS, current: 'k1' },
    });
    try {
      const res = await harness.app.inject({
        method: 'POST',
        url: '/orders',
        headers: { 'x-user-id': 'user-1', 'x-order': 'o1' },
      });
      expect(res.statusCode).toBe(200);
      const entries = await harness.audit.query({ resource: 'orders' });
      expect(entries).toHaveLength(1);
      // Redaction and integrity apply as for every entry: the signed,
      // attributed trail verifies.
      expect(entries[0]?.integrity?.keyId).toBe('k1');
      expect((await verifyAuditEntries(entries, KEYS)).valid).toBe(true);
      expect(entries[0]?.userId).toBe('user-1');
    } finally {
      await harness.app.stop();
    }
  });
});

describe('AuditPlugin record.dataChanges.attribute — a failing hook rolls the write back', () => {
  it('a throwing hook rejects the write and removes the row with its audit row', async () => {
    const harness = await startHarness({
      attribute: () => {
        throw new Error('attribute exploded');
      },
    });
    try {
      const orders = harness.db.getRepository<Record<string, unknown>>('orders');
      // The rejection propagates unchanged, exactly like a storage failure.
      await expect(orders.create({ id: 'o1' })).rejects.toThrow('attribute exploded');
      // The change rolled back with its (failed) audit row: neither survives.
      expect(await orders.findById('o1')).toBeNull();
      expect(await harness.audit.query()).toHaveLength(0);
    } finally {
      await harness.app.stop();
    }
  });

  it('a function with a callable then fails synchronously and detaches its rejection', async () => {
    // A FUNCTION with a callable `then` is a thenable: its rejection must be
    // detached (no unhandled rejection) and the write must fail with the
    // thenable TypeError — not the object-shape one that would skip the
    // detach.
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    const harness = await startHarness({
      attribute: (() => {
        const rejected = Promise.reject(new Error('callable-thenable-rejection'));
        const fn = (() => undefined) as (() => void) & { then?: unknown };
        fn.then = (onFulfilled?: unknown, onRejected?: unknown) =>
          rejected.then(onFulfilled as never, onRejected as never);
        return fn;
      }) as unknown as AuditAttribution,
    });
    try {
      const orders = harness.db.getRepository<Record<string, unknown>>('orders');
      await expect(orders.create({ id: 'o1' })).rejects.toThrow(
        'audit record.dataChanges.attribute must return synchronously',
      );
      expect(await orders.findById('o1')).toBeNull();
      expect(await harness.audit.query()).toHaveLength(0);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await harness.app.stop();
    }
  });

  it('a then whose return value is a non-native thenable is never called', async () => {
    // `{ then() { return { async then() { throw } } } }`: draining the
    // returned value's own `then` would CREATE a rejected promise. The
    // write still fails synchronously and nothing is left unhandled.
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    const harness = await startHarness({
      attribute: (() => {
        const returned: Record<string, unknown> = {
          // The compiled shape of `async then() { throw }`: a `then` that
          // RETURNS a rejected promise.
          then(): Promise<void> {
            return Promise.reject(new Error('nested-then-created-rejection'));
          },
        };
        return { then: () => returned } as unknown as AuditAttributionResult;
      }) as unknown as AuditAttribution,
    });
    try {
      const orders = harness.db.getRepository<Record<string, unknown>>('orders');
      await expect(orders.create({ id: 'o-nested' })).rejects.toThrow(
        'audit record.dataChanges.attribute must return synchronously',
      );
      expect(await harness.audit.query()).toHaveLength(0);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await harness.app.stop();
    }
  });

  it('a then returning a rejected promise from another realm leaves nothing unhandled', async () => {
    // A GENUINE promise from a `node:vm` context fails `instanceof Promise`
    // in this realm; its rejection must still be detached.
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    const harness = await startHarness({
      attribute: (() => {
        const foreign: unknown = runInNewContext("Promise.reject(new Error('cross-realm'))");
        expect(foreign instanceof Promise).toBe(false);
        return { then: () => foreign } as unknown as AuditAttributionResult;
      }) as unknown as AuditAttribution,
    });
    try {
      const orders = harness.db.getRepository<Record<string, unknown>>('orders');
      await expect(orders.create({ id: 'o1' })).rejects.toThrow(
        'audit record.dataChanges.attribute must return synchronously',
      );
      expect(await orders.findById('o1')).toBeNull();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await harness.app.stop();
    }
  });

  it('a two-level shape whose inner then returns a rejected promise leaks nothing', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    const harness = await startHarness({
      attribute: (() => {
        const inner = {
          then(_onFulfilled?: unknown, _onRejected?: unknown): Promise<never> {
            return Promise.reject(new Error('two-level-inner-rejection'));
          },
        };
        return {
          then: (onFulfilled?: unknown, onRejected?: unknown) =>
            (inner as { then: (...args: unknown[]) => Promise<never> }).then(
              onFulfilled,
              onRejected,
            ),
        } as unknown as AuditAttributionResult;
      }) as unknown as AuditAttribution,
    });
    try {
      const orders = harness.db.getRepository<Record<string, unknown>>('orders');
      await expect(orders.create({ id: 'o-two-level' })).rejects.toThrow(
        'audit record.dataChanges.attribute must return synchronously',
      );
      expect(await harness.audit.query()).toHaveLength(0);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await harness.app.stop();
    }
  });

  it('an object whose async then throws fails synchronously with nothing unhandled', async () => {
    // The `then` call returns a promise when `then` is `async`; that hidden
    // promise rejects, and the one-level detach must handle it.
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    const harness = await startHarness({
      attribute: (() => ({
        // A `then` that RETURNS a rejected promise (what an `async then`
        // that throws compiles to).
        then(): Promise<void> {
          return Promise.reject(new Error('async-then-throws'));
        },
      })) as unknown as AuditAttribution,
    });
    try {
      const orders = harness.db.getRepository<Record<string, unknown>>('orders');
      await expect(orders.create({ id: 'o2' })).rejects.toThrow(
        'audit record.dataChanges.attribute must return synchronously',
      );
      expect(await orders.findById('o2')).toBeNull();
      expect(await harness.audit.query()).toHaveLength(0);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await harness.app.stop();
    }
  });

  it('a plain function fails with the object-shape TypeError', async () => {
    // A function WITHOUT a callable `then` is not a thenable: it is refused
    // as the non-object it is.
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    const harness = await startHarness({
      attribute: (() => (): void => undefined) as unknown as AuditAttribution,
    });
    try {
      const orders = harness.db.getRepository<Record<string, unknown>>('orders');
      await expect(orders.create({ id: 'o3' })).rejects.toThrow(
        'audit record.dataChanges.attribute must return an object',
      );
      expect(await harness.audit.query()).toHaveLength(0);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await harness.app.stop();
    }
  });

  it('a hook returning a Promise fails the write and records nothing', async () => {
    // An `async` hook reached from JavaScript returns a thenable: the hook
    // must return synchronously. The write fails with the naming TypeError,
    // nothing is recorded, and the detached rejection is NOT unhandled (the
    // suite would report an unhandled rejection otherwise).
    const harness = await startHarness({
      attribute: (() => Promise.resolve({ userId: 'late-actor' })) as unknown as AuditAttribution,
    });
    try {
      const orders = harness.db.getRepository<Record<string, unknown>>('orders');
      await expect(orders.create({ id: 'o1' })).rejects.toThrow(
        'audit record.dataChanges.attribute must return synchronously',
      );
      expect(await orders.findById('o1')).toBeNull();
      expect(await harness.audit.query()).toHaveLength(0);
    } finally {
      await harness.app.stop();
    }
  });

  it('a hook returning a rejected Promise fails the write and leaves no unhandled rejection', async () => {
    // A native Promise: refused with the naming error, nothing recorded.
    const harness = await startHarness({
      attribute: (() => Promise.reject(new Error('late failure'))) as unknown as AuditAttribution,
    });
    try {
      const orders = harness.db.getRepository<Record<string, unknown>>('orders');
      await expect(orders.create({ id: 'o1' })).rejects.toThrow(
        'audit record.dataChanges.attribute must return synchronously',
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(await orders.findById('o1')).toBeNull();
      expect(await harness.audit.query()).toHaveLength(0);
    } finally {
      await harness.app.stop();
    }
  });

  it('a thenable whose then throws still fails the write with the naming error', async () => {
    const thenable = {
      then(): never {
        throw new Error('then exploded');
      },
    };
    const harness = await startHarness({
      attribute: (() => thenable) as unknown as AuditAttribution,
    });
    try {
      const orders = harness.db.getRepository<Record<string, unknown>>('orders');
      await expect(orders.create({ id: 'o1' })).rejects.toThrow(
        'audit record.dataChanges.attribute must return synchronously',
      );
      expect(await orders.findById('o1')).toBeNull();
    } finally {
      await harness.app.stop();
    }
  });

  it('a thenable with no catch wrapping a rejection leaves no unhandled rejection', async () => {
    // Only `then` is available on this shape, so the handler must be
    // attached through it; without that the rejection surfaces as an
    // unhandled rejection, which fails this suite.
    // The rejection is created inside the hook, so nothing but the
    // handler under test can observe it before it is handled.
    const harness = await startHarness({
      attribute: (() => {
        const rejected = Promise.reject(new Error('bare thenable failure'));
        return { then: rejected.then.bind(rejected) };
      }) as unknown as AuditAttribution,
    });
    try {
      const orders = harness.db.getRepository<Record<string, unknown>>('orders');
      await expect(orders.create({ id: 'o1' })).rejects.toThrow(
        'audit record.dataChanges.attribute must return synchronously',
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(await orders.findById('o1')).toBeNull();
    } finally {
      await harness.app.stop();
    }
  });

  it('a then getter that throws still fails the write with the naming error', async () => {
    const hostile = {
      get then(): never {
        throw new Error('getter exploded');
      },
    };
    const harness = await startHarness({
      attribute: (() => hostile) as unknown as AuditAttribution,
    });
    try {
      const orders = harness.db.getRepository<Record<string, unknown>>('orders');
      await expect(orders.create({ id: 'o1' })).rejects.toThrow(
        'audit record.dataChanges.attribute must return synchronously',
      );
      expect(await orders.findById('o1')).toBeNull();
    } finally {
      await harness.app.stop();
    }
  });

  // The shapes a JavaScript caller can hand over despite the declared
  // return type. Each fails the write with a TypeError naming the hook and
  // the bad field, never the value.
  const badResults: readonly {
    readonly what: string;
    readonly value: unknown;
    readonly message: RegExp;
    readonly neverEchoes?: string;
  }[] = [
    { what: 'undefined', value: undefined, message: /must return an object/ },
    { what: 'null', value: null, message: /must return an object/ },
    { what: 'a string', value: 'u1', message: /must return an object/, neverEchoes: 'u1' },
    { what: 'a number', value: 42, message: /must return an object/, neverEchoes: '42' },
    {
      what: 'a non-string userId',
      value: { userId: 42 },
      message: /non-string userId/,
      neverEchoes: '42',
    },
    {
      what: 'a null userId',
      value: { userId: null },
      message: /non-string userId/,
    },
    {
      what: 'an array metadata',
      value: { metadata: [] },
      message: /not a plain object/,
    },
    {
      what: 'a string metadata',
      value: { metadata: 'nope' },
      message: /not a plain object/,
      neverEchoes: 'nope',
    },
  ];

  for (const bad of badResults) {
    it(`fails the write when the hook returns ${bad.what}`, async () => {
      const harness = await startHarness({
        // The declared return type is AuditAttributionResult; these arms are
        // the shapes a JavaScript caller can hand over anyway.
        attribute: () => bad.value as AuditAttributionResult,
      });
      try {
        const orders = harness.db.getRepository<Record<string, unknown>>('orders');
        const failure: unknown = await orders
          .create({ id: 'o1' })
          .catch((caught: unknown) => caught);
        expect(failure).toBeInstanceOf(TypeError);
        const message = (failure as Error).message;
        expect(message).toMatch(bad.message);
        // The message names the hook and the field, never the value.
        expect(message).toContain('record.dataChanges.attribute');
        if (bad.neverEchoes !== undefined) expect(message).not.toContain(bad.neverEchoes);
        // Rolled back with its audit row: neither survives.
        expect(await orders.findById('o1')).toBeNull();
        expect(await harness.audit.query()).toHaveLength(0);
      } finally {
        await harness.app.stop();
      }
    });
  }
});

describe('AuditPlugin record.dataChanges.attribute — refusals and wiring', () => {
  it('refuses to start when the runtime has no createAsyncContext', async () => {
    const app = createApplication({
      plugins: [runtimeWithoutAsyncContext(), auditPluginWithAttribution()],
    });
    let error: unknown;
    try {
      await app.start();
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(AuditAttributionUnavailableError);
    expect((error as Error).name).toBe('AuditAttributionUnavailableError');
    expect((error as Error).message).toBe(
      'audit record.dataChanges.attribute needs a runtime with createAsyncContext (AsyncLocalStorage); register the @setu-ts/runtime plugin for this platform',
    );
  });

  it('refuses a non-function attribute when the factory is called', () => {
    for (const attribute of [42, 'u1', null, true]) {
      expect(() =>
        AuditPlugin({
          record: {
            // @ts-expect-error — a JavaScript caller can pass a non-function.
            dataChanges: { entities: ['orders'], attribute },
          },
        }),
      ).toThrow(TypeError);
    }
    // A valid hook constructs.
    expect(
      AuditPlugin({ record: { dataChanges: { entities: ['orders'], attribute: () => ({}) } } })
        .name,
    ).toBe('audit-plugin');
  });

  it('registers exactly one audit-attribution middleware at priority 15 only when configured', () => {
    // With `attribute`: ONE global middleware, named and banded.
    const withCarrier = makeRegisterContext(true);
    AuditPlugin({
      storage: 'database',
      options: { client: stubClient() },
      record: { dataChanges: { entities: ['orders'], attribute: () => ({}) } },
    }).register(withCarrier.ctx);
    expect(withCarrier.middleware).toHaveLength(1);
    expect(withCarrier.middleware[0]?.options).toEqual({ priority: 15, name: 'audit-attribution' });
    expect(typeof withCarrier.middleware[0]?.fn).toBe('function');

    // Without `attribute`: no middleware, no async context — nothing created.
    const withoutCarrier = makeRegisterContext(true);
    AuditPlugin({
      storage: 'database',
      options: { client: stubClient() },
      record: { dataChanges: { entities: ['orders'] } },
    }).register(withoutCarrier.ctx);
    expect(withoutCarrier.middleware).toHaveLength(0);
  });

  it('the registered middleware carries the request context object through the pipeline', async () => {
    const wired = makeRegisterContext(true);
    AuditPlugin({
      storage: 'database',
      options: { client: stubClient() },
      record: { dataChanges: { entities: ['orders'], attribute: () => ({}) } },
    }).register(wired.ctx);
    const stage = wired.middleware[0]?.fn;
    if (stage === undefined) throw new Error('the middleware was not registered');
    // The middleware's body installs the request context into the async
    // context and runs the rest of the pipeline inside it.
    const fakeRequestContext = { marker: 'request' } as unknown as IRequestContext;
    await stage(fakeRequestContext, (): Promise<void> => Promise.resolve());
    expect(wired.installed).toEqual([fakeRequestContext]);
  });
});

describe('applyAttribution — the merge seam', () => {
  /** An empty entry in the mutable shape `recordDataChange` builds. */
  function emptyEntry(): { -readonly [Key in keyof AuditEntry]: AuditEntry[Key] } {
    return { action: 'create', resource: 'orders', result: 'success' };
  }

  const requestSentinel = { marker: 'sentinel' } as unknown as IRequestContext;

  /** A carrier whose hook returns a fixed value and records what it saw. */
  function carrierOf(result: unknown): {
    readonly carrier: AuditAttributionCarrier;
    readonly saw: Array<IRequestContext | undefined>;
  } {
    const saw: Array<IRequestContext | undefined> = [];
    return {
      saw,
      carrier: {
        attribute: (request) => {
          saw.push(request);
          return result as AuditAttributionResult;
        },
        context: {
          run: <R>(_value: IRequestContext, fn: () => R): R => fn(),
          get: () => requestSentinel,
        },
      },
    };
  }

  it('calls the hook once with the async context value and merges userId and metadata', () => {
    const entry = emptyEntry();
    const { carrier, saw } = carrierOf({ userId: 'u1', metadata: { a: 1 } });
    applyAttribution(entry, carrier);
    expect(saw).toEqual([requestSentinel]);
    expect(entry.userId).toBe('u1');
    expect(entry.metadata).toEqual({ a: 1 });
    // The framework fields are untouched.
    expect(entry).toMatchObject({ action: 'create', resource: 'orders', result: 'success' });
  });

  it('merges nothing when the result carries neither field', () => {
    // An array IS an object, so it is accepted — it simply carries neither
    // attributed field, exactly like `{}`.
    for (const result of [{}, [], { userId: undefined, metadata: undefined }]) {
      const entry = emptyEntry();
      applyAttribution(entry, carrierOf(result).carrier);
      expect(entry.userId).toBeUndefined();
      expect(entry.metadata).toBeUndefined();
    }
  });

  it('merges each field on its own', () => {
    const onlyUser = emptyEntry();
    applyAttribution(onlyUser, carrierOf({ userId: 'u1' }).carrier);
    expect(onlyUser.userId).toBe('u1');
    expect(onlyUser.metadata).toBeUndefined();

    const onlyMetadata = emptyEntry();
    applyAttribution(onlyMetadata, carrierOf({ metadata: { a: 1 } }).carrier);
    expect(onlyMetadata.userId).toBeUndefined();
    expect(onlyMetadata.metadata).toEqual({ a: 1 });
  });

  it('reads each field once, so a getter cannot pass the check and then change', () => {
    // A getter that answers a string while checked and an object once read
    // again: read once, the checked value is the recorded one.
    let userIdReads = 0;
    let metadataReads = 0;
    const shifty = {
      get userId(): unknown {
        userIdReads += 1;
        return userIdReads === 1 ? 'u1' : { evil: true };
      },
      get metadata(): unknown {
        metadataReads += 1;
        return metadataReads === 1 ? { a: 1 } : 'not-an-object';
      },
    };
    const entry = emptyEntry();
    applyAttribution(entry, carrierOf(shifty).carrier);
    expect(entry.userId).toBe('u1');
    expect(entry.metadata).toEqual({ a: 1 });
    expect([userIdReads, metadataReads]).toEqual([1, 1]);
  });

  it('does nothing at all without a carrier', () => {
    const entry = emptyEntry();
    applyAttribution(entry, undefined);
    expect(entry.userId).toBeUndefined();
    expect(entry.metadata).toBeUndefined();
    expect(entry).toMatchObject({ action: 'create', resource: 'orders', result: 'success' });
  });

  it('refuses a non-object result and a wrong-shaped field, naming the hook and the field', () => {
    const refusals: readonly { readonly value: unknown; readonly message: RegExp }[] = [
      { value: undefined, message: /must return an object/ },
      { value: null, message: /must return an object/ },
      { value: 'u1', message: /must return an object/ },
      { value: 42, message: /must return an object/ },
      { value: { userId: 42 }, message: /returned a non-string userId/ },
      { value: { userId: null }, message: /returned a non-string userId/ },
      { value: { metadata: [] }, message: /metadata that is not a plain object/ },
      { value: { metadata: 'nope' }, message: /metadata that is not a plain object/ },
      { value: { metadata: new Date(0) }, message: /metadata that is not a plain object/ },
    ];
    for (const refusal of refusals) {
      const entry = emptyEntry();
      const failure: unknown = (() => {
        try {
          applyAttribution(entry, carrierOf(refusal.value).carrier);
          return undefined;
        } catch (caught: unknown) {
          return caught;
        }
      })();
      expect(failure).toBeInstanceOf(TypeError);
      const message = (failure as Error).message;
      expect(message).toMatch(refusal.message);
      // The message names the hook, never the rejected value.
      expect(message).toContain('record.dataChanges.attribute');
      expect(message).not.toContain('nope');
      // Nothing merged on a refusal.
      expect(entry.userId).toBeUndefined();
      expect(entry.metadata).toBeUndefined();
    }
  });
});

// ── Test doubles ────────────────────────────────────────────────────────────

/** The plugin options the refusal test wires, with an attribute hook. */
function auditPluginWithAttribution(): IPlugin {
  return AuditPlugin({
    storage: 'database',
    options: { client: stubClient() },
    record: { dataChanges: { entities: ['orders'], attribute: () => ({}) } },
  });
}

/** A structural audit client stub — the refusal fires before any write. */
function stubClient(): IAuditDbClient {
  return {
    insert: () => Promise.resolve(),
    select: () => Promise.resolve([]),
  };
}

/**
 * A plugin providing a runtime double WITHOUT `createAsyncContext` — the
 * platform class `AuditAttributionUnavailableError` exists for.
 */
function runtimeWithoutAsyncContext(): IPlugin {
  const runtime = makeRuntime();
  return {
    name: 'runtime-without-async-context',
    version: '0.0.0',
    provides: [CAPABILITIES.RUNTIME],
    priority: PLUGIN_PRIORITY.HIGHEST,
    register(ctx: IPluginContext): void {
      ctx.services.register(CAPABILITIES.RUNTIME, runtime);
    },
  };
}

/** A minimal runtime double without `createAsyncContext`. */
function makeRuntime(): IRuntimeServices {
  return {
    platform: () => 'node' as never,
    version: () => '1.0.0',
    hostname: () => 'localhost',
    uuid: () => 'test-uuid',
    randomBytes: () => new Uint8Array(),
    subtle: {} as SubtleCrypto,
    now: () => 1700000000000,
    hrtime: () => 0,
    setTimeout: () => 1 as never,
    clearTimeout: () => {},
    setInterval: () => 2 as never,
    clearInterval: () => {},
    env: {},
    exit: () => {
      throw new Error('exit');
    },
  };
}

/** What the fake plugin context records about middleware registration. */
interface RecordedMiddleware {
  readonly fn: MiddlewareFunction;
  readonly options?: MiddlewareOptions;
}

/**
 * A fake plugin context recording `middleware.add` calls and the request
 * contexts the plugin's middleware installs, with enough of the registry
 * and lifecycle for `AuditPlugin.register` to run. `withAsyncContext` decides
 * whether the runtime double provides `createAsyncContext` at all.
 */
function makeRegisterContext(withAsyncContext: boolean): {
  readonly ctx: IPluginContext;
  readonly middleware: RecordedMiddleware[];
  readonly installed: unknown[];
} {
  const middleware: RecordedMiddleware[] = [];
  const installed: unknown[] = [];
  const runtime: IRuntimeServices = {
    ...makeRuntime(),
    ...(withAsyncContext
      ? {
          createAsyncContext: <T>(): IAsyncContext<T> => ({
            run: <R>(value: T, fn: () => R): R => {
              installed.push(value);
              return fn();
            },
            get: (): T | undefined => undefined,
          }),
        }
      : {}),
  };
  const services = new Map<string, unknown>([[CAPABILITIES.RUNTIME, runtime]]);
  const ctx = {
    services: {
      get: (token: string) => services.get(token),
      has: (token: string) => services.has(token),
      register: (token: string, service: unknown) => {
        services.set(token, service);
      },
    },
    runtime,
    middleware: {
      add: (fn: MiddlewareFunction, options?: MiddlewareOptions) => {
        middleware.push(options === undefined ? { fn } : { fn, options });
      },
    },
    health: { register: () => {} },
    lifecycle: {
      onInit: () => {},
      onClose: () => {},
    },
  } as unknown as IPluginContext;
  return { ctx, middleware, installed };
}
