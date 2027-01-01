/**
 * SecretsPlugin — registers an {@linkcode ISecretManager} under
 * `CAPABILITIES.SECRETS`, backed by a pluggable provider.
 *
 * @module
 */
import type {
  IConfig,
  IFileSystem,
  IPlugin,
  IPluginContext,
  IRuntimeServices,
  ISecretManager,
  ProbeTiming,
} from '@setu-ts/common';
import {
  CAPABILITIES,
  createCachedProbe,
  PLUGIN_PRIORITY,
  resolveProbeTiming,
} from '@setu-ts/common';
import type {
  IAwsSecretsClient,
  IAzureSecretsClient,
  CredentialsFileOptions,
  EnvSecretsOptions,
  IGcpSecretsClient,
  IVaultHttp,
  SecretProvider,
  SecretsPluginOptions,
  SecretsProviderType,
} from '../interfaces/index.ts';
import { readCacheTtl, SecretsService } from '../services/secrets-service.ts';
import type { SecretsServiceOptions } from '../services/secrets-service.ts';
import { printableSecretName } from '../services/secret-name.ts';
import { loadSecretsFieldKeyring, validateFieldKeysOption } from '../services/field-keyring.ts';
import { loadedManagerOf } from '../services/loaded-managers.ts';
import { EnvProvider } from '../providers/env-provider.ts';
import { AwsSecretsManagerProvider } from '../providers/aws-secrets-manager.ts';
import { GcpSecretManagerProvider } from '../providers/gcp-secret-manager.ts';
import { AzureKeyVaultProvider } from '../providers/azure-key-vault.ts';
import { HashiCorpVaultProvider } from '../providers/vault.ts';
import {
  CredentialsFileProvider,
  validateCredentialsFileOptions,
} from '../providers/credentials-file.ts';
import {
  checks,
  PROVIDER_OPTION_KEYS,
  readAwsOptions,
  readAzureOptions,
  readGcpOptions,
  readPrefix,
  readVaultOptions,
  validateCustomInstance,
} from '../providers/options.ts';
import { VERSION } from '../version.ts';

/** Plugin name — matches the package name without the scope. */
const PLUGIN_NAME = 'secrets-plugin';

/**
 * Normalized provider options, after `readProviderOptions` has checked the
 * caller's object once. Each field is read from the caller exactly once,
 * by ordinary property access.
 */
type ProviderOptions = {
  prefix?: string | undefined;
  region?: string | undefined;
  accessKeyId?: string | undefined;
  secretAccessKey?: string | undefined;
  endpoint?: string | undefined;
  requestTimeoutMs?: number | undefined;
  client?: IAwsSecretsClient | IGcpSecretsClient | IAzureSecretsClient | undefined;
  projectId?: string | undefined;
  vaultUrl?: string | undefined;
  disableChallengeResourceVerification?: boolean | undefined;
  address?: string | undefined;
  token?: string | (() => string | Promise<string>) | undefined;
  mount?: string | undefined;
  http?: IVaultHttp | undefined;
  credentialsFile?: CredentialsFileOptions | undefined;
  instance?: SecretProvider | undefined;
};

/** Default provider backend. */
const DEFAULT_PROVIDER: SecretsProviderType = 'env';

/**
 * The options `resolveSecretsOptions` returns: the caller's object read once,
 * so both `SecretsPlugin()` and `loadSecrets` work from the same values.
 *
 * @since 0.15.0
 */
export interface ResolvedSecretsOptions {
  /** The provider backend id, defaulted to `'env'`. */
  readonly providerType: SecretsProviderType;
  /** The provider's own options, checked. */
  readonly providerOptions: ProviderOptions;
  /** Whether the `'env'` provider may fall back to config strings. */
  readonly useConfigFallback: boolean;
  /** The read-cache TTL in seconds, when given. */
  readonly cacheTtlSeconds: number | undefined;
  /** Whether an outage serves the last cached value, when given. */
  readonly staleOnOutage: boolean | undefined;
}

