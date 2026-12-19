/**
 * AuditPlugin — registers an {@linkcode IAuditLogger} under
 * `CAPABILITIES.AUDIT`, backed by a pluggable storage port.
 *
 * @module
 */
import type {
  CapabilityToken,
  HealthCheckResult,
  IPlugin,
  IPluginContext,
  IRedactionService,
  IRequestContext,
  IRuntimeServices,
  RedactionPolicy,
} from '@setu-ts/common';
import {
  CAPABILITIES,
  createCachedProbe,
  createCapabilityToken,
  createRedactionService,
  PLUGIN_PRIORITY,
  resolveProbeTiming,
} from '@setu-ts/common';
import type {
  AuditAttribution,
  AuditIntegrityOptions,
  AuditPluginOptions,
  AuditRecordOptions,
  AuditStorageOptions,
  AuditStorageType,
  IAuditStorage,
} from '../interfaces/index.ts';
import { AuditService } from '../services/audit-service.ts';
import { validateIntegrityOptions } from '../integrity/integrity.ts';
import { AuditAttributionUnavailableError } from '../errors.ts';
import {
  subscribeToAuthenticationEvents,
  subscribeToDataChanges,
  type AuditAttributionCarrier,
} from '../recording/auto-record.ts';
import { MemoryAuditStorage } from '../storage/memory-audit.ts';
import { LogAuditStorage } from '../storage/log-audit.ts';
import { DatabaseAuditStorage } from '../storage/database-audit.ts';
import { FileAuditStorage } from '../storage/file-audit.ts';
import { VERSION } from '../version.ts';

/** Plugin name — matches the package name without the scope. */
const PLUGIN_NAME = 'audit-plugin';

/** Default storage backend. */
const DEFAULT_STORAGE: AuditStorageType = 'memory';

/** The database storage's default table, mirrored here so the audit storage's own writes are not recorded. */
const DEFAULT_AUDIT_TABLE = 'audit_logs';

/**
 * Builds an {@linkcode IAuditStorage} for the configured backend.
 *
 * @param type - Storage backend id
 * @param options - Backend-specific options
 * @param ctx - Plugin context (for logger / fs resolution)
 * @returns The storage instance
 * @throws If an unknown storage id is provided
 */
export function createStorage(
  type: AuditStorageType,
  options: AuditStorageOptions,
  ctx: IPluginContext,
): IAuditStorage {
  switch (type) {
    case 'memory':
      return new MemoryAuditStorage();

    case 'log': {
      const storage = new LogAuditStorage();
      if (options.logger) {
        storage.setContextLogger(options.logger);
      } else if (ctx.logger) {
        storage.setContextLogger(ctx.logger);
      }
      if (!storage.isReady()) {
        throw new Error(
          'LogAuditStorage requires the logger capability; register LoggerPlugin or choose another storage',
        );
      }
      if (options.level) {
        storage.setLogLevel(options.level);
      }
      return storage;
    }

    case 'database': {
      if (!options.client) {
        throw new Error('DatabaseAuditStorage requires an injected IAuditDbClient');
      }
      const dbOpts: { client: NonNullable<AuditStorageOptions['client']>; table?: string } = {
        client: options.client,
      };
      if (options.table !== undefined) {
        dbOpts.table = options.table;
      }
      return new DatabaseAuditStorage(dbOpts);
    }

    case 'file': {
      const fs = ctx.runtime.fs;
      if (!fs) {
        throw new Error('FileAuditStorage requires runtime.fs which is absent on edge platforms');
      }
      const fileOpts: { fs: typeof fs; path?: string } = {
        fs,
      };
      if (options.path !== undefined) {
        fileOpts.path = options.path;
      }
      return new FileAuditStorage(fileOpts);
    }

    default:
      throw new Error(`Unknown audit storage type: ${type}`);
  }
}

