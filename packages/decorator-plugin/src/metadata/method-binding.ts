/**
 * The per-instance binding table behind `@Transactional`, `@Cacheable`,
 * `@CacheEvict` and `@Retryable`.
 *
 * The four decorators REPLACE the method they decorate with a wrapper whose
 * first job is to look up the instance in this table. `DecoratorPlugin` binds
 * every instance it builds — through `instantiate()` and through the DI
 * container's provider factories — to a resolver over the application's own
 * service registry and DI container, so a binding is a binding to ONE
 * application: two applications in one process (tests) keep their decorated
 * instances apart, which a binding per class could not.
 *
 * A call on an instance the plugin never built — a `new` in application code,
 * or an application that never registered `DecoratorPlugin` — finds no binding
 * and rejects with {@linkcode DecoratedMethodUnboundError} before the method
 * body runs, so a decorated method can never silently run without its
 * transaction or its cache read-through.
 *
 * The module-level table follows `metadataStore`'s precedent: with two copies
 * of the package installed, each copy binds only the classes decorated
 * through it — the same dual-package rule as the metadata store.
 *
 * Not exported from the package barrel except {@linkcode DecoratedMethodUnboundError}:
 * this is the mechanism, not the surface.
 *
 * @module
 */
import type { Constructor, ILogger } from '@setu-ts/common';

import { className } from '../internal.ts';
import { CLASS_POSITION_KEY } from '../metadata/context-bridge.ts';
import type { MethodMeta } from './metadata-store.ts';
import { metadataStore } from './metadata-store.ts';
import { carrierOwner } from './pending.ts';

/**
 * The error every replacement method rejects with on an instance
 * `DecoratorPlugin` never bound.
 *
 * @since 0.14.1
 */
export class DecoratedMethodUnboundError extends Error {
  /** A stable `name`, so a `catch` can branch without string matching. */
  override readonly name = 'DecoratedMethodUnboundError';

  /**
   * @param className - The decorated method's class, as its runtime name
   *   reports it (`'anonymous'` when the runtime has none)
   * @param method - The decorated method's name
   */
  constructor(className: string, method: string) {
    super(
      `${className}.${method} is decorated with @Transactional/@Cacheable/@CacheEvict/@Retryable, ` +
        'but this instance was never bound by DecoratorPlugin, so the decoration would ' +
        `silently not run. List ${className} in DecoratorPlugin({ services }) or ` +
        'controllers (or a @Module that contributes it) and call the method on that ' +
        'built instance — or call transaction()/getOrSet()/wrap() by hand.',
    );
  }
}

/**
 * How a binding resolves the capabilities its decorated methods read: the
 * lookup over one application's `ctx.services` and `ctx.container` that
 * `DecoratorPlugin` builds once per `DecoratorPlugin()` call.
 *
 * The object's IDENTITY is the binding's owner: binding an instance a second
 * time through the SAME resolver is the idempotent re-entry every registration
 * path makes, while a second application's resolver is refused.
 *
 * @since 0.14.1
 */
export type BindingResolver = {
  /** Whether a provider exists for `token` in this application. */
  readonly has: (token: string) => boolean;
  /** Resolves `token` from this application's services, then its container. */
  readonly get: (token: string) => unknown;
  /**
   * Called with the instance's class before a NEW binding is recorded, so the
   * application can run its capability check for a class it first meets as a
   * built instance — a factory product, an override, a pre-registered
   * subclass instance. A throw refuses the binding, and the next bind of an
   * instance of that class asks again.
   */
  readonly onBound?: (target: Constructor) => void;
  /** This application's logger, read when a decorated method has something to report. */
  readonly logger?: () => ILogger | undefined;
};

/**
 * One bound instance: the application it belongs to, and the capability
 * lookup that caches each resolved provider on the binding after its first
 * decorated call.
 *
 * @since 0.14.1
 */
export type InstanceBinding = {
  /** The application's resolver; another resolver's rebind is refused. */
  readonly owner: BindingResolver;
  /**
   * Resolves a capability token for a decorated method, caching the provider
   * on the binding — capabilities are resolved on the first call through the
   * binding and reused after it.
   *
   * @param token - The capability token the decorator reads
   * @returns The provider registered under the token
   * @throws {Error} When this application has no provider for the token
   */
  readonly capability: (token: string) => unknown;
};

/** The process-wide instance → binding table. */
const bindings = new WeakMap<object, InstanceBinding>();

/**
 * Reports the class name an instance's own constructor carries, the way
 * {@linkcode className} reports a class's: `'anonymous'` when there is none
 * (a bare function's `this`, a null-prototype object, an unnameable class).
 *
 * @param instance - The instance a replacement method was called on
 * @returns The constructor's name, or `'anonymous'`
 */
export function labelOf(instance: unknown): string {
  const ctor = runtimeConstructorOf(instance);
  return ctor === undefined ? 'anonymous' : className(ctor);
}

