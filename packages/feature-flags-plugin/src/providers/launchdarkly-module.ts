/**
 * Injection seam for the LaunchDarkly Node server SDK.
 *
 * The SDK is never a hard dependency (AI_GUIDELINES §12.2): an application
 * either injects an already-built client, injects the module, or lets
 * {@linkcode loadLaunchDarklyModule} import it lazily. The structural facades
 * below are also where the SDK's `any`-typed `EventEmitter.on` is wrapped, so
 * no `any` escapes into the provider (§5.2).
 *
 * The seam itself has shipped since 0.2.0; the context facades added in
 * 0.14.0 carry their own `@since` tags.
 *
 * @module
 */

/**
 * The LaunchDarkly evaluation context for a single `user`.
 *
 * The SDK accepts a rich multi-kind context; the provider builds exactly two
 * shapes — this single-kind `user` context when the framework context names
 * no tenant, and {@linkcode LaunchDarklyMultiContext} when it does — so the
 * facades declare those rather than re-exporting the SDK's own union.
 * Targeting attributes are carried through on the context (reserved names
 * such as `key` and `kind` are dropped by the provider before either shape is
 * built) so LaunchDarkly's own rules can read them — the built-in evaluator
 * ignores them, but the provider does not.
 *
 * @since 0.14.1
 */
export interface LaunchDarklyUserContext {
  /** Context kind — always `'user'` for the contexts this provider builds. */
  readonly kind: 'user';
  /** The context key; the anonymous key when no `userId` was supplied. */
  readonly key: string;
  /** True when no `userId` was supplied. */
  readonly anonymous?: boolean;
  /** Targeting attributes copied from the `FlagContext`. */
  readonly [attribute: string]: string | number | boolean | undefined;
}

/**
 * The LaunchDarkly evaluation context for a context carrying a tenant.
 *
 * LaunchDarkly targets an organisation through its own context kind with its
 * own key, so rules and percentage rollouts can address the tenant directly;
 * an attribute on the user would collide with a caller attribute of the same
 * name. The user context inside the multi-context carries the same shape as a
 * {@linkcode LaunchDarklyUserContext}.
 *
 * @since 0.14.1
 */
export interface LaunchDarklyMultiContext {
  /** Context kind — always `'multi'` for the contexts this provider builds. */
  readonly kind: 'multi';
  /** The user context inside the multi-context. */
  readonly user: {
    /** The user context key; the anonymous key when no `userId` was supplied. */
    readonly key: string;
    /** True when no `userId` was supplied. */
    readonly anonymous?: boolean;
    /** Targeting attributes copied from the `FlagContext`. */
    readonly [attribute: string]: string | number | boolean | undefined;
  };
  /** The tenant context inside the multi-context. */
  readonly tenant: { readonly key: string };
}

/**
 * The LaunchDarkly evaluation context: a single `user` context, or a `multi`
 * context carrying a `user` and a `tenant` when the framework context names
 * one.
 *
 * @since 0.14.1
 */
export type LaunchDarklyContext = LaunchDarklyUserContext | LaunchDarklyMultiContext;

/**
 * The subset of LaunchDarkly's `LDFlagsState` this provider reads.
 *
 * `getFlagValue` is the synchronous read that makes a LaunchDarkly-backed
 * implementation of the synchronous `IFeatureFlags.isEnabled` possible at all:
 * the state object is fetched asynchronously once, then queried synchronously.
 *
 * @since 0.2.0
 */
export interface ILaunchDarklyFlagsState {
  /** False when the snapshot could not be computed (client offline, no context). */
  readonly valid: boolean;
  /**
   * Reads one flag's value from the recorded snapshot.
   *
   * @param key - The flag key
   * @returns The recorded value, or `null` for an unknown flag
   */
  getFlagValue(key: string): unknown;
}

/**
 * The subset of LaunchDarkly's `LDClient` this provider uses.
 *
 * @since 0.2.0
 */