/**
 * Reads and checks the caller's options once — the one reader that
 * {@linkcode SecretsPlugin} and `loadSecrets` share, so both accept options
 * exactly the same way. Unknown keys are refused with `topLevelKeys` as the
 * allowed list, and each provider's own `options` keys after that.
 *
 * @param checked - The caller's options object, already through `checks.object`
 * @param topLevelKeys - The top-level keys allowed beside each provider's `options`
 * @returns The checked options
 * @throws {TypeError} When `provider` is `'aws-kms'`, unknown or foreign, when
 *   an unknown key is given, or when a value is malformed
 * @since 0.15.0
 */
export function resolveSecretsOptions(
  checked: SecretsPluginOptions | undefined,
  topLevelKeys: readonly string[],
): ResolvedSecretsOptions {
  const providerValue: unknown = checked?.provider;
  if (providerValue === 'aws-kms') {
    throw new TypeError("secrets-plugin: provider 'aws-kms' is now 'aws-secrets-manager'.");
  }
  const providerType =
    checks.oneOf('provider', providerValue, [
      'env',
      'aws-secrets-manager',
      'gcp',
      'azure',
      'vault',
      'credentials-file',
      'custom',
    ]) ?? DEFAULT_PROVIDER;
  const place = `for provider '${providerType}'`;
  refuseUnknownKeys(checked, topLevelKeys, place);
  const given = checks.object('options', checked?.options);
  refuseUnknownKeys(given, PROVIDER_OPTION_KEYS[providerType], place);
  // Read `configFallback` exactly once, with ordinary property access so an
  // inherited value or a getter is honoured. Other providers refuse it as a
  // foreign key above, so they never read it.
  const envOptions = providerType === 'env' ? (given as EnvSecretsOptions | undefined) : undefined;
  const useConfigFallback =
    providerType === 'env' &&
    checks.boolean('options.configFallback', envOptions?.configFallback) !== false;
  const providerOptions = readProviderOptions(
    providerType,
    (given ?? {}) as unknown as ProviderOptions,
  );
  const cacheTtlSeconds = readCacheTtl('cacheTtlSeconds', given?.cacheTtlSeconds);
  const staleOnOutage = checks.boolean('options.staleOnOutage', given?.staleOnOutage);
  return { providerType, providerOptions, useConfigFallback, cacheTtlSeconds, staleOnOutage };
}

/**
 * Builds the provider for options {@linkcode resolveSecretsOptions} already
 * checked — the one build path `SecretsPlugin.register()` and `loadSecrets`
 * share. {@linkcode connectProvider} opens what it returns.
 *
 * @param runtime - The runtime services (env map, timers, file system, Web Crypto)
 * @param config - Config fallback for the `'env'` provider and the
 *   credentials-file key; pass `undefined` when the caller resolved none
 * @param resolved - The checked options
 * @returns The provider, not yet connected
 * @since 0.15.0
 */
export function prepareSecretsProvider(
  runtime: IRuntimeServices,
  config: IConfig | undefined,
  resolved: ResolvedSecretsOptions,
): SecretProvider {
  return createProvider(
    resolved.providerType,
    resolved.providerOptions,
    runtime.env,
    resolveProbeTiming(runtime),
    config,
    { fs: runtime.fs, subtle: runtime.subtle },
  );
}

/**
 * Builds the provider adapter for the configured backend.
 *
 * @param type - The provider backend id
 * @param options - Provider-specific options
 * @param env - The runtime environment map (for `EnvProvider`)
 * @param timing - The runtime's probe timing, which bounds each request of
 *   the Vault, AWS, GCP and Azure providers, and supplies the Vault token
 *   function's clock and request-bound flag
 * @param config - Config fallback for the env provider (strings only) and for
 *   the credentials-file provider's key; pass it only when the caller
 *   resolved one
 * @param files - The file system and Web Crypto, for the credentials-file provider
 * @returns The provider adapter
 * @throws {Error} If the provider type is unsupported
 */
