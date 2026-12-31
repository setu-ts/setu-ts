/**
 * Links a manager `loadSecrets` built to the provider behind it, so
 * `SecretsPlugin({ instance })` can keep that provider's health check and
 * disconnect it when the application closes. A `WeakMap`, so an application
 * that drops a manager lets the link go with it.
 *
 * Internal: nothing here is exported from the package barrel.
 *
 * @module
 * @internal
 */
import type { SecretProvider, SecretsProviderType } from '../interfaces/index.ts';

/** What the plugin needs to know about a manager `loadSecrets` built. */
export interface LoadedSecretsProvider {
  /** The connected provider behind the manager. */
  readonly provider: SecretProvider;
  /** The provider backend id, for the health indicator's label. */
  readonly providerType: SecretsProviderType;
  /** Set by the application the manager is registered in, to log an outage. */
  onStale?: (name: string) => void;
}

const providersOf = new WeakMap<object, LoadedSecretsProvider>();

/**
 * Records the provider behind a manager that {@linkcode loadSecrets} built.
 *
 * @param manager - The manager the plugin may later receive as `instance`
 * @param loaded - The provider built for it, and its backend id
 * @since 0.15.0
 */
export function linkLoadedManager(manager: object, loaded: LoadedSecretsProvider): void {
  providersOf.set(manager, loaded);
}

/**
 * Returns the provider behind a manager, when `loadSecrets` built it. A
 * manager built any other way has no entry, and the plugin then registers it
 * without a health probe and without closing anything behind it.
 *
 * @param manager - The candidate `instance` manager
 * @returns The linked provider and backend id, or `undefined`
 * @since 0.15.0
 */
export function loadedManagerOf(manager: object): LoadedSecretsProvider | undefined {
  return providersOf.get(manager);
}
