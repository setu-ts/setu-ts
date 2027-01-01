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
  IAsyncContext,
  ICacheStore,
  IPlugin,
  IPluginContext,
  ILogger,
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
import type { CachePluginOptions, CacheStoreOptions, CacheStoreType } from '../interfaces/index.ts';
import type { CacheStore } from '../stores/cache-store.ts';
import type { MemoryStoreTimers } from '../stores/memory-store.ts';
import { MemoryStore, resolveMaxBytes, resolveMaxSize } from '../stores/memory-store.ts';
import { checkRedisOptions, RedisStore } from '../stores/redis-store.ts';
import { NoopStore } from '../stores/noop-store.ts';
import { CustomStore } from '../stores/custom-store.ts';
import { CacheStoreNotRegisteredError } from '../errors.ts';
import { anyText, checks } from '../utils/option-checks.ts';
import { missingStoreTokens } from '../middleware/cache-middleware.ts';
import type { CacheSwrRuntime } from '../services/cache-service.ts';
import type { LoadFrame } from '../services/load-registry.ts';
import { warnSafely } from '../services/write-attempts.ts';
import {
  attachCacheCollector,
  CacheService,
  DEFAULT_JOIN_TIMEOUT_MS,
  detachCacheCollector,
} from '../services/cache-service.ts';
import {
  CacheObservationCollector,
  compileCacheDiagnosticsAlias,
  createCacheDiagnosticsSource,
} from '../diagnostics/cache-observations.ts';
import { VERSION } from '../version.ts';
import { classifyTtl } from '../utils/ttl.ts';

/**
 * Position of the middleware that carries the request on Cloudflare Workers: inside the
 * application's error handler (0), outside everything that may open a transaction.
 */
const REQUEST_MIDDLEWARE_PRIORITY = 15;

/** Default store backend when none is specified. */
const DEFAULT_STORE = 'memory';

/** Plugin name — matches the package name without the scope. */
const PLUGIN_NAME = 'cache-plugin';

/** The largest delay a runtime timer accepts (2^31 - 1 ms). */
const MAX_TIMER_MS = 2_147_483_647;

/** The top-level option names CachePlugin reads; any other key is named in the warning. */
const PLUGIN_OPTION_KEYS: ReadonlyArray<keyof CachePluginOptions> = [
  'store',
  'name',
  'options',
  'whenUnavailable',
  'transactionScope',
  'joinTimeoutMs',
  'diagnostics',
];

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
 * @throws {TypeError} When an option has the wrong type, `store` is none of its words, or a custom
 *   store lacks a method
 * @throws {RangeError} When a number is out of its range
 * @throws {Error} When a Redis `client` lacks a method the store calls
 * @since 0.1.0
 */
