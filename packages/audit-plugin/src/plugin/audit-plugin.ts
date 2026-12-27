/**
 * AuditPlugin — registers an {@linkcode IAuditLogger} under
 * `CAPABILITIES.AUDIT`, backed by a pluggable storage port.
 *
 * @module
 */
import type {
  CapabilityToken,
  HealthCheckResult,
  ILogger,
  IPlugin,
  IPluginContext,
  IRedactionService,
  IRequestContext,
  IRuntimeServices,
  RedactionPolicy,
} from '@setu-ts/common';
import {
  CAPABILITIES,
  observeCallback,
  optionChecks,
  createCachedProbe,
  createCapabilityToken,
  createRedactionService,
  PLUGIN_PRIORITY,
  resolveProbeTiming,
} from '@setu-ts/common';
import type {
  AuditAttribution,
  AuditIntegrityOptions,
  AuditPluginIntegrityOptions,
  AuditPluginOptions,
  AuditRecordOptions,
  AuditSecretKey,
  AuditStorageOptions,
  AuditStorageType,
  IAuditStorage,
} from '../interfaces/index.ts';
import { AuditService } from '../services/audit-service.ts';
import { validateIntegrityOptions } from '../integrity/integrity.ts';
import { AuditAttributionUnavailableError } from '../errors.ts';
import { isSecretKeyRef, resolveIntegrityKeys } from '../integrity/secret-keys.ts';
import {
  subscribeToAuthenticationEvents,
  subscribeToDataChanges,
  type AuditAttributionCarrier,
} from '../recording/auto-record.ts';
import { MemoryAuditStorage } from '../storage/memory-audit.ts';
import { LogAuditStorage } from '../storage/log-audit.ts';
import { DatabaseAuditStorage } from '../storage/database-audit.ts';
import { FileAuditStorage } from '../storage/file-audit.ts';
import { checks, readAuditLevel, readAuditPath, readAuditTable } from '../options.ts';
import { VERSION } from '../version.ts';

/** Plugin name — matches the package name without the scope. */
const PLUGIN_NAME = 'audit-plugin';

/** Default storage backend. */
const DEFAULT_STORAGE: AuditStorageType = 'memory';

/** The database storage's default table, mirrored here so the audit storage's own writes are not recorded. */
const DEFAULT_AUDIT_TABLE = 'audit_logs';

const LOG_PRIORITY = { trace: 0, debug: 1, info: 2, warn: 3, error: 4, fatal: 5 } as const;

/**
 * Builds an {@linkcode IAuditStorage} for the configured backend.
 *
 * @param type - Storage backend id
 * @param options - Backend-specific options
 * @param ctx - Plugin context (for the logger and `runtime.fs`)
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
      const registered =
        options.logger === undefined && ctx.services.has(CAPABILITIES.LOGGER)
          ? ctx.services.get<ILogger>(CAPABILITIES.LOGGER)
          : undefined;
      const logger = options.logger ?? registered;
      if (logger === undefined) {
        throw new Error(
          'LogAuditStorage requires the logger capability; register LoggerPlugin or choose another storage',
        );
      }
      const level = options.level ?? 'info';
      const threshold = registered?.level;
      if (
        logger === registered &&
        threshold !== undefined &&
        LOG_PRIORITY[threshold] > LOG_PRIORITY[level]
      ) {
        const message = `audit-plugin: logger level '${threshold}' must include audit level '${level}' to record entries.`;
        warnAtStart(ctx, message);
      }
      return new LogAuditStorage({ logger, level });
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
      if (fs.appendFile === undefined) {
        warnAtStart(
          ctx,
          'audit-plugin: file storage uses read and rewrite when runtime.fs.appendFile is unavailable.',
        );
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

/** Warns through the registered logger, or `reportError` when it drops warnings or is absent. */
function warnAtStart(ctx: IPluginContext, msg: string): void {
  observeCallback(
    () => {
      const logger = ctx.logger;
      const dropped = logger?.level !== undefined && LOG_PRIORITY[logger.level] > LOG_PRIORITY.warn;
      if (logger === undefined || (dropped && ctx.runtime.reportError !== undefined)) {
        return ctx.runtime.reportError?.({ level: 'warn', msg });
      }
      return logger.warn(msg);
    },
    () => undefined,
  );
}

