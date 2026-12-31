/**
 * Capability-token service registry — the framework's primary service
 * resolution mechanism (ARCHITECTURE.md §6).
 *
 * @module
 */
import type {
  CapabilityToken,
  IServiceRegistry,
  RegisterOptions,
  ServiceFactory,
} from '@setu-ts/common';
import { optionChecks } from '@setu-ts/common';

const checks = optionChecks('kernel');

interface Registration {
  instance?: object;
  factory?: ServiceFactory<object>;
}

/**
 * A successful registry mutation reported to the diagnostics collector, using
 * token metadata alone. Duplicate-registration REFUSALS never produce an
 * event: they throw before any mutation happens, and a refused registration
 * is not a successful one.
 *
 * @since 0.8.0
 */
export type RegistryDiagnosticEvent = {
  readonly kind: 'register-single' | 'register-multi' | 'unregister';
  readonly token: CapabilityToken;
};

/**
 * The collector-facing sink for successful registry mutations. Distinct from
 * the startup logging observer, which keeps its own shape and behavior.
 *
 * @since 0.8.0
 */
export type RegistryDiagnosticsSink = (event: RegistryDiagnosticEvent) => void;

function resolveRegistration(registration: Registration): object {
  if (registration.instance === undefined) {
    // Lazy factory: instantiate on first lookup, cache for subsequent ones.
    const instance = registration.factory!();
    registration.instance = instance;
    // A promise that rejects is not kept: the next lookup runs the factory again.
    if (instance instanceof Promise) {
      instance.catch(() => {
        if (registration.instance === instance) delete registration.instance;
      });
    }
  }
  return registration.instance;
}

/**
 * Default {@linkcode IServiceRegistry} implementation. Request scopes are
 * modeled as child registries that fall back to their parent for lookups
 * while keeping their own registrations isolated.
 */
export class ServiceRegistry implements IServiceRegistry {
  // Created by the first registration: a request-scoped child is built for
  // every request that reads `ctx.services`, and almost all of them only
  // resolve through the parent.
  #single: Map<CapabilityToken, Registration> | undefined;
  #multi: Map<CapabilityToken, Registration[]> | undefined;
  readonly #parent: ServiceRegistry | undefined;
  #sealed = false;
  #observer: ((kind: 'override' | 'unregister', token: CapabilityToken) => void) | undefined;
  #diagnosticsSink: RegistryDiagnosticsSink | undefined;
  #missExplanation: ((token: CapabilityToken) => string | undefined) | undefined;

  constructor(parent?: ServiceRegistry) {
    this.#parent = parent;
  }

  /** Creates a request-scoped child registry that falls back to this one. */
  createChild(): ServiceRegistry {
    return new ServiceRegistry(this);
  }

  /** Prevents future application-scoped registrations. */
  seal(): void {
    this.#sealed = true;
  }

  /**
   * Installs the diagnostics sink that receives successful registration and
   * removal events. Pass `undefined` to detach (teardown).
   *
   * @param sink - The collector-facing sink, or `undefined`
   * @since 0.8.0
   */
  setDiagnosticsSink(sink: RegistryDiagnosticsSink | undefined): void {
    this.#diagnosticsSink = sink;
  }

  /**
   * Installs the explanation {@linkcode ServiceRegistry.get} gives for a token
   * it cannot find. The application knows what the registry cannot: whether
   * its plugins have registered yet, and which plugin provides a token. When
   * the function returns a string, it replaces the generic advice in the
   * error; `undefined` keeps that advice.
   *
   * @param explain - Explains a missing token, or answers `undefined`
   */
  setMissExplanation(explain: (token: CapabilityToken) => string | undefined): void {
    this.#missExplanation = explain;
  }

  /**
   * Returns the ALREADY-RESOLVED instance for a token without ever executing
   * a factory, using the same single-registration lookup precedence as
   * {@linkcode ServiceRegistry.get} — own single registration, then own first
   * multi-provider, then the parent. An unresolved LOCAL registration answers
   * `undefined` and does NOT fall past to the parent: the answer "present but
   * never constructed" must not turn into a foreign instance. Multi-providers
   * are never enumerated, nothing is constructed, and the method is absent
   * from {@linkcode IServiceRegistry} by design — it exists so kernel
   * diagnostics can read an optional capability (telemetry identifiers) on the
   * execution path without forcing a lazy service into existence, and it is
   * not part of the public barrel.
   *
   * @typeParam T - The service's interface type
   * @param token - The capability token to peek
   * @returns The cached instance, or `undefined` when absent or unresolved
   * @since 0.8.0
   */
  peekResolved<T extends object>(token: CapabilityToken): T | undefined {
    const own = this.#single?.get(token) ?? this.#multi?.get(token)?.[0];
    if (own !== undefined) {
      return own.instance === undefined ? undefined : (own.instance as T);
    }
    if (this.#parent === undefined) {
      return undefined;
    }
    return this.#parent.peekResolved<T>(token);
  }

