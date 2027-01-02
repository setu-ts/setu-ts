/**
 * Public interfaces/types and the internal provider port for the secrets
 * plugin.
 *
 * @module
 */
import type { ISecretManager } from '@setu-ts/common';

/**
 * Supported secret provider backends.
 *
 * - `'env'` — environment variables via `IRuntimeServices.env`, then an optional
 *   config snapshot (default, zero dependency, every runtime including Workers).
 * - `'aws-secrets-manager'` — AWS Secrets Manager (KMS-backed encryption).
 * - `'gcp'` — GCP Secret Manager.
 * - `'azure'` — Azure Key Vault.
 * - `'vault'` — HashiCorp Vault (KV v2, over `fetch`).
 * - `'credentials-file'` — an encrypted credentials file (`options.credentialsFile`), read once
 *   at start; read-only.
 * - `'custom'` — an application-supplied {@linkcode SecretProvider} (`options.instance`).
 *
 * @since 0.1.0
 */
export type SecretsProviderType =
  | 'env'
  | 'aws-secrets-manager'
  | 'gcp'
  | 'azure'
  | 'vault'
  /** An encrypted credentials file (`options.credentialsFile`), since 0.14.0. */
  | 'credentials-file'
  /** An application-supplied store (`options.instance`), since 0.15.0. */
  | 'custom';

/**
 * Where the `credentials-file` provider finds its file and key.
 *
 * @since 0.14.1
 */
export interface CredentialsFileOptions {
  /** The file, read once at start through `runtime.fs`. Exactly one of `path` and `contents`. */
  readonly path?: string;
  /**
   * The file's content, for runtimes without a file system (Cloudflare
   * Workers: import the file as text). Exactly one of `path` and `contents`.
   */
  readonly contents?: string;
  /**
   * The name the key is read under: from the environment, then from the
   * configuration. Default `'SETU_CREDENTIALS_KEY'`.
   */
  readonly keyName?: string;
}

/**
 * Structural shape of an AWS Secrets Manager facade. The plugin never
 * hard-depends on `@aws-sdk/client-secrets-manager`; inject this shape, or the
 * provider lazily loads the SDK and adapts it to this facade.
 *
 * @since 0.1.0
 */
export interface IAwsSecretsClient {
  /**
   * Retrieves a secret string by id.
   *
   * @param secretId - The AWS Secrets Manager secret id
   * @returns The secret string, or `null` when it does not exist
   */
  getSecretValue(secretId: string): Promise<string | null>;
  /**
   * Stores a new value for a secret.
   *
   * @param secretId - The AWS Secrets Manager secret id
   * @param value - The new secret value
   */
  putSecretValue(secretId: string, value: string): Promise<void>;
  /**
   * Optional non-mutating reachability probe (M90b). When the injected
   * facade exposes it, the provider's health indicator reports real
   * reachability; when omitted, the indicator reports
   * `reachable: 'unknown'` rather than reading a secret as a probe — a
   * read is not a health check and would alter the plugin's cache and
   * billing profile.
   *
   * @returns `true` when the backend answers
   * @since 0.5.0
   */
  isHealthy?(): Promise<boolean>;
}

/**
 * Structural shape of a GCP Secret Manager facade (injected or SDK-adapted).
 *
 * @since 0.1.0
 */
export interface IGcpSecretsClient {
  /**
   * Accesses the latest enabled version of a secret.
   *
   * @param name - The secret name (short id; the provider builds the resource path)
   * @returns The secret string, or `null` when it does not exist
   */
  accessSecretVersion(name: string): Promise<string | null>;
  /**
   * Adds a new version to a secret.
   *
   * @param name - The secret name
   * @param value - The new secret value
   */
  addSecretVersion(name: string, value: string): Promise<void>;
  /**
   * Optional non-mutating reachability probe (M90b). See
   * {@linkcode IAwsSecretsClient.isHealthy} for the contract.
   *
   * @returns `true` when the backend answers
   * @since 0.5.0
   */
  isHealthy?(): Promise<boolean>;
}

/**
 * Structural shape of an Azure Key Vault facade (injected or SDK-adapted).
 *
 * @since 0.1.0
 */
