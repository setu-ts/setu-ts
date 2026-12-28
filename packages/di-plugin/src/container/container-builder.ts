/**
 * Container builder — fluent API for configuring and creating a
 * {@linkcode DiContainer} before it is registered with the service
 * registry.
 *
 * @module
 */
import { optionChecks } from '@setu-ts/common';
import type { ContainerToken, Provider, ProviderOptions, ServiceScope } from '@setu-ts/common';

import type { ExternalResolver } from './container.ts';
import { DiContainer } from './container.ts';
import { checkRegistration, readExternalResolver, readRequiredScope } from './registration.ts';

const checks = optionChecks('di-plugin');

/**
 * A pending provider registration collected by the builder.
 *
 * @internal
 */
interface PendingEntry {
  readonly token: ContainerToken;
  readonly provider: Provider<unknown>;
  readonly options: ProviderOptions | undefined;
}

/**
 * Fluent builder for {@linkcode DiContainer} instances.
 *
 * Collects configuration and provider registrations, then produces a
 * ready-to-use container via {@linkcode build}.
 *
 * @example
 * ```typescript
 * const container = new ContainerBuilder()
 *   .setDefaultScope('singleton')
 *   .register('db', { useFactory: () => createDb() })
 *   .register('users', { useClass: UserService, inject: ['db'] })
 *   .build();
 * ```
 *
 * @since 0.1.0
 */
export class ContainerBuilder {
  #defaultScope: ServiceScope = 'singleton';
  #autoRegister = false;
  #externalResolver: ExternalResolver | undefined;
  readonly #entries: PendingEntry[] = [];

  /**
   * Sets the default lifecycle scope for providers registered without an
   * explicit scope.
   *
   * @param scope - The default scope
   * @returns This builder for chaining
   * @throws {TypeError} When the scope is not one of the three
   */
  setDefaultScope(scope: ServiceScope): this {
    this.#defaultScope = readRequiredScope('defaultScope', scope);
    return this;
  }

  /**
   * Enables or disables auto-registration fallback to the external resolver.
   *
   * @param enabled - `true` to enable fallback (defaults to `false`)
   * @returns This builder for chaining
   * @throws {TypeError} When the value is not a boolean
   */
  setAutoRegister(enabled: boolean): this {
    this.#autoRegister = checks.required.boolean('autoRegister', enabled);
    return this;
  }

  /**
   * Sets the external resolver used when auto-registration is enabled.
   *
   * @param resolver - The external resolver (e.g. the service registry)
   * @returns This builder for chaining
   * @throws {TypeError} When it is not an object with `has` and `resolve`
   */
  setExternalResolver(resolver: ExternalResolver): this {
    this.#externalResolver = readExternalResolver(resolver);
    return this;
  }

  /**
   * Queues a provider registration to be applied at {@linkcode build} time.
   *
   * @typeParam T - The service type
   *
   * @param token - The capability token
   *
   * @param provider - Class, factory, or value provider
   *
   * @param options - Lifecycle scope
   *
   * @returns This builder for chaining
   * @throws {TypeError} When the token, the provider or an option has the wrong type
   *
   * @since 0.11.0
   */
  register<T>(token: ContainerToken<T>, provider: Provider<T>, options?: ProviderOptions<T>): this {
    checkRegistration(token, provider, options);
    this.#entries.push({
      token,
      provider: provider as Provider<unknown>,
      options: options as ProviderOptions | undefined,
    });
    return this;
  }

  /**
   * Creates the container with all queued registrations applied.
   *
   * @returns An open container whose owner can call close()
   * @throws {Error} If queued tokens are duplicated
   *
   * @since 0.11.0
   */
  build(): DiContainer {
    const base = {
      defaultScope: this.#defaultScope,
      autoRegister: this.#autoRegister,
    };
    const container =
      this.#externalResolver !== undefined
        ? new DiContainer({ ...base, externalResolver: this.#externalResolver })
        : new DiContainer(base);
    for (const entry of this.#entries) {
      container.register(entry.token, entry.provider, entry.options);
    }
    return container;
  }
}

/**
 * Convenience factory for creating a standalone DI container.
 *
 * @example
 * ```typescript
 * const container = createContainer({ defaultScope: 'singleton' });
 * container.register('svc', { useValue: new MyService() });
 * ```
 *
 * @param config - Optional configuration
 *
 * @returns A new {@linkcode DiContainer}
 * @throws {TypeError} When a member of `config` has the wrong type
 *
 * @since 0.1.0
 */
export function createContainer(config?: {
  readonly defaultScope?: ServiceScope;
  readonly autoRegister?: boolean;
  readonly externalResolver?: ExternalResolver;
}): DiContainer {
  checks.object('config', config);
  const builder = new ContainerBuilder();
  if (config?.defaultScope !== undefined) builder.setDefaultScope(config.defaultScope);
  if (config?.autoRegister !== undefined) builder.setAutoRegister(config.autoRegister);
  if (config?.externalResolver !== undefined) {
    builder.setExternalResolver(config.externalResolver);
  }
  return builder.build();
}
