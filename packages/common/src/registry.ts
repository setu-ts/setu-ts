/**
 * Service registry contract — the primary service resolution mechanism.
 * Plugins publish capabilities into the registry and resolve capabilities
 * provided by other plugins, without ever importing each other.
 *
 * @module
 */
import { causeMessage } from './errors/serialize-error.ts';
import type { CapabilityServices, UnboundCapability } from './capability-services.ts';
import type { ServiceToken, TokenEntry } from './services/request-service.ts';
import type {
  CapabilityToken,
  StandardCapabilityToken,
  RequestServiceToken,
  UnboundToken,
} from './tokens.ts';
export type { UnboundToken } from './tokens.ts';

/**
 * Capability keys whose bound service interface is assignable to `T`.
 * Explicit registry and resolver overloads use this set to permit the bound
 * interface or a wider type while refusing a downcast to an implementation.
 *
 * @typeParam T - The interface requested by the caller
 * @example
 * ```typescript
 * type LoggerCapabilities = KeysServing<ILogger>;
 * const logger = services.get<ILogger>(CAPABILITIES.LOGGER);
 * ```
 * @since 0.13.0
 */
export type KeysServing<T> = {
  [K in keyof CapabilityServices]: CapabilityServices[K] extends T ? K : never;
}[keyof CapabilityServices];

/**
 * Capability keys whose bound service interface `T` satisfies.
 * Explicit registration overloads use this set — the reverse of
 * {@linkcode KeysServing} — so a registration supplies the bound interface or
 * an implementation of it, and an empty, partial or wider object is refused.
 *
 * @typeParam T - The service type supplied by the caller
 * @example
 * ```typescript
 * type LoggerCapabilities = KeysAccepting<ConsoleLogger>;
 * services.register<ConsoleLogger>(CAPABILITIES.LOGGER, new ConsoleLogger());
 * ```
 * @since 0.13.0
 */
export type KeysAccepting<T> = {
  [K in keyof CapabilityServices]: T extends CapabilityServices[K] ? K : never;
}[keyof CapabilityServices];

/**
 * Options accepted when registering a service.
 *
 * @since 0.1.0
 */
export interface RegisterOptions {
  /**
   * Replace an existing registration. Without this flag, registering an
   * already-registered token throws.
   */
  readonly override?: boolean;
  /**
   * Allow multiple providers for the same token; consumers retrieve them
   * with {@linkcode IServiceRegistry.getAll}.
   */
  readonly multi?: boolean;
}

/**
 * A factory invoked lazily on the first lookup of a token registered with
 * {@linkcode IServiceRegistry.registerFactory}.
 *
 * No-argument: the registry holds the factory and calls it with nothing when
 * the token is first resolved. Do not confuse with {@linkcode RegistryFactory},
 * which takes the {@linkcode IServiceRegistry} as its one argument — the two
 * differ in arity and are not interchangeable.
 *
 * @typeParam T - The service type produced
 * @since 0.1.0
 */
export type ServiceFactory<T> = () => T;

/**
 * A factory that constructs a registry entry from the service registry.
 *
 * This is the "factory arm" of a registration option: an entry that is a
 * function is called — once, at the `onInit` phase — with the application's
 * {@linkcode IServiceRegistry}, and its return value is the instance the
 * option would have accepted. It exists so a generated artifact (a command
 * handler, event handler, or health indicator) can reach a capability — the
 * event bus, the logger, the database — that its contract's single message
 * parameter cannot carry.
 *
 * The argument is named `services` at every call site. It is deliberately the
 * registry and nothing narrower: everything a generated artifact could want is
 * reachable through it under a `CAPABILITIES` token, and a narrower context
 * would ship with no in-repo reader.
 *
 * Do not confuse with {@linkcode ServiceFactory}: that is a no-argument lazy
 * factory the registry invokes on first lookup, whereas this takes the
 * registry as its one argument and is invoked by a plugin's `onInit` hook.
 *
 * @typeParam T - The instance type produced
 * @since 0.1.0
 */
export type RegistryFactory<T> = (services: IServiceRegistry) => T;