export interface IAzureSecretsClient {
  /**
   * Gets a secret's current value.
   *
   * @param name - The Key Vault secret name
   * @returns The secret string, or `null` when it does not exist
   */
  getSecret(name: string): Promise<string | null>;
  /**
   * Sets a secret's value.
   *
   * @param name - The Key Vault secret name
   * @param value - The new secret value
   */
  setSecret(name: string, value: string): Promise<void>;
  /**
   * Optional non-mutating reachability probe (M90b). See
   * {@linkcode IAwsSecretsClient.isHealthy} for the contract.
   *
   * @returns `true` when the backend answers
   * @since 0.5.0
   */
  isHealthy?(): Promise<boolean>;
}

/**
 * A `fetch`-shaped function used by {@linkcode VaultSecretsOptions.http} so
 * the HashiCorp Vault provider stays runtime-agnostic and testable.
 *
 * @since 0.1.0
 */
export type IVaultHttp = (url: string, init?: RequestInit) => Promise<Response>;

/** The options every provider takes. */
interface SecretsCacheOptions {
  /** Finite read-cache TTL in seconds, at least zero. `0` disables caching. Default `300`. */
  cacheTtlSeconds?: number | undefined;
  /**
   * Serve an expired cached value when a refresh fails because the provider
   * is unreachable, instead of failing the read. Default `true`.
   */
  staleOnOutage?: boolean | undefined;
}

/**
 * Options for the `'env'` provider.
 *
 * @since 0.15.0
 */
export interface EnvSecretsOptions extends SecretsCacheOptions {
  /** Prefix prepended to the derived environment key. */
  prefix?: string | undefined;
  /**
   * Fall back to `CAPABILITIES.CONFIG` for missing environment keys.
   * Default `true`; `false` reads only the environment. Only string config
   * values are accepted. Silently reads env only when CONFIG is absent.
   * A non-boolean value is refused at plugin construction.
   */
  configFallback?: boolean | undefined;
}

/**
 * Options for the `'aws-secrets-manager'` provider.
 *
 * @since 0.15.0
 */
export interface AwsSecretsOptions extends SecretsCacheOptions {
  /** AWS region for the lazily-loaded client. */
  region?: string | undefined;
  /** AWS access key id for the lazily-loaded client. */
  accessKeyId?: string | undefined;
  /** AWS secret access key for the lazily-loaded client. */
  secretAccessKey?: string | undefined;
  /**
   * Endpoint for the lazily-loaded client, forwarded to the provider's
   * `endpoint` option; ignored when a `client` is injected. A URL
   * (LocalStack, a private endpoint).
   */
  endpoint?: string | undefined;
  /** Injected client facade; bypasses the lazy SDK import. */
  client?: IAwsSecretsClient | undefined;
  /**
   * Bound on one backend call, in milliseconds, including an SDK's own
   * retries. A call that fails on the network, gets a `5xx`, or does not
   * answer in time rejects with `SecretProviderUnavailableError` (`503`).
   * `0` disables the bound. Default `5000`.
   */
  requestTimeoutMs?: number | undefined;
}

/**
 * Options for the `'gcp'` provider.
 *
 * @since 0.15.0
 */
export interface GcpSecretsOptions extends SecretsCacheOptions {
  /** GCP project id used to build secret resource paths. */
  projectId?: string | undefined;
  /**
   * Endpoint for the lazily-loaded client, forwarded to the provider's
   * `endpoint` option; ignored when a `client` is injected. `host` or
   * `host:port` with no scheme, over TLS only.
   */
  endpoint?: string | undefined;
  /** Injected client facade; bypasses the lazy SDK import. */
  client?: IGcpSecretsClient | undefined;
  /**
   * Bound on one backend call, in milliseconds, including an SDK's own
   * retries. A call that fails on the network, gets a `5xx` (or a gRPC
   * `UNAVAILABLE`, `DEADLINE_EXCEEDED` or `RESOURCE_EXHAUSTED`), or does not answer in time rejects
   * with `SecretProviderUnavailableError` (`503`). `0` disables the bound.
   * Default `5000`.
   */
  requestTimeoutMs?: number | undefined;
}

/**
 * Options for the `'azure'` provider.
 *
 * @since 0.15.0
 */
