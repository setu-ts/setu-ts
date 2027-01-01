/**
 * LaunchDarkly-backed flag provider.
 *
 * @module
 * @since 0.2.0
 */

import type { FlagContext, ILogger } from '@setu-ts/common';
import { withDeadline } from '@setu-ts/common';
import type {
  FlagProvider,
  FlagProviderStatus,
  LaunchDarklyProviderConfig,
} from '../interfaces/index.ts';
import type {
  ILaunchDarklyClient,
  ILaunchDarklyFlagsState,
  LaunchDarklyContext,
} from './launchdarkly-module.ts';
import { adaptLaunchDarklyModule, loadLaunchDarklyModule } from './launchdarkly-module.ts';
import { readLaunchDarklyConfig } from '../option-values.ts';

/** The key LaunchDarkly evaluates for a context carrying no `userId`. */
const ANONYMOUS_KEY = '__anonymous__';

/**
 * The attribute names LaunchDarkly reads as SDK-reserved context fields. A
 * caller attribute of one of these names is dropped — the base fields are
 * written after the attributes so they always win — because `_meta` is read
 * by the SDK as an object of private and redacted attribute lists (a primitive
 * there breaks the event filter), and a caller attribute must not steer those
 * lists or the user key LaunchDarkly evaluates and the snapshot is cached for.
 */
const RESERVED_CONTEXT_ATTRIBUTES: ReadonlySet<string> = new Set([
  'key',
  'kind',
  'anonymous',
  '_meta',
]);

/** Default wait budget, in seconds, for the client's initial connection. */
const DEFAULT_INIT_TIMEOUT_SECONDS = 5;

/** The largest `initTimeoutSeconds` whose milliseconds fit the runtime timer range. */
const MAX_INIT_TIMEOUT_SECONDS = 2_147_483;

/** The most distinct unsupported attribute names warned about before one summary warning. */
const MAX_UNSUPPORTED_WARNINGS = 100;

/**
 * The output of {@linkcode buildContext}: the SDK context, its cache key, the
 * reserved names dropped, and the unsupported value names dropped.
 */
interface BuiltContext {
  readonly ldContext: LaunchDarklyContext;
  readonly cacheKey: string;
  readonly dropped: string[];
  readonly unsupported: string[];
}

/** A cached snapshot with the update number its fetch started at. */
interface CachedSnapshot {
  readonly state: ILaunchDarklyFlagsState;
  readonly fetchStartedAt: number;
}

/**
 * Splits a context's attributes into what may be carried through and what must
 * be dropped.
 *
 * `Object.entries` is read once, so the returned `kept` list is the single
 * source of truth for both the SDK context and the cache key. Reserved names
 * are dropped: the base fields written after the attributes are the only kind,
 * key and anonymous pair this provider sends, and `_meta` is an SDK-private
 * structure, not a targeting attribute. An attribute whose value is not a
 * string, number or boolean is dropped as unsupported: `FlagContext` allows
 * only those (LaunchDarkly itself accepts JSON values, but this provider's
 * cache key writes each value as text, so two different arrays or objects
 * could collapse into one key — M143v security audit F1).
 *
 * @param attributes - The `FlagContext` targeting attributes
 * @returns The retained `[name, value]` pairs (in insertion order), the reserved
 * names dropped, and the names dropped for holding an unsupported value
 */
function filterAttributes(attributes: FlagContext['attributes']): {
  kept: Array<[string, string | number | boolean]>;
  dropped: string[];
  unsupported: string[];
} {
  const kept: Array<[string, string | number | boolean]> = [];
  const dropped: string[] = [];
  const unsupported: string[] = [];
  for (const [name, value] of Object.entries(attributes ?? {})) {
    if (RESERVED_CONTEXT_ATTRIBUTES.has(name)) {
      dropped.push(name);
    } else if (
      typeof value !== 'string' &&
      typeof value !== 'number' &&
      typeof value !== 'boolean'
    ) {
      unsupported.push(name);
    } else {
      kept.push([name, value]);
    }
  }
  return { kept, dropped, unsupported };
}