/**
 * Maps capability tokens to service instances.
 *
 * The registry is the framework's primary service resolution mechanism; the
 * optional DI container is a convenience layer on top of it. The application
 * registry is sealed after `runBootstrap()`; request-scoped services are
 * registered on the request context instead.
 * Standard token lookups and registrations are checked against the interface
 * bound in `CapabilityServices`.
 *
 * @example
 * ```typescript
 * // Provider plugin
 * ctx.services.register(CAPABILITIES.CACHE, new RedisCacheStore(options));
 *
 * // Consumer plugin
 * const cache = ctx.services.get(CAPABILITIES.CACHE);
 * ```
 * @since 0.1.0
 */
export interface IServiceRegistry {
  /**
   * Registers the bound service interface under a mapped standard capability token.
   *
   * @typeParam K - The mapped standard capability key
   * @param token - The capability token to register under
   * @param service - The service instance
   * @param options - Override and multi-provider behavior
   * @returns No value; records the registration
   * @throws {Error} If the token is already registered and neither
   * `override` nor `multi` is set
   * @throws {Error} If called after the application has run `runBootstrap()`
   * @remarks `override: true` is reported through the logger capability.
   */
  register<K extends keyof CapabilityServices>(
    token: StandardCapabilityToken<K>,
    service: CapabilityServices[K],
    options?: RegisterOptions,
  ): void;
  /**
   * Registers an implementation of the bound interface under a mapped standard token.
   *
   * @typeParam T - The service interface carried by the token or supplied by the caller
   * @param token - The capability token
   * @param service - The service instance
   * @param options - Override and multi-provider behavior
   * @returns No value; records the registration
   */
  register<T extends object>(
    token: StandardCapabilityToken<KeysAccepting<T>>,
    service: T,
    options?: RegisterOptions,
  ): void;
  /**
   * Registers a service under an unbound standard capability token.
   *
   * @typeParam T - The service interface carried by the token or supplied by the caller
   * @param token - The capability token
   * @param service - The service instance
   * @param options - Override and multi-provider behavior
   * @returns No value; records the registration
   */
  register<T extends object>(
    token: StandardCapabilityToken<UnboundCapability>,
    service: T,
    options?: RegisterOptions,
  ): void;
  /**
   * Registers a service under a typed singleton service token.
   *
   * @typeParam Tok - The token; the service type is read from it, so an explicit type argument cannot widen it
   * @param token - The capability token
   * @param service - The service instance
   * @param options - Override and multi-provider behavior
   * @returns No value; records the registration
   */
  register<Tok extends ServiceToken<object>>(
    token: Tok,
    service: TokenEntry<Tok>,
    options?: RegisterOptions,
  ): void;
  /**
   * Registers a service under a request-bound service token.
   *
   * @typeParam Tok - The token; the service type is read from it, so an explicit type argument cannot widen it
   * @param token - The request-bound token
   * @param service - The request-bound wrapper
   * @param options - Override and multi-provider behavior
   * @returns No value; records the registration
   */
  register<Tok extends RequestServiceToken<object>>(
    token: Tok,
    service: TokenEntry<Tok>,
    options?: RegisterOptions,
  ): void;
  /**
   * Registers a service under an unbranded custom or derived string token.
   *
   * @typeParam T - The service interface carried by the token or supplied by the caller
   * @param token - The capability token
   * @param service - The service instance
   * @param options - Override and multi-provider behavior
   * @returns No value; records the registration
   */
  register<T extends object>(token: UnboundToken, service: T, options?: RegisterOptions): void;

