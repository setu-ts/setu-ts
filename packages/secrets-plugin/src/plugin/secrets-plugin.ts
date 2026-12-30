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
  SecretProvider,
  SecretsPluginOptions,
  SecretsProviderOptions,
  SecretsProviderType,
} from '../interfaces/index.ts';
import type { CredentialsFileOptions } from '../interfaces/index.ts';
import { readCacheTtl, SecretsService } from '../services/secrets-service.ts';
import type { SecretsServiceOptions } from '../services/secrets-service.ts';
import { printableSecretName } from '../services/secret-name.ts';
import { loadSecretsFieldKeyring, validateFieldKeysOption } from '../services/field-keyring.ts';
import { EnvProvider } from '../providers/env-provider.ts';
import { AwsKmsProvider } from '../providers/aws-kms.ts';
import { GcpSecretManagerProvider } from '../providers/gcp-secret-manager.ts';
import { AzureKeyVaultProvider } from '../providers/azure-key-vault.ts';
import { HashiCorpVaultProvider } from '../providers/vault.ts';
import {
  CredentialsFileProvider,
  validateCredentialsFileOptions,
} from '../providers/credentials-file.ts';
import {
  checks,
  readAwsOptions,
  readAzureOptions,
  readGcpOptions,
  readPrefix,
  readVaultOptions,
} from '../providers/options.ts';
import { VERSION } from '../version.ts';

/** Plugin name — matches the package name without the scope. */
const PLUGIN_NAME = 'secrets-plugin';

type ProviderOptions = {
  [Key in keyof SecretsProviderOptions]?: SecretsProviderOptions[Key] | undefined;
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
    case 'aws-kms':
      return new AwsKmsProvider({
        region: options.region,
        accessKeyId: options.accessKeyId,
        secretAccessKey: options.secretAccessKey,
        endpoint: options.endpoint,
        requestTimeoutMs: options.requestTimeoutMs,
        client: options.client as import('../interfaces/index.ts').IAwsSecretsClient | undefined,
        ...(timing !== undefined && { timing }),
      });
    case 'gcp':
      return new GcpSecretManagerProvider({
        projectId: options.projectId,
        endpoint: options.endpoint,
        requestTimeoutMs: options.requestTimeoutMs,
        client: options.client as import('../interfaces/index.ts').IGcpSecretsClient | undefined,
        ...(timing !== undefined && { timing }),
      });
    case 'azure':
      return new AzureKeyVaultProvider({
        vaultUrl: options.vaultUrl,
        disableChallengeResourceVerification: options.disableChallengeResourceVerification,
        requestTimeoutMs: options.requestTimeoutMs,
        client: options.client as import('../interfaces/index.ts').IAzureSecretsClient | undefined,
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
 * @throws {TypeError} If the env provider's `options.configFallback` is not a boolean, or `options.staleOnOutage` is not a boolean
 * @since 0.1.0
 */
export function SecretsPlugin(options?: SecretsPluginOptions): IPlugin {
  const checked = checks.object('options', options);
  const providerType =
    checks.oneOf('provider', checked?.provider, [
      'env',
      'aws-kms',
      'gcp',
      'azure',
      'vault',
      'credentials-file',
    ]) ?? DEFAULT_PROVIDER;
  const given = checks.object('options', checked?.options);
  // Read `configFallback` exactly once, with ordinary property access so an
  // inherited value or a getter is honoured. Other providers ignore it.
  const envOptions = providerType === 'env' ? given : undefined;
  const useConfigFallback =
    providerType === 'env' &&
    checks.boolean('options.configFallback', envOptions?.configFallback) !== false;
  const providerOptions = readProviderOptions(providerType, given ?? {});
  const cacheTtl = readCacheTtl('cacheTtl', given?.cacheTtl);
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
        buildServiceOptions(cacheTtl, staleOnOutage, ctx),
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

function readProviderOptions(type: SecretsProviderType, options: ProviderOptions): ProviderOptions {
  switch (type) {
    case 'env':
      return { prefix: readPrefix(options.prefix) };
    case 'aws-kms':
      return readAwsOptions({
        region: options.region,
        accessKeyId: options.accessKeyId,
        secretAccessKey: options.secretAccessKey,
        endpoint: options.endpoint,
        requestTimeoutMs: options.requestTimeoutMs,
        client: options.client as import('../interfaces/index.ts').IAwsSecretsClient | undefined,
      });
    case 'gcp':
      return readGcpOptions({
        projectId: options.projectId,
        endpoint: options.endpoint,
        requestTimeoutMs: options.requestTimeoutMs,
        client: options.client as import('../interfaces/index.ts').IGcpSecretsClient | undefined,
      });
    case 'azure':
      return readAzureOptions({
        vaultUrl: options.vaultUrl,
        disableChallengeResourceVerification: options.disableChallengeResourceVerification,
        requestTimeoutMs: options.requestTimeoutMs,
        client: options.client as import('../interfaces/index.ts').IAzureSecretsClient | undefined,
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