/**
 * AuditPlugin factory — registers an `IAuditLogger` under `CAPABILITIES.AUDIT`.
 *
 * The default storage is `'memory'` (zero-dependency, non-durable). Explicitly
 * configure `'log'`, `'database'`, or `'file'` for other backends.
 *
 * An integrity key entry may name a secret (`{ secretName }`) instead of
 * carrying its bytes: the name is resolved at start — the secrets manager,
 * then configuration, then the runtime environment — before the audit service
 * is registered, and read once: rotating a named secret needs a restart.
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
 *
 * // Integrity keys from the secrets manager (falls back to config, then env)
 * app.register(AuditPlugin({
 *   integrity: {
 *     keys: { '2026-12': { secretName: 'AUDIT_SIGNING_KEY' } },
 *     current: '2026-12',
 *   },
 * }));
 * ```
 * @param options - Plugin configuration
 * @returns The plugin instance
 */
export function AuditPlugin(options?: AuditPluginOptions): IPlugin {
  const checked = checks.object('options', options);
  const storageType =
    checks.oneOf('storage', checked?.storage, ['memory', 'log', 'database', 'file']) ??
    DEFAULT_STORAGE;
  const given = checks.object('options', checked?.options);
  const level = readAuditLevel(given?.level);
  const table = readAuditTable(given?.table);
  const path = readAuditPath(given?.path);
  const logger = given?.logger;
  const client = given?.client;
  const backendOptions: AuditStorageOptions = {
    ...(level === undefined ? {} : { level }),
    ...(table === undefined ? {} : { table }),
    ...(path === undefined ? {} : { path }),
    ...(logger === undefined ? {} : { logger }),
    ...(client === undefined ? {} : { client }),
  };
  const redaction = resolveRedaction(checked?.redaction);
  // Both validated WHEN THE FACTORY IS CALLED, so a malformed key set or
  // entity list fails construction and never a request. The integrity
  // snapshot is the plugin's OWN frozen copy of the caller's entries: named
  // entries are resolved at start, literal ones are ready here.
  const integrity = validatePluginIntegrity(checked?.integrity);
  // At least one entry names a secret: the SECRETS and CONFIG edges below
  // order those sources before this plugin, and `register` resolves the
  // names before the audit service exists.
  const namedKeys = integrity?.kind === 'named';
  const record = checks.object('record', checked?.record);
  const dataChanges = validateRecordDataChanges(record);
  // The authentication family is a boolean arm, validated WHEN THE
  // FACTORY IS CALLED too: the declared type is `true`, so any other present
  // value is a JavaScript caller's mistake refused here, not silently ignored.
  const authentication = validateRecordAuthentication(record);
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
    // The SECRETS and CONFIG edges exist only when an entry names a secret:
    // they order SecretsPlugin and ConfigPlugin — the sources start
    // resolution reads — before this one. Without them no edge orders the
    // three plugins.
    optionalDependencies: [
      'logger',
      ...(dataChanges === undefined ? [] : [dataChangesSource]),
      ...(authentication ? [CAPABILITIES.AUTH_EVENTS] : []),
      ...(namedKeys ? [CAPABILITIES.SECRETS, CAPABILITIES.CONFIG] : []),
    ],
    provides: [CAPABILITIES.AUDIT],
    priority: PLUGIN_PRIORITY.NORMAL,

    register(ctx: IPluginContext): void | Promise<void> {
      const runtime = ctx.services.get<IRuntimeServices>(CAPABILITIES.RUNTIME);
      // Attribution is wired at registration or not at all: the carrier
      // (hook + async context + middleware) exists exactly when
      // `record.dataChanges.attribute` is configured, and a runtime without
      // `createAsyncContext` refuses HERE, before anything starts or any
      // named integrity key is resolved — never per request. Without
      // `attribute` nothing is created: no middleware, no async context, and
      // recorded entries keep their current shape.
      const attribution =
        dataChanges?.attribute === undefined
          ? undefined
          : createAttributionCarrier(ctx, dataChanges.attribute);
      // The service, the health indicator and the lifecycle hooks, once the
      // integrity keys are final — literal at the factory call, named ones
      // resolved at start. `CAPABILITIES.AUDIT` is registered ONLY here, so
      // no entry is ever written unsigned or under a placeholder key.
      // The storage is created here, AFTER any named key resolved: a start
      // refused by a missing or short secret opens no storage, so nothing is
      // left without the close hook below.
      const complete = (keys: AuditIntegrityOptions | undefined): void => {
        const storage = createStorage(storageType, backendOptions, ctx);
        const service = new AuditService(storage, runtime, redaction, keys);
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
              unsubscribeAuth = subscribeToAuthenticationEvents(
                ctx,
                service,
                storageType === 'log',
              );
            }
          });
        }

        ctx.lifecycle.onClose(() => {
          unsubscribeData?.();
          unsubscribeAuth?.();
          return storage.close();
        });
      };

      if (integrity === undefined || integrity.kind === 'literal') {
        // No entry names a secret: nothing to resolve — register stays
        // SYNCHRONOUS and returns `undefined`, exactly as before.
        complete(integrity?.integrity);
        return;
      }
      // At least one entry names a secret: resolve them BEFORE the service is
      // registered, so no entry is ever written unsigned or with a placeholder
      // key. The value is read once here — a rotation needs a restart. A
      // refusal (a secret not set, a key under the floor) rejects the start.
      return resolveIntegrityKeys(integrity.integrity, ctx.services, runtime, {
        warn: (message) => warnAtStart(ctx, message),
      }).then(complete);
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
 * The factory-time integrity snapshot: the caller's entries copied into the
 * plugin's OWN frozen record, so a later mutation of the caller's record
 * changes nothing. `literal` carries the whole set as literal bytes — no
 * entry names a secret — and is what the `AuditService` signs with directly;
 * `named` carries the set with its secret-naming entries, resolved at start
 * by {@linkcode resolveIntegrityKeys}.
 */
