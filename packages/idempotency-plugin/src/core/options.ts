/**
 * Option shape validation (call time) and resolution (merge with plugin
 * defaults, then cross-field rules) for the route, ingress and plugin options
 * (plan §3.9, §3.13).
 *
 * @module
 */
import type {
  IdempotencyFingerprintSource,
  IdempotencyKeySource,
  IdempotentIngressOptions,
  IdempotentRouteOptions,
  IngressContext,
  IngressIdempotencyFingerprintSource,
  IngressIdempotencyKeySource,
  IRedactionService,
  RouteIdempotencyMetadata,
} from '@setu-ts/common';
import { createRedactionService, describeValueKind } from '@setu-ts/common';
import {
  DEFAULT_HTTP_LEASE_MS,
  DEFAULT_INGRESS_LEASE_MS,
  DEFAULT_MAX_RESPONSE_BYTES,
  DEFAULT_MEMORY_MAX_ENTRIES,
  DEFAULT_TTL_MS,
  IDEMPOTENCY_KEY_HEADER,
  MAX_BODY_FIELD_CHARS,
  MAX_INGRESS_TARGET_CHARS,
  MAX_INGRESS_TARGETS,
  MAX_KEY_PREFIX_CHARS,
  MAX_LEASE_MS,
  MAX_MEMORY_BYTES,
  MAX_MEMORY_ENTRIES,
  MAX_NAMESPACE_CHARS,
  MAX_PURGE_BATCH,
  MAX_RESPONSE_BYTES,
  MAX_RESULT_BYTES,
  MAX_TIMEOUT_MS,
  MAX_TTL_MS,
  MIN_MEMORY_BYTES,
  MIN_WITHIN_TTL_MS,
  REPLAY_HEADER_DENY_SET,
  STORE_NAMESPACE_PATTERN,
} from '../constants.ts';
import { IdempotencyConfigurationError } from '../errors.ts';
import type {
  IdempotencyPluginOptions,
  IdempotencyStoreConfig,
  TransactionalIdempotencyOptions,
} from '../interfaces/index.ts';
import { describeThrown } from './safe-log.ts';
import { validateInjectedClient } from '../stores/redis-client.ts';
import { checks } from '../option-checks.ts';

/** The plugin-level defaults a route or ingress option set resolves against. */
export interface IdempotencyDefaults {
  /** Default HTTP lease. */
  readonly leaseMs: number;
  /** Default ingress lease. */
  readonly ingressLeaseMs: number;
  /** Default retention. */
  readonly ttlMs: number;
  /** Default HTTP body cap. */
  readonly maxResponseBytes: number;
}

/** A route option set with every default applied and cross-field rules checked. */
export interface ResolvedRouteOptions {
  readonly key: IdempotencyKeySource;
  readonly required: boolean;
  readonly principal: 'required' | 'optional';
  readonly namespace: string | undefined;
  readonly fingerprint: IdempotencyFingerprintSource;
  readonly leaseMs: number;
  readonly ttlMs: number;
  readonly response: 'full' | 'status';
  readonly maxResponseBytes: number;
  readonly replayHeaders: readonly string[];
  readonly redaction: IRedactionService | undefined;
  readonly onUnknownOutcome: 'record' | 'release';
}

/** A route option set whose redaction policy has been built into a service. */
export interface CheckedRouteOptions extends Omit<IdempotentRouteOptions, 'redaction'> {
  readonly redaction?: IRedactionService;
}

/** An ingress option set with every default applied and cross-field rules checked. */
export interface ResolvedIngressOptions {
  readonly key: IngressIdempotencyKeySource;
  readonly fingerprint: IngressIdempotencyFingerprintSource;
  readonly scope: ((ctx: IngressContext) => string | Promise<string>) | undefined;
  readonly leaseMs: number;
  readonly ttlMs: number;
  readonly topics: readonly string[];
  readonly jobNames: readonly string[];
}

/** True for a string of `min`–`max` characters, each in `0x21`–`0x7E`. */
function isPrintableAscii(value: string, min: number, max: number): boolean {
  if (value.length < min || value.length > max) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x21 || code > 0x7e) return false;
  }
  return true;
}

