/**
 * Compile-time assertion that the secrets provider option interfaces carry the
 * `endpoint` option (M99d §4.1) and boolean `configFallback` (V9-77).
 *
 * `pnpm run check` type-checks the package `test/` trees `tsconfig.check.json`
 * includes, and this file is deliberately NOT named `*.test.ts`, so the test
 * runner never executes it: the assertion is the type-check itself. A narrowing
 * of either interface — dropping `endpoint` or making it required — is a
 * `pnpm run check` failure here rather than
 * a silent runtime change, and the real-emulator test's guard is the behavioural
 * half of the same control.
 *
 * @module
 */
import type { AwsSecretsManagerProviderOptions } from '../../src/providers/aws-secrets-manager.ts';
import type { GcpSecretManagerProviderOptions } from '../../src/providers/gcp-secret-manager.ts';
import type { AwsSecretsOptions, EnvSecretsOptions } from '../../src/interfaces/index.ts';

// The option WITH `endpoint`: a narrowing that drops the member fails here.
const awsWithEndpoint: AwsSecretsManagerProviderOptions = {
  region: 'us-east-1',
  endpoint: 'http://localhost:4566',
};

// The option WITHOUT `endpoint`: a change that makes it required fails here.
const awsWithoutEndpoint: AwsSecretsManagerProviderOptions = { region: 'us-east-1' };

const gcpWithEndpoint: GcpSecretManagerProviderOptions = {
  projectId: 'my-project',
  endpoint: 'secretmanager.private.example:443',
};

const gcpWithoutEndpoint: GcpSecretManagerProviderOptions = {
  projectId: 'my-project',
};

// The PLUGIN options type carries `endpoint` too (M99d review fix): the
// PUBLIC_API.md `SecretsPlugin` options table documents `options.endpoint`,
// and `createProvider` forwards it to the provider. Dropping the member from
// `AwsSecretsOptions` fails here.
const pluginWithEndpoint: AwsSecretsOptions = {
  endpoint: 'http://localhost:4566',
};
const pluginWithoutEndpoint: AwsSecretsOptions = { region: 'us-east-1' };

const configFallbackEnabled: EnvSecretsOptions = { configFallback: true };
const configFallbackDisabled: EnvSecretsOptions = { configFallback: false };
// @ts-expect-error V9-77: configFallback accepts booleans, never string flags.
const configFallbackInvalid: EnvSecretsOptions = { configFallback: 'false' };

// Consumed by exports so `noUnusedLocals` cannot strip the assignments — and
// so a reader who follows a symbol finds this file rather than a dead value.
export const AWS_OPTIONS_ASSERTIONS: readonly AwsSecretsManagerProviderOptions[] = [
  awsWithEndpoint,
  awsWithoutEndpoint,
];
export const GCP_OPTIONS_ASSERTIONS: readonly GcpSecretManagerProviderOptions[] = [
  gcpWithEndpoint,
  gcpWithoutEndpoint,
];
export const PLUGIN_OPTIONS_ASSERTIONS: readonly (AwsSecretsOptions | EnvSecretsOptions)[] = [
  pluginWithEndpoint,
  pluginWithoutEndpoint,
  configFallbackEnabled,
  configFallbackDisabled,
  configFallbackInvalid,
];