/**
 * Builds both halves of a framework context: the SDK evaluation context and
 * the cache key that identifies it.
 *
 * The kept attribute list is read once and used for both, so the context that
 * is sent and the key the snapshot is cached under can never disagree. The
 * base fields (`kind`, `key`, `anonymous`) are written AFTER the attributes,
 * so they always win — reserved names never reach the SDK context either. An
 * empty `userId` or `tenantId` counts as absent (the SDK refuses an empty key,
 * and an invalid multi-context would fail the whole evaluation onto the
 * fallback). The user and tenant are `null` in the cache key when absent,
 * and the attribute triples carry a `typeof` tag — plain `JSON.stringify`
 * writes `NaN`, `Infinity` and `-Infinity` as `null`, which would collapse
 * three distinct values into one key. An attribute whose value is not a
 * string, number or boolean is dropped as unsupported and reported by name, so
 * neither the SDK context nor the cache key carries it.
 *
 * @param context - The framework targeting context
 * @returns The SDK context, its cache key, the reserved names dropped, and the
 * names dropped for holding an unsupported value
 */
function buildContext(context?: FlagContext): BuiltContext {
  const userId = context?.userId === '' ? undefined : context?.userId;
  const tenantId = context?.tenantId === '' ? undefined : context?.tenantId;
  const { kept, dropped, unsupported } = filterAttributes(context?.attributes);

  const user = userId ?? null;
  const tenant = tenantId ?? null;
  const triples = kept
    .map(([name, value]) => [name, typeof value, String(value)] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const cacheKey = JSON.stringify([user, tenant, triples]);

  // `Object.fromEntries` defines own properties, so an attribute named
  // `__proto__` is kept rather than swallowed by the inherited setter.
  const attributes: Record<string, string | number | boolean> = Object.fromEntries(kept);

  let ldContext: LaunchDarklyContext;
  if (tenantId !== undefined) {
    // The tenant is a context of its own: LaunchDarkly targets an organisation
    // through its own kind with its own key, so rules can address it directly.
    ldContext = {
      kind: 'multi',
      user: {
        ...attributes,
        key: userId ?? ANONYMOUS_KEY,
        ...(userId === undefined ? { anonymous: true } : {}),
      },
      tenant: { key: tenantId },
    };
  } else {
    ldContext = {
      ...attributes,
      kind: 'user',
      key: userId ?? ANONYMOUS_KEY,
      ...(userId === undefined ? { anonymous: true } : {}),
    };
  }

  return { ldContext, cacheKey, dropped, unsupported };
}

/**
 * Builds the LaunchDarkly evaluation context for a framework
 * {@linkcode FlagContext}.
 *
 * Exported for direct unit testing: it is the one place a framework context is
 * translated to the SDK's shape. Reserved names (`key`, `kind`, `anonymous`,
 * `_meta`) are dropped and the base fields are written after the attributes —
 * this function has no logger, so the drop is silent. The anonymous fallback
 * is what keeps a context-less `isEnabled('flag')` evaluable.
 *
 * @param context - The framework targeting context
 * @returns The SDK context
 * @since 0.2.0
 */
export function toLaunchDarklyContext(context?: FlagContext): LaunchDarklyContext {
  return buildContext(context).ldContext;
}

/**
 * The identity the refill-failure warning carries: the user id (or the
 * anonymous key), never the composite cache key, so tenant and attribute
 * values do not reach the log.
 *
 * @param context - The originating framework context
 * @returns The user id, or the anonymous key when the context has no `userId`
 */
function failureContextKey(context: FlagContext | undefined): string {
  const userId = context?.userId;
  return userId === undefined || userId === '' ? ANONYMOUS_KEY : userId;
}

/**
 * A {@linkcode FlagProvider} backed by LaunchDarkly.
 *
 * **The synchronous/asynchronous bridge.** LaunchDarkly's server SDK evaluates
 * flags locally against a ruleset it streams into the process, but every
 * evaluation method it exposes is asynchronous, so it cannot directly satisfy
 * the committed synchronous `IFeatureFlags.isEnabled`. This provider bridges
 * the two using the one synchronous read the SDK does offer:
 * `LDFlagsState.getFlagValue`.
 *
 * - {@linkcode LaunchDarklyProvider.isEnabled} answers from a per-context
 *   snapshot cache. The cache key is the whole context — the user, the
 *   tenant and the kept attributes — so one tenant's (or one attribute set's)
 *   snapshot is never served to another. On a **cache miss** — the first
 *   evaluation for a given context — it returns the configured `fallbackValue`
 *   and schedules a background refill, so every subsequent call for that
 *   context is answered from real LaunchDarkly state. `start()` prewarms the
 *   anonymous context. An SDK `update` event naming a flag records that flag's
 *   change without dropping snapshots; an event without a usable key drops
 *   the whole cache and bumps the epoch so a refill still in flight writes
 *   nothing.
 * - {@linkcode LaunchDarklyProvider.isEnabledAsync} has no cold-context
 *   caveat: it awaits `boolVariation` directly and is always correct. It also
 *   schedules a background refill for a context that has no snapshot, so a
 *   later synchronous read is answered from real state.
 *
 * Choose the async method wherever a wrong answer on a cold context would
 * matter.
 *
 * @example
 * ```typescript
 * app.register(FeatureFlagsPlugin({
 *   provider: 'launchdarkly',
 *   options: { sdkKey: runtime.env.LD_SDK_KEY ?? '', fallbackValue: false },
 * }));
 * ```
 * @since 0.2.0
 */
export class LaunchDarklyProvider implements FlagProvider {
  readonly type = 'launchdarkly' as const;

  readonly #config: LaunchDarklyProviderConfig;
  /** The checked SDK key and SDK options of the configuration. */
  readonly #sdkKey: string | undefined;
  readonly #ldOptions: Readonly<Record<string, unknown>> | undefined;
  readonly #logger: ILogger | undefined;
  readonly #fallbackValue: boolean;
  readonly #maxCachedContexts: number;

  /** Per-context snapshots, keyed by the context's cache key. */
  readonly #snapshots = new Map<string, CachedSnapshot>();
  /**
   * The update number at which each flag last changed, one number per flag
   * key and nothing per context. A snapshot is stale for a flag whose
   * recorded number is above the number its fetch started at.
   */
  readonly #flagChanges = new Map<string, number>();
  /** Raised by each keyed `update` event; snapshots remember the value at fetch start. */
  #updateSequence = 0;
  /** Context keys with a refill already in flight, so misses do not stampede. */
  readonly #refilling = new Set<string>();
  /**
   * Reserved attribute names already logged, so the drop warning fires once
   * per name per provider rather than once per evaluation.
   */
  readonly #reservedWarned = new Set<string>();
  /**
   * Names of attributes dropped for holding an unsupported value, already
   * logged, so that warning fires once per name per provider rather than once
   * per evaluation. Bounded at `MAX_UNSUPPORTED_WARNINGS` distinct names.
   */
  readonly #unsupportedWarned = new Set<string>();
  /** Set once the unsupported-name cap has logged its one summary warning. */
  #unsupportedWarningsCapped = false;

  #client: ILaunchDarklyClient | undefined;
  #started = false;
  /** The boot wait, in seconds, checked at construction. */
  readonly #initTimeoutSeconds: number;
  /** Set when `start()` could not reach LaunchDarkly; surfaced by `status()`. */
  #startError: string | undefined;
  #snapshotError: string | undefined;
  /**
   * Bumped by `stop()`, so a refill still in flight from an earlier start
   * writes nothing into a later one (an injected client can be reused, so the
   * client itself cannot tell the lifecycles apart).
   */
  #generation = 0;
  /**
   * Bumped by a keyless `update`, so a refill that started under an earlier
   * epoch writes nothing — a change the provider cannot attribute to a flag
   * cannot be overwritten by the pre-update snapshot. Keyed updates do not
   * bump this: their refill may be stored for the other flags.
   */
  #updateEpoch = 0;

  /**
   * @param config - The provider configuration
   * @param logger - Optional logger for background-refill failures
   * @param maxCachedContexts - Positive integer snapshot limit, default 10,000;
   * least recently used contexts are evicted, and it also caps background
   * refills in flight
   * @throws {RangeError} When maxCachedContexts is not a positive integer, or
   * `initTimeoutSeconds` is not a finite number in `(0, 2147483]`
   * @throws {TypeError} When `sdkKey` is not clean text and no client is
   * injected, `fallbackValue` is not a boolean, or `ldOptions` is not an object
   */
  constructor(config: LaunchDarklyProviderConfig, logger?: ILogger, maxCachedContexts = 10_000) {
    if (!Number.isInteger(maxCachedContexts) || maxCachedContexts <= 0) {
      throw new RangeError('feature-flags: maxCachedContexts must be a positive integer');
    }
    const checked = readLaunchDarklyConfig(config);
    // Only an absent option takes the default: `null` reaches the check below.
    const initTimeoutSeconds =
      config.initTimeoutSeconds === undefined
        ? DEFAULT_INIT_TIMEOUT_SECONDS
        : config.initTimeoutSeconds;
    // No zero: LaunchDarkly reads `timeout: 0` as "do not wait" and the
    // deadline below reads 0 as "unbounded", which mean opposite things.
    if (
      !Number.isFinite(initTimeoutSeconds) ||
      initTimeoutSeconds <= 0 ||
      initTimeoutSeconds > MAX_INIT_TIMEOUT_SECONDS
    ) {
      throw new RangeError(
        `feature-flags: initTimeoutSeconds must be a finite number above 0 and at most ${MAX_INIT_TIMEOUT_SECONDS}`,
      );
    }
    this.#initTimeoutSeconds = initTimeoutSeconds;
    this.#config = config;
    this.#sdkKey = checked.sdkKey;
    this.#ldOptions = checked.ldOptions;
    this.#logger = logger;
    this.#fallbackValue = checked.fallbackValue;
    this.#maxCachedContexts = maxCachedContexts;
  }

  /**
   * Logs a warning, best-effort: a throwing logger must not make the
   * synchronous `isEnabled` throw, fail `start()`, or leave a background
   * refill's promise rejected with no handler (M143v review).
   *
   * @param message - The log message
   * @param metadata - Structured fields
   */
  #warn(message: string, metadata: Record<string, unknown>): void {
    try {
      this.#logger?.warn(message, metadata);
    } catch {
      // Logging is best-effort here; the evaluation goes on.
    }
  }

  /**
   * Logs each reserved name dropped since the last evaluation, once per name
   * per provider, naming the attribute but never its value.
   *
   * @param dropped - The reserved attribute names this evaluation dropped
   */
  #logDroppedAttributes(dropped: readonly string[]): void {
    for (const name of dropped) {
      if (this.#reservedWarned.has(name)) continue;
      this.#reservedWarned.add(name);
      this.#warn('launchdarkly: dropped a reserved context attribute', { attribute: name });
    }
  }

  /**
   * Logs each name dropped for holding an unsupported value since the last
   * evaluation, once per name per provider, naming the attribute but never its
   * value. The set is capped at `MAX_UNSUPPORTED_WARNINGS` distinct names;
   * after that one summary warning fires per provider and no name is added.
   *
   * @param unsupported - The unsupported attribute names this evaluation dropped
   */
  #logUnsupportedAttributes(unsupported: readonly string[]): void {
    for (const name of unsupported) {
      if (this.#unsupportedWarned.has(name)) continue;
      if (this.#unsupportedWarned.size < MAX_UNSUPPORTED_WARNINGS) {
        this.#unsupportedWarned.add(name);
        this.#warn(
          'launchdarkly: dropped a context attribute whose value is not a string, number or boolean',
          { attribute: name },
        );
        continue;
      }
      if (!this.#unsupportedWarningsCapped) {
        this.#unsupportedWarningsCapped = true;
        this.#warn(
          'launchdarkly: further context attributes whose value is not a string, number or boolean are dropped without a warning',
          { limit: MAX_UNSUPPORTED_WARNINGS },
        );
      }
    }
  }

  /**
   * Evaluates a flag against the cached snapshot for this context.
   *
   * @param flag - Flag name
   * @param context - Targeting context
   * @returns The snapshot value, or the configured `fallbackValue` when this
   * context has not been evaluated yet or the flag changed after the
   * snapshot's fetch started (a background refill is scheduled)
   */
  isEnabled(flag: string, context?: FlagContext): boolean {
    const built = buildContext(context);
    const { cacheKey } = built;
    this.#logDroppedAttributes(built.dropped);
    this.#logUnsupportedAttributes(built.unsupported);

    const snapshot = this.#snapshots.get(cacheKey);

    if (snapshot === undefined) {
      this.#scheduleRefill(built, failureContextKey(context));
      return this.#fallbackValue;
    }
    // A flag changed after this snapshot's fetch started is not answered
    // from it: fall back and refill, while other flags stay on the snapshot.
    const changedAt = this.#flagChanges.get(flag);
    if (changedAt !== undefined && snapshot.fetchStartedAt < changedAt) {
      this.#scheduleRefill(built, failureContextKey(context));
      return this.#fallbackValue;
    }
    // Map insertion order is recency order; a read makes this entry newest.
    this.#snapshots.delete(cacheKey);
    this.#snapshots.set(cacheKey, snapshot);

    // An unknown flag reads back as null, and a non-boolean variation is not a
    // boolean flag; the committed contract says both evaluate to `false`.
    return snapshot.state.getFlagValue(flag) === true;
  }

  /**
   * Evaluates a flag by awaiting LaunchDarkly directly.
   *
   * Unlike {@linkcode LaunchDarklyProvider.isEnabled} this has no cold-context
   * caveat. It also schedules a background refill for a context that has no
   * snapshot, so a later synchronous read for the same context is answered from
   * real state rather than the fallback.
   *
   * @param flag - Flag name
   * @param context - Targeting context
   * @returns The evaluated value, or the configured `fallbackValue` when the
   * client is unavailable. Once the client is connected, a flag it does not
   * know or cannot evaluate is `false`
   */
  async isEnabledAsync(flag: string, context?: FlagContext): Promise<boolean> {
    const built = buildContext(context);
    const { ldContext, cacheKey } = built;
    this.#logDroppedAttributes(built.dropped);
    this.#logUnsupportedAttributes(built.unsupported);

    const client = this.#client;
    if (client === undefined) {
      return this.#fallbackValue;
    }
    // Once initialized, an unknown flag is off even when the fallback is on;
    // before initialization the fallback stands in for the missing state.
    const defaultValue = client.initialized() ? false : this.#fallbackValue;
    const value = await client.boolVariation(flag, ldContext, defaultValue);
    // Opportunistically warm the sync path for this context.
    if (!this.#snapshots.has(cacheKey)) {
      this.#scheduleRefill(built, failureContextKey(context));
    }
    return value;
  }

  /**
   * Builds the client (unless one was injected), waits for its initial
   * connection, subscribes to flag updates, and prewarms the anonymous
   * snapshot.
   *
   * A connection that does not complete within `initTimeoutSeconds` is logged
   * and tolerated rather than thrown: a flag backend being briefly unreachable
   * should leave the application serving with fallback values, not refuse to
   * boot. The condition is reported through
   * {@linkcode LaunchDarklyProvider.status}.
   *
   * @throws {Error} When neither a client nor an `sdkKey` was configured, or
   * when the SDK module cannot be loaded
   */
  async start(): Promise<void> {
    if (this.#started) {
      return;
    }

    // Marked started only once a client exists. Setting the flag first would
    // wedge the provider permanently when `#buildClient` throws: a retry would
    // return early, resolve successfully, and leave every evaluation stuck on
    // the fallback. The kernel follows the same rollback rule for a failed
    // application start.
    this.#client = this.#config.client ?? (await this.#buildClient());
    this.#started = true;

    const client = this.#client;
    try {
      // `timeout` is the SDK's option (seconds). The deadline races it too, so
      // an injected client that ignores the option still cannot hold startup.
      await this.#bounded(() =>
        client.waitForInitialization({ timeout: this.#initTimeoutSeconds }),
      );
    } catch (error) {
      this.#startError = errorText(error);
      this.#warn(
        'launchdarkly: client did not initialize; serving fallback values until it connects',
        { error: this.#startError },
      );
    }

    // A keyed update records the flag's change and keeps every snapshot:
    // reads of that flag fall back and refill, reads of other flags stay
    // on their snapshot. A keyless update cannot be attributed to a flag,
    // so every snapshot goes, and the epoch bump keeps a refill still in
    // flight from overwriting the cleared map. A client that `stop()` still
    // flushes no longer answers here, so its updates change nothing.
    client.on('update', (update) => {
      if (this.#client !== client) return;
      const key = typeof update?.key === 'string' && update.key !== '' ? update.key : undefined;
      if (key === undefined) {
        this.#snapshots.clear();
        this.#updateEpoch += 1;
        return;
      }
      this.#updateSequence += 1;
      this.#flagChanges.set(key, this.#updateSequence);
    });

    // The anonymous prewarm is awaited by `start()`, so it runs under the boot
    // bound; background refills hold nothing and stay unbounded.
    const anonymous = buildContext(undefined);
    this.#logDroppedAttributes(anonymous.dropped);
    this.#logUnsupportedAttributes(anonymous.unsupported);
    await this.#refill(this.#client, anonymous, ANONYMOUS_KEY, true);
  }

  /** Runs one call under the boot bound (`initTimeoutSeconds`). */
  #bounded<T>(run: () => Promise<T>): Promise<T> {
    const seconds = this.#initTimeoutSeconds;
    return withDeadline(run, {
      timeoutMs: seconds * 1000,
      onTimeout: () => new Error(`launchdarkly: no answer within ${seconds} s`),
    });
  }

  /**
   * Flushes pending events (bounded), then closes the client and drops every
   * cached snapshot. Teardown is synchronous, so evaluations during the
   * flush answer the fallback. A second `stop()` does nothing. An injected
   * client that a `start()` took up again during the flush stays open.
   */
  async stop(): Promise<void> {
    const client = this.#client;
    if (client === undefined) return;
    this.#client = undefined;
    this.#snapshots.clear();
    this.#refilling.clear();
    this.#flagChanges.clear();
    this.#unsupportedWarned.clear();
    this.#unsupportedWarningsCapped = false;
    this.#started = false;
    this.#snapshotError = undefined;
    this.#generation += 1;
    if (client.flush !== undefined) {
      try {
        await this.#bounded(() => client.flush!());
      } catch (error) {
        // Best effort: a failed or slow flush must not keep `close()` out.
        this.#warn('launchdarkly: flush before close did not complete; closing anyway', {
          error: errorText(error),
        });
      }
    }
    // A `start()` during the flush may use the same injected client again.
    if (this.#client !== client) client.close();
  }

  /**
   * Reports whether the client is connected.
   *
   * @returns `healthy: false` with a detail when the client is absent or has
   * not completed initialization, or the startup snapshot failed and no
   * successful refill has cleared that failure
   */
  status(): FlagProviderStatus {
    const client = this.#client;
    if (client === undefined) {
      return { healthy: false, detail: 'launchdarkly client not started' };
    }
    if (!client.initialized()) {
      return {
        healthy: false,
        detail: this.#startError ?? 'launchdarkly client has not completed initialization',
      };
    }
    if (this.#snapshotError !== undefined) return { healthy: false, detail: this.#snapshotError };
    return { healthy: true };
  }

  /** Builds a client from the injected or lazily-imported module. */
  async #buildClient(): Promise<ILaunchDarklyClient> {
    const sdkKey = this.#sdkKey;
    if (sdkKey === undefined || sdkKey === '') {
      throw new Error(
        "feature-flags: the 'launchdarkly' provider requires options.sdkKey " +
          'when no options.client is injected',
      );
    }
    const module =
      this.#config.module === undefined
        ? await loadLaunchDarklyModule()
        : adaptLaunchDarklyModule(this.#config.module);
    return module.init(sdkKey, this.#ldOptions);
  }

  /**
   * Fires a background refill for a context, at most one at a time per key.
   *
   * The synchronous read path cannot await, so a miss returns the fallback and
   * leaves this running; the coalescing set is what stops a hot loop over an
   * uncached context from launching one SDK call per evaluation.
   *
   * @param built - The context as the caller built it (one read of its attributes)
   * @param logKey - The identity a failure warning names (`userId` or the anonymous key)
   */
  #scheduleRefill(built: BuiltContext, logKey: string): void {
    const client = this.#client;
    // The refills in flight are capped too: a client whose `allFlagsState`
    // never settles must not grow pending work without bound. The synchronous
    // read has already answered `fallbackValue`, so skipping is safe.
    if (
      client === undefined ||
      this.#refilling.has(built.cacheKey) ||
      this.#refilling.size >= this.#maxCachedContexts
    ) {
      return;
    }
    void this.#refill(client, built, logKey);
  }

  /**
   * Fetches and caches the snapshot for a context.
   *
   * The SDK context and its cache key come from the caller's single
   * {@linkcode buildContext} call, never a second read of the attributes, so
   * the snapshot is always cached under the key of the context it evaluated.
   *
   * @param client - The live client to fetch through
   * @param built - The context and its cache key
   * @param logKey - The identity a failure warning names (`userId` or the anonymous key)
   * @param bounded - Run under the boot bound (the prewarm `start()` awaits)
   */
  async #refill(
    client: ILaunchDarklyClient,
    built: BuiltContext,
    logKey: string,
    bounded = false,
  ): Promise<void> {
    const { ldContext, cacheKey: key } = built;
    const generation = this.#generation;
    const updateEpoch = this.#updateEpoch;
    const fetchStartedAt = this.#updateSequence;
    this.#refilling.add(key);
    try {
      const fetchState = (): Promise<ILaunchDarklyFlagsState> => client.allFlagsState(ldContext);
      const state = await (bounded ? this.#bounded(fetchState) : fetchState());
      if (generation !== this.#generation) return;
      // An invalid snapshot means the SDK could not evaluate (offline, bad
      // context); caching it would pin every flag to the fallback until the
      // next update event.
      if (state.valid) {
        // A keyless change mid-refill means this snapshot is already stale;
        // writing it would overwrite a cache the update just cleared. A
        // keyed change may still be stored: it is right for other flags,
        // and the changed flag falls back until a later refill.
        if (updateEpoch !== this.#updateEpoch) return;
        const existing = this.#snapshots.get(key);
        if (existing !== undefined && existing.fetchStartedAt > fetchStartedAt) return;
        this.#snapshotError = undefined;
        this.#snapshots.delete(key);
        this.#snapshots.set(key, { state, fetchStartedAt });
        if (this.#snapshots.size > this.#maxCachedContexts) {
          // The map is non-empty because its positive cap has been exceeded.
          const oldest = this.#snapshots.keys().next().value as string;
          this.#snapshots.delete(oldest);
        }
      } else if (bounded) {
        // The startup snapshot is not a snapshot: report it until a valid
        // refill replaces it, as a failed one is.
        this.#snapshotError = 'LaunchDarkly returned an invalid flag snapshot';
      }
    } catch (error) {
      if (generation !== this.#generation) return;
      if (bounded) this.#snapshotError = errorText(error);
      this.#warn('launchdarkly: snapshot refresh failed', {
        contextKey: logKey,
        error: errorText(error),
      });
    } finally {
      if (generation === this.#generation) this.#refilling.delete(key);
    }
  }
}

/**
 * The message of a rejection, or its text; one with no text form (an object
 * with no prototype) gets a fixed description instead of a `TypeError` that
 * would escape a background refill.
 *
 * @param error - The rejection
 * @returns Its text
 */
function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  try {
    return String(error);
  } catch {
    return 'a value with no text form';
  }
}