/** True for a string of `min`–`max` characters, none below U+0020. */
function isTextWithoutControls(value: string, min: number, max: number): boolean {
  if (value.length < min || value.length > max) return false;
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) < 0x20) return false;
  }
  return true;
}

/** True when the string is accepted by the platform's `Headers` as a name. */
function isValidHeaderName(name: string): boolean {
  if (name.length === 0) return false;
  try {
    new Headers().set(name, 'x');
    return true;
  } catch {
    return false;
  }
}

/** True for an object exposing both redaction members. */
function isRedactionService(value: unknown): value is IRedactionService {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<Record<'redactValue' | 'redactRecord', unknown>>;
  return (
    typeof candidate.redactValue === 'function' && typeof candidate.redactRecord === 'function'
  );
}

/** Validates a `key` source and names the failing field. */
function validateRouteKeySource(key: IdempotencyKeySource): IdempotencyKeySource {
  if (typeof key === 'function') {
    return checks.required.func('key', key);
  }
  const source = checks.required.object<Record<string, unknown>>(
    'key',
    key as Record<string, unknown> | null | undefined,
  );
  if ('header' in source) {
    const header = source.header;
    if (typeof header !== 'string' || !isValidHeaderName(header)) {
      throw new IdempotencyConfigurationError(
        'key.header',
        `idempotency: key.header is not a valid header name; received ${describeValueKind(header)}`,
      );
    }
    return { header };
  }
  if ('bodyField' in source) {
    const bodyField = source.bodyField;
    if (
      typeof bodyField !== 'string' ||
      !isTextWithoutControls(bodyField, 1, MAX_BODY_FIELD_CHARS)
    ) {
      throw new IdempotencyConfigurationError(
        'key.bodyField',
        `idempotency: key.bodyField must be 1 to 256 characters; received ${describeValueKind(bodyField)}`,
      );
    }
    return { bodyField };
  }
  throw new IdempotencyConfigurationError(
    'key',
    'idempotency: key must be a header, a bodyField, or a function',
  );
}

/**
 * Validates a route option set's SHAPE, each field alone, and returns a copy
 * carrying the checked values.
 *
 * @param options - The route option set
 * @returns The checked copy
 * @throws {IdempotencyConfigurationError} When a field is invalid
 */
