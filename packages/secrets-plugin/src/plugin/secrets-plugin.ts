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
 * Builds the provider adapter for the configured backend.
 *
 * @param type - The provider backend id
 * @param options - Provider-specific options
 * @param env - The runtime environment map (for `EnvProvider`)
 * @param timing - The runtime's probe timing, which bounds each request of
 *   the Vault, AWS, GCP and Azure providers, and supplies the Vault token
 *   function's clock and request-bound flag
 * @param config - Config fallback for the env provider (strings only); pass it
 *   only when the fallback is enabled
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
 * ```
 * @param options - Plugin configuration
 * @returns The plugin instance
 * @throws {TypeError} If `provider` is `'aws-kms'`, if `options.cacheTtl` is
 *   given, if an unknown or foreign key is given beside `provider`/`options`/
 *   `fieldKeys` or in `options`, if the env provider's
 *   `options.configFallback` is not a boolean, if `options.staleOnOutage` is
 *   not a boolean, or if a `'custom'` instance is missing a required method
 * @since 0.1.0
 */
export function SecretsPlugin(options?: SecretsPluginOptions): IPlugin {
  const checked = checks.object('options', options);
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
  refuseUnknownKeys(checked, TOP_LEVEL_KEYS, providerType);
  const given = checks.object('options', checked?.options);
  refuseUnknownKeys(given, PROVIDER_OPTION_KEYS[providerType], providerType);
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
      const config =
        useConfigFallback && ctx.services.has(CAPABILITIES.CONFIG)
          ? ctx.services.get<IConfig>(CAPABILITIES.CONFIG)
          : undefined;
      const provider = createProvider(
        providerType,
        providerOptions,
        ctx.runtime.env,
        resolveProbeTiming(ctx.runtime),
        config,
        { fs: ctx.runtime.fs, subtle: ctx.runtime.subtle },
      );
      await provider.connect();
      // Before the keys are read: a failed start still runs `onClose`.
      ctx.lifecycle.onClose(async () => {
        await provider.disconnect();
      });

      const service = new SecretsService(
        provider,
        buildServiceOptions(cacheTtlSeconds, staleOnOutage, ctx),
      );
      ctx.services.register<ISecretManager>(CAPABILITIES.SECRETS, service);
      if (fieldKeys !== undefined) {
        ctx.services.register(
          CAPABILITIES.FIELD_KEYRING,
          await loadSecretsFieldKeyring(service, ctx.runtime.subtle, fieldKeys),
        );
      }

      // Log metadata only — never a secret value (AI_GUIDELINES §13.3).
      ctx.logger?.debug('SecretsPlugin registered', {
        provider: providerType,
        configFallback: config !== undefined,
      });

      // M90b: reports BOTH signals. `isReady()` is lifecycle (never
      // started / shut down → `down`); the cached probe is reachability.
      // A ready provider whose probe fails is `down` with
      // `data.reachable: false`; a provider with no non-mutating probe is
      // `up` with `data.reachable: 'unknown'` — a null/absent secret is
      // never used as a health answer, so health cannot alter data
      // semantics.
      const probe = buildReachabilityProbe(provider, ctx);

      // An outage stays visible in /health without withdrawing every
      // serving replica: the cached stale values keep traffic flowing.
      // Applications can explicitly include secrets again.
      ctx.health.register(
        CAPABILITIES.SECRETS,
        async () => {
          if (!provider.isReady()) {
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
 * Builds {@linkcode SecretsService} options without assigning `undefined` to
 * optional fields (required by `exactOptionalPropertyTypes`).
 */
function buildServiceOptions(
  cacheTtlSeconds: number | undefined,
  staleOnOutage: boolean | undefined,
  ctx: IPluginContext,
): SecretsServiceOptions {
  const clock = resolveClock(ctx);
  return {
    ...(cacheTtlSeconds === undefined ? {} : { cacheTtlSeconds }),
    ...(staleOnOutage === undefined ? {} : { staleOnOutage }),
    ...(clock === undefined ? {} : { clock }),
    // A request-bound runtime must not await a read another request started.
    ...(resolveProbeTiming(ctx.runtime).requestBound === true ? { shareReads: false } : {}),
    onStale: (name: string): void => {
      // In the text: a logger may redact a field that is about a secret.
      ctx.logger?.warn(
        `SecretsPlugin: the provider is unreachable; using the last value of '${printableSecretName(name)}'.`,
      );
    },
  };
}

/** The keys `SecretsPlugin` takes beside each provider's own `options`. */
const TOP_LEVEL_KEYS: readonly string[] = ['provider', 'options', 'fieldKeys'];

/**
 * Refuses a key other than the allowed ones, unless its value is `undefined`.
 * The message names the key, the provider and the allowed keys, never a value.
 */
function refuseUnknownKeys(
  given: object | undefined,
  allowed: readonly string[],
  provider: SecretsProviderType,
): void {
  for (const key of Object.keys(given ?? {})) {
    if (allowed.includes(key)) continue;
    if ((given as Readonly<Record<string, unknown>>)[key] === undefined) continue;
    if (key === 'cacheTtl') {
      throw new TypeError("secrets-plugin: option 'cacheTtl' is now 'cacheTtlSeconds'.");
    }
    throw new TypeError(
      `secrets-plugin: unknown option '${printableOptionKey(key)}' for provider '${provider}'; ` +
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
