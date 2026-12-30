/**
 * StoragePlugin — registers an {@linkcode IStorage} under
 * `CAPABILITIES.STORAGE`, backed by a pluggable provider.
 *
 * @module
 */
import type {
  HealthCheckResult,
  IPlugin,
  IPluginContext,
  IRuntimeServices,
  IStorage,
  IStorageDiagnosticsSource,
} from '@setu-ts/common';
import {
  CAPABILITIES,
  createCachedProbe,
  PLUGIN_PRIORITY,
  optionChecks,
  resolveProbeTiming,
} from '@setu-ts/common';
import type { StoragePluginOptions, StorageProviderType } from '../interfaces/index.ts';
import type { StorageProvider } from '../interfaces/index.ts';
import {
  attachStorageCollector,
  detachStorageCollector,
  StorageService,
} from '../services/storage-service.ts';
import {
  compileStorageDiagnosticsAlias,
  createStorageDiagnosticsSource,
  StorageObservationCollector,
} from '../diagnostics/storage-observations.ts';
import { MemoryProvider } from '../providers/memory-provider.ts';
import { LocalStorageProvider, readLocalRoot } from '../providers/local-provider.ts';
import { S3Provider, readS3ProviderOptions } from '../providers/s3-provider.ts';
import { GcsProvider, readGcsProviderOptions } from '../providers/gcs-provider.ts';
import { AzureBlobProvider, readAzureBlobProviderOptions } from '../providers/azure-provider.ts';
import { VERSION } from '../version.ts';

/** Plugin name — matches the package name without the scope. */
const PLUGIN_NAME = 'storage-plugin';

/** Default provider backend. */
const DEFAULT_PROVIDER: StorageProviderType = 'memory';

/** How long one reachability answer is reused, in milliseconds. */
const PROBE_TTL_MS = 5000;

/** Bound on one reachability probe, in milliseconds. */
const PROBE_TIMEOUT_MS = 2000;

const checks = optionChecks(PLUGIN_NAME);
const providers = ['memory', 'local', 's3', 'b2', 'gcs', 'azure'] as const;

/** Checks the chosen provider's options once, before any application exists. */
function readProviderOptions(options: StoragePluginOptions | undefined): StoragePluginOptions {
  const config: StoragePluginOptions = checks.object('options', options) ?? {};
  checks.oneOf('provider', config.provider, providers);
  switch (config.provider) {
    case 'local':
      return { provider: 'local', options: { rootDir: readLocalRoot(config.options) } };
    case 's3':
      return { provider: 's3', options: readS3ProviderOptions(config.options) };
    case 'b2': {
      const b2 = readS3ProviderOptions(config.options);
      // Backblaze regions are named like `us-west-004`; there is no default
      // that is a real Backblaze host, so one of the two (or an injected client) must be given.
      if (b2.region === undefined && b2.endpoint === undefined && b2.client === undefined) {
        throw new Error(
          "storage-plugin: the 'b2' provider needs options.region (a Backblaze region such as " +
            "'us-west-004') or options.endpoint",
        );
      }
      // A Backblaze endpoint names its region (`s3.<region>.backblazeb2.com`),
      // which SigV4 signs with; any other endpoint signs with `us-east-1`, as
      // an S3-compatible server expects.
      const region = b2.region ?? b2RegionFromEndpoint(b2.endpoint) ?? 'us-east-1';
      const endpoint = b2.endpoint ?? `https://s3.${region}.backblazeb2.com`;
      return { provider: 'b2', options: { ...b2, region, endpoint } };
    }
    case 'gcs':
      return { provider: 'gcs', options: readGcsProviderOptions(config.options) };
    case 'azure':
      return { provider: 'azure', options: readAzureBlobProviderOptions(config.options) };
    default:
      return { provider: 'memory' };
  }
}

/**
 * Builds the provider adapter for the configured backend.
 *
 * The options are checked here too, for a caller that skips the plugin.
 *
 * @param config - The plugin configuration, narrowed per arm
 * @param runtime - The runtime environment services (for `LocalStorageProvider`)
 * @returns The provider adapter
 * @throws {TypeError | RangeError} If the provider or one of its options is not usable
 */
export function createProvider(
  config: StoragePluginOptions,
  runtime: IRuntimeServices,
): StorageProvider {
  return createCheckedProvider(readProviderOptions(config), runtime);
}

/** Builds the provider for options {@linkcode readProviderOptions} has checked. */
function createCheckedProvider(
  config: StoragePluginOptions,
  runtime: IRuntimeServices,
): StorageProvider {
  // Wall-clock source for providers that compute signed-URL expiry. `runtime.now()`
  // is the only sanctioned clock outside `packages/runtime` (no direct platform clock).
  const now = (): number => runtime.now();
  // The runtime's timers, for the cloud providers' `requestTimeoutMs` bound.
  // Resolved only by the arms that use it.
  const timing = (): ReturnType<typeof resolveProbeTiming> => resolveProbeTiming(runtime);

  switch (config.provider) {
    case 'local':
      // `platform` is threaded in so a write-probe failure can name the Deno
      // flag that fixes it (X8-9) without this provider reaching a runtime API.
      return new LocalStorageProvider(runtime.fs, config.options, () => runtime.platform());

    case 's3':
    case 'b2':
      return new S3Provider(config.options, { name: config.provider, timing: timing() });

    case 'gcs':
      return new GcsProvider(config.options, now, timing(), runtime.env);

    case 'azure':
      return new AzureBlobProvider(config.options, now, timing());

    default:
      return new MemoryProvider(now);
  }
}

