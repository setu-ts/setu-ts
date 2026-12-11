/**
 * CachePlugin — registers an {@linkcode ICacheStore} under
 * `CAPABILITIES.CACHE`.
 *
 * Supports Memory, Redis, Noop, and application-built (`'custom'`) backends.
 * The Memory backend is the default and requires zero external dependencies.
 *
 * @module
 */
import type {
  CapabilityToken,
  ConnectionErrorReporter,
  ICacheDiagnosticsSource,
  ICacheStore,
  IPlugin,
  IPluginContext,
  IRuntimeServices,
  ITransactionScope,
} from '@setu-ts/common';
import {
  CAPABILITIES,
  createCachedProbe,
  createCapabilityToken,
  createConnectionErrorReporter,
  PLUGIN_PRIORITY,
  resolveProbeTiming,
} from '@setu-ts/common';
import type { CachePluginOptions, CacheStoreOptions } from '../interfaces/index.ts';
import type { CacheStore } from '../stores/cache-store.ts';
import { MemoryStore } from '../stores/memory-store.ts';
import { RedisStore, resolveCommandTimeoutMs } from '../stores/redis-store.ts';
import { NoopStore } from '../stores/noop-store.ts';
import { CustomStore } from '../stores/custom-store.ts';
import type { CacheSwrRuntime } from '../services/cache-service.ts';
import {
  attachCacheCollector,
  CacheService,
  detachCacheCollector,
} from '../services/cache-service.ts';
import {
  CacheObservationCollector,
  compileCacheDiagnosticsAlias,
  createCacheDiagnosticsSource,
} from '../diagnostics/cache-observations.ts';
import { VERSION } from '../version.ts';
import { classifyTtl } from '../utils/ttl.ts';

/** Default store backend when none is specified. */
const DEFAULT_STORE = 'memory';

/** Plugin name — matches the package name without the scope. */
const PLUGIN_NAME = 'cache-plugin';

/** Default key prefix when none is configured. */
const DEFAULT_PREFIX = '';

/**
 * Creates the CachePlugin.
 *
 * Registers an {@linkcode ICacheStore} under `CAPABILITIES.CACHE` (or
 * `cache.<name>` when a custom name is provided for multi-cache setups).
 *
 * @example
 * ```typescript
 * import { CachePlugin } from '@setu-ts/cache-plugin';
 *
 * // Memory store (default)
 * app.register(CachePlugin());
 *
 * // Redis store with URL
 * app.register(CachePlugin({
 *   store: 'redis',
 *   options: { url: 'redis://localhost:6379', prefix: 'myapp:' },
 * }));
 *
 * // Named cache instance
 * app.register(CachePlugin({ name: 'session', options: { maxSize: 500 } }));
 *
 * // Application-built store (custom arm); the app owns its lifecycle
 * app.register(CachePlugin({ store: 'custom', options: { store: myStore } }));
 * ```
 * @param options - Plugin configuration
 * @returns The plugin instance
 * @since 0.1.0
 */
