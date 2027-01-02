/**
 * FeatureFlagsPlugin — registers `IFeatureFlags` under `CAPABILITIES.FEATURE_FLAGS`.
 *
 * @module
 */

import type { IPlugin, IPluginContext } from '@setu-ts/common';
import { CAPABILITIES, describeValueKind, PLUGIN_PRIORITY } from '@setu-ts/common';
import type { HealthCheckResult, HealthIndicatorFn } from '@setu-ts/common';
import type { FeatureFlagsPluginOptions, FlagProvider } from '../interfaces/index.ts';
import { StaticProvider } from '../providers/static-provider.ts';
import { MemoryProvider } from '../providers/memory-provider.ts';
import { DatabaseProvider } from '../providers/database-provider.ts';
import { LaunchDarklyProvider } from '../providers/launchdarkly-provider.ts';
import { FeatureFlagService } from '../services/feature-flags-service.ts';
import { checks, PROVIDER_OPTION_KEYS, refuseUnknownKeys } from '../option-values.ts';
import { VERSION } from '../version.ts';

/** Plugin name — matches the package name without the scope. */
const PLUGIN_NAME = 'feature-flags-plugin';

/**
 * Creates a flag provider from plugin options.
 *
 * Dispatches on the `provider` discriminant, wiring the DB arm with
 * `ctx.runtime` and `ctx.logger`. Each provider checks its own options when
 * it is constructed.
 *
 * @param options - Plugin options (discriminated union).
 * @param ctx - Plugin context (for `runtime` / `logger`).
 * @returns A configured `FlagProvider`.
 * @throws {TypeError} When `provider` is `'config'`, an options object
 *   carries a key other than its provider's own, or the `'custom'` instance
 *   is absent or lacks a provider method
 * @throws If the provider discriminant is unrecognized.
 */
export function createProvider(
  options: FeatureFlagsPluginOptions,
  ctx: IPluginContext,
): FlagProvider {
  const provider: unknown = options.provider;
  if (provider === 'config') {
    throw new TypeError("feature-flags-plugin: provider 'config' is now 'static'.");
  }
  if (Object.hasOwn(PROVIDER_OPTION_KEYS, options.provider)) {
    refuseUnknownKeys('plugin options', options, [
      'provider',
      'options',
      ...(provider === 'launchdarkly' ? ['maxCachedContexts'] : []),
    ]);
    const nested = checks.object('options', options.options);
    if (nested !== undefined) {
      refuseUnknownKeys('options', nested, PROVIDER_OPTION_KEYS[options.provider]);
    }
  }
  switch (options.provider) {
    case 'static': {
      return new StaticProvider(checks.required.object('options', options.options).flags);
    }

    case 'memory': {
      return new MemoryProvider(options.options?.flags);
    }

    case 'database': {
      // Narrowed by switch discriminant — no cast needed.
      return new DatabaseProvider(options.options, ctx.runtime, ctx.logger);
    }

    case 'launchdarkly': {
      // Narrowed by switch discriminant — no cast needed.
      return new LaunchDarklyProvider(options.options, ctx.logger, options.maxCachedContexts);
    }

    case 'custom': {
      // Narrowed by switch discriminant — no cast needed.
      return customProviderOf(checks.required.object('options', options.options).instance);
    }

    default:
      throw new Error(
        "Unrecognized feature flags provider: 'provider' must be one of 'static', 'memory', " +
          `'database', 'launchdarkly', 'custom'; received ` +
          `${describeValueKind((options as { readonly provider: unknown }).provider)}.`,
      );
  }
}

/** Methods a `'custom'` instance must expose as functions. */
const CUSTOM_REQUIRED_METHODS = ['isEnabled', 'start', 'stop'] as const;

/**
 * Checks the `'custom'` arm's instance, refusing an absent or incomplete one
 * with a message naming `options.instance`, before the service calls it.
 *
 * @param instance - The candidate `options.instance`
 * @returns The instance, as a {@linkcode FlagProvider}
 * @throws {TypeError} When the instance is absent, not an object, or lacks
 *   one of the required methods
 */
function customProviderOf(instance: unknown): FlagProvider {
  if (instance === null || (typeof instance !== 'object' && typeof instance !== 'function')) {
    throw new TypeError(
      "feature-flags-plugin: provider 'custom' requires options.instance: a FlagProvider with isEnabled, start and stop methods.",
    );
  }
  const candidate = instance as Record<string, unknown>;
  const missing = CUSTOM_REQUIRED_METHODS.filter(
    (method) => typeof candidate[method] !== 'function',
  );
  if (missing.length > 0) {
    throw new TypeError(
      `feature-flags-plugin: provider 'custom' options.instance is missing required method(s): ${missing
        .map((method) => `'${method}'`)
        .join(', ')}.`,
    );
  }
  return instance as FlagProvider;
}

/**
 * FeatureFlagsPlugin factory.
 *
 * Registers a `FeatureFlagService` implementing `IFeatureFlags` under
 * `CAPABILITIES.FEATURE_FLAGS`, a `feature-flags` health indicator, and an
 * `onClose` hook that stops the provider.
 *
 * @example
 * ```typescript
 * import { FeatureFlagsPlugin } from '@setu-ts/feature-flags-plugin';
 *
 * app.register(FeatureFlagsPlugin({
 *   provider: 'static',
 *   options: {
 *     flags: {
 *       'beta': { enabled: true },
 *     },
 *   },
 * }));
 * ```
 *
 * @param options - Plugin configuration (discriminated union).
 * @returns The plugin instance.
 * @since 0.1.0
 */
export function FeatureFlagsPlugin(options: FeatureFlagsPluginOptions): IPlugin {
  return {
    name: PLUGIN_NAME,
    version: VERSION,
    provides: [CAPABILITIES.FEATURE_FLAGS],
    optionalDependencies: [CAPABILITIES.LOGGER],
    priority: PLUGIN_PRIORITY.NORMAL,

    async register(ctx: IPluginContext): Promise<void> {
      checks.required.object('options', options);
      const provider = createProvider(options, ctx);
      const service = new FeatureFlagService(provider, ctx.logger);

      // Await start so DB provider finishes its initial load + arms timer
      await service.start();

      // Register under the capability token
      ctx.services.register(CAPABILITIES.FEATURE_FLAGS, service);

      // Health indicator — uses the closed-over `provider` (not re-resolved)
      const indicator: HealthIndicatorFn = (): Promise<HealthCheckResult> => {
        const status = service.status();

        if (status === undefined || status.healthy === true) {
          return Promise.resolve({
            status: 'up',
            data: { provider: provider.type },
          });
        }

        // Only include detail when the custom provider actually returned one
        if (status.detail !== undefined) {
          return Promise.resolve({
            status: 'up',
            data: { provider: provider.type, healthy: false, detail: status.detail },
          });
        }

        // determineStatusCode withdraws non-up replicas; shared provider
        // faults remain visible in data while the cached snapshot serves.
        return Promise.resolve({
          status: 'up',
          data: { provider: provider.type, healthy: false },
        });
      };

      ctx.health.register('feature-flags', indicator);

      // Lifecycle cleanup
      ctx.lifecycle.onClose(async () => {
        await service.stop();
      });
    },
  };
}