export interface ILaunchDarklyClient {
  /** Whether the client has completed initialization. Synchronous. */
  initialized(): boolean;
  /**
   * Resolves once the client has connected, or rejects on permanent failure.
   *
   * @param options - Initialization wait budget: `timeout` in seconds, the
   *   SDK's own option name (`LDWaitForInitializationOptions.timeout`)
   * @returns A promise settling on initialization
   */
  waitForInitialization(options?: { readonly timeout?: number }): Promise<unknown>;
  /**
   * Evaluates a boolean flag for a context.
   *
   * @param key - The flag key
   * @param context - The evaluation context
   * @param defaultValue - Returned when the flag is absent or non-boolean
   * @returns The evaluated value
   */
  boolVariation(key: string, context: LaunchDarklyContext, defaultValue: boolean): Promise<boolean>;
  /**
   * Fetches a synchronously-queryable snapshot of every flag for a context.
   *
   * @param context - The evaluation context
   * @returns The snapshot
   */
  allFlagsState(context: LaunchDarklyContext): Promise<ILaunchDarklyFlagsState>;
  /**
   * Registers an event listener. The provider listens for `'update'`, which
   * fires whenever any flag's configuration changes; the argument names the
   * changed flag when the SDK reports one.
   *
   * @param event - The event name
   * @param listener - Invoked when the event fires, with the update when known
   */
  on(event: string, listener: (update?: { readonly key?: string }) => void): void;
  /**
   * Sends pending events. The provider awaits this, bounded, before
   * {@linkcode ILaunchDarklyClient.close} on `stop()`.
   *
   * @returns A promise settling once pending events have been sent
   * @since 0.15.0
   */
  flush?(): Promise<unknown>;
  /** Shuts the client down. Synchronous; it does not send pending events. */
  close(): void;
}

/**
 * The subset of the SDK module surface this provider uses.
 *
 * @since 0.2.0
 */
export interface ILaunchDarklyModule {
  /**
   * Creates a client. Synchronous — it returns immediately and connects in the
   * background, which is why {@linkcode ILaunchDarklyClient.waitForInitialization}
   * exists.
   *
   * @param sdkKey - The LaunchDarkly SDK key
   * @param options - SDK options forwarded verbatim
   * @returns The client
   */
  init(sdkKey: string, options?: Readonly<Record<string, unknown>>): ILaunchDarklyClient;
}

/** Thrown when a supplied module does not look like the LaunchDarkly SDK. */
export class LaunchDarklyModuleError extends Error {
  /**
   * @param message - What was wrong with the module
   */
  constructor(message: string) {
    super(message);
    this.name = 'LaunchDarklyModuleError';
  }
}

/**
 * Narrows an arbitrary module object to {@linkcode ILaunchDarklyModule}.
 *
 * Pure and synchronous, so the provider's construction path is unit-testable
 * with a fake module and never needs the real package installed.
 *
 * @param module - The module to adapt, typically the result of
 * `import('@launchdarkly/node-server-sdk')`
 * @returns The adapted module facade
 * @throws {LaunchDarklyModuleError} When `module` is not an object, or exposes
 * no callable `init`
 * @since 0.2.0
 */
export function adaptLaunchDarklyModule(module: unknown): ILaunchDarklyModule {
  if (typeof module !== 'object' || module === null) {
    throw new LaunchDarklyModuleError(
      'LaunchDarkly module must be an object exposing init(); received ' + typeof module,
    );
  }
  const candidate = module as { readonly init?: unknown };
  if (typeof candidate.init !== 'function') {
    throw new LaunchDarklyModuleError(
      'LaunchDarkly module does not expose a callable init(); ' +
        'expected the @launchdarkly/node-server-sdk module surface',
    );
  }
  return candidate as ILaunchDarklyModule;
}

/**
 * Decides how a load failure is reported.
 *
 * Extracted from {@linkcode loadLaunchDarklyModule}'s `catch` so the branching
 * is unit-testable directly: the `import()` it guards only fails when the
 * package is genuinely absent, which is not a state a test can produce
 * deterministically on a machine where it IS present.
 *
 * Internal seam — not exported from `src/index.ts`.
 *
 * @param error - The thrown value
 * @returns The error to surface: an adaptation failure is passed through
 * unchanged, anything else is wrapped with installation guidance
 * @since 0.2.0
 */
export function toLoadFailure(error: unknown): LaunchDarklyModuleError {
  if (error instanceof LaunchDarklyModuleError) {
    return error;
  }
  return new LaunchDarklyModuleError(
    'Failed to load @launchdarkly/node-server-sdk. Install it to use the ' +
      "'launchdarkly' feature-flags provider, or inject a client through " +
      `options.client. Cause: ${error instanceof Error ? error.message : String(error)}`,
  );
}

/**
 * Lazily imports the LaunchDarkly Node server SDK.
 *
 * This performs a real `import('@launchdarkly/node-server-sdk')` — the
 * package is resolved by the runtime at call time and is not part of this
 * package's dependency graph. The SDK is Node-oriented (it uses `node:events`
 * and Node HTTP), so it works on Node, Deno, and Bun but not on Cloudflare
 * Workers.
 *
 * @returns The adapted module facade
 * @throws {LaunchDarklyModuleError} When the package is not installed, or when
 * what it resolves to does not expose `init()`
 * @since 0.2.0
 */
export async function loadLaunchDarklyModule(): Promise<ILaunchDarklyModule> {
  try {
    const module = await import('@launchdarkly/node-server-sdk');
    return adaptLaunchDarklyModule(module);
  } catch (error) {
    throw toLoadFailure(error);
  }
}