/**
 * Reads the region from a Backblaze S3 endpoint (`https://s3.<region>.backblazeb2.com`):
 * the host must be exactly that shape, compared lower-cased. Internal — not
 * exported from the package barrel.
 *
 * @param endpoint - The configured endpoint, if any
 * @returns The region, or `undefined` for any other endpoint
 */
export function b2RegionFromEndpoint(endpoint: string | undefined): string | undefined {
  if (endpoint === undefined) return undefined;
  let host: string;
  try {
    host = new URL(endpoint).hostname.toLowerCase();
  } catch {
    return undefined;
  }
  return /^s3\.([a-z0-9-]+)\.backblazeb2\.com$/.exec(host)?.[1];
}

/**
 * Creates the StoragePlugin.
 *
 * Registers an {@linkcode IStorage} under `CAPABILITIES.STORAGE`. The
 * default provider is `'memory'` (zero dependency, every runtime).
 *
 * @example
 * ```typescript
 * import { StoragePlugin } from '@setu-ts/storage-plugin';
 *
 * // In-memory (default)
 * app.register(StoragePlugin());
 *
 * // AWS S3
 * app.register(StoragePlugin({
 *   provider: 's3',
 *   options: { bucket: 'my-bucket', region: 'us-east-1' },
 * }));
 * ```
 * @param options - Plugin configuration
 * @returns The plugin instance
 */
export function StoragePlugin(options?: StoragePluginOptions): IPlugin {
  const config = readProviderOptions(options);
  const providerType = config.provider ?? DEFAULT_PROVIDER;
  // M98m: validated here, before any application exists.
  const diagnosticsAlias =
    options?.diagnostics === undefined ? null : compileStorageDiagnosticsAlias(options.diagnostics);

  return {
    name: PLUGIN_NAME,
    version: VERSION,
    optionalDependencies: ['logger', 'health'],
    provides: [CAPABILITIES.STORAGE],
    priority: PLUGIN_PRIORITY.NORMAL,

    async register(ctx: IPluginContext): Promise<void> {
      const provider = createCheckedProvider(config, ctx.runtime);
      await provider.connect();

      const service = new StorageService(provider);
      ctx.services.register<IStorage>(CAPABILITIES.STORAGE, service);

      // M98m: EVERY instance contributes one storage-diagnostics source as a
      // multi provider (never claimed in `provides`, so multiple storage
      // instances never collide). It describes THIS service only — a later
      // replacement of the storage token is outside its coverage. Opted out,
      // the source is inert and nothing is attached to the service.
      const collector =
        diagnosticsAlias === null
          ? null
          : new StorageObservationCollector(diagnosticsAlias, ctx.runtime.hrtime.bind(ctx.runtime));
      if (collector !== null) {
        attachStorageCollector(service, collector);
      }
      ctx.services.register<IStorageDiagnosticsSource>(
        CAPABILITIES.STORAGE_DIAGNOSTICS,
        createStorageDiagnosticsSource(collector),
        { multi: true },
      );

      // M70c: reports BOTH signals. `isReady()` is lifecycle (never started /
      // shut down → `down`); `isHealthy()` is reachability (the backend answers
      // right now). A ready-but-unreachable provider is `down` with
      // `data.reachable: false` — the distinction an operator needs to tell
      // "we never started" from "the disk/bucket vanished under us". A provider
      // that cannot probe (gcs/azure client without the optional member) is
      // `up` with `data.reachable: 'unknown'`, honestly reporting "we did not
      // check". The probe is cached and bounded (5 s TTL, 2 s timeout, as in
      // secrets-plugin), so `/ready` is never held for a provider's
      // `requestTimeoutMs` and a burst of probes costs one backend call.
      const isHealthy = provider.isHealthy;
      const probe =
        typeof isHealthy === 'function'
          ? createCachedProbe({
              probe: () => isHealthy.call(provider),
              ttlMs: PROBE_TTL_MS,
              timeoutMs: PROBE_TIMEOUT_MS,
              ...resolveProbeTiming(ctx.runtime),
            })
          : undefined;
      const storageIndicator = async (): Promise<HealthCheckResult> => {
        if (!provider.isReady()) {
          return { status: 'down', data: { provider: providerType, reachable: false } };
        }
        if (probe === undefined) {
          return { status: 'up', data: { provider: providerType, reachable: 'unknown' } };
        }
        const reachable = await probe();
        if (reachable === false) {
          return { status: 'down', data: { provider: providerType, reachable: false } };
        }
        return { status: 'up', data: { provider: providerType, reachable: true } };
      };
      // A shared storage outage stays visible in /health without withdrawing
      // every serving replica: draining replicas cannot bring a disk or a
      // bucket back, so an outage here would otherwise take the whole
      // deployment out of rotation at once. An application that wants storage
      // to gate readiness opts back in through the health plugin's
      // per-indicator override: HealthPlugin({ readiness: { include: ['storage'] } }).
      ctx.health.register(CAPABILITIES.STORAGE, storageIndicator, { readiness: false });

      ctx.lifecycle.onClose(async () => {
        // Detach first so no late call is observed, then clear, BEFORE the
        // provider disconnect: a failed disconnect must not leave a live
        // collector attached to a half-closed service.
        detachStorageCollector(service);
        collector?.close();
        await provider.disconnect();
      });
    },
  };
}