export function validateRouteOptionShape(options: IdempotentRouteOptions): CheckedRouteOptions {
  const input = checks.required.object<IdempotentRouteOptions>(
    'options',
    options as IdempotentRouteOptions | null | undefined,
  );
  const keySource = input.key;
  const key = keySource === undefined ? undefined : validateRouteKeySource(keySource);
  const required = checks.boolean('required', input.required);
  const principal = checks.oneOf('principal', input.principal, ['required', 'optional'] as const);
  // Each member is read once: the value checked is the value returned.
  const namespace: unknown = input.namespace;
  if (namespace !== undefined) {
    if (
      typeof namespace !== 'string' ||
      !isTextWithoutControls(namespace, 1, MAX_NAMESPACE_CHARS)
    ) {
      throw new IdempotencyConfigurationError(
        'namespace',
        `idempotency: namespace must be 1 to 256 characters with no control characters; received ${describeValueKind(namespace)}`,
      );
    }
  }
  let fingerprint: IdempotentRouteOptions['fingerprint'];
  const fingerprintSource = input.fingerprint;
  if (fingerprintSource !== undefined) {
    if (typeof fingerprintSource === 'function') {
      fingerprint = fingerprintSource;
    } else if (fingerprintSource !== 'request') {
      throw new IdempotencyConfigurationError(
        'fingerprint',
        `idempotency: fingerprint must be 'request' or a function; received ${describeValueKind(fingerprintSource)}`,
      );
    } else {
      fingerprint = 'request';
    }
  }
  const leaseMs = checks.number('leaseMs', input.leaseMs, {
    min: 1,
    max: MAX_LEASE_MS,
    integer: true,
  });
  const ttlMs = checks.number('ttlMs', input.ttlMs, {
    min: 1,
    max: MAX_TTL_MS,
    integer: true,
  });
  const response = checks.oneOf('response', input.response, ['full', 'status'] as const);
  const onUnknownOutcome = checks.oneOf('onUnknownOutcome', input.onUnknownOutcome, [
    'record',
    'release',
  ] as const);
  const maxResponseBytes = checks.number('maxResponseBytes', input.maxResponseBytes, {
    min: 0,
    max: MAX_RESPONSE_BYTES,
    integer: true,
  });
  const listed: unknown = input.replayHeaders;
  let replayHeaders: readonly string[] | undefined;
  if (listed !== undefined) {
    if (!Array.isArray(listed)) {
      throw new IdempotencyConfigurationError(
        'replayHeaders',
        `idempotency: replayHeaders must be an array; received ${describeValueKind(listed)}`,
      );
    }
    replayHeaders = Object.freeze(Array.from(listed));
    for (const name of replayHeaders) {
      if (typeof name !== 'string' || !isValidHeaderName(name)) {
        throw new IdempotencyConfigurationError(
          'replayHeaders',
          `idempotency: a replayHeaders entry is not a valid header name; received ${describeValueKind(name)}`,
        );
      }
      if (REPLAY_HEADER_DENY_SET.has(name.toLowerCase())) {
        throw new IdempotencyConfigurationError(
          'replayHeaders',
          'idempotency: a replayHeaders entry is on the replay deny list',
        );
      }
    }
  }
  let redaction: IRedactionService | undefined;
  const givenRedaction = input.redaction;
  if (givenRedaction !== undefined) {
    if (isRedactionService(givenRedaction)) {
      redaction = givenRedaction;
    } else {
      try {
        redaction = createRedactionService(givenRedaction);
      } catch (error) {
        // The validator's message names the fault (a field path and a value
        // kind, never a value), so a wrong policy names its reason.
        throw new IdempotencyConfigurationError(
          'redaction',
          `idempotency: redaction must be a policy with fields, or a service: ${describeThrown(error)}`,
        );
      }
    }
  }
  return {
    ...(namespace === undefined ? {} : { namespace }),
    ...(replayHeaders === undefined ? {} : { replayHeaders }),
    ...(redaction === undefined ? {} : { redaction }),
    ...(key === undefined ? {} : { key }),
    ...(required === undefined ? {} : { required }),
    ...(principal === undefined ? {} : { principal }),
    ...(fingerprint === undefined ? {} : { fingerprint }),
    ...(leaseMs === undefined ? {} : { leaseMs }),
    ...(ttlMs === undefined ? {} : { ttlMs }),
    ...(response === undefined ? {} : { response }),
    ...(onUnknownOutcome === undefined ? {} : { onUnknownOutcome }),
    ...(maxResponseBytes === undefined ? {} : { maxResponseBytes }),
  };
}

/** Validates the `topics` / `jobNames` allow-list of an ingress option set and copies the lists. */
function validateIngressTargets(
  options: IdempotentIngressOptions,
): Pick<IdempotentIngressOptions, 'topics' | 'jobNames'> {
  const topics: unknown = options.topics;
  const jobNames: unknown = options.jobNames;
  if (topics === undefined && jobNames === undefined) {
    throw new IdempotencyConfigurationError(
      'topics',
      'idempotency: idempotentIngress needs a non-empty topics or jobNames list',
    );
  }
  const targets: { topics?: readonly string[]; jobNames?: readonly string[] } = {};
  for (const [field, given] of [
    ['topics', topics],
    ['jobNames', jobNames],
  ] as const) {
    if (given === undefined) continue;
    const list: readonly unknown[] = Array.isArray(given) ? Array.from<unknown>(given) : [];
    if (list.length === 0) {
      throw new IdempotencyConfigurationError(
        field,
        `idempotency: ${field} must be a non-empty array; received ${describeValueKind(given)}`,
      );
    }
    if (list.length > MAX_INGRESS_TARGETS) {
      throw new IdempotencyConfigurationError(field, `idempotency: ${field} has too many entries`);
    }
    for (const entry of list) {
      if (typeof entry !== 'string' || !isTextWithoutControls(entry, 1, MAX_INGRESS_TARGET_CHARS)) {
        throw new IdempotencyConfigurationError(
          field,
          `idempotency: a ${field} entry is invalid; received ${describeValueKind(entry)}`,
        );
      }
    }
    targets[field] = Object.freeze(list) as readonly string[];
  }
  return targets;
}