  /**
   * Registers a mapped standard token's lazy factory: the service is instantiated on first
   * {@linkcode get} and cached for subsequent lookups.
   *
   * @typeParam K - The mapped standard capability key
   * @param token - The capability token to register under
   * @param factory - Factory invoked on first lookup; again on the next one when its promise rejects
   * @param options - Override and multi-provider behavior
   * @returns No value; records the registration
   * @throws {Error} If the token is already registered and neither
   * `override` nor `multi` is set
   * @throws {Error} If called after the application has run `runBootstrap()`
   * @remarks `override: true` is reported through the logger capability.
   */
  registerFactory<K extends keyof CapabilityServices>(
    token: StandardCapabilityToken<K>,
    factory: ServiceFactory<CapabilityServices[K]>,
    options?: RegisterOptions,
  ): void;
  /**
   * Registers a lazy factory for an implementation of the bound interface under a mapped standard token.
   *
   * @typeParam T - The service interface carried by the token or supplied by the caller
   * @param token - The capability token
   * @param factory - Factory producing the service
   * @param options - Override and multi-provider behavior
   * @returns No value; records the registration
   */
  registerFactory<T extends object>(
    token: StandardCapabilityToken<KeysAccepting<T>>,
    factory: ServiceFactory<T>,
    options?: RegisterOptions,
  ): void;
  /**
   * Registers a lazy factory under an unbound standard capability token.
   *
   * @typeParam T - The service interface carried by the token or supplied by the caller
   * @param token - The capability token
   * @param factory - Factory producing the service
   * @param options - Override and multi-provider behavior
   * @returns No value; records the registration
   */
  registerFactory<T extends object>(
    token: StandardCapabilityToken<UnboundCapability>,
    factory: ServiceFactory<T>,
    options?: RegisterOptions,
  ): void;
  /**
   * Registers a lazy factory under a typed singleton service token.
   *
   * @typeParam Tok - The token; the service type is read from it, so an explicit type argument cannot widen it
   * @param token - The capability token
   * @param factory - Factory producing the service
   * @param options - Override and multi-provider behavior
   * @returns No value; records the registration
   */
  registerFactory<Tok extends ServiceToken<object>>(
    token: Tok,
    factory: ServiceFactory<TokenEntry<Tok>>,
    options?: RegisterOptions,
  ): void;
  /**
   * Registers a lazy factory under a request-bound service token.
   *
   * @typeParam Tok - The token; the service type is read from it, so an explicit type argument cannot widen it
   * @param token - The request-bound token
   * @param factory - Factory producing the request-bound wrapper
   * @param options - Override and multi-provider behavior
   * @returns No value; records the registration
   */
  registerFactory<Tok extends RequestServiceToken<object>>(
    token: Tok,
    factory: ServiceFactory<TokenEntry<Tok>>,
    options?: RegisterOptions,
  ): void;
  /**
   * Registers a lazy factory under an unbranded custom or derived string token.
   *
   * @typeParam T - The service interface carried by the token or supplied by the caller
   * @param token - The capability token
   * @param factory - Factory producing the service
   * @param options - Override and multi-provider behavior
   * @returns No value; records the registration
   */
  registerFactory<T extends object>(
    token: UnboundToken,
    factory: ServiceFactory<T>,
    options?: RegisterOptions,
  ): void;

  /**
   * Resolves the bound service interface for a mapped standard capability token.
   *
   * On a multi-provider token this returns the FIRST registered provider; use
   * {@linkcode IServiceRegistry.getAll} to reach all of them.
   *
   * @typeParam K - The mapped standard capability key
   * @param token - The capability token to resolve
   * @returns The registered service
   * @throws {Error} If no service is registered for the token
   */
  get<K extends keyof CapabilityServices>(token: StandardCapabilityToken<K>): CapabilityServices[K];
  /**
   * Resolves the service for a compatible mapped standard token.
   *
   * @typeParam T - The service interface carried by the token or supplied by the caller
   * @param token - The capability token
   * @returns The registered service
   */
  get<T extends object>(token: StandardCapabilityToken<KeysServing<T>>): T;
  /**
   * Resolves the service for an unbound standard capability token.
   *
   * @typeParam T - The service interface carried by the token or supplied by the caller
   * @param token - The capability token
   * @returns The registered service
   */
  get<T extends object>(token: StandardCapabilityToken<UnboundCapability>): T;
  /**
   * Resolves the service for a typed singleton service token.
   *
   * @typeParam T - The service interface carried by the token or supplied by the caller
   * @param token - The capability token
   * @returns The registered service
   */
  get<T extends object>(token: ServiceToken<T>): T;
  /**
   * Resolves the service for an unbranded custom or derived string token.
   *
   * @typeParam T - The service interface carried by the token or supplied by the caller
   * @param token - The capability token
   * @returns The registered service
   */
  get<T extends object>(token: UnboundToken): T;