/**
 * AuditPlugin factory — registers an `IAuditLogger` under `CAPABILITIES.AUDIT`.
 *
 * The default storage is `'memory'` (zero-dependency, non-durable). Explicitly
 * configure `'log'`, `'database'`, or `'file'` for other backends.
 *
 * @example
 * ```typescript
 * import { AuditPlugin } from '@setu-ts/audit-plugin';
 *
 * // Default memory backend
 * app.register(AuditPlugin());
 *
 * // Database backend (inject-only)
 * app.register(AuditPlugin({
 *   storage: 'database',
 *   options: { client: myDbClient },
 * }));
 * ```
 * @param options - Plugin configuration
 * @returns The plugin instance
 */
export function AuditPlugin(options?: AuditPluginOptions): IPlugin {
  const storageType = options?.storage ?? DEFAULT_STORAGE;
  const backendOptions: AuditStorageOptions = options?.options ?? {};
  const redaction = resolveRedaction(options?.redaction);
  // Both validated WHEN THE FACTORY IS CALLED, so a malformed key set or
  // entity list fails construction and never a request.
  const integrity = validateIntegrity(options?.integrity);
  const dataChanges = validateRecordDataChanges(options?.record);
  // The authentication family is a boolean arm, validated WHEN THE
  // FACTORY IS CALLED too: the declared type is `true`, so any other present
  // value is a JavaScript caller's mistake refused here, not silently ignored.
  const authentication = validateRecordAuthentication(options?.record);
  // The source the subscription reads — the bare capability for
  // no connection (or the default instance), the derived `data-changes.<name>`
  // for a named one, derived exactly the way DatabasePlugin derives it.
  // `createCapabilityToken` runs the token grammar check, so an invalid
  // connection name is refused HERE, at construction.
  const dataChangesSource: CapabilityToken =
    dataChanges === undefined ? CAPABILITIES.DATA_CHANGES : dataChangesSourceToken(dataChanges);
  // The database storage's own table: its exact name is dropped from the
  // watch list and the audit storage's own writes (always under exactly this
  // name) are never recorded. `undefined` for the other backends.
  const auditTable =
    storageType === 'database' ? (backendOptions.table ?? DEFAULT_AUDIT_TABLE) : undefined;

  return {
    name: PLUGIN_NAME,
    version: VERSION,
    // The DATA_CHANGES edge exists only with `record.dataChanges`: it orders
    // DatabasePlugin — which registers the source — before this one. Without
    // it no edge orders the two plugins. A named connection orders
    // the named instance: the edge names `data-changes.<connection>`, the
    // token that instance registers the source under.
    // The AUTH_EVENTS edge exists only with `record.authentication`,
    // ordering AuthPlugin — which registers the source when its `signIn`
    // option is configured — before this one.
    optionalDependencies: [
      'logger',
      ...(dataChanges === undefined ? [] : [dataChangesSource]),
      ...(authentication ? [CAPABILITIES.AUTH_EVENTS] : []),
    ],
    provides: [CAPABILITIES.AUDIT],
    priority: PLUGIN_PRIORITY.NORMAL,

    register(ctx: IPluginContext): void {
      const storage = createStorage(storageType, backendOptions, ctx);
      const runtime = ctx.services.get<IRuntimeServices>(CAPABILITIES.RUNTIME);
      const service = new AuditService(storage, runtime, redaction, integrity);

      ctx.services.register(CAPABILITIES.AUDIT, service);

      // H-70c-1: this reported `storage.isReady()` alone, which is a constant
      // `true` for three of the four backends — so the indicator was in
      // practice a literal `up`, and an audit sink that was configured but
      // unreachable still read healthy while every record was being lost.
      // It now reports BOTH signals: `isReady()` is lifecycle, the cached
      // probe is reachability. A ready backend whose sink does not answer is
      // `down`; a backend that cannot probe is `up` with
      // `reachable: 'unknown'`, never a falsely affirmative `true`.
      ctx.health.register('audit', createAuditIndicator(storage, storageType, ctx));

      // Attribution is wired at registration or not at all: the carrier
      // (hook + async context + middleware) exists exactly when
      // `record.dataChanges.attribute` is configured, and a runtime without
      // `createAsyncContext` refuses HERE, before anything starts — never
      // per request. Without `attribute` nothing is created: no middleware,
      // no async context, and recorded entries keep their current shape.
      const attribution =
        dataChanges?.attribute === undefined
          ? undefined
          : createAttributionCarrier(ctx, dataChanges.attribute);

      // The recording subscriptions open at `onInit` — the first
      // phase at which the registry holds every capability, and still before
      // the application serves — and close with the storage. Each unsubscribe
      // stays `undefined` when its family is not configured or its refusal
      // threw before subscribing, so the close hook needs no further guard.
      let unsubscribeData: (() => void) | undefined;
      let unsubscribeAuth: (() => void) | undefined;
      if (dataChanges !== undefined || authentication) {
        ctx.lifecycle.onInit(() => {
          if (dataChanges !== undefined) {
            unsubscribeData = subscribeToDataChanges(
              ctx,
              service,
              storage,
              dataChanges,
              dataChangesSource,
              auditTable,
              attribution,
            );
          }
          if (authentication) {
            unsubscribeAuth = subscribeToAuthenticationEvents(ctx, service);
          }
        });
      }

      ctx.lifecycle.onClose(() => {
        unsubscribeData?.();
        unsubscribeAuth?.();
        return storage.close();
      });
    },
  };
}