type PluginIntegrity =
  | { readonly kind: 'literal'; readonly integrity: AuditIntegrityOptions }
  | { readonly kind: 'named'; readonly integrity: AuditPluginIntegrityOptions };

/**
 * The stand-in a secret-naming entry carries through the factory-time
 * validation: the ONE measurement runs over every literal key and `current`
 * at the factory call, and a named entry's bytes do not exist until start
 * resolves them. The stand-in never signs anything — resolution replaces
 * every named entry before the `AuditService` sees the set.
 */
const NAMED_KEY_STAND_IN = 'setu-audit-integrity-named-key-stand-in';

const integrityChecks = optionChecks(PLUGIN_NAME, { error: (message) => new RangeError(message) });

/**
 * Validates the integrity options when the factory is called, and copies the
 * entries into the plugin's OWN frozen record — the caller's record is never
 * kept, so mutating it afterwards changes nothing.
 *
 * ONE function checks every entry's form. A literal (`string` or
 * `Uint8Array`) is measured by the SAME {@linkcode validateIntegrityOptions}
 * the exported `AuditService` constructor runs — at least one key, the
 * 32-byte minimum, `current` naming a key — with each secret-naming entry
 * carrying a stand-in through that measurement; a `{ secretName }` entry must
 * carry a non-empty string name, refused here with a `RangeError` naming the
 * key id; any other entry is refused by the same measurement, with today's
 * message, so neither entry point can run a weaker check and no second
 * byte-length rule exists.
 *
 * No message, log line or error ever contains key bytes — only the key id
 * and a secret NAME, both identifiers the operator chose, never a secret.
 *
 * @param integrity - The configured integrity options, or `undefined`
 * @returns The frozen snapshot, or `undefined` when none are configured
 * @throws {RangeError} When `keys` is empty, an entry has a malformed form,
 *   a literal key is shorter than 32 bytes, or `current` names no key
 * @since 0.14.0
 */
