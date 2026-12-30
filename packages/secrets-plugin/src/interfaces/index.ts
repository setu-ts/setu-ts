/**
 * Public interfaces/types and the internal provider port for the secrets
 * plugin.
 *
 * @module
 */

/**
 * Supported secret provider backends.
 *
 * - `'env'` — environment variables via `IRuntimeServices.env`, then an optional
 *   config snapshot (default, zero dependency, every runtime including Workers).
 * - `'aws-kms'` — AWS Secrets Manager (KMS-backed encryption).
 * - `'gcp'` — GCP Secret Manager.
 * - `'azure'` — Azure Key Vault.
 * - `'vault'` — HashiCorp Vault (KV v2, over `fetch`).
 * - `'credentials-file'` — an encrypted credentials file (`options.credentialsFile`), read once
 *   at start; read-only.
 *
 * @since 0.1.0
 */
export type SecretsProviderType =
  | 'env'
  | 'aws-kms'
  | 'gcp'
  | 'azure'
  | 'vault'
  /** An encrypted credentials file (`options.credentialsFile`), since 0.14.0. */
  | 'credentials-file';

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
  /** The environment variable holding the key. Default `'SETU_CREDENTIALS_KEY'`. */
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
 * A `fetch`-shaped function used by {@linkcode SecretsProviderOptions.http} so
 * the HashiCorp Vault provider stays runtime-agnostic and testable.
 *
 * @since 0.1.0
 */
export type IVaultHttp = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * Provider-specific options. Fields are consumed only by the matching
 * provider; unrelated fields are ignored.
 *
 * @since 0.1.0
 */
export interface SecretsProviderOptions {
  /** Finite read-cache TTL in seconds, at least zero. `0` disables caching. Default `300`. */
  cacheTtl?: number;
  /**
   * Serve an expired cached value when a refresh fails because the provider
   * is unreachable, instead of failing the read. Default `true`.
   *
   * @since 0.15.0
   */
  staleOnOutage?: boolean;
  /** (`env`) Prefix prepended to the derived environment key. */
  prefix?: string;
  /**
   * (`env`) Fall back to `CAPABILITIES.CONFIG` for missing environment keys.
   * Default `true`; `false` reads only the environment. Only string config
   * values are accepted. Silently reads env only when CONFIG is absent.
   * A non-boolean value is refused at plugin construction; other providers
   * ignore this option.
   *
   * @since 0.10.0
   */
  configFallback?: boolean;
  /** (`aws-kms`) AWS region for the lazily-loaded client. */
  region?: string;
  /** (`aws-kms`) AWS access key id for the lazily-loaded client. */
  accessKeyId?: string;
  /** (`aws-kms`) AWS secret access key for the lazily-loaded client. */
  secretAccessKey?: string;
  /**
   * (`aws-kms` | `gcp`) Endpoint for the lazily-loaded client, forwarded to
   * the provider's `endpoint` option; ignored when a `client` is injected.
   * `aws-kms` takes a URL (LocalStack, a private endpoint); `gcp` takes
   * `host` or `host:port` with no scheme, over TLS only.
   */
  endpoint?: string;
  /** (`gcp`) GCP project id used to build secret resource paths. */
  projectId?: string;
  /** (`azure`) Key Vault URL for the lazily-loaded client. */
  vaultUrl?: string;
  /**
   * (`azure`) Passed to the SDK's `SecretClient`: turns off its check that the
   * authentication challenge names the vault's own domain. For an emulator or
   * a test vault at `localhost` only — the check keeps a bearer token from
   * being sent to a host that is not the vault. Default `false`.
   *
   * @since 0.14.0
   */
  disableChallengeResourceVerification?: boolean;
  /** (`vault`) Vault server address, e.g. `https://vault.example.com`. */
  address?: string;
  /**
   * (`vault`) Vault auth token sent as `X-Vault-Token`, or a function that
   * supplies it. A function is called once by `connect()`, and again after a
   * `403` so a fresh token can retry the request once.
   *
   * @since 0.15.0
   */
  token?: string | (() => string | Promise<string>);
  /** (`vault`) KV v2 mount path. Default `secret`. */
  mount?: string;
  /**
   * (`aws-kms` | `gcp` | `azure`) Injected client facade; bypasses the lazy
   * SDK import. Typed as the union of the three facades — each provider
   * validates the shape it needs.
   */
  client?: IAwsSecretsClient | IGcpSecretsClient | IAzureSecretsClient;
  /** (`vault`) Injected `fetch`-shaped function; defaults to global `fetch`. */
  http?: IVaultHttp;
  /**
   * (`vault` | `aws-kms` | `gcp` | `azure`) Bound on one backend call, in
   * milliseconds, including an SDK's own retries. A call that fails on the
   * network, gets a `5xx` (or a gRPC `UNAVAILABLE`/`DEADLINE_EXCEEDED`), or does
   * not answer in time rejects with `SecretProviderUnavailableError` (`503`),
   * including Vault HTTP 5xx reads and writes; 4xx handling is unchanged.
   * `0` disables the bound. Default `5000`. Read by `vault` since 0.9.0 and by
   * the other three since 0.14.0.
   *
   * @since 0.9.0
   */
  requestTimeoutMs?: number;
  /**
   * (`credentials-file`) The encrypted file and the variable holding its key.
   * Required for that provider.
   *
   * @since 0.14.0
   */
  credentialsFile?: CredentialsFileOptions;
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
 * Options for the {@linkcode SecretsPlugin} factory.
 *
 * @example
 * ```typescript
 * app.register(SecretsPlugin({ provider: 'vault', options: {
 *   address: 'https://vault.example.com', token: process.env.VAULT_TOKEN,
 * } }));
 * ```
 * @since 0.1.0
 */
export interface SecretsPluginOptions {
  /** Provider backend. Defaults to `'env'`. */
  provider?: SecretsProviderType;
  /** Provider-specific options. */
  options?: SecretsProviderOptions;
  /**
   * Field-encryption keys held as secrets. When set, the plugin also
   * provides `CAPABILITIES.FIELD_KEYRING`, which `DatabasePlugin({ encryption })`
   * resolves. Key ids are checked at construction; the secrets are read and
   * checked at start, and an unusable one stops it (0.15.0; before, the first
   * use of the keyring failed).
   * @since 0.14.0
   */
  fieldKeys?: SecretsFieldKeysOptions;
}

/**
 * Internal provider port. NOT exported from `src/index.ts` — the committed
 * public contract is `ISecretManager`; providers are an internal seam behind
 * {@linkcode SecretsService}. `get` returns `null` for an absent secret; the
 * service converts `null` to the `ISecretManager.get` throw.
 */
export interface SecretProvider {
  /** Establishes any backing connection/client. No-op for stateless providers. */
  connect(): Promise<void>;
  /** Releases any backing connection/client. No-op for stateless providers. */
  disconnect(): Promise<void>;
  /** Reports whether the provider is ready to serve reads. */
  isReady(): boolean;
  /**
   * Reports whether the provider's backend is reachable right now, for the
   * plugin's health indicator (M90b).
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
   */
  get(name: string): Promise<string | null>;
  /**
   * Writes/rotates a secret.
   *
   * @param name - Secret name/path
   * @param value - The new value
   * @throws {Error} If the provider is read-only (e.g. `EnvProvider`)
   */
  set(name: string, value: string): Promise<void>;
}