export function CachePlugin(options?: CachePluginOptions): IPlugin {
  const storeType = options?.store ?? DEFAULT_STORE;
  const instanceName = options?.name ?? 'default';
  const storeOptions = buildStoreOptions(options?.options);
  // M101a V8-5: refused here, before any application exists, rather than at
  // `start()` where the store is built.
  if (storeType === 'redis') resolveCommandTimeoutMs(storeOptions.commandTimeoutMs);
  // V13-294: a non-finite default TTL is refused before any application exists.
  classifyTtl(storeOptions.defaultTtl);
  // M148 §3.9: the 'custom' arm wraps an application-built store — required
  // on it, refused on every other arm — checked here, before any application
  // exists, like the two checks above.
  if (storeType === 'custom') customStoreOf(storeOptions);
  if (storeOptions.store !== undefined && storeType !== 'custom') {
    throw new TypeError(
      `CachePlugin options.store is accepted only with store: 'custom', not '${storeType}'`,
    );
  }
  // M98i: validated here, before any application exists.
  const diagnosticsAlias =
    options?.diagnostics === undefined ? null : compileCacheDiagnosticsAlias(options.diagnostics);

  // M148 D27: the transaction-scope token this instance defers through —
  // the bare capability by default, the application's named token when one
  // is configured. Checked HERE, before any application exists, like the
  // checks above: a malformed name throws TypeError from
  // `createCapabilityToken` rather than at the first cache call.
  const transactionScopeToken: CapabilityToken =
    options?.transactionScope === undefined
      ? CAPABILITIES.TRANSACTION_SCOPE
      : createCapabilityToken(options.transactionScope);

  // Derive token: default → 'cache', named → 'cache.<name>'
  const token =
    instanceName === 'default'
      ? CAPABILITIES.CACHE
      : createCapabilityToken(`cache.${instanceName}`);

  // Plugin name: default → 'cache-plugin', named → 'cache-plugin.<name>'
  const pluginName = instanceName === 'default' ? PLUGIN_NAME : `cache-plugin.${instanceName}`;

  return {
    name: pluginName,
    version: VERSION,
    // M148 D30: an explicitly configured scope token is a hard dependency —
    // startup fails with the kernel's missing-dependency error naming the
    // token when nothing provides it. The default bare token stays optional
    // (no dependency declared here), so a cache without a database still
    // starts.
    ...(options?.transactionScope === undefined ? {} : { dependencies: [transactionScopeToken] }),
    optionalDependencies: ['logger'],
    provides: [token],
    priority: PLUGIN_PRIORITY.NORMAL,

    async register(ctx: IPluginContext): Promise<void> {
      const prefix = storeOptions.prefix ?? DEFAULT_PREFIX;

      // Derive a runtime clock for the MemoryStore — outside packages/runtime,
      // get time via IRuntimeServices, never a bare runtime API.
      const clock = resolveClock(ctx);

      // Create the backend store.
      const backend = createBackend(storeType, prefix, storeOptions, {
        clock,
        // A built ioredis client's connection errors go to the logger — read
        // at call time, so one registered later is honoured — instead of
        // ioredis printing each reconnect failure to the console.
        connectionErrorReporter: createConnectionErrorReporter({
          source: `${pluginName}: redis store`,
          logger: () => ctx.logger,
        }),
      });

      // Connect the backend.
      await backend.connect();

      // Optional logger resolution.
      const logger = resolveLogger(ctx);

      if (logger) {
        logger.debug(`CachePlugin registered`, {
          store: storeType,
          token,
          prefix,
          defaultTtl: storeOptions.defaultTtl,
        });
      }

      // Wrap in CacheService (applies prefix + defaultTtl). The
      // stale-while-revalidate runtime (M148 §3.8) reads the wall clock and
      // the invocation keep-alive from ctx.runtime, reports refresh
      // failures through the logger, and carries the transaction-scope
      // seam (M148 D26/D27) under the configured token.
      const service = new CacheService(
        backend,
        prefix,
        storeOptions.defaultTtl,
        buildSwrRuntime(ctx, transactionScopeToken),
      );

      // Register the cache service under the derived token.
      ctx.services.register<ICacheStore>(token, service);

      // M98i: EVERY instance contributes one cache-diagnostics source as a
      // multi provider (never claimed in `provides`, so named instances never
      // collide). It describes THIS service only — a later replacement of the
      // cache token is outside its coverage. Opted out, the source is inert
      // and nothing is attached to the service.
      const collector =
        diagnosticsAlias === null
          ? null
          : new CacheObservationCollector(diagnosticsAlias, ctx.runtime.hrtime.bind(ctx.runtime));
      if (collector !== null) {
        attachCacheCollector(service, collector);
      }
      ctx.services.register<ICacheDiagnosticsSource>(
        CAPABILITIES.CACHE_DIAGNOSTICS,
        createCacheDiagnosticsSource(collector),
        { multi: true },
      );

      // Register health indicator. M90b: reports BOTH signals. `isReady()`
      // is lifecycle (never started / shut down → `down`); the cached probe
      // is reachability (the backend answers right now). A ready backend
      // whose probe fails is `down` with `data.reachable: false`; a backend
      // that cannot probe is `up` with `data.reachable: 'unknown'` —
      // never a falsely affirmative `true`.
      const probe = buildReachabilityProbe(backend, ctx);

      ctx.health.register(`${token}`, async () => {
        if (!backend.isReady()) {
          return {
            status: 'down',
            data: { store: storeType, name: instanceName, reachable: false },
          };
        }
        if (probe === undefined) {
          return {
            status: 'up',
            data: { store: storeType, name: instanceName, reachable: 'unknown' },
          };
        }
        const reachable = await probe();
        return {
          status: reachable ? 'up' : 'down',
          data: { store: storeType, name: instanceName, reachable },
        };
      });

      // Register shutdown hook.
      ctx.lifecycle.onClose(async () => {
        // Detach first so no late call is observed, then clear.
        detachCacheCollector(service);
        collector?.close();
        await backend.disconnect();
      });
    },
  };
}