  /**
   * Reports whether `instance` is the CURRENT provider a resolving
   * {@linkcode ServiceRegistry.get} would select for `token` — WITHOUT ever
   * executing a factory.
   *
   * The lookup precedence is IDENTICAL to `get`'s: own single registration,
   * then own first multi-provider, then the parent. The comparison is an
   * identity check against the registration's already-resolved instance. A
   * registration whose instance has not been constructed yet (a lazy factory
   * that has not run) answers `false` — it does NOT fall past to the parent,
   * because the answer "present but never constructed" must not be mistaken
   * for a foreign instance. Nothing is constructed, no multi-provider list is
   * enumerated, and the current value is never returned.
   *
   * This is the non-resolving identity predicate of
   * {@linkcode IServiceRegistry.isCurrent}: a consumer can verify it still
   * owns a known provider without forcing a lazy replacement into existence.
   *
   * @typeParam T - The service's interface type
   * @param token - The capability token to check
   * @param instance - The instance to compare against the current registration
   * @returns `true` only when `instance` IS the registration `get` would select
   * @since 0.8.0
   */
  isCurrent<T extends object>(token: CapabilityToken, instance: T): boolean {
    const own = this.#single?.get(token) ?? this.#multi?.get(token)?.[0];
    if (own !== undefined) {
      return own.instance === instance;
    }
    if (this.#parent === undefined) {
      return false;
    }
    return this.#parent.isCurrent(token, instance);
  }

  /** Installs the application-owned callback for startup-time mutations. */
  setObserver(observer: (kind: 'override' | 'unregister', token: CapabilityToken) => void): void {
    this.#observer = observer;
  }

  register<T extends object>(token: CapabilityToken, service: T, options?: RegisterOptions): void {
    this.#store(token, { instance: service }, options);
  }

  /**
   * Registers a factory consulted on the token's first lookup.
   *
   * @param token - The capability token
   * @param factory - Builds the service; takes no arguments
   * @param options - `override` and `multi`, each effective only when exactly `true`
   * @throws {TypeError} When the factory is not a function or an option is not a boolean
   */
  registerFactory<T extends object>(
    token: CapabilityToken,
    factory: ServiceFactory<T>,
    options?: RegisterOptions,
  ): void {
    this.#store(token, { factory: checks.required.func('factory', factory) }, options);
  }

  get<T extends object>(token: CapabilityToken): T {
    const registration = this.#lookup(token);
    if (registration === undefined) {
      const advice =
        this.#missExplanation?.(token) ??
        'Register a plugin that provides it, or check the token spelling against CAPABILITIES.';
      throw new Error(`No service registered for capability '${token}'. ${advice}`);
    }
    return resolveRegistration(registration) as T;
  }

  getAll<T extends object>(token: CapabilityToken): readonly T[] {
    const own = this.#multi?.get(token) ?? [];
    const inherited = this.#parent?.getAll<T>(token) ?? [];
    const single = this.#single?.get(token);
    return [
      ...inherited,
      ...(single ? [resolveRegistration(single) as T] : []),
      ...own.map((registration) => resolveRegistration(registration) as T),
    ];
  }

  has(token: CapabilityToken): boolean {
    return (
      this.#single?.has(token) === true ||
      this.#multi?.has(token) === true ||
      (this.#parent?.has(token) ?? false)
    );
  }

  unregister(token: CapabilityToken): boolean {
    this.#assertMutable(token, 'unregister');
    const hadSingle = this.#single?.delete(token) ?? false;
    const hadMulti = this.#multi?.delete(token) ?? false;
    const removed = hadSingle || hadMulti;
    if (removed) {
      this.#observer?.('unregister', token);
      this.#diagnosticsSink?.({ kind: 'unregister', token });
    }
    return removed;
  }

  #lookup(token: CapabilityToken): Registration | undefined {
    const own = this.#single?.get(token) ?? this.#multi?.get(token)?.[0];
    if (own !== undefined) {
      return own;
    }
    if (this.#parent === undefined) {
      return undefined;
    }
    return this.#parent.#lookup(token);
  }

  #store(token: CapabilityToken, registration: Registration, options?: RegisterOptions): void {
    // `override` and `multi` take effect only when exactly `true`; another
    // defined value that is not a boolean is refused before anything is kept.
    checks.object('options', options);
    const override = checks.boolean('override', options?.override) === true;
    const multi = checks.boolean('multi', options?.multi) === true;
    this.#assertMutable(token, 'register');
    if (multi) {
      const multiProviders = (this.#multi ??= new Map());
      const providers = multiProviders.get(token) ?? [];
      providers.push(registration);
      multiProviders.set(token, providers);
      this.#diagnosticsSink?.({ kind: 'register-multi', token });
      return;
    }
    // Conflicts are checked against this registry only: a request-scoped
    // child may deliberately shadow an application-scoped service.
    const single = (this.#single ??= new Map());
    if (single.has(token) && !override) {
      throw new Error(
        `Capability '${token}' is already registered. Use { override: true } to replace it.`,
      );
    }
    if (single.has(token) && override) {
      this.#observer?.('override', token);
    }
    single.set(token, registration);
    this.#diagnosticsSink?.({ kind: 'register-single', token });
  }

  #assertMutable(token: CapabilityToken, operation: 'register' | 'unregister'): void {
    if (this.#sealed) {
      throw new Error(
        `Cannot ${operation} capability '${token}' after runBootstrap() has completed. ` +
          `Register during a plugin's register(), onInit, or onBootstrap hook, or use ` +
          `request-scoped ctx.services inside middleware.`,
      );
    }
  }
}