/**
 * Validates an ingress option set's SHAPE, each field alone, and returns a copy
 * carrying the checked values.
 *
 * @param options - The ingress option set
 * @returns The checked copy
 * @throws {IdempotencyConfigurationError} When a field is invalid
 */
export function validateIngressOptionShape(
  options: IdempotentIngressOptions,
): IdempotentIngressOptions {
  const input = checks.required.object<IdempotentIngressOptions>(
    'options',
    options as IdempotentIngressOptions | null | undefined,
  );
  const targets = validateIngressTargets(input);
  let key: IdempotentIngressOptions['key'];
  const keySource = input.key;
  if (keySource !== undefined) {
    key =
      typeof keySource === 'function'
        ? keySource
        : checks.required.oneOf('key', keySource, [
            'auto',
            'job-id',
            'deduplication-header',
          ] as const);
  }
  let fingerprint: IdempotentIngressOptions['fingerprint'];
  const fingerprintSource = input.fingerprint;
  if (fingerprintSource !== undefined) {
    fingerprint =
      typeof fingerprintSource === 'function'
        ? fingerprintSource
        : checks.required.oneOf('fingerprint', fingerprintSource, ['payload'] as const);
  }
  const scope = checks.func('scope', input.scope);
  const leaseMs = checks.number('leaseMs', input.leaseMs, {
    min: 1,
    max: MAX_LEASE_MS,
    integer: true,
  });
  const ttlMs = checks.number('ttlMs', input.ttlMs, {
    min: 1,
    max: MAX_TTL_MS,
    integer: true,
  });
  // `validateIngressTargets` refused a set without topics and job names.
  return {
    ...targets,
    ...(key === undefined ? {} : { key }),
    ...(fingerprint === undefined ? {} : { fingerprint }),
    ...(scope === undefined ? {} : { scope }),
    ...(leaseMs === undefined ? {} : { leaseMs }),
    ...(ttlMs === undefined ? {} : { ttlMs }),
  } as IdempotentIngressOptions;
}

/** Validates the `memory` store arm and returns a copy of its checked values. */
function validateMemoryConfig(
  config: Extract<IdempotencyStoreConfig, { type: 'memory' }>,
): IdempotencyStoreConfig {
  const maxEntries = checks.number('store.maxEntries', config.maxEntries, {
    min: 1,
    max: MAX_MEMORY_ENTRIES,
    integer: true,
  });
  const maxEntriesPerScope = checks.number('store.maxEntriesPerScope', config.maxEntriesPerScope, {
    min: 1,
    max: maxEntries ?? DEFAULT_MEMORY_MAX_ENTRIES,
    integer: true,
  });
  const maxBytes = checks.number('store.maxBytes', config.maxBytes, {
    min: MIN_MEMORY_BYTES,
    max: MAX_MEMORY_BYTES,
    integer: true,
  });
  return {
    type: 'memory',
    ...(maxEntries === undefined ? {} : { maxEntries }),
    ...(maxEntriesPerScope === undefined ? {} : { maxEntriesPerScope }),
    ...(maxBytes === undefined ? {} : { maxBytes }),
  };
}