/**
 * Create the appropriate backend store based on the configured type.
 *
 * @param storeType - Which backend to instantiate
 * @param prefix - Key prefix for scoping clear() operations
 * @param options - Store-specific options
 * @returns The instantiated backend
 * @throws {Error} If the store type is unsupported
 */
function createBackend(
  storeType: string,
  prefix: string,
  options: CacheStoreOptions,
  extra?: {
    clock?: (() => number) | undefined;
    connectionErrorReporter?: ConnectionErrorReporter | undefined;
  },
): CacheStore {
  switch (storeType) {
    case 'redis':
      return new RedisStore(prefix, {
        url: options.url,
        client: options.client,
        connectionErrorReporter: extra?.connectionErrorReporter,
        commandTimeoutMs: options.commandTimeoutMs,
      });
    case 'noop':
      return new NoopStore(prefix);
    case 'custom':
      return new CustomStore(customStoreOf(options));
    case 'memory':
    default:
      return new MemoryStore(prefix, { maxSize: options.maxSize, clock: extra?.clock });
  }
}

/**
 * Narrows the `'custom'` arm's required store (M148 §3.9), refusing its
 * absence with one fixed message at every call site: once when
 * `CachePlugin(...)` is built, once when the backend is created.
 *
 * @param options - The normalized store options
 * @returns The application-built store to wrap
 * @throws {TypeError} When `options.store` is absent
 */
function customStoreOf(options: CacheStoreOptions): ICacheStore {
  const store = options.store;
  if (store === undefined) {
    throw new TypeError(
      "CachePlugin({ store: 'custom' }) requires options.store: the application-built ICacheStore to wrap",
    );
  }
  return store;
}

/**
 * Builds the stale-while-revalidate runtime for a plugin's service
 * (M148 §3.8). `now` is the runtime's WALL clock — several instances can
 * share one store, and only the epoch clock agrees between them. `uuid`
 * feeds the SWR envelope's write id (M148 D18), the runtime's own UUID v4.
 * `waitUntil` is present only when the runtime has one (a process that
 * outlives its requests has nothing to extend), and `warn` reaches the
 * logger at call time, so one registered later is honoured — the same
 * reading the Redis connection-error reporter takes.
 *
 * `onSettled` (M148 D26/D27) is the transaction-scope seam: the configured
 * token — the bare `CAPABILITIES.TRANSACTION_SCOPE` by default — is
 * resolved AT CALL TIME (the cache may register before the database
 * plugin) through the same has-then-get reading the connection-error
 * reporter takes. When the token is not registered at call time the answer
 * is `false`, and the cache work runs exactly as before. `isOpen` (M148
 * D32) is exposed beside it from the same token: it reports the open state
 * without registering, so `getOrSet` picks its joined path over the
 * coalesced one.
 *
 * @param ctx - Plugin context
 * @param transactionScope - The transaction-scope token to resolve at call time
 * @returns The runtime handed to the service
 */
function buildSwrRuntime(ctx: IPluginContext, transactionScope: CapabilityToken): CacheSwrRuntime {
  const runtime: CacheSwrRuntime = {
    now: () => ctx.runtime.now(),
    uuid: () => ctx.runtime.uuid(),
    warn: (message, meta) => {
      ctx.logger?.warn(message, meta);
    },
    onSettled: (callback): boolean => {
      if (!ctx.services.has(transactionScope)) {
        return false;
      }
      const scope = ctx.services.get<ITransactionScope>(transactionScope);
      return scope.onSettled(callback);
    },
    isOpen: (): boolean => {
      if (!ctx.services.has(transactionScope)) {
        return false;
      }
      const scope = ctx.services.get<ITransactionScope>(transactionScope);
      return scope.isOpen();
    },
  };
  const waitUntil = ctx.runtime.waitUntil;
  if (waitUntil !== undefined) {
    runtime.waitUntil = (promise: Promise<unknown>): void => {
      waitUntil.call(ctx.runtime, promise);
    };
  }
  return runtime;
}

