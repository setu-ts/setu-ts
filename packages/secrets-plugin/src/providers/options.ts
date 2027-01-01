import { deadlineRangeError, optionChecks } from '@setu-ts/common';
import type { AwsSecretsManagerProviderOptions } from './aws-secrets-manager.ts';
import type { AzureKeyVaultProviderOptions } from './azure-key-vault.ts';
import type { GcpSecretManagerProviderOptions } from './gcp-secret-manager.ts';
import type { HashiCorpVaultProviderOptions } from './vault.ts';
import type { SecretProvider, SecretsProviderType } from '../interfaces/index.ts';

/**
 * The one table of allowed `options` keys per provider: the shared
 * `cacheTtlSeconds` and `staleOnOutage`, then only that provider's fields.
 * `SecretsPlugin` refuses any other key whose value is not `undefined`.
 * Internal seam: exported for the unit test that iterates it, NOT
 * re-exported from `src/index.ts`.
 *
 * @since 0.15.0
 */
export const PROVIDER_OPTION_KEYS: Readonly<Record<SecretsProviderType, readonly string[]>> =
  Object.freeze({
    env: Object.freeze(['cacheTtlSeconds', 'staleOnOutage', 'prefix', 'configFallback']),
    'aws-secrets-manager': Object.freeze([
      'cacheTtlSeconds',
      'staleOnOutage',
      'region',
      'accessKeyId',
      'secretAccessKey',
      'endpoint',
      'requestTimeoutMs',
      'client',
    ]),
    gcp: Object.freeze([
      'cacheTtlSeconds',
      'staleOnOutage',
      'projectId',
      'endpoint',
      'requestTimeoutMs',
      'client',
    ]),
    azure: Object.freeze([
      'cacheTtlSeconds',
      'staleOnOutage',
      'vaultUrl',
      'disableChallengeResourceVerification',
      'requestTimeoutMs',
      'client',
    ]),
    vault: Object.freeze([
      'cacheTtlSeconds',
      'staleOnOutage',
      'address',
      'token',
      'mount',
      'http',
      'requestTimeoutMs',
    ]),
    'credentials-file': Object.freeze(['cacheTtlSeconds', 'staleOnOutage', 'credentialsFile']),
    custom: Object.freeze(['cacheTtlSeconds', 'staleOnOutage', 'instance']),
  });

/** Methods a `'custom'` instance must expose as functions. */
const CUSTOM_REQUIRED_METHODS = ['connect', 'disconnect', 'isReady', 'get', 'set'] as const;

/**
 * Refuses a missing or incomplete `'custom'` instance, naming what is
 * missing. `isHealthy` is optional and is not required here.
 *
 * @param instance - The candidate `options.instance`
 * @returns The instance, as a {@linkcode SecretProvider}
 * @throws {TypeError} When the instance is absent, not an object, or lacks
 *   one of the five required methods
 * @since 0.15.0
 */
export function validateCustomInstance(instance: unknown): SecretProvider {
  if (instance === null || (typeof instance !== 'object' && typeof instance !== 'function')) {
    throw new TypeError(
      "secrets-plugin: provider 'custom' requires options.instance: a SecretProvider with connect, disconnect, isReady, get and set methods.",
    );
  }
  const candidate = instance as Record<string, unknown>;
  const missing = CUSTOM_REQUIRED_METHODS.filter(
    (method) => typeof candidate[method] !== 'function',
  );
  if (missing.length > 0) {
    throw new TypeError(
      `secrets-plugin: provider 'custom' options.instance is missing required method(s): ${missing
        .map((method) => `'${method}'`)
        .join(', ')}.`,
    );
  }
  return instance as SecretProvider;
}

/** Shared option checks for the plugin and provider constructors. @since 0.15.0 */
export const checks: ReturnType<typeof optionChecks> = optionChecks('secrets-plugin');

/** Reads the optional call bound. A fractional millisecond is allowed. @since 0.15.0 */
export function readTimeout(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  const error = deadlineRangeError('requestTimeoutMs', value);
  if (error !== null) throw error;
  return value;
}