/** Validates the shared `redis` fields and the `keyPrefix`. */
function validateRedisCommon(
  namespace: unknown,
  keyPrefix: unknown,
): { readonly namespace: string; readonly keyPrefix?: string } {
  if (typeof namespace !== 'string' || !STORE_NAMESPACE_PATTERN.test(namespace)) {
    throw new IdempotencyConfigurationError(
      'store.namespace',
      `idempotency: store.namespace must match ^[a-z0-9][a-z0-9._-]{0,63}$; received ${describeValueKind(namespace)}`,
    );
  }
  if (
    keyPrefix !== undefined &&
    (typeof keyPrefix !== 'string' || !isPrintableAscii(keyPrefix, 1, MAX_KEY_PREFIX_CHARS))
  ) {
    throw new IdempotencyConfigurationError(
      'store.keyPrefix',
      `idempotency: store.keyPrefix is invalid; received ${describeValueKind(keyPrefix)}`,
    );
  }
  return { namespace, ...(keyPrefix === undefined ? {} : { keyPrefix }) };
}

/** Validates a store configuration and returns a copy, naming the failing option path. */
function validateStoreConfig(config: IdempotencyStoreConfig): IdempotencyStoreConfig {
  const input = checks.required.object<IdempotencyStoreConfig>(
    'store',
    config as IdempotencyStoreConfig | null | undefined,
  );
  const type = checks.required.oneOf('store.type', input.type, [
    'memory',
    'redis',
    'custom',
  ] as const);
  if (type === 'memory') {
    return validateMemoryConfig(input as Extract<IdempotencyStoreConfig, { type: 'memory' }>);
  }
  if (type === 'custom') {
    const custom = input as Extract<IdempotencyStoreConfig, { type: 'custom' }>;
    const store = custom.store;
    if (typeof store !== 'object' || store === null) {
      throw new IdempotencyConfigurationError(
        'store.store',
        `idempotency: store.store must be an IIdempotencyStore; received ${describeValueKind(store)}`,
      );
    }
    const candidate = store as Partial<
      Record<'name' | 'connect' | 'claim' | 'complete' | 'release', unknown>
    >;
    if (
      typeof candidate.name !== 'string' ||
      typeof candidate.connect !== 'function' ||
      typeof candidate.claim !== 'function' ||
      typeof candidate.complete !== 'function' ||
      typeof candidate.release !== 'function'
    ) {
      throw new IdempotencyConfigurationError(
        'store.store',
        `idempotency: store.store must be an IIdempotencyStore; received ${describeValueKind(store)}`,
      );
    }
    return { type: 'custom', store };
  }
  const redis = input as Extract<IdempotencyStoreConfig, { type: 'redis' }>;
  const common = validateRedisCommon(redis.namespace, redis.keyPrefix);
  const client = redis.client;
  if (client !== undefined) {
    validateInjectedClient(client);
    return { type: 'redis', ...common, client };
  }
  const built = redis as Extract<IdempotencyStoreConfig, { type: 'redis'; url: string }>;
  const url = checks.required.text('store.url', built.url);
  const commandTimeoutMs = checks.number('store.commandTimeoutMs', built.commandTimeoutMs, {
    min: 0,
    max: MAX_TIMEOUT_MS,
    integer: true,
  });
  return {
    type: 'redis',
    ...common,
    url,
    ...(commandTimeoutMs === undefined ? {} : { commandTimeoutMs }),
  };
}