/**
 * Reads a value's runtime constructor without trusting the value: a
 * primitive, a null-prototype object, a `constructor` that is not a function,
 * or a strict Proxy whose `get` throws on unknown keys all answer `undefined`
 * — "not a class instance the plugin can bind" — instead of failing the
 * registration or the container resolve that asked.
 *
 * @param value - Any value
 * @returns The constructor function, or `undefined`
 */
export function runtimeConstructorOf(value: unknown): Constructor | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  let ctor: unknown;
  try {
    ctor = (value as { constructor?: unknown }).constructor;
  } catch {
    return undefined;
  }
  return typeof ctor === 'function' ? (ctor as Constructor) : undefined;
}

/**
 * Binds an instance to one application's resolver.
 *
 * Re-entry with the SAME resolver — the normal case, every registration path
 * resolving a class twice — is a no-op. A resolver other than the owner's
 * means another application already bound this instance; it is refused rather
 * than rebound, because a second binding would silently point one instance at
 * another application's services.
 *
 * @param instance - The instance the plugin built (or resolved)
 * @param resolver - This application's binding resolver
 * @param target - The instance's class, named in the refusal
 * @throws {Error} When the instance is already bound to another application
 */
export function bindInstance(
  instance: object,
  resolver: BindingResolver,
  target: Constructor,
): void {
  const existing = bindings.get(instance);
  if (existing !== undefined) {
    if (existing.owner !== resolver) {
      throw new Error(
        `${className(target)} is already bound to another application's DecoratorPlugin; ` +
          'a decorated instance serves one application only. Build a fresh instance ' +
          'for this application instead of sharing the bound one.',
      );
    }
    return;
  }
  resolver.onBound?.(target);
  const cache = new Map<string, unknown>();
  bindings.set(instance, {
    owner: resolver,
    capability: (token: string): unknown => {
      const cached = cache.get(token);
      if (cached !== undefined) {
        return cached;
      }
      if (!resolver.has(token)) {
        throw new Error(
          `${className(target)}'s decorated method needs the capability '${token}', ` +
            'which has no provider in this application.',
        );
      }
      const provider = resolver.get(token);
      cache.set(token, provider);
      return provider;
    },
  });
}

/**
 * Returns the binding for `this` inside a replacement method, throwing the
 * exported {@linkcode DecoratedMethodUnboundError} — before the method body
 * can run — when the plugin never bound the instance.
 *
 * @param instance - The `this` the replacement method was called with
 * @param method - The decorated method's name, for the error
 * @returns The instance's binding
 * @throws {DecoratedMethodUnboundError} When `this` carries no binding
 */
export function requireBinding(instance: unknown, method: string): InstanceBinding {
  const binding =
    typeof instance === 'object' && instance !== null ? bindings.get(instance) : undefined;
  if (binding === undefined) {
    throw new DecoratedMethodUnboundError(labelOf(instance), method);
  }
  return binding;
}

/** One intercepted method an instance of a class actually reaches. */
export type InterceptedMethod = {
  /** The class whose metadata records the decorated method. */
  readonly owner: Constructor;
  /** The method's name. */
  readonly name: string;
  /** The decorator records for it, as the owner's metadata holds them. */
  readonly meta: MethodMeta;
};

/**
 * Lists the `@Transactional`, `@Cacheable`, `@CacheEvict` and `@Retryable`
 * methods declared anywhere in `target`'s constructor chain — its own and
 * every base class's.
 *
 * A base's decorated method stays listed even when the subclass overrides it:
 * the override can reach the base's replacement through `super`, which needs
 * the instance bound and the base's capability checked like any other call.
 * Each class's records are read once, under the class that owns its metadata
 * (an undecorated subclass shares its base's). Reading the store drains each
 * class's deferred member-decorator writes, so a class decorated with one of
 * the three and no class decorator is still seen.
 *
 * @param target - The class being registered (or a factory product's class)
 * @returns The intercepted methods, nearest class first
 */
export function interceptedMethodsOf(target: Constructor): InterceptedMethod[] {
  const out: InterceptedMethod[] = [];
  const seen = new Set<Constructor>();
  for (let c: unknown = target; typeof c === 'function'; c = Object.getPrototypeOf(c)) {
    if (c === Function.prototype) break;
    const owner = carrierOwner(c as Constructor);
    if (seen.has(owner)) continue;
    seen.add(owner);
    for (const [name, meta] of metadataStore.getMethods(owner)) {
      // The class-position record (`CLASS_POSITION_KEY`) is not a method:
      // a class-position `@Retryable` and friends were never resolvable on an
      // instance, and the reserved key names no member to resolve.
      if (name === CLASS_POSITION_KEY) continue;
      if (
        meta.transactional !== undefined ||
        meta.cacheable !== undefined ||
        meta.cacheEvict !== undefined ||
        meta.retryable !== undefined
      ) {
        out.push({ owner, name, meta });
      }
    }
  }
  return out;
}