/**
 * The `audit-attribution` middleware's priority: between security headers
 * (10) and metrics (20), so its `run` encloses every inner middleware and
 * the route handler — any watched write anywhere in the request is
 * attributed, including one whose principal authentication middleware (300)
 * sets long after this stage ran (the context OBJECT is installed, not a
 * snapshot). The boundary is this onion: middleware outside it — the
 * application's error handler at priority 0, both halves — and
 * `onRequest`/`onResponse`/`onError` hooks run outside the installed
 * context, so their writes reach the hook with `undefined`. It stays
 * outside the error-handler band (0), whose outermost position belongs to
 * the application.
 */
const ATTRIBUTION_MIDDLEWARE_PRIORITY = 15;

/**
 * Wires the attribution carrier for a configured
 * `record.dataChanges.attribute`: ONE async context per plugin instance,
 * ONE global middleware that installs the request context object into it
 * for the whole pipeline, and the hook itself. An internal seam rather than
 * an inline closure, so the refusal arm is driven directly by tests.
 *
 * @param ctx - The plugin context, for the runtime and the middleware pipeline
 * @param attribute - The validated application hook
 * @returns The carrier handed to the recording listener
 * @throws {AuditAttributionUnavailableError} When the runtime exposes no
 *   `createAsyncContext` (a runtime without `AsyncLocalStorage`): the
 *   middleware could not be installed and no write inside a request could
 *   ever be attributed, so attribution cannot silently degrade — the
 *   application asked for it by name
 * @since 0.14.0
 */
function createAttributionCarrier(
  ctx: IPluginContext,
  attribute: AuditAttribution,
): AuditAttributionCarrier {
  const createAsyncContext = ctx.runtime.createAsyncContext;
  if (createAsyncContext === undefined) {
    throw new AuditAttributionUnavailableError(
      'audit record.dataChanges.attribute needs a runtime with createAsyncContext (AsyncLocalStorage); register the @setu-ts/runtime plugin for this platform',
    );
  }
  // ONE context per plugin instance: the middleware writes it per request,
  // the recording listener reads it at write time. Called through the
  // narrowed option — a property of function type on `IRuntimeServices`, so
  // a detached call is the contract's own shape.
  const context = createAsyncContext<IRequestContext>();
  ctx.middleware.add((rctx, next) => context.run(rctx, next), {
    priority: ATTRIBUTION_MIDDLEWARE_PRIORITY,
    name: 'audit-attribution',
  });
  return { attribute, context };
}

/**
 * Validates the integrity options when the factory is called. No message,
 * log line or error ever contains key bytes — only the key id, which is an
 * identifier the operator chose, never a secret.
 *
 * @param integrity - The configured integrity options, or `undefined`
 * @returns The same options, or `undefined` when none are configured
 * @throws {RangeError} When `keys` is empty, a key is not a `string` or
 *   `Uint8Array` of at least 32 bytes, or `current` names no key
 * @since 0.14.0
 */