/** Validates the tier-C `transactional` option set's shape. */
function validateTransactionalShape(
  transactional: TransactionalIdempotencyOptions,
): TransactionalIdempotencyOptions {
  const input = checks.required.object<TransactionalIdempotencyOptions>(
    'transactional',
    transactional as TransactionalIdempotencyOptions | null | undefined,
  );
  const entry = input.store;
  if (
    entry === undefined ||
    entry === null ||
    (typeof entry !== 'object' && typeof entry !== 'function')
  ) {
    throw new IdempotencyConfigurationError(
      'transactional.store',
      `idempotency: transactional.store must be an ITransactionalIdempotencyStore or a factory; received ${describeValueKind(entry)}`,
    );
  }
  if (typeof entry === 'object') {
    const candidate = entry as Partial<Record<'find' | 'run' | 'purge' | 'verify', unknown>>;
    if (
      typeof candidate.find !== 'function' ||
      typeof candidate.run !== 'function' ||
      typeof candidate.purge !== 'function' ||
      typeof candidate.verify !== 'function'
    ) {
      throw new IdempotencyConfigurationError(
        'transactional.store',
        `idempotency: transactional.store must be an ITransactionalIdempotencyStore; received ${describeValueKind(entry)}`,
      );
    }
  }
  const ttlMs = checks.number('transactional.ttlMs', input.ttlMs, {
    min: MIN_WITHIN_TTL_MS,
    max: MAX_TTL_MS,
    integer: true,
  });
  const storeTimeoutMs = checks.number('transactional.storeTimeoutMs', input.storeTimeoutMs, {
    min: 1,
    max: MAX_TIMEOUT_MS,
    integer: true,
  });
  const maxResultBytes = checks.number('transactional.maxResultBytes', input.maxResultBytes, {
    min: 2,
    max: MAX_RESULT_BYTES,
    integer: true,
  });
  const purge = input.purge;
  if (purge === undefined) {
    return {
      store: entry,
      ...(ttlMs === undefined ? {} : { ttlMs }),
      ...(storeTimeoutMs === undefined ? {} : { storeTimeoutMs }),
      ...(maxResultBytes === undefined ? {} : { maxResultBytes }),
    };
  }
  const purgeInput = checks.required.object('transactional.purge', purge);
  const schedule = checks.boolean('transactional.purge.schedule', purgeInput.schedule);
  const intervalMs = checks.timerMs('transactional.purge.intervalMs', purgeInput.intervalMs);
  const batch = checks.number('transactional.purge.batch', purgeInput.batch, {
    min: 1,
    max: MAX_PURGE_BATCH,
    integer: true,
  });
  return {
    store: entry,
    ...(ttlMs === undefined ? {} : { ttlMs }),
    ...(storeTimeoutMs === undefined ? {} : { storeTimeoutMs }),
    ...(maxResultBytes === undefined ? {} : { maxResultBytes }),
    purge: {
      ...(schedule === undefined ? {} : { schedule }),
      ...(intervalMs === undefined ? {} : { intervalMs }),
      ...(batch === undefined ? {} : { batch }),
    },
  };
}

/**
 * Validates a plugin option set's SHAPE, each field alone, and returns a copy
 * carrying the checked values.
 *
 * @param options - The plugin option set
 * @returns The checked copy
 * @throws {IdempotencyConfigurationError} When a field is invalid
 */
export function validatePluginOptionShape(
  options: IdempotencyPluginOptions,
): IdempotencyPluginOptions {
  const input = checks.required.object<IdempotencyPluginOptions>(
    'options',
    options as IdempotencyPluginOptions | null | undefined,
  );
  const leaseMs = checks.number('leaseMs', input.leaseMs, {
    min: 1,
    max: MAX_LEASE_MS,
    integer: true,
  });
  const ingressLeaseMs = checks.number('ingressLeaseMs', input.ingressLeaseMs, {
    min: 1,
    max: MAX_LEASE_MS,
    integer: true,
  });
  const ttlMs = checks.number('ttlMs', input.ttlMs, {
    min: 1,
    max: MAX_TTL_MS,
    integer: true,
  });
  const maxResponseBytes = checks.number('maxResponseBytes', input.maxResponseBytes, {
    min: 0,
    max: MAX_RESPONSE_BYTES,
    integer: true,
  });
  const store = input.store === undefined ? undefined : validateStoreConfig(input.store);
  const transactional =
    input.transactional === undefined ? undefined : validateTransactionalShape(input.transactional);
  return {
    ...(leaseMs === undefined ? {} : { leaseMs }),
    ...(ingressLeaseMs === undefined ? {} : { ingressLeaseMs }),
    ...(ttlMs === undefined ? {} : { ttlMs }),
    ...(maxResponseBytes === undefined ? {} : { maxResponseBytes }),
    ...(store === undefined ? {} : { store }),
    ...(transactional === undefined ? {} : { transactional }),
  };
}

