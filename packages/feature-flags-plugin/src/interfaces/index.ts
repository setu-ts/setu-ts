/**
 * Feature flags plugin interfaces and types.
 *
 * @module
 */

import type { FlagContext, IRequestContext } from '@setu-ts/common';
import type { ILaunchDarklyClient } from '../providers/launchdarkly-module.ts';

// ── Flag definition ────────────────────────────────────────────────────────

/**
 * Definition of a single feature flag.
 *
 * @since 0.1.0
 */
export interface FlagDefinition {
  /**
   * Whether the flag is enabled by default. A boolean; a stored definition
   * without it is malformed.
   */
  readonly enabled: boolean;
  /**
   * Optional percentage rollout (0-100): a finite number. 100 and above is on
   * for everyone, 0 and below is off. The threshold is taken in steps of
   * 0.01 (`Math.round(percentage * 100)`), so a percentage above 0 that
   * rounds to 0 steps is off.
   */
  readonly percentage?: number;
  /**
   * Optional user allowlist. When the flag is enabled and the tenant
   * restriction passes, a listed user is on ahead of any percentage
   * rollout. A list of strings naming at least one user; an empty list is
   * refused.
   */
  readonly users?: readonly string[];
  /**
   * Optional tenant restriction. When present, the flag is `false` for any
   * context whose `tenantId` is not in this list — including a context with
   * no tenant — and this restriction is evaluated after `enabled: false`
   * and ahead of `users` and `percentage` (it is not an allowlist: `users`
   * cannot override it). When
   * absent, evaluation is unchanged. A list of strings naming at least one
   * tenant; an empty list is refused.
   *
   * @since 0.2.0
   */
  readonly tenants?: readonly string[];
}

// ── Flag provider port ─────────────────────────────────────────────────────

/**
 * Provider identity reported by {@linkcode FlagProvider.type}, and surfaced as
 * `data.provider` by the plugin's `feature-flags` health indicator.
 *
 * Includes `'custom'` so a provider supplied through the `'custom'` options arm
 * can report its own identity honestly rather than masquerading as one of the
 * three built-ins — otherwise the health indicator would name the wrong provider.
 */
export type FlagProviderType = 'static' | 'memory' | 'database' | 'launchdarkly' | 'custom';

/** Status reported by a flag provider. */
export interface FlagProviderStatus {
  /** Whether the provider is healthy. */
  readonly healthy: boolean;
  /** Optional human-readable detail. */
  readonly detail?: string;
}

/**
 * Port that all flag providers implement.
 *
 * Providers refresh their state out of band; `isEnabled` evaluates against
 * a cached snapshot synchronously.
 *
 * @since 0.1.0
 */
export interface FlagProvider {
  /** Provider type identifier. */
  readonly type: FlagProviderType;
  /**
   * Evaluate whether a flag is enabled. Only `true` is on: any other answer
   * is off, and a promise is observed and is off.
   */
  isEnabled(flag: string, context?: FlagContext): boolean;
  /**
   * Optionally evaluate a flag asynchronously, when the backing source can
   * produce a more accurate answer than the cached snapshot.
   *
   * Implemented only by providers whose SDK evaluates asynchronously (the
   * LaunchDarkly provider). A provider that omits it is not deficient: the
   * service resolves {@linkcode FlagProvider.isEnabled} instead, which for a
   * purely local snapshot is already the correct answer.
   *
   * @param flag - Flag name
   * @param context - Targeting context
   * @returns The evaluated value
   * @since 0.2.0
   */
  isEnabledAsync?(flag: string, context?: FlagContext): Promise<boolean>;
  /** Pull initial state into the cache. */
  start(): Promise<void>;
  /** Release timers / connections. */
  stop(): Promise<void>;
  /** Optional status — absent when the provider has no health signal. */
  status?(): FlagProviderStatus;
}

// ── Database provider ──────────────────────────────────────────────────────

/**
 * Structural facade injected into `DatabaseProvider`.
 *
 * @since 0.1.0
 */
export interface IFlagStore {
  /**
   * Load the current flag definitions from the backing store. The answer must
   * be a plain object; a definition in it that is not of its documented form
   * is off for everyone.
   */
  loadFlags(): Promise<Readonly<Record<string, FlagDefinition>>>;
}

// ── Plugin options ─────────────────────────────────────────────────────────

/** Options for the `'static'` provider arm. */
export interface StaticProviderOptions {
  /** Provider type discriminant. */
  provider: 'static';
  /** Static flag map. */
  options: { readonly flags: Readonly<Record<string, FlagDefinition>> };
}

