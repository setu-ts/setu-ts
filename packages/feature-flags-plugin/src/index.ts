/**
 * @module
 *
 * `@setu-ts/feature-flags-plugin` — feature flag evaluation with
 * pluggable backends (static, memory, database) and a free-function route
 * guard.
 *
 * Registers {@linkcode IFeatureFlags} under `CAPABILITIES.FEATURE_FLAGS`.
 */

// ── Plugin factory ─────────────────────────────────────────────────────────

export { createProvider, FeatureFlagsPlugin } from './plugin/feature-flags-plugin.ts';

// ── Service ─────────────────────────────────────────────────────────────────

export { FeatureFlagService } from './services/feature-flags-service.ts';

// ── Providers ───────────────────────────────────────────────────────────────

export { StaticProvider } from './providers/static-provider.ts';
export { MemoryProvider } from './providers/memory-provider.ts';
export { DatabaseProvider } from './providers/database-provider.ts';
export { LaunchDarklyProvider, toLaunchDarklyContext } from './providers/launchdarkly-provider.ts';
export {
  adaptLaunchDarklyModule,
  LaunchDarklyModuleError,
  loadLaunchDarklyModule,
} from './providers/launchdarkly-module.ts';

// ── Middleware ──────────────────────────────────────────────────────────────

export { createFlagGuard } from './middleware/feature-flag-middleware.ts';

// ── Types ───────────────────────────────────────────────────────────────────

export type {
  CustomProviderOptions,
  DatabaseProviderOptions,
  FeatureFlagsPluginOptions,
  FlagDefinition,
  FlagGuardOptions,
  FlagProvider,
  FlagProviderStatus,
  FlagProviderType,
  IFlagStore,
  LaunchDarklyProviderConfig,
  LaunchDarklyProviderOptions,
  MemoryProviderOptions,
  StaticProviderOptions,
} from './interfaces/index.ts';

// ── LaunchDarkly injection facades ──────────────────────────────────────────

export type {
  ILaunchDarklyClient,
  ILaunchDarklyFlagsState,
  ILaunchDarklyModule,
  LaunchDarklyContext,
  LaunchDarklyMultiContext,
  LaunchDarklyUserContext,
} from './providers/launchdarkly-module.ts';

// ── Re-export common contracts ──────────────────────────────────────────────

export type { FlagContext, IFeatureFlags } from '@setu-ts/common';