export interface AzureSecretsOptions extends SecretsCacheOptions {
  /** Key Vault URL for the lazily-loaded client. */
  vaultUrl?: string | undefined;
  /**
   * Passed to the SDK's `SecretClient`: turns off its check that the
   * authentication challenge names the vault's own domain. For an emulator or
   * a test vault at `localhost` only — the check keeps a bearer token from
   * being sent to a host that is not the vault. Default `false`.
   */
  disableChallengeResourceVerification?: boolean | undefined;
  /** Injected client facade; bypasses the lazy SDK import. */
  client?: IAzureSecretsClient | undefined;
  /**
   * Bound on one backend call, in milliseconds, including an SDK's own
   * retries. A call that fails on the network, gets a `5xx`, or does not
   * answer in time rejects with `SecretProviderUnavailableError` (`503`).
   * `0` disables the bound. Default `5000`.
   */
  requestTimeoutMs?: number | undefined;
}

/**
 * Options for the `'vault'` provider.
 *
 * @since 0.15.0
 */
export interface VaultSecretsOptions extends SecretsCacheOptions {
  /** Vault server address, e.g. `https://vault.example.com`. */
  address?: string | undefined;
  /**
   * Vault auth token sent as `X-Vault-Token`, or a function that supplies
   * it. A function is called once by `connect()`, and again after a `403`
   * so a fresh token can retry the request once.
   */
  token?: string | (() => string | Promise<string>) | undefined;
  /** KV v2 mount path. Default `secret`. */
  mount?: string | undefined;
  /** Injected `fetch`-shaped function; defaults to global `fetch`. */
  http?: IVaultHttp | undefined;
  /**
   * Bound on one backend call, in milliseconds, including an SDK's own
   * retries. A call that fails on the network, gets a `5xx`, or does not
   * answer in time rejects with `SecretProviderUnavailableError` (`503`),
   * including Vault HTTP 5xx reads and writes; 4xx handling is unchanged.
   * `0` disables the bound. Default `5000`.
   */
  requestTimeoutMs?: number | undefined;
}

/**
 * Options for the `'credentials-file'` provider.
 *
 * @since 0.15.0
 */
export interface CredentialsFileSecretsOptions extends SecretsCacheOptions {
  /**
   * The encrypted file and the variable holding its key. Required for
   * that provider.
   */
  credentialsFile: CredentialsFileOptions;
}

/**
 * Options for the `'custom'` provider: the application's own store.
 *
 * @since 0.15.0
 */
export interface CustomSecretsOptions extends SecretsCacheOptions {
  /** The application-supplied store. Required for that provider. */
  instance: SecretProvider;
}

/**
 * Where the field-encryption key secrets live, for `SecretsPlugin({ fieldKeys })`.
 *
 * @example
 * ```typescript
 * SecretsPlugin({
 *   fieldKeys: {
 *     current: 'v2',
 *     keys: { v1: 'FIELD_KEY_V1', v2: 'FIELD_KEY_V2' },
 *     blindIndex: 'FIELD_BLIND_INDEX_KEY',
 *   },
 * });
 * ```
 * @since 0.14.1
 */
export interface SecretsFieldKeysOptions {
  /** The key id new values are encrypted under; must name an entry of `keys`. */
  readonly current: string;
  /**
   * Key id (`^[A-Za-z0-9_-]{1,32}$`, stored in every value) → the name of the
   * secret holding it, at least 32 bytes. Rotation adds an id and moves
   * `current`; old ids keep decrypting.
   */
  readonly keys: Readonly<Record<string, string>>;
  /**
   * The name of the secret blind indexes are keyed by. It has no rotation
   * path: changing it makes every blind-index lookup miss until each row is
   * rewritten.
   */
  readonly blindIndex?: string;
}

/**
 * Options for the {@linkcode SecretsPlugin} factory, discriminated on
 * `provider`: each arm's `options` lists only that provider's fields plus
 * `cacheTtlSeconds` and `staleOnOutage`. No `provider` means `'env'`. An
 * `instance` takes the place of the whole provider arm: `provider` and
 * `options` are refused beside it.
 *
 * @example
 * ```typescript
 * app.register(SecretsPlugin({ provider: 'vault', options: {
 *   address: 'https://vault.example.com', token: process.env.VAULT_TOKEN,
 * } }));
 * ```
 * @since 0.1.0
 */