/** Options for the `'memory'` provider arm. */
export interface MemoryProviderOptions {
  /** Provider type discriminant. */
  provider: 'memory';
  /** Optional initial flag map — defaults to empty. */
  options?: { readonly flags?: Readonly<Record<string, FlagDefinition>> };
}

/** Options for the `'database'` provider arm. */
export interface DatabaseProviderOptions {
  /** Provider type discriminant. */
  provider: 'database';
  /** Injected flag store. */
  options: {
    readonly store: IFlagStore;
    /** Poll interval: a whole number of milliseconds from 1 to 2147483647 (default 30000). */
    readonly refreshIntervalMs?: number;
    /**
     * How long one load of the store may run, in milliseconds (default 5000);
     * `0` means no limit. A load past it is a failed load.
     *
     * @since 0.15.0
     */
    readonly requestTimeoutMs?: number;
  };
}

/**
 * Configuration for the `'launchdarkly'` provider arm.
 *
 * Supply `sdkKey` for the normal path, or inject `client` (a prebuilt SDK
 * client) / `module` (the SDK module) to avoid the lazy dynamic import — the
 * seam the provider's unit tests drive.
 *
 * @since 0.2.0
 */
export interface LaunchDarklyProviderConfig {
  /**
   * The LaunchDarkly SDK key: clean text. Required unless `client` is
   * injected; a missing key with no client throws during `register()`.
   */
  readonly sdkKey?: string;
  /**
   * A prebuilt client. When present the SDK module is never loaded and
   * `sdkKey` is not read.
   */
  readonly client?: ILaunchDarklyClient;
  /**
   * The SDK module, adapted rather than imported. Lets a test drive the whole
   * construction path without the real package installed.
   */
  readonly module?: unknown;
  /**
   * Value returned by the synchronous `isEnabled` for a context whose snapshot
   * has not loaded yet. It is also the SDK default in `isEnabledAsync` while
   * the client has not completed initialization; once initialized, an unknown
   * flag defaults to `false` there. Defaults to `false`. A boolean.
   */
  readonly fallbackValue?: boolean;
  /**
   * Seconds to wait for the client's initial connection. Defaults to `5`. A
   * timeout is logged and tolerated, leaving the provider degraded rather than
   * failing application startup. The startup snapshot `start()` awaits gets
   * the same bound separately, so startup can take up to twice it; later
   * background refills are not bounded. Must be a finite number above `0` and at most `2147483`;
   * anything else throws `RangeError` when the provider is constructed.
   */
  readonly initTimeoutSeconds?: number;
  /** Options forwarded verbatim as the SDK `init()` second argument: a plain object. */
  readonly ldOptions?: Readonly<Record<string, unknown>>;
}

/** Options for the `'launchdarkly'` provider arm. */
export interface LaunchDarklyProviderOptions {
  /** Provider type discriminant. */
  provider: 'launchdarkly';
  /** LaunchDarkly configuration. */
  options: LaunchDarklyProviderConfig;
  /**
   * Maximum retained context snapshots, evicted least recently used first.
   * Defaults to 10,000. Must be a positive integer; invalid limits throw a
   * RangeError naming maxCachedContexts when the provider is constructed.
   * An evicted context returns the fallback once while refilling in the background.
   * @since 0.11.0
   */
  readonly maxCachedContexts?: number;
}

/** Options for the `'custom'` provider arm. */
export interface CustomProviderOptions {
  /** Provider type discriminant. */
  provider: 'custom';
  /** A pre-built `FlagProvider` instance. */
  options: { readonly instance: FlagProvider };
}

/**
 * Discriminated union of all plugin option shapes.
 *
 * @since 0.1.0
 */
export type FeatureFlagsPluginOptions =
  | StaticProviderOptions
  | MemoryProviderOptions
  | DatabaseProviderOptions
  | LaunchDarklyProviderOptions
  | CustomProviderOptions;

/**
 * Options for the `createFlagGuard` factory.
 *
 * @since 0.1.0
 */
export interface FlagGuardOptions {
  /** Fallback URL for a 302 redirect when the flag is off. Clean text. */
  fallback?: string;
  /**
   * HTTP status code when no fallback is provided (default 404).
   *
   * Must be an integer from 400 to 599 — the guard refuses any other
   * status at `createFlagGuard` time, so the title it serves always describes
   * the status it actually sends. The refusal is `RangeError`, whether or not
   * `fallback` is set.
   */
  statusCode?: number;
  /**
   * Context override for the flag evaluation: a static context, or a function
   * called once per request with the request context before the flag is read.
   * The function may return a context, or `undefined` for no context, or a
   * promise of either.
   */
  context?:
    | FlagContext
    | ((ctx: IRequestContext) => FlagContext | undefined | Promise<FlagContext | undefined>);
}