export function CachePlugin(options?: CachePluginOptions): IPlugin {
  checks.object('options', options);
  const storeType =
    checks.oneOf('store', options?.store, ['memory', 'redis', 'noop', 'custom']) ?? DEFAULT_STORE;
  const instanceName = checks.text('name', options?.name) ?? 'default';
  const storeOptions = buildStoreOptions(checks.object('options.options', options?.options));
  // M101a V8-5: refused here, before any application exists, rather than at
  // `start()` where the store is built.
  if (storeType === 'redis') checkRedisOptions(storeOptions);
  // V13-294: a non-finite default TTL is refused before any application exists.
  classifyTtl(storeOptions.defaultTtlSeconds);
  if (storeType === 'memory') {
    resolveMaxSize(storeOptions.maxSize);
    resolveMaxBytes(storeOptions.maxBytes);
  }
  anyText('options.prefix', storeOptions.prefix);
  const joinTimeoutMs = resolveJoinTimeoutMs(options?.joinTimeoutMs);
  const whenUnavailable = checks.oneOf('whenUnavailable', options?.whenUnavailable, [
    'load',
    'refuse',
  ]);
  const ignoredOptions = (
    [
      ['url', 'redis'],
      ['client', 'redis'],
      ['commandTimeoutMs', 'redis'],
      ['maxSize', 'memory'],
      ['maxBytes', 'memory'],
    ] as const
  )
    .filter(([option, store]) => store !== storeType && storeOptions[option] !== undefined)
    .map(([option, store]) => `options.${option} needs store: '${store}'`);
  // A top-level key CachePlugin does not read is named in the same
  // warning — never refused, so applications carrying one keep starting — and
  // a key whose value is `undefined` counts as absent.
  const givenOptions: Readonly<Record<string, unknown>> =
    options === undefined ? {} : (options as Readonly<Record<string, unknown>>);
  const unknownOptions = Object.keys(givenOptions)
    .filter((key) => !(PLUGIN_OPTION_KEYS as ReadonlyArray<string>).includes(key))
    .filter((key) => givenOptions[key] !== undefined)
    .map((key) => `${key} (store settings go under 'options')`);
  // The 'custom' arm wraps an application-built store — required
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

  // The transaction-scope token this instance defers through —
  // the bare capability by default, the application's named token when one
  // is configured. Checked HERE, before any application exists, like the
  // checks above: a malformed name throws TypeError from
  // `createCapabilityToken` rather than at the first cache call.
  const transactionScopeToken: CapabilityToken =
    checks.text('transactionScope', options?.transactionScope) === undefined
      ? CAPABILITIES.TRANSACTION_SCOPE
      : createCapabilityToken(options!.transactionScope!);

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
    // An explicitly configured scope token is a hard dependency —
    // startup fails with the kernel's missing-dependency error naming the
    // token when nothing provides it. The default bare token stays optional
    // (no dependency declared here), so a cache without a database still
    // starts.
    ...(options?.transactionScope === undefined ? {} : { dependencies: [transactionScopeToken] }),
    optionalDependencies: ['logger'],
    provides: [token],
    priority: PLUGIN_PRIORITY.NORMAL,

    async register(ctx: IPluginContext): Promise<void> {
      const ignored = [...ignoredOptions, ...unknownOptions];
      if (ignored.length > 0) {
        warnSafely(
          (message, meta) => ctx.logger?.warn(message, meta),
          `CachePlugin uses the '${storeType}' store and ignores these options: ${ignored.join(', ')}.`,
          {},
        );
      }
      const prefix = storeOptions.prefix ?? (storeType === 'redis' ? `cache:${instanceName}:` : '');

      // Derive a runtime clock for the MemoryStore — outside packages/runtime,
      // get time via IRuntimeServices, never a bare runtime API.
      const clock = resolveClock(ctx);

      // Create the backend store.
      const backend = createBackend(storeType, prefix, storeOptions, {
        clock,
        timers: ctx.runtime,
        logger: () => ctx.logger,
        // A built ioredis client's connection errors go to the logger — read
        // at call time, so one registered later is honoured — instead of
        // ioredis printing each reconnect failure to the console.
        connectionErrorReporter: createConnectionErrorReporter({
          source: `${pluginName}: redis store`,
          logger: () => ctx.logger,
        }),
      });

      // Before the store opens: when the start fails, the kernel runs the close hooks registered
      // so far, and a client a factory made is this plugin's to close. The collector is detached
      // first, so no late call is observed.
      let detachCollector: (() => void) | undefined;
      ctx.lifecycle.onClose(async () => {
        detachCollector?.();
        await backend.disconnect();
      });

      // Connect the backend.
      await backend.connect();

      ctx.logger?.debug('CachePlugin registered', {
        store: storeType,
        token,
        prefix,
        defaultTtlSeconds: storeOptions.defaultTtlSeconds,
      });

      // Wrap in CacheService (applies prefix + defaultTtlSeconds). The
      // stale-while-revalidate runtime reads the wall clock and
      // the invocation keep-alive from ctx.runtime, reports refresh
      // failures through the logger, and carries the transaction-scope
      // seam under the configured token.
      const service = new CacheService(
        backend,
        prefix,
        storeOptions.defaultTtlSeconds,
        buildServiceRuntime(
          ctx,
          transactionScopeToken,
          joinTimeoutMs,
          `${pluginName}-request`,
          whenUnavailable,
        ),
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
        detachCollector = (): void => {
          detachCacheCollector(service);
          collector.close();
        };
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

      // Every route is registered by now, and the server does not listen yet.
      ctx.lifecycle.onBootstrap(() => {
        const missing = missingStoreTokens(ctx.router.listRoutes(), (name) =>
          ctx.services.has(name),
        );
        if (missing.length > 0) throw new CacheStoreNotRegisteredError(missing);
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
 */
function createBackend(
  storeType: CacheStoreType,
  prefix: string,
  options: CacheStoreOptions,
  extra?: {
    clock?: (() => number) | undefined;
    timers?: MemoryStoreTimers | undefined;
    logger?: (() => ILogger | undefined) | undefined;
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
      return new CustomStore(customStoreOf(options), extra?.logger);
    case 'memory':
      return new MemoryStore(prefix, {
        maxSize: options.maxSize,
        maxBytes: options.maxBytes,
        clock: extra?.clock,
        timers: extra?.timers,
      });
  }
}

/**
 * Narrows the `'custom'` arm's required store, refusing its
 * absence with one fixed message at every call site: once when
 * `CachePlugin(...)` is built, once when the backend is created.
 *
 * @param options - The normalized store options
 * @returns The application-built store to wrap
 * @throws {TypeError} When `options.store` is absent, or lacks a method of `ICacheStore`
 */
function customStoreOf(options: CacheStoreOptions): ICacheStore {
  const store = options.store;
  if (store === undefined) {
    throw new TypeError(
      "CachePlugin({ store: 'custom' }) requires options.store: the application-built ICacheStore to wrap",
    );
  }
  // A function that carries the methods works and stays accepted.
  if (typeof store !== 'function') {
    checks.object('options.store', store);
  }
  for (const method of ['get', 'set', 'delete', 'has', 'clear'] as const) {
    checks.required.func(`options.store.${method}`, store[method]);
  }
  checks.func(
    'options.store.isHealthy',
    (store as { readonly isHealthy?: () => unknown }).isHealthy,
  );
  checks.func('options.store.setNow', store.setNow);
  return store;
}

/**
 * Checks `joinTimeoutMs`.
 *
 * @param value - The configured bound
 * @returns The bound in milliseconds
 * @throws {RangeError} When it is not a whole number from 1 to 2147483647
 */
function resolveJoinTimeoutMs(value: number | undefined): number {
  if (value === undefined) return DEFAULT_JOIN_TIMEOUT_MS;
  if (!Number.isInteger(value) || value < 1 || value > MAX_TIMER_MS) {
    throw new RangeError(
      `cache-plugin: joinTimeoutMs must be a whole number from 1 to ${MAX_TIMER_MS}`,
    );
  }
  return value;
}

/**
 * Builds what the service needs from the runtime, the logger and the database.
 *
 * `now` is the runtime's WALL clock: several instances can share one store, and only the epoch
 * clock agrees between them. The logger and the transaction scope are read at call time, so ones
 * registered later are used too. Without a registered scope no transaction is open, and cache work
 * runs at once.
 *
 * @param ctx - Plugin context
 * @param transactionScope - The transaction-scope token to resolve at call time
 * @param joinTimeoutMs - The delay before another load starts
 * @param middlewareName - Names the middleware that carries the request on Cloudflare Workers
 * @param whenUnavailable - The behavior when a cache read cannot reach its store
 * @returns The runtime handed to the service
 */
function buildServiceRuntime(
  ctx: IPluginContext,
  transactionScope: CapabilityToken,
  joinTimeoutMs: number,
  middlewareName: string,
  whenUnavailable: CachePluginOptions['whenUnavailable'],
): CacheSwrRuntime {
  const { runtime, services } = ctx;
  const scope = (): ITransactionScope | undefined =>
    services.has(transactionScope) ? services.get<ITransactionScope>(transactionScope) : undefined;
  const loadContext: IAsyncContext<LoadFrame> | undefined =
    runtime.createAsyncContext?.<LoadFrame>();
  // Where I/O ends with the request that started it, cache work after a transaction is kept in one
  // line per request instead of in one shared queue, so this instance needs to know the request.
  const requestBound = runtime.platform() === 'cloudflare-workers';
  const requests = requestBound ? runtime.createAsyncContext?.<object>() : undefined;
  if (requests !== undefined) {
    ctx.middleware.add((rctx, next) => requests.run(rctx, next), {
      priority: REQUEST_MIDDLEWARE_PRIORITY,
      name: middlewareName,
    });
  }
  return {
    now: () => runtime.now(),
    uuid: () => runtime.uuid(),
    warn: (message, meta) => {
      ctx.logger?.warn(message, meta);
    },
    // Absent where a process outlives its requests: there is nothing to extend.
    waitUntil:
      runtime.waitUntil === undefined ? undefined : (promise) => runtime.waitUntil?.(promise),
    onSettled: (callback) => scope()?.onSettled(callback) ?? false,
    isOpen: () => scope()?.isOpen() ?? false,
    openTransactions: () => scope()?.openTransactions?.() ?? [],
    requestBound,
    currentRequest: () => requests?.get(),
    joinTimeoutMs,
    whenUnavailable,
    setTimer: (callback, ms) => runtime.setTimeout(callback, ms),
    clearTimer: (handle) => runtime.clearTimeout(handle),
    loadContext,
  };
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
  if (opts !== undefined && 'defaultTtl' in Object(opts)) {
    throw new TypeError("cache-plugin: 'defaultTtl' was renamed to 'defaultTtlSeconds'.");
  }
  if (opts?.defaultTtlSeconds !== undefined) {
    result.defaultTtlSeconds = opts.defaultTtlSeconds;
  }
  if (opts?.maxSize !== undefined) {
    result.maxSize = opts.maxSize;
  }
  if (opts?.maxBytes !== undefined) {
    result.maxBytes = opts.maxBytes;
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
    ...timing,
  });
}

/** Reachability outcome cache lifetime, in milliseconds. */
const PROBE_TTL_MS = 5000;

/** Per-probe timeout, in milliseconds. A slower probe counts as unreachable. */
const PROBE_TIMEOUT_MS = 2000;
