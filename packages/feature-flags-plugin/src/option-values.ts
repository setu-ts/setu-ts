/**
 * Option checks shared by the feature-flags plugin. Every reader takes the
 * options as they were given, reads the members it knows and checks each one.
 * Internal: not exported from `src/index.ts`.
 *
 * @module
 */
import { optionChecks } from '@setu-ts/common';
import type { LaunchDarklyProviderConfig } from './interfaces/index.ts';

/** Every refusal names the package directory. @since 0.15.0 */
export const checks: ReturnType<typeof optionChecks> = optionChecks('feature-flags-plugin');

/**
 * Reads the `'launchdarkly'` arm's configuration. An injected client and
 * module are used as they are.
 *
 * @param config - The received configuration
 * @returns The checked members
 * @throws {TypeError} When `sdkKey` is not clean text and no client is
 *   injected, `fallbackValue` is not
 *   a boolean, or `ldOptions` is not an object
 * @since 0.15.0
 */
export function readLaunchDarklyConfig(config: LaunchDarklyProviderConfig): {
  readonly sdkKey?: string;
  readonly fallbackValue: boolean;
  readonly ldOptions?: Readonly<Record<string, unknown>>;
} {
  checks.required.object('options', config);
  const sdkKey =
    (config.client ?? undefined) === undefined
      ? checks.text('options.sdkKey', config.sdkKey)
      : undefined;
  const fallbackValue = checks.boolean('options.fallbackValue', config.fallbackValue) ?? false;
  // The SDK owns this object: it is forwarded as it was given.
  const ldOptions = checks.object('options.ldOptions', config.ldOptions);
  return {
    ...(sdkKey !== undefined && { sdkKey }),
    fallbackValue,
    ...(ldOptions !== undefined && { ldOptions }),
  };
}