function validateIntegrity(
  integrity: AuditIntegrityOptions | undefined,
): AuditIntegrityOptions | undefined {
  if (integrity === undefined) return undefined;
  // The SAME validation the exported AuditService
  // constructor runs — at least one key, every key the declared shape and the
  // 32-byte minimum, and `current` naming a configured key — in ONE function,
  // so neither entry point can run a weaker one.
  validateIntegrityOptions(integrity);
  return integrity;
}

/**
 * Validates the record options when the factory is called: `dataChanges`
 * lists at least one entity, each a non-empty string, and names at most one
 * database connection — a non-empty string when present.
 *
 * @param record - The configured record options, or `undefined`
 * @returns The validated `dataChanges` options, or `undefined` when none are
 *   configured
 * @throws {TypeError} When `dataChanges.entities` is not a non-empty list of
 *   non-empty strings, `dataChanges.connection` is present but not a
 *   non-empty string, or `dataChanges.attribute` is present but not a
 *   function
 * @since 0.14.0
 */
function validateRecordDataChanges(
  record: AuditRecordOptions | undefined,
): AuditRecordOptions['dataChanges'] {
  const dataChanges = record?.dataChanges;
  if (dataChanges === undefined) return undefined;
  const entities: unknown = dataChanges.entities;
  if (!Array.isArray(entities) || entities.length === 0) {
    throw new TypeError('AuditPlugin record.dataChanges.entities must list at least one entity');
  }
  for (const entity of entities) {
    if (typeof entity !== 'string' || entity === '') {
      throw new TypeError('AuditPlugin record.dataChanges.entities must hold non-empty strings');
    }
  }
  // The connection names a `DatabasePlugin` instance. The
  // declared type is `string | undefined`; a JavaScript caller can still hand
  // over anything, so the shape is re-checked here — the grammar itself is
  // checked by `dataChangesSourceToken`, at the same construction call.
  const connection: unknown = dataChanges.connection;
  if (connection !== undefined && (typeof connection !== 'string' || connection === '')) {
    throw new TypeError(
      'AuditPlugin record.dataChanges.connection must be a non-empty string naming a database plugin instance',
    );
  }
  // The attribution hook is the same story: a JavaScript caller can hand
  // over anything, and a non-function would only explode at the first
  // recorded write — refused HERE, when the factory is called.
  const attribute: unknown = dataChanges.attribute;
  if (attribute !== undefined && typeof attribute !== 'function') {
    throw new TypeError('AuditPlugin record.dataChanges.attribute must be a function when set');
  }
  return dataChanges;
}

/**
 * Validates the `record.authentication` option when the factory is called:
 * the declared type is `true`, so any other present value is a
 * JavaScript caller's mistake, refused HERE rather than silently ignored.
 *
 * @param record - The configured record options, or `undefined`
 * @returns Whether authentication recording is configured
 * @throws {TypeError} When `authentication` is present but not `true`
 * @since 0.14.0
 */
function validateRecordAuthentication(record: AuditRecordOptions | undefined): boolean {
  const authentication: unknown = record?.authentication;
  if (authentication === undefined) return false;
  if (authentication !== true) {
    throw new TypeError('AuditPlugin record.authentication must be true when set');
  }
  return true;
}

/**
 * Derives the data-change source token for a validated subscription
 * — EXACTLY the way `DatabasePlugin` derives the source its own
 * instance registers: the bare {@linkcode CAPABILITIES.DATA_CHANGES} for the
 * default instance (and for no connection at all), the derived
 * `data-changes.<name>` for a named one.
 *
 * @param dataChanges - The validated `record.dataChanges` options
 * @returns The token the subscription resolves its source from
 * @throws {TypeError} When `connection` is not lowercase kebab-case — the
 *   `createCapabilityToken` grammar. Called when the factory is called, so
 *   the refusal never waits for a request.
 * @since 0.14.0
 */
