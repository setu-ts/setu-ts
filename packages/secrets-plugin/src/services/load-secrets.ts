/**
 * `loadSecrets` — loads a ready {@linkcode ISecretManager} outside an
 * application, from the same options {@linkcode SecretsPlugin} takes, so a
 * value can be read before any plugin is built and the manager can then be
 * handed to one.
 *
 * @module
 */
import type { IConfig, IRuntimeServices, ISecretManager } from '@setu-ts/common';
import type { SecretsPluginOptions } from '../interfaces/index.ts';
import {
  buildServiceOptions,
  prepareSecretsProvider,
  resolveSecretsOptions,
} from '../plugin/secrets-plugin.ts';
import { checks } from '../providers/options.ts';
import type { LoadedSecretsProvider } from './loaded-managers.ts';
import { linkLoadedManager } from './loaded-managers.ts';
import { SecretsService } from './secrets-service.ts';

/** The keys `loadSecrets` takes beside each provider's own `options`. */
const LOAD_SECRETS_KEYS: readonly string[] = ['provider', 'options', 'config'];

/**
 * Loads a ready secret manager without an application: the caller's options
 * are checked exactly as {@linkcode SecretsPlugin} checks them — the same
 * internal reader and provider builder its `register()` uses — the provider
 * is created and connected, and the manager is returned ready to serve.
 *
 * Use it to read a value before any plugin exists (an application's options,
 * for example) and then hand the same manager to the application with
 * `SecretsPlugin({ instance })`, which registers it under
 * `CAPABILITIES.SECRETS` unchanged.
 *
 * The manager is linked to its provider, so `SecretsPlugin({ instance })`
 * keeps the provider's reachability check and disconnects the provider when
 * the application closes. ONE manager registered in TWO applications is
 * disconnected when the FIRST application closes, not the last — an
 * application still holding it then reads through a disconnected provider.
 * Call {@linkcode loadSecrets} again for an independent manager instead.
 *
 * If `connect()` fails, the provider is disconnected and the original error
 * is rejected, so a failed start leaves nothing behind.
 *
 * @example
 * ```typescript
 * const secrets = await loadSecrets(runtime, { provider: 'vault', options: {
 *   address: 'https://vault.example.com', token: vaultToken,
 * } });
 * const dbPassword = await secrets.get('database/password');
 * app.register(SecretsPlugin({ instance: secrets }));
 * ```
 * @param runtime - The runtime services (env map, timers, file system, Web Crypto)
 * @param options - The same options `SecretsPlugin` takes, plus `config`: the
 *   configuration snapshot the `'env'` provider falls back to and the
 *   `'credentials-file'` provider reads its key from. `fieldKeys` is refused
 *   like an unknown key — a keyring belongs to an application, and
 *   `SecretsPlugin({ fieldKeys })` builds one when the manager is registered
 *   there.
 * @returns The ready manager
 * @throws {TypeError} When an option is malformed or unknown
 * @throws {Error} When the provider cannot start; its provider is
 *   disconnected first
 * @since 0.15.0
 */
export async function loadSecrets(
  runtime: IRuntimeServices,
  options?: SecretsPluginOptions & {
    config?: IConfig | undefined;
    fieldKeys?: undefined;
    instance?: undefined;
  },
): Promise<ISecretManager> {
  const checked = checks.object('options', options);
  const resolved = resolveSecretsOptions(checked, LOAD_SECRETS_KEYS);
  const config = checks.object('config', checked?.config);
  const providerConfig =
    resolved.providerType === 'credentials-file' || resolved.useConfigFallback ? config : undefined;
  const provider = prepareSecretsProvider(runtime, providerConfig, resolved);
  try {
    await provider.connect();
  } catch (error) {
    // A failed start closes whatever connect opened; the caller sees the
    // original error, untouched.
    await provider.disconnect().catch(() => undefined);
    throw error;
  }
  const loaded: LoadedSecretsProvider = { provider, providerType: resolved.providerType };
  const manager = new SecretsService(
    provider,
    buildServiceOptions(resolved, runtime, runtime.hrtime.bind(runtime), (name) =>
      loaded.onStale?.(name),
    ),
  );
  linkLoadedManager(manager, loaded);
  return manager;
}
