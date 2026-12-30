import { deadlineRangeError, optionChecks } from '@setu-ts/common';
import type { AwsKmsProviderOptions } from './aws-kms.ts';
import type { AzureKeyVaultProviderOptions } from './azure-key-vault.ts';
import type { GcpSecretManagerProviderOptions } from './gcp-secret-manager.ts';
import type { HashiCorpVaultProviderOptions } from './vault.ts';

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
export function readAwsOptions(options: AwsKmsProviderOptions = {}): AwsKmsProviderOptions {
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

/**
 * Reads a Vault token: visible ASCII, the characters a header value takes. An
 * absent or empty one is left to `connect()`, which refuses it. The value is
 * never quoted.
 */
function readVaultToken(value: unknown): string | undefined {
  if (value === undefined || value === '') return value;
  if (typeof value !== 'string') {
    throw new TypeError(
      "secrets-plugin: 'token' must be visible ASCII characters without spaces; received a non-string value.",
    );
  }
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 0x21 || code > 0x7e) {
      throw new TypeError(
        "secrets-plugin: 'token' must be visible ASCII characters without spaces; received a string.",
      );
    }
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
    token: readVaultToken(options.token),
    mount: checks.text('mount', options.mount),
    http: checks.func('http', options.http)?.bind(options),
    requestTimeoutMs: readTimeout(options.requestTimeoutMs),
    timing: options.timing,
  };
}