/**
 * Reports whether any class in a class's constructor chain declares a method
 * decorated with `@Transactional`, `@Cacheable`, `@CacheEvict` or
 * `@Retryable` — so its instances must be bound.
 *
 * @param target - The class being registered
 * @returns Whether the plugin must bind the instances it builds of it
 */
export function carriesInterceptedMethods(target: Constructor): boolean {
  return interceptedMethodsOf(target).length > 0;
}

/**
 * Binds `value` when it is an instance of `target` and its runtime class (or
 * a base of it) carries intercepted methods; returns it unchanged otherwise. This is what the
 * class-alias provider runs at resolve time, so an instance that reached the
 * plugin from a test override or a pre-registration is bound through the same
 * table the plugin's own constructions are.
 *
 * @param value - The resolved value
 * @param target - The class the value claims to be an instance of
 * @param resolver - This application's binding resolver
 * @returns `value`, bound when applicable
 */
export function bindIfDecoratedInstance(
  value: unknown,
  target: Constructor,
  resolver: BindingResolver,
): unknown {
  if (typeof value === 'object' && value !== null && value instanceof target) {
    // Judged by the instance's RUNTIME class: an override or a
    // pre-registered instance may be a subclass that adds its own decorated
    // methods, which the listed class knows nothing about.
    const runtime = runtimeConstructorOf(value) ?? target;
    if (carriesInterceptedMethods(runtime)) {
      bindInstance(value, resolver, runtime);
    }
  }
  return value;
}

/**
 * Binds a value whose class is known only at runtime — the product of a
 * `@Module` factory entry, which `registerFactory` builds from an opaque
 * `useFactory`. The product's own constructor carries the intercepted-method
 * metadata, so it binds exactly like a class the plugin constructed.
 *
 * @param value - The factory product
 * @param resolver - This application's binding resolver
 * @returns The product's class when it was bound (so the caller can run the
 *   start walk for it), `undefined` when the value is not an instance of a
 *   class carrying intercepted methods
 */
export function bindByRuntimeConstructor(
  value: unknown,
  resolver: BindingResolver,
): Constructor | undefined {
  const target = runtimeConstructorOf(value);
  if (target === undefined || !carriesInterceptedMethods(target)) {
    return undefined;
  }
  bindInstance(value as object, resolver, target);
  return target;
}

/**
 * The return type of `@Transactional`: a standard method decorator that keeps
 * the method's `this`, arguments and `Promise` result, and refuses any method
 * that is not `async` at compile time.
 *
 * @since 0.14.1
 */
export type InterceptingMethodDecorator = <This, Args extends unknown[], R>(
  value: (this: This, ...args: Args) => Promise<R>,
  context: ClassMethodDecoratorContext<This, (this: This, ...args: Args) => Promise<R>>,
) => (this: This, ...args: Args) => Promise<R>;

/**
 * Runs one replacement's work inside the promise chain: a refusal — an
 * unbound instance, a missing capability, a refused key — becomes a REJECTED
 * promise, never a synchronous throw that escapes the caller's `.catch`.
 *
 * @param step - The replacement's checks and delegated call
 * @returns The step's promise, with its synchronous failures as rejections
 */
export function rejectably<T>(step: () => Promise<T>): Promise<T> {
  return Promise.resolve().then(step);
}

/**
 * The return type of `@Cacheable`: the key function's parameter tuple `A` is
 * fixed by the decorator factory's options, and the decorated method must
 * accept exactly those arguments in that order and resolve a type that
 * EXCLUDES `undefined` — `Promise<void>`, `Promise<undefined>` and
 * `Promise<T | undefined>` methods are type errors at the decoration, because
 * the cache stores refuse `undefined` and an undefined result would never be
 * cacheable. `Promise<T | null>` compiles: a stored `null` reads back as a
 * miss and the method re-runs.
 *
 * @since 0.14.1
 */
export type CacheableMethodDecorator<A extends unknown[]> = <
  This,
  R extends (undefined extends R ? never : unknown),
>(
  value: (this: This, ...args: A) => Promise<R>,
  context: ClassMethodDecoratorContext<This, (this: This, ...args: A) => Promise<R>>,
) => (this: This, ...args: A) => Promise<R>;

/**
 * The return type of `@CacheEvict`: the key function's parameter tuple `A` is
 * fixed by the decorator factory's options, and the decorated method must
 * accept exactly those arguments in that order. Unlike
 * {@linkcode CacheableMethodDecorator}, any resolved type is accepted — an
 * eviction's result is never stored.
 *
 * @since 0.14.1
 */
export type CacheEvictMethodDecorator<A extends unknown[]> = <This, R>(
  value: (this: This, ...args: A) => Promise<R>,
  context: ClassMethodDecoratorContext<This, (this: This, ...args: A) => Promise<R>>,
) => (this: This, ...args: A) => Promise<R>;
