/**
 * Option checks shared by the feature-flags plugin. Every reader takes the
 * options as they were given, reads the members it knows and checks each one.
 * Internal: not exported from `src/index.ts`.
 *
 * @module
 */
import { optionChecks } from '@setu-ts/common';
import type { FeatureFlagsPluginOptions, LaunchDarklyProviderConfig } from './interfaces/index.ts';

/** Every refusal names the package directory. @since 0.15.0 */
export const checks: ReturnType<typeof optionChecks> = optionChecks('feature-flags-plugin');

/** The keys each provider's `options` may carry. @since 0.15.0 */
export const PROVIDER_OPTION_KEYS: Readonly<
  Record<FeatureFlagsPluginOptions['provider'], readonly string[]>
> = {
  static: ['flags'],
  memory: ['flags'],
  database: ['store', 'refreshIntervalMs', 'requestTimeoutMs'],
  launchdarkly: ['sdkKey', 'client', 'module', 'fallbackValue', 'initTimeoutSeconds', 'ldOptions'],
  custom: ['instance'],
};

// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

/** Renders a key for a message: control characters become `?`, cut at 100 characters. */
function printableKey(key: string): string {
  return key.replace(CONTROL_CHARACTERS, '?').slice(0, 100);
}

/**
 * Refuses a key other than the allowed ones. A key whose value is `undefined`
 * counts as absent. The message names the location and the key, and lists the
 * allowed ones.
 *
 * @param location - The option path of the object, for the message
 * @param source - The object as given
 * @param allowed - The keys the object may carry
 * @throws {TypeError} When the object carries another key with a value
 * @since 0.15.0
 */
export function refuseUnknownKeys(
  location: string,
  source: object,
  allowed: readonly string[],
): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(source)) {
    if (allowedSet.has(key)) continue;
    if ((source as Readonly<Record<string, unknown>>)[key] === undefined) continue;
    throw new TypeError(
      `feature-flags-plugin: '${location}' has unknown key '${printableKey(key)}'; ` +
        `allowed keys are ${allowed.map((name) => `'${name}'`).join(', ')}.`,
    );
  }
}

/**
 * Reads the `'launchdarkly'` arm's configuration. An injected client and
 * module are used as they are.
 *
 * @param config - The received configuration
 * @returns The checked members
 * @throws {TypeError} When `sdkKey` is not clean text and no client is
 *   injected, `fallbackValue` is not
 *   a boolean, `ldOptions` is not an object, or the configuration carries a
 *   key other than `sdkKey`, `client`, `module`, `fallbackValue`,
 *   `initTimeoutSeconds` and `ldOptions`
 * @since 0.15.0
 */
export function readLaunchDarklyConfig(config: LaunchDarklyProviderConfig): {
  readonly sdkKey?: string;
  readonly fallbackValue: boolean;
  readonly ldOptions?: Readonly<Record<string, unknown>>;
} {
  checks.required.object('options', config);
  refuseUnknownKeys('options', config, PROVIDER_OPTION_KEYS.launchdarkly);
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