function dataChangesSourceToken(
  dataChanges: NonNullable<AuditRecordOptions['dataChanges']>,
): CapabilityToken {
  const connection = dataChanges.connection;
  if (connection === undefined || connection === 'default') {
    return CAPABILITIES.DATA_CHANGES;
  }
  return createCapabilityToken(`data-changes.${connection}`);
}

function resolveRedaction(
  redaction: RedactionPolicy | IRedactionService | undefined,
): IRedactionService | undefined {
  return redaction === undefined
    ? undefined
    : 'redactRecord' in redaction
      ? redaction
      : createRedactionService(redaction);
}

/**
 * Builds the `audit` health indicator over a storage backend.
 *
 * An internal seam rather than an inline closure, so both of its refusal arms
 * can be driven directly. Through the plugin's own factory neither is
 * reachable — every backend `createStorage` builds implements `isHealthy`,
 * and each one's `isReady()` is a constant `true` once constructed (the log
 * backend's logger is asserted at construction) — but `IAuditStorage`
 * declares both members as contract, and an indicator that ignored a port
 * member because today's four implementations happen not to exercise it is
 * how the next backend ships broken.
 *
 * @param storage - The configured storage backend
 * @param storageType - The configured backend's name, reported in the payload
 * @param ctx - Plugin context, for runtime clock and timers
 * @returns The indicator
 * @since 0.6.0
 */
export function createAuditIndicator(
  storage: IAuditStorage,
  storageType: AuditStorageType,
  ctx: IPluginContext,
): () => Promise<HealthCheckResult> {
  // H-70c-1: this reported `storage.isReady()` alone, which is a constant
  // `true` for three of the four backends — so the indicator was in practice a
  // literal `up`, and an audit sink that was configured but unreachable still
  // read healthy while every record was being lost. It now reports BOTH
  // signals: `isReady()` is lifecycle, the cached probe is reachability. A
  // ready backend whose sink does not answer is `down`; a backend that cannot
  // probe is `up` with `reachable: 'unknown'`, never a falsely affirmative
  // `true`.
  const probe = buildReachabilityProbe(storage, ctx);

  return async (): Promise<HealthCheckResult> => {
    if (!storage.isReady()) {
      return { status: 'down', data: { storage: storageType, reachable: false } };
    }
    const reachable = probe === undefined ? undefined : await probe();
    if (reachable === undefined) {
      return { status: 'up', data: { storage: storageType, reachable: 'unknown' } };
    }
    return {
      status: reachable ? 'up' : 'down',
      data: { storage: storageType, reachable },
    };
  };
}

/**
 * Builds the cached, bounded reachability probe for the configured backend.
 *
 * One closure per plugin instance, constructed at registration: it coalesces
 * concurrent health callers into a single in-flight probe, caches the outcome
 * for a TTL, and bounds each probe with a timeout, so scraping `/health` never
 * turns into sink load. The TTL runs on the runtime's monotonic clock and the
 * timeout on the runtime's timers, both injected from `ctx.runtime` — the
 * probe has no ambient-clock path.
 *
 * @param storage - The configured storage backend
 * @param ctx - Plugin context, for runtime clock and timers
 * @returns The cached probe, or `undefined` when the backend cannot probe
 * @since 0.6.0
 */
function buildReachabilityProbe(
  storage: IAuditStorage,
  ctx: IPluginContext,
): (() => Promise<boolean | undefined>) | undefined {
  const isHealthy = storage.isHealthy;
  if (typeof isHealthy !== 'function') {
    return undefined;
  }
  const timing = resolveProbeTiming(ctx.runtime);
  return createCachedProbe<boolean | undefined>({
    // Bound call: a backend's `isHealthy` reads its own private state, so it
    // must be invoked on its owner.
    probe: () => isHealthy.call(storage),
    // A probe that times out or rejects means the sink was reached for and
    // did not answer, which is `false`. `undefined` is reserved for "no probe
    // exists", decided above without calling anything.
    fallback: false,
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