function validatePluginIntegrity(
  integrity: AuditPluginIntegrityOptions | undefined,
): PluginIntegrity | undefined {
  if (integrity === undefined) return undefined;
  const checked = integrityChecks.required.object('integrity', integrity);
  const entries = Object.entries(integrityChecks.required.record('integrity.keys', checked.keys));
  const current = integrityChecks.required.text('integrity.current', checked.current);
  if (entries.length === 0) {
    throw new RangeError('AuditPlugin integrity requires at least one key');
  }
  // The plugin's own copies: literals carry fresh bytes — a caller mutating
  // its own `Uint8Array` after the factory call changes nothing — and named
  // entries carry the name only. Both are null-prototype: the key ids are
  // free strings the operator picks, so an own `__proto__` id (a JSON key)
  // must become a real own property here, not run a prototype setter that
  // silently drops it.
  const keys: Record<string, string | Uint8Array | AuditSecretKey> = Object.create(null);
  const measured: Record<string, string | Uint8Array> = Object.create(null);
  let named = false;
  for (const [keyId, key] of entries) {
    // The declared union is what the TYPE says; a runtime caller can still
    // hand over anything, so every entry is classified from a widened value.
    const candidate: unknown = key;
    if (typeof candidate === 'string' || candidate instanceof Uint8Array) {
      const literal = typeof candidate === 'string' ? candidate : new Uint8Array(candidate);
      keys[keyId] = literal;
      measured[keyId] = literal;
      continue;
    }
    if (isSecretKeyRef(candidate)) {
      const ref = integrityChecks.required.object(
        `integrity.keys '${keyId}' secretName`,
        candidate as AuditSecretKey,
      );
      const secretName = integrityChecks.required.text(
        `integrity.keys '${keyId}' secretName`,
        ref.secretName,
      );
      keys[keyId] = { secretName };
      measured[keyId] = NAMED_KEY_STAND_IN;
      named = true;
      continue;
    }
    // Neither a literal nor a secret-naming ref: refused by the SAME one
    // measurement, with today's message — one entry, measured by the one
    // function. The cast only satisfies the call's type; the callee re-checks
    // the shape from a widened value.
    validateIntegrityOptions({
      keys: { [keyId]: candidate as string | Uint8Array },
      current: keyId,
    });
  }
  // The ONE validation over the copy: every literal key's length, `current`
  // naming a key of the set, the set non-empty.
  validateIntegrityOptions({ keys: measured, current });
  return named
    ? {
        kind: 'named',
        integrity: Object.freeze({ keys: Object.freeze(keys), current }),
      }
    : {
        kind: 'literal',
        integrity: Object.freeze({ keys: Object.freeze(measured), current }),
      };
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
  const dataChanges = checks.object('record.dataChanges', record?.dataChanges);
  if (dataChanges === undefined) return undefined;
  const entities = checks.required.textList('record.dataChanges.entities', dataChanges.entities);
  if (entities.length === 0) {
    throw new TypeError('AuditPlugin record.dataChanges.entities must list at least one entity');
  }
  const connection = checks.text('record.dataChanges.connection', dataChanges.connection);
  const attribute = checks
    .func('record.dataChanges.attribute', dataChanges.attribute)
    ?.bind(dataChanges);
  const before = checks.boolean('record.dataChanges.before', dataChanges.before);
  return {
    entities,
    ...(connection === undefined ? {} : { connection }),
    ...(attribute === undefined ? {} : { attribute }),
    ...(before === undefined ? {} : { before }),
  };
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
  if (redaction === undefined) return undefined;
  if (typeof redaction === 'object' && redaction !== null && 'redactRecord' in redaction)
    return redaction;
  const policy = checks.required.object('redaction', redaction);
  const fields = Object.fromEntries(
    Object.entries(checks.required.record('redaction.fields', policy.fields)).map(
      ([key, field]) => {
        if (typeof field === 'string')
          return [key, checks.required.text('redaction.fields', field)];
        const definition = checks.required.object('redaction.fields', field);
        const classification = checks.required.text(
          'redaction.fields.classification',
          definition.classification,
        );
        const redactor = checks
          .func('redaction.fields.redactor', definition.redactor)
          ?.bind(definition);
        return [key, { classification, ...(redactor === undefined ? {} : { redactor }) }];
      },
    ),
  );
  const configuredRedactors = policy.redactors;
  const redactors = checks.record('redaction.redactors', configuredRedactors);
  const defaultRedactor = checks
    .func('redaction.defaultRedactor', policy.defaultRedactor)
    ?.bind(policy);
  return createRedactionService({
    fields,
    ...(redactors === undefined
      ? {}
      : {
          redactors: Object.fromEntries(
            Object.entries(redactors).map(([key, fn]) => [
              key,
              checks.required.func('redaction.redactors', fn).bind(configuredRedactors),
            ]),
          ),
        }),
    ...(defaultRedactor === undefined ? {} : { defaultRedactor }),
  });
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