export function createProvider(
  type: SecretsProviderType,
  options: ProviderOptions,
  env: Readonly<Record<string, string | undefined>>,
  timing?: ProbeTiming,
  config?: IConfig,
  files?: { readonly fs: IFileSystem | undefined; readonly subtle: SubtleCrypto },
): SecretProvider {
  switch (type) {
    case 'credentials-file':
      if (files === undefined) {
        throw new Error(
          'The credentials-file provider needs the runtime file system and Web Crypto.',
        );
      }
      return new CredentialsFileProvider(options.credentialsFile as CredentialsFileOptions, {
        env,
        ...(config !== undefined ? { config } : {}),
        fs: files.fs,
        subtle: files.subtle,
      });
    case 'custom':
      return validateCustomInstance(options.instance);
    case 'aws-secrets-manager':
      return new AwsSecretsManagerProvider({
        region: options.region,
        accessKeyId: options.accessKeyId,
        secretAccessKey: options.secretAccessKey,
        endpoint: options.endpoint,
        requestTimeoutMs: options.requestTimeoutMs,
        client: options.client as IAwsSecretsClient | undefined,
        ...(timing !== undefined && { timing }),
      });
    case 'gcp':
      return new GcpSecretManagerProvider({
        projectId: options.projectId,
        endpoint: options.endpoint,
        requestTimeoutMs: options.requestTimeoutMs,
        client: options.client as IGcpSecretsClient | undefined,
        ...(timing !== undefined && { timing }),
      });
    case 'azure':
      return new AzureKeyVaultProvider({
        vaultUrl: options.vaultUrl,
        disableChallengeResourceVerification: options.disableChallengeResourceVerification,
        requestTimeoutMs: options.requestTimeoutMs,
        client: options.client as IAzureSecretsClient | undefined,
        ...(timing !== undefined && { timing }),
      });
    case 'vault':
      return new HashiCorpVaultProvider({
        address: options.address,
        token: options.token,
        mount: options.mount,
        http: options.http,
        requestTimeoutMs: options.requestTimeoutMs,
        ...(timing !== undefined && {
          timing,
          clock: timing.hrtime,
          ...(timing.requestBound !== undefined && { requestBound: timing.requestBound }),
        }),
      });
    case 'env':
      // The caller decides whether to pass `config`; `options.configFallback`
      // is read once by `SecretsPlugin`, never again here.
      return new EnvProvider(env, {
        prefix: options.prefix,
        ...(config !== undefined ? { config } : {}),
      });
    default:
      throw new Error('Unsupported secrets provider.');
  }
}

/**
 * Creates the SecretsPlugin.
 *
 * Registers an {@linkcode ISecretManager} under `CAPABILITIES.SECRETS`. The
 * default provider is `'env'` (zero dependency, every runtime), reading the
 * environment first and falling back to string config values when CONFIG is
 * registered. Set `options.configFallback: false` for environment-only reads.
 * With `instance`, the caller's own manager is registered as-is: a manager
 * {@linkcode loadSecrets} returned keeps its provider's health check here and
 * is disconnected on close, and any other manager only has to expose `get`,
 * `has` and `rotate`.
 *
 * @example
 * ```typescript
 * import { SecretsPlugin } from '@setu-ts/secrets-plugin';
 *
 * // Environment variables (default)
 * app.register(SecretsPlugin());
 *
 * // HashiCorp Vault
 * app.register(SecretsPlugin({
 *   provider: 'vault',
 *   options: { address: 'https://vault.example.com', token: vaultToken },
 * }));
 *
 * // A manager built outside the application
 * app.register(SecretsPlugin({ instance: manager }));
 * ```
 * @param options - Plugin configuration
 * @returns The plugin instance
 * @throws {TypeError} If `provider` is `'aws-kms'`, if `options.cacheTtl` is
 *   given, if an unknown or foreign key is given beside `provider`/`options`/
 *   `fieldKeys`/`instance` or in `options`, if `provider` or `options` is
 *   given beside `instance`, if `instance` lacks `get`, `has` or `rotate`, if
 *   the env provider's `options.configFallback` is not a boolean, if
 *   `options.staleOnOutage` is not a boolean, or if a `'custom'` instance is
 *   missing a required method
 * @since 0.1.0
 */
