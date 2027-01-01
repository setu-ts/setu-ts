/**
 * Compile-time assertions for the discriminated `SecretsPluginOptions`
 * union. `pnpm run check` type-checks this file (it sits in a package test
 * tree); the test runner never executes it — the assertion is the type-check
 * itself. A correct object per arm compiles; a field of another provider
 * is an excess-property error caught by the `@ts-expect-error` below.
 *
 * @module
 */
import type { ISecretManager } from '@setu-ts/common';
import type { loadSecrets } from '../../src/index.ts';
import type {
  AwsSecretsOptions,
  AzureSecretsOptions,
  CustomSecretsOptions,
  EnvSecretsOptions,
  GcpSecretsOptions,
  SecretProvider,
  SecretsPluginOptions,
  VaultSecretsOptions,
} from '../../src/interfaces/index.ts';

declare const manager: ISecretManager;
const store: SecretProvider = {
  connect: (): Promise<void> => Promise.resolve(),
  disconnect: (): Promise<void> => Promise.resolve(),
  isReady: (): boolean => true,
  get: (_name: string): Promise<string | null> => Promise.resolve(null),
  set: (_name: string, _value: string): Promise<void> => Promise.resolve(),
};

// A correct object per arm compiles.
const envDefault: SecretsPluginOptions = {};
const envExplicit: SecretsPluginOptions = {
  provider: 'env',
  options: { prefix: 'APP_', configFallback: false, cacheTtlSeconds: 60, staleOnOutage: false },
};
const aws: SecretsPluginOptions = {
  provider: 'aws-secrets-manager',
  options: {
    region: 'us-east-1',
    accessKeyId: 'id',
    secretAccessKey: 'key',
    endpoint: 'http://localhost:4566',
    requestTimeoutMs: 1000,
    cacheTtlSeconds: 0,
    staleOnOutage: true,
  },
};
const gcp: SecretsPluginOptions = {
  provider: 'gcp',
  options: { projectId: 'p', endpoint: 'host:443', requestTimeoutMs: 1000 },
};
const azure: SecretsPluginOptions = {
  provider: 'azure',
  options: { vaultUrl: 'https://vault.example', disableChallengeResourceVerification: true },
};
const vault: SecretsPluginOptions = {
  provider: 'vault',
  options: {
    address: 'https://vault.example',
    token: 'test-token-1',
    mount: 'secret',
    requestTimeoutMs: 1000,
  },
};
const credentialsFile: SecretsPluginOptions = {
  provider: 'credentials-file',
  options: { credentialsFile: { path: './keys' } },
};
const custom: SecretsPluginOptions = {
  provider: 'custom',
  options: { instance: store },
};

// Each arm's options type is usable on its own.
const envOptions: EnvSecretsOptions = { prefix: 'APP_', cacheTtlSeconds: 60 };
const awsOptions: AwsSecretsOptions = { region: 'us-east-1' };
const gcpOptions: GcpSecretsOptions = { projectId: 'p' };
const azureOptions: AzureSecretsOptions = { vaultUrl: 'https://vault.example' };
const vaultOptions: VaultSecretsOptions = { address: 'https://vault.example' };
const customOptions: CustomSecretsOptions = { instance: store };

// A field of another provider does not compile in any arm.
// @ts-expect-error region belongs to aws-secrets-manager, not env
const envWithRegion: SecretsPluginOptions = { options: { region: 'us-east-1' } };
const awsWithProjectId: SecretsPluginOptions = {
  provider: 'aws-secrets-manager',
  // @ts-expect-error projectId belongs to gcp, not aws-secrets-manager
  options: { projectId: 'p' },
};
const gcpWithVaultUrl: SecretsPluginOptions = {
  provider: 'gcp',
  // @ts-expect-error vaultUrl belongs to azure, not gcp
  options: { vaultUrl: 'https://vault.example' },
};
const azureWithAddress: SecretsPluginOptions = {
  provider: 'azure',
  // @ts-expect-error address belongs to vault, not azure
  options: { address: 'https://vault.example' },
};
const vaultWithRegion: SecretsPluginOptions = {
  provider: 'vault',
  // @ts-expect-error region belongs to aws-secrets-manager, not vault
  options: { region: 'us-east-1' },
};
const credentialsFileWithPrefix: SecretsPluginOptions = {
  provider: 'credentials-file',
  // @ts-expect-error prefix belongs to env, not credentials-file
  options: { credentialsFile: { path: './keys' }, prefix: 'APP_' },
};
const customWithRegion: SecretsPluginOptions = {
  provider: 'custom',
  // @ts-expect-error region belongs to aws-secrets-manager, not custom
  options: { instance: store, region: 'us-east-1' },
};
// @ts-expect-error cacheTtl is now cacheTtlSeconds
const envWithCacheTtl: SecretsPluginOptions = { options: { cacheTtl: 60 } };
// @ts-expect-error custom requires options.instance
const customWithoutInstance: SecretsPluginOptions = { provider: 'custom', options: {} };
// @ts-expect-error credentials-file requires options.credentialsFile
const credentialsFileWithoutFile: SecretsPluginOptions = {
  provider: 'credentials-file',
  options: {},
};
// @ts-expect-error custom requires options
const customWithoutOptions: SecretsPluginOptions = { provider: 'custom' };
// @ts-expect-error an instance replaces the provider
const instanceWithProvider: SecretsPluginOptions = { instance: manager, provider: 'env' };
type LoadOptions = NonNullable<Parameters<typeof loadSecrets>[1]>;
const loadEnv: LoadOptions = { options: { prefix: 'APP_' } };
// @ts-expect-error loadSecrets takes no instance
const loadWithInstance: LoadOptions = { instance: manager };
// @ts-expect-error aws-kms is no longer a provider
const oldProvider: SecretsPluginOptions = { provider: 'aws-kms' };

export const PLUGIN_OPTION_ASSERTIONS: readonly unknown[] = [
  envDefault,
  envExplicit,
  aws,
  gcp,
  azure,
  vault,
  credentialsFile,
  custom,
  envOptions,
  awsOptions,
  gcpOptions,
  azureOptions,
  vaultOptions,
  customOptions,
  envWithRegion,
  awsWithProjectId,
  gcpWithVaultUrl,
  azureWithAddress,
  vaultWithRegion,
  credentialsFileWithPrefix,
  customWithRegion,
  envWithCacheTtl,
  customWithoutInstance,
  credentialsFileWithoutFile,
  customWithoutOptions,
  instanceWithProvider,
  loadEnv,
  loadWithInstance,
  oldProvider,
];