/**
 * Resolve a monotonic clock from the runtime service when available.
 * Returns `undefined` when the runtime is not yet registered (unit tests
 * that only provide a fake context).
 */
function resolveClock(ctx: IPluginContext): (() => number) | undefined {
  if (ctx.services.has(CAPABILITIES.RUNTIME)) {
    const runtime = ctx.services.get<IRuntimeServices>(CAPABILITIES.RUNTIME);
    return runtime.hrtime.bind(runtime);
  }
  return undefined;
}

/**
 * Build a `CacheStoreOptions` object without ever assigning `undefined`
 * to optional properties (required by `exactOptionalPropertyTypes`).
 *
 * @param opts - Raw options from the plugin options
 * @returns Normalized store options
 */
function buildStoreOptions(opts?: CacheStoreOptions): CacheStoreOptions {
  const result: Record<string, unknown> = {};
  if (opts?.url !== undefined) {
    result.url = opts.url;
  }
  if (opts?.client !== undefined) {
    result.client = opts.client;
  }
  if (opts?.prefix !== undefined) {
    result.prefix = opts.prefix;
  }
  if (opts?.defaultTtl !== undefined) {
    result.defaultTtl = opts.defaultTtl;
  }
  if (opts?.maxSize !== undefined) {
    result.maxSize = opts.maxSize;
  }
  if (opts?.commandTimeoutMs !== undefined) {
    result.commandTimeoutMs = opts.commandTimeoutMs;
  }
  if (opts?.store !== undefined) {
    result.store = opts.store;
  }
  return result as CacheStoreOptions;
}

/**
 * Builds the cached, bounded reachability probe for a backend (M90b).
 *
 * One `createCachedProbe` closure per plugin instance, constructed at
 * registration time: it coalesces concurrent health callers into a single
 * in-flight probe, caches the outcome for a TTL, and bounds each probe with
 * a timeout, so polling `/health` never turns into backend load. The TTL is
 * measured on the runtime's monotonic clock and the timeout on the runtime's
 * own timers, both injected from `ctx.runtime` — non-optional by contract
 * (the kernel registers the runtime provider first), so the probe has no
 * ambient-clock path.
 *
 * @param backend - The connected backend store
 * @param ctx - Plugin context (runtime resolution)
 * @returns The cached probe, or `undefined` when the backend cannot probe
 */
function buildReachabilityProbe(
  backend: CacheStore,
  ctx: IPluginContext,
): (() => Promise<boolean>) | undefined {
  const isHealthy = backend.isHealthy;
  if (typeof isHealthy !== 'function') {
    return undefined;
  }
  const timing = resolveProbeTiming(ctx.runtime);
  return createCachedProbe({
    // Bound call: the store's `isHealthy` reads private state, so it must be
    // invoked on its owner.
    probe: () => isHealthy.call(backend),
    ttlMs: PROBE_TTL_MS,
    timeoutMs: PROBE_TIMEOUT_MS,
    hrtime: timing.hrtime,
    setTimer: timing.setTimer,
    clearTimer: timing.clearTimer,
  });
}

/** Reachability outcome cache lifetime, in milliseconds. */
const PROBE_TTL_MS = 5000;

/** Per-probe timeout, in milliseconds. A slower probe counts as unreachable. */
const PROBE_TIMEOUT_MS = 2000;

/**
 * Resolve an optional logger from the plugin context.
 *
 * @param ctx - Plugin context
 * @returns The logger if available, otherwise `undefined`
 */
function resolveLogger(
  ctx: IPluginContext,
): { debug(msg: string, meta?: Record<string, unknown>): void } | undefined {
  if (ctx.services.has('logger')) {
    const logger = ctx.services.get<Record<string, unknown>>('logger');
    return {
      debug: (msg: string, meta?: Record<string, unknown>): void => {
        if (logger && typeof logger.debug === 'function') {
          logger.debug.call(logger, msg, meta);
        }
      },
    };
  }
  return undefined;
}