export function SecretsPlugin(options?: SecretsPluginOptions): IPlugin {
  const checked = checks.object('options', options);
  const instance: unknown = checked?.instance;
  // Every option is checked here, before any application starts.
  const open =
    checked === undefined || instance === undefined
      ? openProvider(resolveSecretsOptions(checked, TOP_LEVEL_KEYS))
      : openManager(instance, checked);
  const suppliedFieldKeys = checked?.fieldKeys;
  const fieldKeys =
    suppliedFieldKeys === undefined ? undefined : validateFieldKeysOption(suppliedFieldKeys);

  return {
    name: PLUGIN_NAME,
    version: VERSION,
    optionalDependencies: [CAPABILITIES.LOGGER, CAPABILITIES.CONFIG],
    provides:
      fieldKeys === undefined
        ? [CAPABILITIES.SECRETS]
        : [CAPABILITIES.SECRETS, CAPABILITIES.FIELD_KEYRING],
    priority: PLUGIN_PRIORITY.NORMAL,

    async register(ctx: IPluginContext): Promise<void> {
      const { manager, provider, providerType, configFallback } = await open(ctx);
      if (provider !== undefined) {
        // Before the keys are read: a failed start still runs `onClose`.
        ctx.lifecycle.onClose(async () => {
          await provider.disconnect();
        });
      }
      ctx.services.register<ISecretManager>(CAPABILITIES.SECRETS, manager);
      if (fieldKeys !== undefined) {
        ctx.services.register(
          CAPABILITIES.FIELD_KEYRING,
          await loadSecretsFieldKeyring(manager, ctx.runtime.subtle, fieldKeys),
        );
      }

      // Log metadata only — never a secret value (AI_GUIDELINES §13.3).
      ctx.logger?.debug('SecretsPlugin registered', { provider: providerType, configFallback });

      // Reports BOTH signals. `isReady()` is lifecycle (never started / shut
      // down → `down`); the cached probe is reachability. A ready provider
      // whose probe fails is `down` with `data.reachable: false`; without a
      // non-mutating probe it is `up` with `data.reachable: 'unknown'` — a
      // null/absent secret is never used as a health answer, so health cannot
      // alter data semantics.
      const probe = provider === undefined ? undefined : buildReachabilityProbe(provider, ctx);

      // An outage stays visible in /health without withdrawing every
      // serving replica: the cached stale values keep traffic flowing.
      // Applications can explicitly include secrets again.
      ctx.health.register(
        CAPABILITIES.SECRETS,
        async () => {
          if (provider?.isReady() === false) {
            return { status: 'down', data: { provider: providerType, reachable: false } };
          }
          if (probe === undefined) {
            return { status: 'up', data: { provider: providerType, reachable: 'unknown' } };
          }
          const reachable = await probe();
          return {
            status: reachable ? 'up' : 'down',
            data: { provider: providerType, reachable },
          };
        },
        { readiness: false },
      );
    },
  };
}

/**
 * Connects a provider. After a failed start, whatever it opened is closed
 * again and the caller gets the original error.
 *
 * @param provider - The provider to connect
 * @throws {Error} The provider's own start error
 * @since 0.15.0
 */
export async function connectProvider(provider: SecretProvider): Promise<void> {
  try {
    await provider.connect();
  } catch (error) {
    try {
      await provider.disconnect();
    } catch {
      // The start error is the one to report.
    }
    throw error;
  }
}

/** What the plugin registers: a manager, and the provider it closes and checks. */
interface OpenedSecrets {
  readonly manager: ISecretManager;
  /** Absent for a manager `loadSecrets` did not build. */
  readonly provider?: SecretProvider;
  readonly providerType: SecretsProviderType;
  readonly configFallback: boolean;
}

/** Opens the configured provider when the plugin registers. */
function openProvider(
  resolved: ResolvedSecretsOptions,
): (ctx: IPluginContext) => Promise<OpenedSecrets> {
  return async (ctx) => {
    // The env provider reads config for its fallback; the credentials-file
    // provider reads it for the file's key. No other provider reads config,
    // so no other provider resolves the service.
    const config =
      (resolved.providerType === 'credentials-file' || resolved.useConfigFallback) &&
      ctx.services.has(CAPABILITIES.CONFIG)
        ? ctx.services.get<IConfig>(CAPABILITIES.CONFIG)
        : undefined;
    const provider = prepareSecretsProvider(ctx.runtime, config, resolved);
    await connectProvider(provider);
    return {
      manager: new SecretsService(
        provider,
        buildServiceOptions(resolved, ctx.runtime, resolveClock(ctx), staleWarning(ctx)),
      ),
      provider,
      providerType: resolved.providerType,
      configFallback: resolved.providerType === 'env' && config !== undefined,
    };
  };
}

/**
 * Uses the caller's own manager, checked now. One that `loadSecrets` built
 * brings its provider, and warns through this application's logger.
 *
 * @throws {TypeError} When `provider`, `options` or an unknown key is given
 *   beside `instance`, or the manager lacks a required method
 */