export type SecretsPluginOptions = {
  /**
   * Field-encryption keys held as secrets. When set, the plugin also
   * provides `CAPABILITIES.FIELD_KEYRING`, which `DatabasePlugin({ encryption })`
   * resolves. Key ids are checked at construction; the secrets are read and
   * checked at start, and an unusable one stops it (0.15.0; before, the first
   * use of the keyring failed).
   * @since 0.14.0
   */
  fieldKeys?: SecretsFieldKeysOptions | undefined;
} & (
  | { provider?: 'env' | undefined; options?: EnvSecretsOptions | undefined; instance?: undefined }
  | {
      provider: 'aws-secrets-manager';
      options?: AwsSecretsOptions | undefined;
      instance?: undefined;
    }
  | { provider: 'gcp'; options?: GcpSecretsOptions | undefined; instance?: undefined }
  | { provider: 'azure'; options?: AzureSecretsOptions | undefined; instance?: undefined }
  | { provider: 'vault'; options?: VaultSecretsOptions | undefined; instance?: undefined }
  | {
      provider: 'credentials-file';
      options: CredentialsFileSecretsOptions;
      instance?: undefined;
    }
  | { provider: 'custom'; options: CustomSecretsOptions; instance?: undefined }
  | {
      /**
       * An already-built manager — one `loadSecrets` returned — registered as
       * the plugin's own: `CAPABILITIES.SECRETS` resolves to that object. A
       * manager `loadSecrets` built keeps its provider's health check and is
       * disconnected when the application closes; any other manager only has
       * to expose `get`, `has` and `rotate`.
       * @since 0.15.0
       */
      instance: ISecretManager;
      provider?: undefined;
      options?: undefined;
    }
);

/**
 * A secret store behind {@linkcode SecretsService}. The shipped providers
 * implement it; an application supplies one through
 * `SecretsPlugin({ provider: 'custom', options: { instance } })`.
 *
 * The plugin calls every method through the instance, so methods may read
 * instance state (`this`). `SecretsService` converts a `null` from `get`
 * into the `ISecretManager.get` throw, so absence is reported here as
 * `null`, never by throwing.
 *
 * Error discipline for `get`/`set` (and the health probe): throw
 * `SecretProviderUnavailableError` when the store cannot be reached. After a
 * failed `get` the cached last value then stays in use while `staleOnOutage`
 * is enabled; any other error of `get` ends it. A failed `set` always ends
 * it, because the store may have applied the value. A store that cannot
 * write throws `ReadOnlySecretProviderError` from `set`.
 *
 * @since 0.15.0
 */
export interface SecretProvider {
  /**
   * Establishes any backing connection/client. Runs in `register()`.
   * No-op for stateless providers.
   *
   * @returns A promise that settles when the store is ready to serve
   */
  connect(): Promise<void>;
  /**
   * Releases any backing connection/client. Runs in `onClose`.
   * No-op for stateless providers.
   *
   * @returns A promise that settles when the store is released
   */
  disconnect(): Promise<void>;
  /**
   * Reports whether the provider is ready to serve reads.
   *
   * @returns `true` once `connect()` has succeeded and before `disconnect()`
   */
  isReady(): boolean;
  /**
   * Reports whether the provider's backend is reachable right now, for the
   * plugin's health indicator.
   *
   * Optional: a provider with no non-mutating probe omits it, and the
   * indicator then reports `reachable: 'unknown'` — never a lifecycle
   * reading standing in for reachability. This answers a fact, not a
   * policy: the indicator owns the `up`/`down` mapping.
   *
   * @returns `true` when the backend answers
   * @since 0.5.0
   */
  isHealthy?(): Promise<boolean>;
  /**
   * Reads a secret.
   *
   * @param name - Secret name/path
   * @returns The value, or `null` when the secret does not exist
   * @throws {SecretProviderUnavailableError} When the store cannot be reached;
   *   the cached last value then stays in use. Any other error ends the
   *   cached value for the name.
   */
  get(name: string): Promise<string | null>;
  /**
   * Writes/rotates a secret.
   *
   * @param name - Secret name/path
   * @param value - The new value
   * @returns A promise that settles when the value is stored
   * @throws {ReadOnlySecretProviderError} When the store cannot write
   * @throws {SecretProviderUnavailableError} When the store cannot be reached
   */
  set(name: string, value: string): Promise<void>;
}