  /**
   * Resolves every bound provider for a mapped standard capability token.
   *
   * @typeParam K - The mapped standard capability key
   * @param token - The capability token to resolve
   * @returns All registered providers, in registration order; empty when none
   */
  getAll<K extends keyof CapabilityServices>(
    token: StandardCapabilityToken<K>,
  ): readonly CapabilityServices[K][];
  /**
   * Resolves all registered providers for a compatible mapped standard token.
   *
   * @typeParam T - The service interface carried by the token or supplied by the caller
   * @param token - The capability token
   * @returns All registered providers in registration order, or an empty array
   */
  getAll<T extends object>(token: StandardCapabilityToken<KeysServing<T>>): readonly T[];
  /**
   * Resolves all registered providers for an unbound standard capability token.
   *
   * @typeParam T - The service interface carried by the token or supplied by the caller
   * @param token - The capability token
   * @returns All registered providers in registration order, or an empty array
   */
  getAll<T extends object>(token: StandardCapabilityToken<UnboundCapability>): readonly T[];
  /**
   * Resolves all registered providers for a typed singleton service token.
   *
   * @typeParam T - The service interface carried by the token or supplied by the caller
   * @param token - The capability token
   * @returns All registered providers in registration order, or an empty array
   */
  getAll<T extends object>(token: ServiceToken<T>): readonly T[];
  /**
   * Resolves all registered providers for an unbranded custom or derived string token.
   *
   * @typeParam T - The service interface carried by the token or supplied by the caller
   * @param token - The capability token
   * @returns All registered providers in registration order, or an empty array
   */
  getAll<T extends object>(token: UnboundToken): readonly T[];

  /**
   * Reports whether a capability is available.
   *
   * @param token - The capability token to look up
   * @returns `true` if at least one provider is registered
   */
  has(token: CapabilityToken): boolean;

  /**
   * Reports whether a known instance is the CURRENT provider a resolving
   * {@linkcode get} would select for a token — WITHOUT resolving it.
   *
   * This is a non-resolving identity check: it compares the supplied instance
   * against the registration `get` would choose (own single registration, then
   * own first multi-provider, then the parent) and returns a boolean. It never
   * invokes a lazy factory, never returns the current service, and never
   * enumerates the registry. A token whose selected registration is a factory
   * that has not yet run answers `false`, not the parent's instance: "present
   * but never constructed" must not be mistaken for a foreign provider.
   *
   * The method is OPTIONAL so that third-party registry-shaped test doubles and
   * request-scoped contexts that predate it keep compiling. A consumer that
   * needs a current-provider check must treat an absent `isCurrent` as "cannot
   * verify" rather than falling back to `get`, which would instantiate a lazy
   * replacement.
   *
   * @typeParam T - The service's interface type
   * @param token - The capability token to check
   * @param instance - The instance to compare against the current registration
   * @returns `true` only when `instance` IS the registration `get` would select
   * @since 0.8.0
   */
  isCurrent?<T extends object>(token: CapabilityToken, instance: T): boolean;

  /**
   * Removes a registration. On a multi-provider token this removes EVERY
   * provider registered under it, not just the first.
   *
   * @param token - The capability token to remove
   * @returns `true` if a registration was removed
   * @throws {Error} If called after the application has run `runBootstrap()`
   * @remarks A successful unregister is reported through the logger
   * capability. Prefer `register(token, service, { override: true })` for a
   * replacement during bootstrap.
   */
  unregister(token: CapabilityToken): boolean;
}

/**
 * Resolves one entry of a registration option that accepts either an instance
 * or a {@linkcode RegistryFactory}.
 *
 * A non-function entry is returned unchanged — the instance arm is
 * byte-identical to the pre-factory behaviour. A function entry is called
 * once with `services`, and its return value is the result. A throw from the
 * factory is wrapped in an `Error` whose message names `label` and whose
 * `cause` is the original, so a factory that resolves a capability the
 * application forgot to register fails `start()` naming the option and the
 * entry rather than escaping with a bare registry message.
 *
 * The discrimination is `typeof entry === 'function'`: no instance of any
 * registration contract is callable, and a class — the one shape that is a
 * function and not a factory — is not assignable to `RegistryFactory<T>`, so
 * passing one is a compile error rather than a runtime `TypeError`.
 *
 * @typeParam T - The instance type the option accepts
 * @param entry - An instance or a factory producing one
 * @param services - The registry handed to a factory
 * @param label - A human-readable name of the option and entry, for error attribution
 * @returns The resolved instance
 * @throws {Error} If a factory entry throws; the message names `label` and the
 * `cause` is the original error
 * @since 0.1.0
 */
export function resolveRegistryEntry<T>(
  entry: T | RegistryFactory<T>,
  services: IServiceRegistry,
  label: string,
): T {
  if (typeof entry === 'function') {
    try {
      return (entry as RegistryFactory<T>)(services);
    } catch (cause) {
      throw new Error(`Failed to resolve ${label}: ${causeMessage(cause)}`, { cause });
    }
  }
  return entry;
}