/** Applies the plugin defaults to a plugin option set. */
export function resolveDefaults(
  options: IdempotencyPluginOptions | undefined,
): IdempotencyDefaults {
  const resolved: IdempotencyDefaults = {
    leaseMs: options?.leaseMs ?? DEFAULT_HTTP_LEASE_MS,
    ingressLeaseMs: options?.ingressLeaseMs ?? DEFAULT_INGRESS_LEASE_MS,
    ttlMs: options?.ttlMs ?? DEFAULT_TTL_MS,
    maxResponseBytes: options?.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
  };
  if (resolved.ttlMs < resolved.leaseMs || resolved.ttlMs < resolved.ingressLeaseMs) {
    throw new IdempotencyConfigurationError(
      'ttlMs',
      'idempotency: ttlMs must be at least the lease',
    );
  }
  return resolved;
}

/**
 * Resolves a route option set against the plugin defaults and checks
 * cross-field rules.
 *
 * @param options - The route option set
 * @param defaults - The plugin defaults
 * @returns The resolved route options
 * @throws {IdempotencyConfigurationError} When shape or a cross-field rule fails
 */
export function resolveRouteOptions(
  options: IdempotentRouteOptions | undefined,
  defaults: IdempotencyDefaults,
): ResolvedRouteOptions {
  const source = validateRouteOptionShape(options === undefined ? {} : options);
  const leaseMs = source.leaseMs ?? defaults.leaseMs;
  const ttlMs = source.ttlMs ?? defaults.ttlMs;
  if (ttlMs < leaseMs) {
    throw new IdempotencyConfigurationError('ttlMs', 'idempotency: ttlMs must be at least leaseMs');
  }
  return {
    key: source.key ?? { header: IDEMPOTENCY_KEY_HEADER },
    required: source.required ?? true,
    principal: source.principal ?? 'required',
    namespace: source.namespace,
    fingerprint: source.fingerprint ?? 'request',
    leaseMs,
    ttlMs,
    response: source.response ?? 'full',
    maxResponseBytes: source.maxResponseBytes ?? defaults.maxResponseBytes,
    replayHeaders: (source.replayHeaders ?? []).map((name) => name.toLowerCase()),
    redaction: source.redaction,
    onUnknownOutcome: source.onUnknownOutcome ?? 'record',
  };
}

/**
 * Resolves an ingress option set against the plugin defaults and checks
 * cross-field rules.
 *
 * @param options - The ingress option set
 * @param defaults - The plugin defaults
 * @returns The resolved ingress options
 * @throws {IdempotencyConfigurationError} When shape or a cross-field rule fails
 */
export function resolveIngressOptions(
  options: IdempotentIngressOptions,
  defaults: IdempotencyDefaults,
): ResolvedIngressOptions {
  const checked = validateIngressOptionShape(options);
  const leaseMs = checked.leaseMs ?? defaults.ingressLeaseMs;
  const ttlMs = checked.ttlMs ?? defaults.ttlMs;
  if (ttlMs < leaseMs) {
    throw new IdempotencyConfigurationError(
      'ttlMs',
      'idempotency: ttlMs must be at least the ingress lease',
    );
  }
  return {
    key: checked.key ?? 'auto',
    fingerprint: checked.fingerprint ?? 'payload',
    scope: checked.scope,
    leaseMs,
    ttlMs,
    topics: checked.topics ?? [],
    jobNames: checked.jobNames ?? [],
  };
}

/**
 * The idempotency brand for a route option set: the header its key is read
 * from, or none when the key comes from a body field or a function.
 *
 * @param options - The route options as the application passed them
 * @returns The brand both `idempotent()` and the service's `middleware()` write
 */
export function routeIdempotencyMetadata(
  options: IdempotentRouteOptions | undefined,
): RouteIdempotencyMetadata {
  const key = options?.key;
  const required = options?.required ?? true;
  const principalRequired = options?.principal !== 'optional';
  if (key === undefined)
    return { idempotent: true, keyHeader: IDEMPOTENCY_KEY_HEADER, required, principalRequired };
  if (typeof key === 'object' && 'header' in key)
    return { idempotent: true, keyHeader: key.header, required, principalRequired };
  return { idempotent: true, required, principalRequired };
}