function openManager(
  instance: unknown,
  checked: SecretsPluginOptions,
): (ctx: IPluginContext) => Promise<OpenedSecrets> {
  if (checked.provider !== undefined || checked.options !== undefined) {
    throw new TypeError(
      "secrets-plugin: 'instance' replaces 'provider' and 'options'; give an instance or a provider, never both.",
    );
  }
  refuseUnknownKeys(checked, INSTANCE_KEYS, "beside 'instance'");
  const manager = validateInjectedManager(instance);
  return (ctx) => {
    const loaded = loadedManagerOf(manager);
    if (loaded !== undefined) loaded.onStale = staleWarning(ctx);
    return Promise.resolve({
      manager,
      ...(loaded === undefined ? {} : { provider: loaded.provider }),
      providerType: loaded?.providerType ?? 'custom',
      configFallback: false,
    });
  };
}

/** Warns that an outage is served from the last value, naming the secret. */
function staleWarning(ctx: IPluginContext): (name: string) => void {
  return (name) => {
    // In the text: a logger may redact a field that is about a secret.
    ctx.logger?.warn(
      `SecretsPlugin: the provider is unreachable; using the last value of '${printableSecretName(name)}'.`,
    );
  };
}

/**
 * Builds the {@linkcode SecretsService} options that `SecretsPlugin` and
 * `loadSecrets` share.
 *
 * @param resolved - The checked options
 * @param runtime - The runtime services
 * @param clock - The monotonic clock, when there is one
 * @param onStale - Called when an outage is served from the last value
 * @returns The service options
 * @since 0.15.0
 */
export function buildServiceOptions(
  resolved: ResolvedSecretsOptions,
  runtime: IRuntimeServices,
  clock: (() => number) | undefined,
  onStale: (name: string) => void,
): SecretsServiceOptions {
  const { cacheTtlSeconds, staleOnOutage } = resolved;
  return {
    ...(cacheTtlSeconds === undefined ? {} : { cacheTtlSeconds }),
    ...(staleOnOutage === undefined ? {} : { staleOnOutage }),
    ...(clock === undefined ? {} : { clock }),
    // A request-bound runtime must not await a read another request started.
    ...(resolveProbeTiming(runtime).requestBound === true ? { shareReads: false } : {}),
    onStale,
  };
}

/** The keys `SecretsPlugin` takes beside each provider's own `options`. */
const TOP_LEVEL_KEYS: readonly string[] = ['provider', 'options', 'fieldKeys', 'instance'];

/** The keys `SecretsPlugin({ instance })` takes: no provider arm rides along. */
const INSTANCE_KEYS: readonly string[] = ['instance', 'fieldKeys'];

/** Methods an injected manager must expose as functions. */
const MANAGER_REQUIRED_METHODS = ['get', 'has', 'rotate'] as const;

/**
 * Refuses a missing or incomplete injected manager, naming what is missing.
 *
 * @param instance - The candidate `instance` option
 * @returns The instance, as an {@linkcode ISecretManager}
 * @throws {TypeError} When the instance is absent, not an object, or lacks
 *   one of the three required methods
 */
function validateInjectedManager(instance: unknown): ISecretManager {
  if (instance === null || (typeof instance !== 'object' && typeof instance !== 'function')) {
    throw new TypeError(
      "secrets-plugin: 'instance' requires an ISecretManager with get, has and rotate methods.",
    );
  }
  const candidate = instance as Record<string, unknown>;
  const missing = MANAGER_REQUIRED_METHODS.filter(
    (method) => typeof candidate[method] !== 'function',
  );
  if (missing.length > 0) {
    throw new TypeError(
      `secrets-plugin: 'instance' is missing required method(s): ${missing
        .map((method) => `'${method}'`)
        .join(', ')}.`,
    );
  }
  return instance as ISecretManager;
}

/**
 * Refuses a key other than the allowed ones, unless its value is `undefined`.
 * The message names the key, its place and the allowed keys, never a value.
 */