/** Reads an environment key prefix. @since 0.15.0 */
export function readPrefix(value: string | undefined): string {
  return value === '' ? value : (checks.text('prefix', value) ?? '');
}

/** Checks AWS options and captures the injected client as supplied. @since 0.15.0 */
export function readAwsOptions(
  options: AwsSecretsManagerProviderOptions = {},
): AwsSecretsManagerProviderOptions {
  options = checks.required.object('options', options);
  const accessKeyId = checks.text('accessKeyId', options.accessKeyId);
  const secretAccessKey = checks.text('secretAccessKey', options.secretAccessKey);
  if (accessKeyId === undefined && secretAccessKey !== undefined) {
    checks.required.text('accessKeyId', accessKeyId);
  }
  if (secretAccessKey === undefined && accessKeyId !== undefined) {
    checks.required.text('secretAccessKey', secretAccessKey);
  }
  return {
    region: checks.text('region', options.region),
    accessKeyId,
    secretAccessKey,
    endpoint: checks.text('endpoint', options.endpoint),
    requestTimeoutMs: readTimeout(options.requestTimeoutMs),
    client: options.client,
    timing: options.timing,
  };
}

/** Checks GCP options and captures the injected client as supplied. @since 0.15.0 */
export function readGcpOptions(
  options: GcpSecretManagerProviderOptions = {},
): GcpSecretManagerProviderOptions {
  options = checks.required.object('options', options);
  return {
    projectId: checks.text('projectId', options.projectId),
    endpoint: checks.text('endpoint', options.endpoint),
    requestTimeoutMs: readTimeout(options.requestTimeoutMs),
    client: options.client,
    timing: options.timing,
  };
}

/** Checks Azure options and captures the injected client as supplied. @since 0.15.0 */
export function readAzureOptions(
  options: AzureKeyVaultProviderOptions = {},
): AzureKeyVaultProviderOptions {
  options = checks.required.object('options', options);
  return {
    vaultUrl: checks.text('vaultUrl', options.vaultUrl),
    disableChallengeResourceVerification: checks.boolean(
      'disableChallengeResourceVerification',
      options.disableChallengeResourceVerification,
    ),
    requestTimeoutMs: readTimeout(options.requestTimeoutMs),
    client: options.client,
    timing: options.timing,
  };
}

/** Whether text is one or more visible ASCII characters, without spaces. @since 0.15.0 */
export function isVisibleAscii(value: string): boolean {
  return /^[\x21-\x7e]+$/.test(value);
}

/**
 * Reads a Vault token: a string of visible ASCII, the characters a header
 * value takes, or a function that supplies one. An absent or empty string is
 * left to `connect()`, which refuses it. The value is never quoted.
 */
function readVaultToken(value: unknown, options: object): HashiCorpVaultProviderOptions['token'] {
  if (value === undefined || value === '') return value;
  if (typeof value === 'function') {
    return (value as () => string | Promise<string>).bind(options);
  }
  if (typeof value !== 'string') {
    throw new TypeError(
      "secrets-plugin: 'token' must be visible ASCII characters without spaces; received a non-string value.",
    );
  }
  if (!isVisibleAscii(value)) {
    throw new TypeError(
      "secrets-plugin: 'token' must be visible ASCII characters without spaces; received a string.",
    );
  }
  return value;
}

/** Checks Vault options. @since 0.15.0 */
export function readVaultOptions(
  options: HashiCorpVaultProviderOptions = {},
): HashiCorpVaultProviderOptions {
  options = checks.required.object('options', options);
  return {
    address: checks.text('address', options.address),
    token: readVaultToken(options.token, options),
    mount: checks.text('mount', options.mount),
    http: checks.func('http', options.http)?.bind(options),
    requestTimeoutMs: readTimeout(options.requestTimeoutMs),
    timing: options.timing,
    clock: checks.func('clock', options.clock)?.bind(options),
    requestBound: checks.boolean('requestBound', options.requestBound),
  };
}