function refuseUnknownKeys(
  given: object | undefined,
  allowed: readonly string[],
  place: string,
): void {
  for (const key of Object.keys(given ?? {})) {
    if (allowed.includes(key)) continue;
    if ((given as Readonly<Record<string, unknown>>)[key] === undefined) continue;
    if (key === 'cacheTtl') {
      throw new TypeError("secrets-plugin: option 'cacheTtl' is now 'cacheTtlSeconds'.");
    }
    throw new TypeError(
      `secrets-plugin: unknown option '${printableOptionKey(key)}' ${place}; ` +
        `allowed options: ${allowed.map((name) => `'${name}'`).join(', ')}.`,
    );
  }
}

/** C0/C1 controls, DEL, and U+2028/U+2029 — the characters a key must not print raw. */
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

/** The most characters of a caller-supplied key a message quotes. */
const MAX_PRINTED_KEY_LENGTH = 100;

/** Escapes control characters in a key and bounds it to 100 characters. */
function printableOptionKey(key: string): string {
  return key
    .slice(0, MAX_PRINTED_KEY_LENGTH)
    .replace(
      CONTROL_CHARACTERS,
      (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`,
    );
}

function readProviderOptions(type: SecretsProviderType, options: ProviderOptions): ProviderOptions {
  switch (type) {
    case 'env':
      return { prefix: readPrefix(options.prefix) };
    case 'custom':
      return { instance: validateCustomInstance(options.instance) };
    case 'aws-secrets-manager':
      return readAwsOptions({
        region: options.region,
        accessKeyId: options.accessKeyId,
        secretAccessKey: options.secretAccessKey,
        endpoint: options.endpoint,
        requestTimeoutMs: options.requestTimeoutMs,
        client: options.client as IAwsSecretsClient | undefined,
      });
    case 'gcp':
      return readGcpOptions({
        projectId: options.projectId,
        endpoint: options.endpoint,
        requestTimeoutMs: options.requestTimeoutMs,
        client: options.client as IGcpSecretsClient | undefined,
      });
    case 'azure':
      return readAzureOptions({
        vaultUrl: options.vaultUrl,
        disableChallengeResourceVerification: options.disableChallengeResourceVerification,
        requestTimeoutMs: options.requestTimeoutMs,
        client: options.client as IAzureSecretsClient | undefined,
      });
    case 'vault':
      return readVaultOptions(options);
    case 'credentials-file':
      return { credentialsFile: validateCredentialsFileOptions(options.credentialsFile) };
  }
}

/** Resolves a monotonic clock from the runtime service when available. */
function resolveClock(ctx: IPluginContext): (() => number) | undefined {
  if (ctx.services.has(CAPABILITIES.RUNTIME)) {
    const runtime = ctx.services.get<IRuntimeServices>(CAPABILITIES.RUNTIME);
    return runtime.hrtime.bind(runtime);
  }
  return undefined;
}

/**
 * Builds the cached, bounded reachability probe for a provider (M90b).
 *
 * One `createCachedProbe` closure per plugin instance, constructed at
 * registration time: concurrent health callers share one in-flight probe,
 * the outcome is cached for a TTL on the runtime's monotonic clock, and
 * each probe is bounded by the runtime's own timers — both injected from
 * `ctx.runtime`, non-optional by contract (the kernel registers the runtime
 * provider first), so the probe has no ambient-clock path. `undefined` when
 * the provider offers no probe — the indicator then reports
 * `reachable: 'unknown'`.
 *
 * @param provider - The connected provider
 * @param ctx - Plugin context (runtime resolution)
 * @returns The cached probe, or `undefined` when the provider cannot probe
 */
function buildReachabilityProbe(
  provider: SecretProvider,
  ctx: IPluginContext,
): (() => Promise<boolean>) | undefined {
  const isHealthy = provider.isHealthy;
  if (typeof isHealthy !== 'function') {
    return undefined;
  }
  const timing = resolveProbeTiming(ctx.runtime);
  return createCachedProbe({
    // Bound call: a provider's `isHealthy` may read instance state.
    probe: () => isHealthy.call(provider),
    ttlMs: PROBE_TTL_MS,
    timeoutMs: PROBE_TIMEOUT_MS,
    ...timing,
  });
}

/** Reachability outcome cache lifetime, in milliseconds. */
const PROBE_TTL_MS = 5000;

/** Per-probe timeout, in milliseconds. A slower probe counts as unreachable. */
const PROBE_TIMEOUT_MS = 2000;
