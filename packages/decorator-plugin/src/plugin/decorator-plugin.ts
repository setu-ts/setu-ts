/**
 * DecoratorPlugin — reads decorator-captured metadata and registers routes,
 * services, and middleware with the kernel's programmatic APIs.
 *
 * The metadata decorators are inert without this plugin: they write to the
 * shared {@linkcode metadataStore} at class-definition time, but only this
 * plugin's `register()` reads that store and calls `ctx.router` /
 * `ctx.services` / `ctx.middleware`. It also registers the store under
 * `CAPABILITIES.METADATA_STORE` so `ctx.metadata` resolves to it. The data
 * decorators `@Transactional`, `@Cacheable`, `@CacheEvict` and `@Retryable`
 * require a plugin-bound instance. An unbound call rejects with
 * `DecoratedMethodUnboundError`, and at start their provider walk refuses a
 * decorated method whose capability has no provider.
 *
 * @module
 */
import type {
  ClassProvider,
  Component,
  Constructor,
  ModuleFactoryProvider,
  DecoratorHandler,
  HttpMethod,
  IAuthorizationPolicyService,
  IAuthorizationService,
  IContainer,
  IPlugin,
  IPluginContext,
  IResilienceService,
  IResponse,
  IValidationService,
  MiddlewareFunction,
  ProviderOptions,
  RetryPolicy,
  RouteDefinition,
  RouteHandler,
  RouteSchema,
  ValidationMiddlewareOptions,
  ValidationTarget,
} from '@setu-ts/common';
import {
  CAPABILITIES,
  RouteRegistrationError,
  PLUGIN_PRIORITY,
  createCapabilityToken,
  optionChecks,
  resolveViewEngine,
  withMcpToolMetadata,
  withResponseMetadata,
} from '@setu-ts/common';
import type { IIdempotencyService } from '@setu-ts/common';

import { readClasses } from '../class-list.ts';
import { createPermissionsMiddleware, createRolesMiddleware } from './authorization-middleware.ts';
import { registerIngresses } from './ingress-registration.ts';
import { providerFor } from './provider-lookup.ts';
import { createMiddlewareSlot, resolveMiddlewareSlots } from './token-middleware.ts';
import type { TokenMiddlewareSlot } from './token-middleware.ts';
import {
  appendPolicyMiddleware,
  appendScopedRbacMiddleware,
  registerPolicyClasses,
} from './policy-registration.ts';
import { validateResponseShaping } from '../decorators/response-status.ts';
import type { ResponseShaping } from '../decorators/response-status.ts';

import { CLASS_POSITION_KEY, constructorChain } from '../metadata/pending.ts';
import { assertSameCopy } from '../metadata/package-copy.ts';
import {
  bindByRuntimeConstructor,
  bindIfDecoratedInstance,
  carriesInterceptedMethods,
  interceptedMethodsOf,
} from '../metadata/method-binding.ts';
import type { BindingResolver } from '../metadata/method-binding.ts';
import { metadataStore } from '../metadata/metadata-store.ts';
import type {
  ControllerMetadata,
  ParameterMetadata,
  RouteMetadata,
  ServiceMetadata,
} from '../metadata/metadata-store.ts';
import { discoverControllers } from '../discovery/controller-discovery.ts';
import {
  classifyCustom,
  findUnresolvableParameters,
  resolveParameters,
} from '../resolvers/parameter-resolver.ts';
import { className, isHandlerResult, joinPaths, memberLabel } from '../internal.ts';
import type { MiddlewareEntry } from '../internal.ts';
import { VERSION } from '../version.ts';

/**
 * Options for {@linkcode DecoratorPlugin}.
 *
 * @since 0.1.0
 */
export interface DecoratorPluginOptions {
  /**
   * When `true`, auto-scan `controllersPath` for decorated classes. Discovery
   * failures are logged as warnings and never crash the application.
   */
  readonly autoDiscover?: boolean;
  /** Glob path for controller discovery (used when `autoDiscover` is `true`). */
  readonly controllersPath?: string;
  /** Explicit list of controller classes to register. */
  readonly controllers?: readonly Constructor[];
  /** Explicit list of service classes to register. */
  readonly services?: readonly Constructor[];
  /** Explicit list of classes carrying non-HTTP ingress decorators. */
  readonly ingress?: readonly Constructor[];
  /**
   * Module classes to expand before registration. Imported modules are visited
   * depth-first; each module's providers are collected before its controllers.
   */
  readonly modules?: readonly Constructor[];
  /**
   * When `true` (the default), a route decorated with `@ValidateBody` /
   * `@ValidateQuery` / `@ValidateParams` gets the registered validation
   * capability's enforcing middleware appended after guards, authorization
   * checks, interceptors, middleware and filters, and before idempotency, so an invalid request is rejected with `400`
   * before the handler runs — while guard `401`/`403` precedence is preserved.
   *
   * When `false`, schemas stay description-only (surfaced via
   * `RouteDefinition.schema` for OpenAPI) and no enforcement middleware is
   * appended; the absent-capability warning is also silenced.
   */
  readonly enforceSchemas?: boolean;
  /**
   * When `true` (the default), a route decorated with `@Roles` /
   * `@Permissions` gets enforcing authorization middleware appended to its
   * chain — after the route's guards, before interceptors, middleware and
   * filters. The middleware resolves `CAPABILITIES.AUTHORIZATION` per
   * request: with a provider registered it answers `401`/`403` exactly like
   * the equivalent `@UseGuards(requireRole(...))` spelling; with none, the
   * route is never served — it answers `401` to an anonymous caller and `501` to an
   * authenticated one — and `register()` warns once per affected route.
   *
   * When `false`, role/permission metadata stays description-only (no
   * enforcement middleware is appended) and the absent-capability warning is
   * silenced: the pre-M89a behaviour.
   */
  readonly enforceRoles?: boolean;
  /**
   * `@Policy` classes to register with the authorization policy service
   * AuthPlugin provides (M110a). Each is constructed like a controller — with
   * constructor injection — and registered before any controller, so a
   * route's `@RequirePolicy` can name it. Listing a class with no policy service
   * registered, a class without `@Policy`, or one without an `@Ability()`
   * method refuses `register()`.
   *
   * @since 0.9.0
   */
  readonly policies?: readonly Constructor[];
}

/** Plugin name — matches the package name without the scope. */
const PLUGIN_NAME = 'decorator-plugin';

/** Reads the plugin's options once, when the plugin is created. */
function readOptions(options: DecoratorPluginOptions | undefined): DecoratorPluginOptions {
  const checks = optionChecks(PLUGIN_NAME);
  checks.object('options', options);
  const autoDiscover = checks.boolean('autoDiscover', options?.autoDiscover);
  const enforceSchemas = checks.boolean('enforceSchemas', options?.enforceSchemas);
  const enforceRoles = checks.boolean('enforceRoles', options?.enforceRoles);
  const controllersPath = checks.text('controllersPath', options?.controllersPath);
  const controllers = readClasses('controllers', options?.controllers);
  const services = readClasses('services', options?.services);
  const ingress = readClasses('ingress', options?.ingress);
  const modules = readClasses('modules', options?.modules);
  const policies = readClasses('policies', options?.policies);
  return {
    ...(autoDiscover === undefined ? {} : { autoDiscover }),
    ...(enforceSchemas === undefined ? {} : { enforceSchemas }),
    ...(enforceRoles === undefined ? {} : { enforceRoles }),
    ...(controllersPath === undefined ? {} : { controllersPath }),
    ...(controllers === undefined ? {} : { controllers }),
    ...(services === undefined ? {} : { services }),
    ...(ingress === undefined ? {} : { ingress }),
    ...(modules === undefined ? {} : { modules }),
    ...(policies === undefined ? {} : { policies }),
  };
}

/** Removes duplicate class references, preserving order. */
function dedup(classes: readonly Constructor[]): Constructor[] {
  const seen = new Set<Constructor>();
  const out: Constructor[] = [];
  for (const c of classes) {
    if (!seen.has(c)) {
      seen.add(c);
      out.push(c);
    }
  }
  return out;
}

/** Expands activated modules into the lists the plugin already registers. */
function flattenModules(
  modules: readonly Constructor[],
  ctx: IPluginContext,
): {
  readonly controllers: Constructor[];
  readonly providers: Constructor[];
  readonly factories: ModuleFactoryProvider[];
} {
  const controllers: Constructor[] = [];
  const providers: Constructor[] = [];
  const factories: ModuleFactoryProvider[] = [];
  const seen = new Set<Constructor>();

  const visit = (target: Constructor): void => {
    if (seen.has(target)) return;
    seen.add(target);

    const meta = metadataStore.getModule(target);
    if (meta === undefined) {
      ctx.logger?.warn(
        'Class passed in DecoratorPlugin({ modules }) has no @Module metadata and contributes nothing',
        { module: className(target) },
      );
      return;
    }

    for (const imported of meta.imports) {
      assertSameCopy(imported);
      visit(imported);
    }
    for (const provider of meta.providers) {
      if (typeof provider === 'function') {
        assertSameCopy(provider);
        providers.push(provider);
      } else if (!factories.includes(provider)) factories.push(provider);
    }
    for (const controller of meta.controllers) assertSameCopy(controller);
    controllers.push(...meta.controllers);
  };

  for (const target of modules) visit(target);
  return { controllers, providers, factories };
}

/** A token as a message names it. */
function providedName(token: ModuleFactoryProvider['provide']): string {
  return typeof token === 'string' ? token : token.name;
}

/**
 * Registers a module's factory entry (M139b §3.13), before any class so a
 * class can inject it.
 *
 * With a DI container, the entry is a container provider under its own token:
 * the container's boot-time graph check covers it, and a provider already
 * registered under the token (a test override) keeps its place. Without one,
 * the factory runs once against the service registry and the value is
 * registered there, which needs string tokens throughout.
 *
 * A factory product whose RUNTIME constructor carries intercepted methods
 * (`@Transactional`/`@Cacheable`/`@CacheEvict`/`@Retryable`) is bound like a constructed
 * service, and its class gets the capability check. The registry arm runs
 * the factory here, so its product's class joins the start walk. The
 * container arm stays LAZY: the container builds the product when something
 * first resolves it, and the wrapper binds it then and checks its class — in
 * `onInit` when built before start, at that first build when built after.
 *
 * @param ctx - The plugin context
 * @param entry - The factory entry
 * @param resolver - This application's binding resolver
 * @throws {TypeError} Without a container, when the entry or one of its
 *   dependencies is a typed token, or a required dependency is not registered
 */
function registerFactory(
  ctx: IPluginContext,
  entry: ModuleFactoryProvider,
  resolver: BindingResolver,
): void {
  const { provide, useFactory, inject, scope } = entry;
  const container = ctx.container;
  if (container !== undefined) {
    if (container.has(provide)) return;
    container.register(
      provide,
      {
        // The product's class is opaque until the factory runs, so the bind
        // reads the product's own runtime constructor, and the capability
        // check follows the build instead of forcing it.
        useFactory: (...deps: never[]) => {
          const product = useFactory(...deps);
          bindByRuntimeConstructor(product, resolver);
          return product;
        },
        ...(inject === undefined ? {} : { inject }),
      },
      scope === undefined ? undefined : { scope },
    );
    return;
  }
  if (typeof provide !== 'string') {
    throw new TypeError(
      `@Module provider '${providedName(provide)}' is a typed token, which only a DI container resolves; register DiPlugin, or provide it under a string token`,
    );
  }
  if (ctx.services.has(provide)) return;
  assertRegistryScope(`@Module provider '${provide}'`, scope);
  const deps = (inject ?? []).map((dependency) => {
    const marked = typeof dependency === 'object' && 'optional' in dependency;
    const optional = marked && dependency.optional === true;
    const token: unknown = marked ? dependency.token : dependency;
    if (typeof token !== 'string') {
      throw new TypeError(
        `@Module provider '${provide}' injects a typed token or a class, which only a DI container resolves; register DiPlugin`,
      );
    }
    if (!ctx.services.has(token)) {
      if (optional) return undefined;
      throw new TypeError(
        `@Module provider '${provide}' injects '${token}', which is not registered`,
      );
    }
    return ctx.services.get<object>(token);
  });
  const product = (useFactory as (...args: unknown[]) => object)(...deps);
  ctx.services.register<object>(provide, product);
  bindByRuntimeConstructor(product, resolver);
}

/**
 * The capability check for classes the plugin first meets as BUILT
 * instances: `@Module` factory products, overrides and pre-registered
 * instances whose runtime class differs from the listed one. The binding
 * resolver's `onBound` files each newly bound class here: queued for the
 * start walk before `onInit`, checked on the spot after it, once per class.
 */
type BoundClassWalk = {
  /** Whether `onInit` has run; a later class is checked at its bind. */
  started: boolean;
  /** Classes bound before `onInit`, for the start walk. */
  readonly pending: Constructor[];
  /** Classes whose check passed (or that the start walk covered). */
  readonly checked: WeakSet<Constructor>;
  /** Member checks that need the closed DI container. */
  deferredCapabilities: Array<() => void> | undefined;
};

/**
 * Files a newly bound class for the capability check: queued for the start
 * walk before `onInit`, checked on the spot after it. A failed check throws
 * out of the bind, so the resolve that built the instance fails with the
 * same error the start walk raises, the instance stays unbound, and the next
 * bind checks again.
 *
 * @param ctx - The plugin context
 * @param walk - The application's bound-class walk
 * @param target - The class about to be bound
 */
function noteBoundClass(ctx: IPluginContext, walk: BoundClassWalk, target: Constructor): void {
  if (walk.checked.has(target)) return;
  if (!walk.started) {
    walk.pending.push(target);
    return;
  }
  assertDecoratedCapabilities(ctx, [target], walk.deferredCapabilities);
  walk.checked.add(target);
}

/** Default capability token for a service without an explicit `@Injectable` token. */
function serviceToken(meta: ServiceMetadata | undefined, target: Constructor): string {
  return meta?.token ?? className(target);
}

/**
 * Resolves which constructor arguments a class marked optional, validating that
 * each one names an argument the `@Inject` list actually covers.
 *
 * `@Inject(a, Optional(b))` cannot produce an out-of-range index — the marker
 * sits in the position of the argument it describes — but `mergeCtorOptional`
 * is public store API, so a direct caller can, and an index past the end would
 * otherwise pass `undefined` for an argument no token names.
 *
 * @throws {Error} When an optional index names no injected argument.
 */
function effectiveOptional(
  target: Constructor,
  inject: ServiceMetadata['inject'],
): ReadonlySet<number> {
  const optional = metadataStore.ctorOptional(target);
  for (const index of optional) {
    if (inject === undefined || inject[index] === undefined) {
      throw new Error(
        `${className(target)} marks constructor parameter ${index} optional, but the ` +
          `@Inject(...) list names no token for it. Optional marks an injected dependency as ` +
          `absent-tolerant; it does not name one — TC39 standard decorators carry no ` +
          `parameter type information on any runtime, so @Inject must name the token.`,
      );
    }
  }
  return optional;
}

/** Whether the class text shows no constructor, so that the base class's one runs. */
function inheritsConstructor(target: Constructor): boolean {
  const source = Function.prototype.toString.call(target);
  return target.length === 0 && source.startsWith('class') && !/\bconstructor\b/.test(source);
}

/**
 * Warns when a class without `@Inject` inherits a constructor that takes
 * parameters: nothing supplies them. Not a refusal, because the base class may
 * accept `undefined`.
 */
function warnInheritedConstructor(ctx: IPluginContext, target: Constructor): void {
  if (ctx.logger === undefined || metadataStore.getService(target)?.inject !== undefined) return;
  const owner = constructorChain(target).find((link) => !inheritsConstructor(link));
  if (owner === undefined || owner === target || owner.length === 0) return;
  // A built-in base such as `Error` or `EventEmitter` works without arguments.
  if (!Function.prototype.toString.call(owner).startsWith('class')) return;
  ctx.logger.warn('Inherited constructor takes parameters that may be undefined', {
    class: className(target),
    constructorOf: className(owner),
    hint: 'Add @Inject(...) to the class.',
  });
}

function assertConstructorTokens(target: Constructor, inject: ServiceMetadata['inject']): void {
  const named = inject?.length ?? 0;
  // An inherited list belongs to the constructor of the class that declares it.
  const required = Math.max(
    target.length,
    ...constructorChain(target)
      .filter((owner) => inject !== undefined && metadataStore.getService(owner)?.inject === inject)
      .map((owner) => owner.length),
  );
  if (required <= named) return;
  const declaration =
    inject === undefined ? 'no `@Inject(...)` declaration' : `@Inject names ${named}`;
  throw new Error(
    `${className(target)} has ${required} required constructor parameter(s) but ${declaration}. Name a token for each required argument.`,
  );
}

function assertRegistryScope(label: string, scope: ServiceMetadata['scope']): void {
  if (scope === 'scoped') {
    throw new Error(
      `${label} has scope 'scoped'; register DiPlugin before DecoratorPlugin, or remove the scope.`,
    );
  }
}

/**
 * Refuses two classes that would resolve to one instance. The container
 * registers every class under its token; the service registry holds only the
 * services, so there the others may share a token among themselves.
 */
function assertUniqueClassTokens(
  container: boolean,
  services: readonly Constructor[],
  others: readonly Constructor[],
  moduleClasses: readonly Constructor[],
  factories: readonly ModuleFactoryProvider[],
): void {
  const listed = new Map<string, Constructor>();
  const check = (target: Constructor, registered: boolean): void => {
    const token = serviceToken(metadataStore.getService(target), target);
    const previous = listed.get(token);
    if (previous !== undefined && previous !== target) {
      throw new Error(
        `${className(previous)} and ${className(target)} are both listed for token '${token}'. The default token is the class name; give one its own @Injectable({ token }).`,
      );
    }
    if (registered) listed.set(token, target);
  };
  for (const target of services) check(target, true);
  for (const target of others) check(target, container);
  const moduleEntries = new Map<ModuleFactoryProvider['provide'], string>(
    moduleClasses.map((target) => [
      serviceToken(metadataStore.getService(target), target),
      className(target),
    ]),
  );
  for (const { provide, useFactory } of factories) {
    // An inline `useFactory: () => …` is named after its property.
    const own = useFactory.name;
    const name = own === '' || own === 'useFactory' ? 'a factory' : `the factory ${own}`;
    const previous = moduleEntries.get(provide);
    if (previous !== undefined) {
      throw new Error(
        `Two module providers are listed for token '${providedName(provide)}': ${previous} and ${name}. Give one its own token.`,
      );
    }
    moduleEntries.set(provide, name);
  }
}

/** Describes a cycle through the class whose dependency could not be resolved. */
function registryCycle(
  ctx: IPluginContext,
  classes: ReadonlyMap<string, Constructor>,
  owner: string,
  dependency: string,
): readonly string[] | undefined {
  const seen = new Set<string>();
  const pending = [[owner, dependency]];
  for (const path of pending) {
    const current = path[path.length - 1];
    if (current === owner) return path;
    if (seen.has(current) || ctx.services.has(current)) continue;
    seen.add(current);
    const target = classes.get(current);
    if (target === undefined) continue;
    const optional = metadataStore.ctorOptional(target);
    metadataStore.getService(target)?.inject?.forEach((token, index) => {
      if (typeof token === 'string' && !optional.has(index)) pending.push([...path, token]);
    });
  }
  return undefined;
}

function explainRegistryDependency(
  ctx: IPluginContext,
  classes: ReadonlyMap<string, Constructor> | undefined,
  target: Constructor,
  owner: string,
  token: string,
): void {
  const provider = classes?.get(token);
  if (classes === undefined || provider === undefined) return;
  const cycle = registryCycle(ctx, classes, owner, token);
  if (cycle !== undefined) {
    const names = cycle.slice(0, -1).map((entry) => className(classes.get(entry) ?? target));
    const subject =
      names.length === 1 ? `${names[0]} needs itself` : `${names.join(' and ')} need each other`;
    throw new Error(
      `${subject}: ${cycle.join(' → ')}. Break the circle; DiPlugin refuses circular dependencies too.`,
    );
  }
  const name = className(provider);
  throw new Error(
    `${className(target)} needs '${token}', which ${name} provides, but ${name} is listed after ${className(target)}. List ${name} first, or register DiPlugin, which finds the order itself.`,
  );
}

/**
 * Binds a pre-registered token's instance if its runtime class carries
 * intercepted methods. If the listed class is plain, resolution is a probe.
 *
 * @param final - Whether this is the last attempt
 * @param controller - Whether the final attempt must resolve a controller
 * @returns Whether no further probe is needed
 */
function bindOverriddenInstance(
  container: IContainer,
  token: string,
  target: Constructor,
  resolver: BindingResolver,
  final = false,
  controller = false,
): boolean {
  let instance: unknown;
  try {
    instance = container.resolve<unknown>(token);
  } catch (error) {
    const needsScope = error instanceof Error && error.name === 'ScopeRequiredError';
    if (!carriesInterceptedMethods(target)) {
      if (final && controller) throw error;
      return final || needsScope;
    }
    if (needsScope) {
      throw new DecoratorScopedOverrideError(
        `Request-scoped token '${token}' overrides ${className(target)}, which has intercepted ` +
          "methods. Remove the override and let DecoratorPlugin register the class with scope 'scoped'; each instance resolved in a scope is then bound.",
      );
    }
    if (!final && error instanceof Error && error.name === 'ContainerValidationError') {
      return false;
    }
    throw error;
  }
  bindIfDecoratedInstance(instance, target, resolver);
  return true;
}

class DecoratorScopedOverrideError extends Error {
  override readonly name = 'DecoratorScopedOverrideError';
}

type DeferredBinding = {
  readonly token: string;
  readonly target: Constructor;
  readonly controller: boolean;
};

/**
 * Probes plain overrides after DI closes. Decorated overrides retry in
 * onInit, where a controller's unresolved graph can still defer to DI's
 * bootstrap validation.
 */
function retryDeferredBindings(
  ctx: IPluginContext,
  deferred: readonly DeferredBinding[],
  resolver: BindingResolver,
): void {
  const container = ctx.container;
  if (container === undefined) return;
  for (const { token, target, controller } of deferred) {
    if (
      !carriesInterceptedMethods(target) ||
      !bindOverriddenInstance(container, token, target, resolver, !controller)
    ) {
      afterContainerCloses(ctx, () => {
        bindOverriddenInstance(container, token, target, resolver, true, controller);
      });
    }
  }
}

/** Queues a bootstrap check after the close hook that DiPlugin appends. */
function afterContainerCloses(ctx: IPluginContext, check: () => void): void {
  ctx.lifecycle.onBootstrap(() => {
    ctx.lifecycle.onBootstrap(check);
  });
}

/** Registers class recipes with explicit optional dependencies and class aliases. */
function registerInContainer(
  ctx: IPluginContext,
  target: Constructor,
  meta: ServiceMetadata | undefined,
  resolver: BindingResolver,
  deferredBindings: DeferredBinding[],
  controller = false,
): void {
  const container = ctx.container;
  if (container === undefined) return;
  const token = serviceToken(meta, target);
  const inject = meta?.inject;
  const optional = effectiveOptional(target, inject);
  const opts: ProviderOptions | undefined = controller
    ? { scope: 'singleton' }
    : meta?.scope !== undefined
      ? { scope: meta.scope }
      : undefined;
  // The class alias: resolves THROUGH the token, and binds the value when the
  // class carries intercepted methods, so both tokens resolve to one bound
  // instance. The container merges a token's and a class's entries into one
  // instance only for `useClass`; a `useFactory` under both would build two.
  const alias = {
    useFactory: (value: unknown) => bindIfDecoratedInstance(value, target, resolver),
    inject: [token],
  };
  if (container.has(token)) {
    // Test overrides and previously registered services retain their identity.
    if (!container.has(target)) container.register(target, alias, opts);
    if (!bindOverriddenInstance(container, token, target, resolver)) {
      deferredBindings.push({ token, target, controller });
    }
    return;
  }
  assertConstructorTokens(target, inject);
  const injectEntries =
    inject === undefined
      ? undefined
      : inject.map((token, index) =>
          optional.has(index) ? { token, optional: true as const } : token,
        );
  if (carriesInterceptedMethods(target)) {
    // A factory, not `useClass`: the ONE instance the factory builds is bound
    // before any token can resolve it. The class entry is the alias above,
    // which resolves through the token.
    container.register(
      token,
      {
        useFactory: (...deps: never[]) =>
          bindIfDecoratedInstance(
            new (target as new (...args: unknown[]) => unknown)(...deps),
            target,
            resolver,
          ),
        ...(injectEntries === undefined ? {} : { inject: injectEntries }),
      },
      opts,
    );
    container.register(target, alias, opts);
    return;
  }
  const provider: ClassProvider<unknown> = {
    useClass: target,
    ...(injectEntries === undefined ? {} : { inject: injectEntries }),
  };
  container.register(token, provider, opts);
  container.register(target, provider, opts);
}

/**
 * Instantiates a class. Prefers the DI container (when the class is
 * registered), falls back to constructor injection resolved from the service
 * registry, then to a no-argument constructor.
 *
 * The container lookup deliberately does NOT require service metadata. A
 * `@Controller` carries no `@Injectable`, so requiring it sent every
 * constructor-injected controller down the registry path even in a DI
 * application — where its dependencies live in the container, not the registry,
 * so construction failed outright. `serviceToken` already defaults to the class
 * name, which is the token `registerInContainer` registered it under.
 */
function resolveClassInstance(
  target: Constructor,
  ctx: IPluginContext,
  listed?: ReadonlyMap<string, Constructor>,
): unknown {
  const meta = metadataStore.getService(target);
  const token = serviceToken(meta, target);
  const container = ctx.container;
  if (container !== undefined && container.has(token)) {
    return container.resolve<unknown>(token);
  }
  if (ctx.services.has(token)) {
    return ctx.services.get<object>(token);
  }
  const inject = meta?.inject;
  assertConstructorTokens(target, inject);
  const optional = effectiveOptional(target, inject);
  const deps = (inject ?? []).map((dependency, index) => {
    if (typeof dependency !== 'string') {
      throw new TypeError(
        `${className(target)} injects '${providedName(dependency)}', a typed token which only a DI container resolves; register DiPlugin before DecoratorPlugin`,
      );
    }
    if (!ctx.services.has(dependency)) {
      if (optional.has(index)) {
        if (listed?.has(dependency)) {
          ctx.logger?.warn('Optional dependency is listed later and will be undefined', {
            class: className(target),
            dependency,
            hint: 'List the service before the class, or register DiPlugin.',
          });
        }
        return undefined;
      }
      explainRegistryDependency(ctx, listed, target, token, dependency);
    }
    return ctx.services.get<object>(dependency);
  });
  return new (target as new (...args: unknown[]) => unknown)(...deps);
}

function instantiate(
  target: Constructor,
  ctx: IPluginContext,
  resolver: BindingResolver,
  listed?: ReadonlyMap<string, Constructor>,
): unknown {
  // A registry instance an application registered itself, and every instance
  // the plugin constructs, is bound here; a container-resolved instance
  // arrives already bound by its provider factory and the bind is a no-op.
  return bindIfDecoratedInstance(resolveClassInstance(target, ctx, listed), target, resolver);
}

/**
 * Registers a service class — with the DI container when present, otherwise
 * instantiated directly and registered in the service registry.
 */
function registerService(
  ctx: IPluginContext,
  target: Constructor,
  resolver: BindingResolver,
  deferredBindings: DeferredBinding[],
  registryBindings: Map<Constructor, DeferredBinding>,
  listed: ReadonlyMap<string, Constructor>,
  controller = false,
): void {
  const meta = metadataStore.getService(target);
  // Preserve the existing requirement for services with no @Inject list,
  // including services backed by an override.
  if (meta?.inject === undefined) assertConstructorTokens(target, undefined);
  const token = serviceToken(meta, target);
  if (ctx.container !== undefined) {
    registerInContainer(ctx, target, meta, resolver, deferredBindings, controller);
    return;
  }
  if (ctx.services.has(token)) {
    let instance: object;
    try {
      instance = ctx.services.get<object>(token);
    } catch {
      registryBindings.set(target, { token, target, controller: false });
      return;
    }
    bindIfDecoratedInstance(instance, target, resolver);
    return;
  }
  assertRegistryScope(className(target), meta?.scope);
  const instance = instantiate(target, ctx, resolver, listed);
  ctx.services.register<object>(token, instance as object);
}

/**
 * Writes what `@HttpCode`, `@ResponseHeader` and `@Redirect` declared onto the
 * response builder.
 *
 * Every value here was validated at `register()`, so the runtime's own header
 * check cannot reject one — which matters because this runs per request, inside
 * the handler wrapper, where a `TypeError` from `Headers.set` would answer
 * `500` on every request to the route.
 *
 * The writes are not undone if the handler then THROWS: the error response
 * keeps the declared headers that do not describe the body (and a `@Redirect` route's `Location`, which no
 * client follows at a `5xx`) while `errorHandler` replaces the status. That is
 * deliberate rather than overlooked — `IResponse` offers no way to remove a
 * header, and buffering the writes until the handler returned would put them
 * after the method, which §3.1 establishes would silently invert the
 * `HandlerResult`-wins precedence.
 */
function applyResponseShaping(response: IResponse, shaping: ResponseShaping): void {
  if (shaping.status !== undefined) {
    response.status(shaping.status);
  }
  if (shaping.location !== undefined) {
    response.header('location', shaping.location);
  }
  for (const header of shaping.headers) {
    response.header(header.name, header.value);
  }
}

/** Binds the actual instance method, including constructor-installed overrides. */
function bindControllerMethod(
  target: Constructor,
  instance: unknown,
  handlerName: string,
): (...args: unknown[]) => unknown {
  const fn = (instance as Record<string, unknown>)[handlerName];
  if (typeof fn !== 'function') {
    // The class-position record (`CLASS_POSITION_KEY`) names no member, and
    // its NUL byte must never reach a message: name the class and the
    // position instead of the reserved key.
    const named =
      handlerName === CLASS_POSITION_KEY
        ? `${className(target)} (class position)`
        : `'${handlerName}'`;
    throw new Error(`Handler ${named} is not a method on the controller instance.`);
  }
  return fn.bind(instance) as (...args: unknown[]) => unknown;
}

class UnsupportedReturnValueError extends Error {
  override name = 'UnsupportedReturnValueError';
}

/** Also recognizes Response implementations from another realm. */
function isWebResponse(value: object): boolean {
  return (
    value instanceof Response ||
    ('status' in value &&
      typeof value.status === 'number' &&
      'headers' in value &&
      typeof value.headers === 'object' &&
      'arrayBuffer' in value &&
      typeof value.arrayBuffer === 'function' &&
      'text' in value &&
      typeof value.text === 'function')
  );
}

function unsupportedReturnKind(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  if (isWebResponse(value)) return 'Response';
  if (ArrayBuffer.isView(value)) return value.constructor.name;
  if (value instanceof ArrayBuffer) return 'ArrayBuffer';
  if (value instanceof Blob) return 'Blob';
  if (value instanceof ReadableStream) return 'ReadableStream';
  if (
    typeof (value as { pipe?: unknown }).pipe === 'function' &&
    ('_readableState' in value || typeof (value as { on?: unknown }).on === 'function')
  ) {
    return 'Node stream';
  }
  return undefined;
}

/**
 * Builds the route handler wrapper: resolves decorator parameters, applies the
 * declared response shaping, calls the controller method, and serializes the
 * return value (unless the method already returned a `HandlerResult`). A method
 * that returns nothing answers with an empty body and no media type.
 *
 * The shaping is written BEFORE the method is invoked, and both halves of that
 * position are load-bearing. Writing before the `isHandlerResult` test is what
 * makes `@Render` work with a status: the render branch answers
 * `ctx.response.html(...)` on a builder that already carries it, so a rendered
 * `201` needs no special case. Writing before the METHOD is what makes a
 * returned `HandlerResult` win: the handler's own `ctx.response.status(202)`
 * overwrites the decorator's value, which is the more specific statement.
 * Moving the write after the method would satisfy the first and silently invert
 * the second.
 */
function createHandler(
  target: Constructor,
  instance: unknown,
  handlerName: string,
  params: readonly ParameterMetadata[],
  render?: RenderRoute,
  shaping?: ResponseShaping,
  resolveInstance?: () => unknown,
  declaresResponse = false,
): RouteHandler {
  let deferredMethod: ((...args: unknown[]) => unknown) | undefined;
  const method =
    resolveInstance === undefined
      ? bindControllerMethod(target, instance, handlerName)
      : (...args: unknown[]): unknown => {
          deferredMethod ??= bindControllerMethod(target, resolveInstance(), handlerName);
          return deferredMethod(...args);
        };
  const handler: RouteHandler = async (ctx) => {
    const args = await resolveParameters(ctx, params);
    if (shaping !== undefined) {
      applyResponseShaping(ctx.response, shaping);
    }
    const result = await method(...args);
    if (isHandlerResult(result)) {
      return result;
    }
    const unsupported = unsupportedReturnKind(result);
    if (unsupported !== undefined) {
      throw new UnsupportedReturnValueError(
        `${memberLabel(target, handlerName)} returned ${unsupported}. Take the context with @Params(Ctx()) and return ctx.response.send(bytes) with a Uint8Array or ctx.response.stream(body) with a ReadableStream<Uint8Array>.`,
      );
    }
    if (render === undefined) {
      // The method already answered through `ctx.response`: keep that answer. The
      // public response type does not declare `ended`.
      if (result === undefined && (ctx.response as { readonly ended?: unknown }).ended === true) {
        return { __handlerResult: true };
      }
      // Nothing to serialize: an empty body, without a JSON media type. A
      // declared response still goes through `json()`, which checks it.
      if (result === undefined && !declaresResponse) return ctx.response.send();
      return ctx.response.json(result);
    }
    // The render branch: the engine is resolved per request through the same
    // resolveViewEngine lookup renderView uses — the registry's
    // CAPABILITIES.VIEW, else the DI container's — and renders the handler's
    // returned props bag, so a replacement provider registered under the token
    // is honored exactly like it is for renderView. The answer is HTML —
    // never JSON.
    const engine = resolveViewEngine(ctx.services);
    if (engine === undefined) {
      throw new Error('@Render route has no CAPABILITIES.VIEW provider for this request.');
    }
    return ctx.response.html(await engine.render(render.view, result));
  };
  // Brand the HANDLER, not a middleware: a documentation generator reads the
  // declared success status off `RouteInfo.definition.handler`, and a decorated
  // route may carry no middleware at all — a synthetic one purely to hold the
  // brand would add a pipeline entry that does nothing. Headers are not
  // branded (see `@ResponseHeader`'s JSDoc for why they are not derivable).
  return shaping?.status === undefined
    ? handler
    : withResponseMetadata(handler, { status: shaping.status });
}

/** The render pairing a route carries when it is decorated with `@Render`. */
interface RenderRoute {
  readonly view: Component<unknown>;
}

/**
 * Names a route the way every register-time refusal in this package names it:
 * verb, resolved path, and the class and method that declared it.
 *
 * One helper rather than a template literal per refusal, so the wording cannot
 * drift between the `@Render` refusal and the response-shaping ones.
 *
 * @param target - The controller class
 * @param route - The route metadata
 * @param fullPath - The resolved router path
 * @returns A label of the form `Route GET /orders (OrderController.create)`
 */
function routeLabel(target: Constructor, route: RouteMetadata, fullPath: string): string {
  return `Route ${route.method} ${fullPath} (${memberLabel(target, route.handler)})`;
}

/**
 * Whether a view engine can be resolved at `register()`: the shared
 * `resolveViewEngine` lookup, whose errors propagate, except a
 * `ContainerValidationError` from a DI container that is still open (the
 * engine's dependencies register later), which counts as present and is
 * resolved once more after the container closes, during bootstrap.
 *
 * @param ctx - The plugin context
 * @returns `true` when an engine exists
 */
function viewEngineResolvable(ctx: IPluginContext): boolean {
  try {
    return resolveViewEngine(ctx.services) !== undefined;
  } catch (error) {
    // Read the named error contract without a runtime import of another plugin.
    if (!(error instanceof Error) || error.name !== 'ContainerValidationError') throw error;
    // The engine still has to be buildable: resolve it again once the container
    // has closed. DiPlugin closes it from a hook its own `onBootstrap` hook adds.
    // This branch runs only when the container already existed at this
    // plugin's `register()`, so DiPlugin registered first and its outer hook is
    // queued ahead of the one below; the nested hook here therefore runs after
    // that close, and a throwing constructor fails the start.
    ctx.lifecycle.onBootstrap(() => {
      ctx.lifecycle.onBootstrap(() => {
        resolveViewEngine(ctx.services);
      });
    });
    return true;
  }
}

/**
 * Refuses a rendered route whose application registered no
 * `CAPABILITIES.VIEW` provider, naming the controller, the handler, and both
 * remedies.
 *
 * Throws rather than warns — deliberately diverging from the `@ValidateBody`
 * arm above, and the divergence has a reason: that decorator shipped inert in
 * M9 (so turning the released no-op into a startup crash is a worse failure
 * than a warning) and an application may legitimately want only its OpenAPI
 * description. `@Render` is new surface with no released behaviour to
 * preserve, and its absent-provider failure mode is serving JSON where the
 * author asked for HTML — a silently wrong content type. Called once per
 * rendered route at `register()`, so an application with no rendered route
 * needs no view plugin at all.
 */
function requireViewEngine(
  hasViewEngine: boolean,
  target: Constructor,
  route: RouteMetadata,
  fullPath: string,
): void {
  if (!hasViewEngine) {
    throw new Error(
      `${routeLabel(target, route, fullPath)} is decorated ` +
        'with @Render, but no CAPABILITIES.VIEW provider is registered. Register ViewPlugin ' +
        'from @setu-ts/view-plugin (or any other provider of CAPABILITIES.VIEW) so the route ' +
        'can answer HTML instead of JSON.',
    );
  }
}

/**
 * Appends the idempotency middleware for a `@Idempotent` route after every
 * band of its chain except the `@UseMiddleware` `position: 'after-idempotency'`
 * band (M109a §3.9), refusing a safe-method route and a missing provider at
 * `register()`.
 */
function appendIdempotencyMiddleware(
  target: Constructor,
  route: RouteMetadata,
  fullPath: string,
  middleware: MiddlewareFunction[],
  idempotency: IIdempotencyService | undefined,
): void {
  if (route.idempotent === undefined) {
    return;
  }
  const method = route.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    throw new Error(
      `${routeLabel(
        target,
        route,
        fullPath,
      )} is decorated with @Idempotent, but ${method} is a safe ` +
        'method; idempotency keys apply to unsafe methods only.',
    );
  }
  if (idempotency === undefined) {
    throw new Error(
      `${routeLabel(target, route, fullPath)} is decorated with @Idempotent, but no ` +
        'CAPABILITIES.IDEMPOTENCY provider is registered. Register IdempotencyPlugin from ' +
        '@setu-ts/idempotency-plugin (or another provider of CAPABILITIES.IDEMPOTENCY).',
    );
  }
  middleware.push(idempotency.middleware(route.idempotent));
}

class DecoratorCapabilityError extends Error {
  override readonly name = 'DecoratorCapabilityError';
}

/** The cache-with-read-through remedy a `@Cacheable` refusal names. */
const CACHEABLE_PROVIDER_REMEDY =
  'To reuse an application-built store — ' +
  'a Workers KV binding, for instance — register it as a NAMED cache: CachePlugin({ name: ' +
  "'<name>', store: { type: 'custom', store } }) and point @Cacheable({ cache: '<name>' }) " +
  'at it.';

/**
 * Refuses one decorated method whose capability provider is absent, or whose
 * provider exists but lacks the member the decorator calls.
 *
 * The refusal names the class, the method, the token and the plugin to
 * register — the precedent `@Idempotent` and `@Render` set — and never
 * silently leaves a decorated method to run without its decoration.
 *
 * @param ctx - The plugin context
 * @param token - The capability token the decorator reads
 * @param members - The functions the provider must carry (one check each)
 * @param label - `ClassName.methodName`
 * @param decorator - The decorator's name, for the message
 * @param plugin - The first-party plugin to register, for the message
 * @param pkg - The package that ships the plugin, for the message
 * @param remedy - An extra sentence naming the way out, when one exists
 * @param deferred - Member checks to retry after the DI container closes
 * @throws {DecoratorCapabilityError} When the provider cannot serve the decorator
 */
function requireProviderFor(
  ctx: IPluginContext,
  token: string,
  members: readonly string[],
  label: string,
  decorator: string,
  plugin: string,
  pkg: string,
  remedy: string | undefined,
  deferred?: Array<() => void>,
): void {
  const found = providerFor(ctx, token);
  if (found.state === 'absent') {
    throw new DecoratorCapabilityError(
      `${label} is decorated with ${decorator}, but no provider for '${token}' is ` +
        `registered. Register ${plugin} from '${pkg}' (or another provider of '${token}').` +
        (remedy === undefined ? '' : ` ${remedy}`),
    );
  }
  if (found.state === 'scoped') {
    throw new DecoratorCapabilityError(
      `${label} is decorated with ${decorator}, but '${token}' requires a request scope. ` +
        'A decorator capability must be a singleton or registry provider.',
      { cause: found.cause },
    );
  }
  if (found.state === 'unresolved') {
    if (deferred !== undefined) {
      deferred.push(() =>
        requireProviderFor(ctx, token, members, label, decorator, plugin, pkg, remedy),
      );
      return;
    }
    throw new DecoratorCapabilityError(
      `${label} is decorated with ${decorator}, but the provider for '${token}' could not be resolved.`,
      { cause: found.cause },
    );
  }
  const provider = found.provider as Record<string, unknown> | null | undefined;
  for (const member of members) {
    if (typeof provider?.[member] !== 'function') {
      throw new DecoratorCapabilityError(
        `${label} is decorated with ${decorator}, but the provider registered for ` +
          `'${token}' does not implement ${member}(). The decorator calls the SAME ` +
          `method an application calls by hand, so a provider without it would ` +
          `silently run undecorated.` +
          (remedy === undefined ? '' : ` ${remedy}`),
      );
    }
  }
}

/**
 * The start-time walk over the registered classes' decorator metadata: every
 * `@Transactional`, `@Cacheable`, `@CacheEvict` and `@Retryable` must find the
 * provider it calls, under its own token, no method may carry the SAME
 * interceptor decorator twice, and every recorded `@Retryable` policy must
 * survive a synchronous `wrap` probe against that provider.
 *
 * Runs in `onInit` — after every plugin has registered, so a named
 * `database.<name>` / `cache.<name>` token registered after `DecoratorPlugin`
 * is still seen. DI providers that still cannot be resolved are retried
 * after the container closes.
 *
 * @param ctx - The plugin context
 * @param classes - Every class the plugin registered (services, controllers,
 *   policies, ingress classes, and `@Module` factory products' classes)
 * @param deferred - Member checks to retry after the DI container closes
 * @throws {Error} Naming the class, the method, the token and the plugin
 */
function assertDecoratedCapabilities(
  ctx: IPluginContext,
  classes: readonly Constructor[],
  deferred: Array<() => void> | undefined,
): void {
  for (const target of classes) {
    // Inherited decorated methods included: a subclass instance reaches its
    // base's replacement, which reads the same capabilities.
    for (const { owner, name: handler, meta } of interceptedMethodsOf(target)) {
      // An inherited decoration names where it is declared: a subclass's
      // undecorated override must not read as the decorated one.
      const label =
        owner === target
          ? `${memberLabel(target, handler)}`
          : `${memberLabel(target, handler)} (declared on ${className(owner)})`;
      const transactional = meta.transactional;
      if (transactional !== undefined) {
        refuseRepeatedDecorator(label, transactional.length, '@Transactional');
        const [options] = transactional;
        if (options !== undefined) {
          requireProviderFor(
            ctx,
            options.database === undefined
              ? CAPABILITIES.DATABASE
              : createCapabilityToken(`database.${options.database}`),
            ['transaction'],
            label,
            '@Transactional',
            'DatabasePlugin',
            '@setu-ts/database-plugin',
            undefined,
            deferred,
          );
        }
      }
      const cacheable = meta.cacheable;
      if (cacheable !== undefined) {
        refuseRepeatedDecorator(label, cacheable.length, '@Cacheable');
        const [options] = cacheable;
        if (options !== undefined) {
          refuseNonFunctionKey(label, '@Cacheable', options.key);
          requireProviderFor(
            ctx,
            options.cache === undefined
              ? CAPABILITIES.CACHE
              : createCapabilityToken(`cache.${options.cache}`),
            ['getOrSet'],
            label,
            '@Cacheable',
            'CachePlugin',
            '@setu-ts/cache-plugin',
            CACHEABLE_PROVIDER_REMEDY,
            deferred,
          );
        }
      }
      const evict = meta.cacheEvict;
      if (evict !== undefined) {
        refuseRepeatedDecorator(label, evict.length, '@CacheEvict');
        const [options] = evict;
        if (options !== undefined) {
          const hasKey = 'key' in options && options.key !== undefined;
          if (hasKey) refuseNonFunctionKey(label, '@CacheEvict', options.key);
          const hasAllEntries = 'allEntries' in options && options.allEntries === true;
          if (hasKey === hasAllEntries) {
            throw new Error(
              `${label} is decorated with @CacheEvict, but exactly one of 'key' and ` +
                `'allEntries' is required; ${hasKey ? 'both are set.' : 'neither is set.'}`,
            );
          }
          requireProviderFor(
            ctx,
            options.cache === undefined
              ? CAPABILITIES.CACHE
              : createCapabilityToken(`cache.${options.cache}`),
            ['delete', 'clear'],
            label,
            '@CacheEvict',
            'CachePlugin',
            '@setu-ts/cache-plugin',
            undefined,
            deferred,
          );
        }
      }
      const retryable = meta.retryable;
      if (retryable !== undefined) {
        refuseRepeatedDecorator(label, retryable.length, '@Retryable');
        // The partial policy merges over the plugin's `defaultRetry` inside
        // `ResilienceService#wrap` — the one merge seam a hand-written wrap
        // call passes through too.
        requireProviderFor(
          ctx,
          CAPABILITIES.RESILIENCE,
          ['wrap'],
          label,
          '@Retryable',
          'ResiliencePlugin',
          '@setu-ts/resilience-plugin',
          undefined,
          deferred,
        );
        // A recorded policy is refused at START, not on the first call: probe
        // it through the provider's own `wrap` (validation is synchronous;
        // the returned callable is never invoked, so no application code
        // runs). While the provider is still unresolved the deferred
        // re-check above owns the presence refusal, and the probe rides along
        // with it.
        const found = providerFor(ctx, CAPABILITIES.RESILIENCE);
        if (found.state === 'resolved') {
          refuseInvalidRetryPolicies(label, found.provider as IResilienceService, retryable);
        } else if (deferred !== undefined) {
          deferred.push(() => {
            const late = providerFor(ctx, CAPABILITIES.RESILIENCE);
            if (late.state === 'resolved') {
              refuseInvalidRetryPolicies(label, late.provider as IResilienceService, retryable);
            }
          });
        }
      }
    }
  }
}

/**
 * Runs each recorded `@Retryable` policy through the provider's own `wrap`
 * once, so a policy `wrap` would refuse — an out-of-range field, or a bare
 * `@Retryable()` with no `defaultRetry` configured — refuses start instead of
 * the first call. `wrap` validates the merged policy synchronously; the
 * returned callable is never invoked, so the probe runs no application code.
 *
 * @param label - `ClassName.methodName`
 * @param resilience - The resolved resilience provider
 * @param policies - The recorded `retry` values, in application order
 * @throws {Error} Naming the class, the method and the refusal
 */
function refuseInvalidRetryPolicies(
  label: string,
  resilience: IResilienceService,
  policies: readonly (boolean | Partial<RetryPolicy>)[],
): void {
  for (const retry of policies) {
    try {
      resilience.wrap(() => Promise.resolve(undefined), { retry });
    } catch (error) {
      throw new Error(
        `${label} is decorated with @Retryable, but its policy was refused: ` +
          `${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }
}

/**
 * Refuses a `key` option that is not a function — reachable only from
 * JavaScript, where `@CacheEvict({ key: 'report:1' })` would otherwise run
 * the method, then fail to build the key and leave the stale entry.
 *
 * @param label - `ClassName.methodName`
 * @param decorator - The decorator's name, for the message
 * @param key - The declared `key` option
 * @throws {Error} When `key` is not a function
 */
function refuseNonFunctionKey(label: string, decorator: string, key: unknown): void {
  if (typeof key !== 'function') {
    throw new Error(
      `${label} is decorated with ${decorator}, but its 'key' is not a function; ` +
        'declare key as a function of the method arguments that returns the cache key.',
    );
  }
}

/**
 * Refuses a method carrying the SAME interceptor decorator more than once:
 * each application REPLACES the method with its own wrapper, so a second
 * application would silently leave only the outermost one running.
 * Different decorators stacked (`@Transactional` + `@Cacheable`) compose
 * bottom-up and stay allowed.
 *
 * @param label - `ClassName.methodName`
 * @param applications - How many times the decorator was applied
 * @param decorator - The decorator's name, for the message
 * @throws {Error} When `applications` is greater than one
 */
function refuseRepeatedDecorator(label: string, applications: number, decorator: string): void {
  if (applications > 1) {
    throw new Error(
      `${label} carries ${applications} ${decorator} decorators; a method can carry each ` +
        'interceptor decorator at most once (stack DIFFERENT decorators to compose them).',
    );
  }
}

/**
 * Composes the post-authorization route middleware (class then method). The
 * entries are {@linkcode MiddlewareEntry}s: functions run as-is, capability
 * tokens become slots the plugin resolves once per application at `onInit`.
 */
function composeMiddleware(ctrl: ControllerMetadata, route: RouteMetadata): MiddlewareEntry[] {
  return [
    ...ctrl.interceptors,
    ...route.interceptors,
    ...ctrl.middleware,
    ...route.middleware,
    ...ctrl.filters,
    ...route.filters,
  ];
}

/** Composes guards, which deliberately precede declarative authorization. */
function composeGuards(ctrl: ControllerMetadata, route: RouteMetadata): MiddlewareEntry[] {
  return [...ctrl.guards, ...route.guards];
}

/** Resolves a route's method-overriding-class authorization declarations. */
function effectiveRestrictions(
  ctrlMeta: ControllerMetadata,
  route: RouteMetadata,
): {
  readonly roles: readonly string[] | undefined;
  readonly permissions: readonly string[] | undefined;
} {
  return {
    roles: route.roles ?? ctrlMeta.roles,
    permissions: route.permissions ?? ctrlMeta.permissions,
  };
}

/** Builds the response-schema map from `@ApiResponse` metadata, if any. */
function buildResponseSchemas(route: RouteMetadata): Record<number, unknown> | undefined {
  const responses = route.openapi?.responses;
  if (responses === undefined) {
    return undefined;
  }
  const out: Record<number, unknown> = {};
  for (const [status, value] of Object.entries(responses)) {
    const code = Number(status);
    if (!Number.isNaN(code)) {
      out[code] = value;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Whether a route declares a schema for one of its successful answers. */
function declaresResponseSchema(route: RouteMetadata): boolean {
  return Object.entries(route.openapi?.responses ?? {}).some(
    ([status, response]) =>
      status.startsWith('2') && (response as { readonly schema?: unknown }).schema !== undefined,
  );
}

/**
 * Builds the {@linkcode RouteSchema} from validation and OpenAPI metadata.
 * Returns `undefined` when no schema-relevant metadata is present.
 *
 * An unrestricted `@Public` route carries an empty `security` array, the
 * OpenAPI marker that opts out of a document-level requirement. When roles or
 * permissions are enforced, that marker is omitted so their branded
 * middleware derives the truthful requirement. Roles and permissions are not
 * otherwise mapped: a role is not a security scheme, and the plugin cannot
 * infer which declared scheme grants it without inventing a name.
 */
function buildRouteSchema(
  ctrl: ControllerMetadata,
  route: RouteMetadata,
  enforceRoles: boolean,
  requiresPolicyPrincipal: boolean,
): RouteSchema | undefined {
  const schema = route.schema;
  const tags = [...new Set([...ctrl.tags, ...(route.openapi?.tags ?? [])])];
  const summary = route.openapi?.summary;
  const operationId = route.openapi?.operationId;
  const description = route.openapi?.description;
  const deprecated = route.openapi?.deprecated;
  const excludeFromDocument = route.openapi?.excludeFromDocument;
  const response = buildResponseSchemas(route);
  const hasSchema = schema !== undefined;
  const hasTags = tags.length > 0;
  const restrictions = effectiveRestrictions(ctrl, route);
  // A `@RequirePolicy` whose ability requires a signed-in principal is enforcement too,
  // independent of `enforceRoles` (M110a §3.10): its branded middleware derives
  // the requirement, so the public marker would contradict it.
  const isPublic =
    route.isPublic === true &&
    !requiresPolicyPrincipal &&
    (!enforceRoles || (restrictions.roles === undefined && restrictions.permissions === undefined));
  if (
    !hasSchema &&
    !hasTags &&
    summary === undefined &&
    operationId === undefined &&
    description === undefined &&
    deprecated !== true &&
    excludeFromDocument !== true &&
    response === undefined &&
    !isPublic
  ) {
    return undefined;
  }
  return {
    ...(schema?.body !== undefined ? { body: schema.body } : {}),
    ...(schema?.query !== undefined ? { query: schema.query } : {}),
    ...(schema?.params !== undefined ? { params: schema.params } : {}),
    ...(hasTags ? { tags } : {}),
    ...(summary !== undefined ? { summary } : {}),
    ...(operationId !== undefined ? { operationId } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(deprecated === true ? { deprecated: true } : {}),
    ...(excludeFromDocument === true ? { excludeFromDocument: true } : {}),
    ...(response !== undefined ? { response } : {}),
    ...(isPublic ? { security: [] } : {}),
  };
}

/**
 * The validation targets a `@ValidateXxx` decorator can produce, in schema
 * order. `RouteSchema` has no `cookies` key, so headers/cookies are never
 * decorator-enforced.
 */
const DECORATOR_SCHEMA_TARGETS = ['body', 'query', 'params'] as const;

/** A present schema target with the schema attached to it. */
interface SchemaTarget {
  readonly target: ValidationTarget;
  readonly schema: unknown;
  /** Present only for a body validator opted into form bodies. */
  readonly options?: ValidationMiddlewareOptions;
}

/**
 * Returns the validation targets present on a route's schema, in schema
 * order. Empty when the route carries no validation schema at all.
 */
function enforcedTargets(route: RouteMetadata): SchemaTarget[] {
  const schema = route.schema;
  if (schema === undefined) {
    return [];
  }
  const out: SchemaTarget[] = [];
  for (const target of DECORATOR_SCHEMA_TARGETS) {
    const s = schema[target];
    if (s !== undefined) {
      out.push(
        target === 'body' && schema.bodyForms === true
          ? { target, schema: s, options: { forms: true } }
          : { target, schema: s },
      );
    }
  }
  return out;
}

/**
 * Warns that a route carries `@Roles`/`@Permissions` restrictions but no
 * `CAPABILITIES.AUTHORIZATION` provider is registered. The route still fails
 * CLOSED — its middleware answers `401` or `501` per request — so this is a signal
 * about availability, never a notice that the route is unguarded. One warning
 * per affected route, naming the restriction and both remedies.
 */
function warnUnenforcedRestrictions(
  ctx: IPluginContext,
  controller: Constructor,
  route: RouteMetadata,
  roles: readonly string[] | undefined,
  permissions: readonly string[] | undefined,
): void {
  if (ctx.logger === undefined) {
    return;
  }
  ctx.logger.warn(
    'Route declares @Roles/@Permissions restrictions but no authorization capability is registered; the route answers 401 to an anonymous caller and 501 to an authenticated one',
    {
      controller: className(controller),
      handler: route.handler,
      ...(roles !== undefined ? { roles: [...roles] } : {}),
      ...(permissions !== undefined ? { permissions: [...permissions] } : {}),
      hint:
        'Register an authorization provider under CAPABILITIES.AUTHORIZATION (e.g. ' +
        'AuthPlugin with rbac) to enforce them, or set enforceRoles: false on ' +
        'DecoratorPlugin to keep the metadata description-only.',
    },
  );
}

/**
 * Appends the enforcing authorization middleware for a route's effective
 * `@Roles`/`@Permissions` restrictions — roles first, so a route carrying
 * both is refused by the one that actually failed. Method-level metadata
 * overrides class-level metadata (the decorators' own documented precedence);
 * the union is never used.
 *
 * Called AFTER route guards and BEFORE interceptors, ordinary middleware,
 * filters, and validation. A guard's `401` still wins, while no later stage
 * can short-circuit a route before its declared restriction runs.
 *
 * The capability argument is the REGISTRATION-TIME view, used only to decide
 * whether the startup warning fires; the appended middleware re-resolves
 * `CAPABILITIES.AUTHORIZATION` per request, so a provider registered later is
 * honoured and the fail-closed refusal applies exactly while none exists.
 */
function appendAuthorizationMiddleware(
  ctx: IPluginContext,
  controller: Constructor,
  ctrlMeta: ControllerMetadata,
  route: RouteMetadata,
  middleware: MiddlewareFunction[],
  authorization: IAuthorizationService | undefined,
): void {
  const { roles, permissions } = effectiveRestrictions(ctrlMeta, route);
  if (roles === undefined && permissions === undefined) {
    return;
  }
  if (authorization === undefined) {
    warnUnenforcedRestrictions(ctx, controller, route, roles, permissions);
  }
  if (roles !== undefined) {
    middleware.push(createRolesMiddleware(roles));
  }
  if (permissions !== undefined) {
    middleware.push(createPermissionsMiddleware(permissions));
  }
}

/**
 * Warns that a route carries validation schemas but no
 * `CAPABILITIES.VALIDATION` provider is registered, so the schemas stay
 * description-only and are NOT enforced. One warning per affected route.
 *
 * Warns rather than throws, following M64's precedent: the decorators shipped
 * as inert in M9, an application may legitimately want only the OpenAPI
 * description, and turning a released no-op into a startup crash on upgrade is
 * a worse failure than a named warning.
 */
function warnUnenforcedSchemas(
  ctx: IPluginContext,
  controller: Constructor,
  route: RouteMetadata,
  targets: readonly SchemaTarget[],
): void {
  if (ctx.logger === undefined) {
    return;
  }
  ctx.logger.warn(
    'Route declares validation schemas but no validation capability is registered; they are description-only and NOT enforced',
    {
      controller: className(controller),
      handler: route.handler,
      targets: targets.map((t) => t.target),
      hint:
        'Register ValidationPlugin (or another CAPABILITIES.VALIDATION provider) to enforce ' +
        'them, or set enforceSchemas: false on DecoratorPlugin to silence this warning.',
    },
  );
}

/**
 * Appends the validation capability's enforcing middleware for each present
 * schema target, after guards, authorization checks, interceptors, middleware
 * and filters, and before idempotency and the handler, so guard `401`/`403` decisions still
 * precede any `400`. No-op when enforcement is off or the route has no
 * validation schema.
 */
function appendValidationMiddleware(
  ctx: IPluginContext,
  controller: Constructor,
  route: RouteMetadata,
  middleware: MiddlewareFunction[],
  validation: IValidationService | undefined,
): void {
  const targets = enforcedTargets(route);
  if (targets.length === 0) {
    return;
  }
  if (validation === undefined) {
    warnUnenforcedSchemas(ctx, controller, route, targets);
    return;
  }
  for (const { target, schema, options } of targets) {
    // The third argument is passed only when set, so a provider implementing the
    // two-parameter form of the contract sees exactly the call it always did.
    middleware.push(
      options === undefined
        ? validation.middleware(schema, target)
        : validation.middleware(schema, target, options),
    );
  }
}

/** Registers a single route on the router for the given HTTP method. */
function registerOnRouter(
  ctx: IPluginContext,
  method: HttpMethod,
  path: string,
  routeDef: RouteDefinition,
  label: string,
): void {
  try {
    switch (method) {
      case 'GET':
        ctx.router.get(path, routeDef);
        return;
      case 'POST':
        ctx.router.post(path, routeDef);
        return;
      case 'PUT':
        ctx.router.put(path, routeDef);
        return;
      case 'PATCH':
        ctx.router.patch(path, routeDef);
        return;
      case 'DELETE':
        ctx.router.delete(path, routeDef);
        return;
      case 'HEAD':
        ctx.router.head(path, routeDef);
        return;
      case 'OPTIONS':
        ctx.router.options(path, routeDef);
        return;
    }
  } catch (error) {
    if (!(error instanceof RouteRegistrationError)) throw error;
    throw new RouteRegistrationError(
      error.reason,
      error.method,
      error.path,
      `${label}: ${error.message}`,
      { cause: error },
    );
  }
}

/**
 * Warns about a class passed explicitly in `controllers` that carries no
 * `@Controller` metadata, because `registerController` skips it silently and
 * every one of its routes then answers 404 with nothing logged.
 *
 * The likeliest cause is two copies of this package in one process: decorators
 * write to the `metadataStore` of the copy the application imported, while this
 * plugin reads its own copy's store and finds it empty. The other cause is a
 * missing `@Controller`. Only the explicit list is checked — auto-discovery
 * filters to decorated classes already, so a discovered class is never a
 * developer mistake.
 */
function warnControllersWithoutMetadata(
  ctx: IPluginContext,
  controllers: readonly Constructor[],
): void {
  if (ctx.logger === undefined) {
    return;
  }
  for (const target of controllers) {
    if (!metadataStore.hasController(target)) {
      ctx.logger.warn('Controller has no @Controller metadata and registers no routes', {
        controller: className(target),
        hint:
          'Add @Controller(), or check that the application and DecoratorPlugin resolve to the ' +
          'same @setu-ts/decorator-plugin copy — decorators write to the metadata store of the ' +
          'copy that defines them.',
      });
    }
  }
}

/**
 * Warns once per decorated method of a listed controller that has guards,
 * params, a schema, an HTTP code, response headers, a redirect, or OpenAPI
 * data but no route binding: without a verb, none of it registers a route.
 * Methods with an ingress decorator, methods whose merged record inherits a
 * binding from a base class, and the class-position record are not warned.
 */
function warnDecoratedMethodsWithoutVerb(
  ctx: IPluginContext,
  controllers: readonly Constructor[],
): void {
  if (ctx.logger === undefined) {
    return;
  }
  for (const target of controllers) {
    if (!metadataStore.hasController(target)) {
      continue;
    }
    const ingressHandlers = new Set(
      metadataStore
        .getIngress(target)
        .filter((entry) => 'handler' in entry)
        .map((entry) => entry.handler),
    );
    for (const [handler, meta] of metadataStore.getMethods(target)) {
      if (
        handler === CLASS_POSITION_KEY ||
        meta.bindings.length > 0 ||
        ingressHandlers.has(handler) ||
        (meta.guards.length === 0 &&
          meta.params.length === 0 &&
          meta.schema === undefined &&
          meta.httpCode === undefined &&
          meta.responseHeaders === undefined &&
          meta.redirect === undefined &&
          meta.openapi === undefined)
      ) {
        continue;
      }
      ctx.logger.warn('Decorated method has no HTTP verb and registers no route', {
        controller: className(target),
        handler,
        hint: 'Add @Get(), @Post() or another verb, or remove the decorators.',
      });
    }
  }
}

/** Warns when declared handlers have no matching registration list. */
function warnCrossFamilyMisregistration(
  ctx: IPluginContext,
  controllers: readonly Constructor[],
  services: readonly Constructor[],
  policies: readonly Constructor[],
  ingress: readonly Constructor[],
): void {
  if (ctx.logger === undefined) return;
  const inControllers = new Set(controllers);
  const inIngress = new Set(ingress);
  const reported = new Set<Constructor>();
  const groups = [
    ['controller', controllers],
    ['service', services],
    ['policy', policies],
  ] as const;
  for (const [kind, targets] of groups) {
    for (const target of targets) {
      if (
        reported.has(target) ||
        inIngress.has(target) ||
        metadataStore.getIngress(target).length === 0
      ) {
        continue;
      }
      reported.add(target);
      ctx.logger.warn(
        `Class is registered as a ${kind} but carries non-HTTP ingress metadata; its ingress decorators are ignored`,
        {
          [kind]: className(target),
          hint:
            'List the class in `ingress` as well (or instead) to register its non-HTTP ingress ' +
            'handlers, or remove the ingress decorators.',
        },
      );
    }
  }
  for (const target of ingress) {
    if (inControllers.has(target)) {
      continue;
    }
    if (metadataStore.getRoutesFor(target).length > 0) {
      ctx.logger.warn(
        'Class is listed in `ingress` and carries HTTP route metadata but is not registered as a controller; its routes are not registered',
        {
          controller: className(target),
          hint:
            "List the class in `controllers` (or a `@Module`'s `controllers`) as well to " +
            'register its routes, or remove the HTTP route decorators.',
        },
      );
    }
  }
}

/**
 * Warns about custom parameters that no resolver can satisfy, which would
 * otherwise reach the handler as `undefined` and fail on first use with no
 * indication of the cause.
 *
 * Warns rather than throws: `resolveParameter` has always returned `undefined`
 * for an unregistered custom type, and an application may legitimately register
 * its resolvers after the plugin registers, in which case this reading is
 * stale. A warning names the problem without breaking that arrangement.
 */
function warnUnresolvableParameters(
  ctx: IPluginContext,
  target: Constructor,
  route: RouteMetadata,
): void {
  if (ctx.logger === undefined) {
    return;
  }
  for (const param of findUnresolvableParameters(route.params, ctx.container !== undefined)) {
    const service = classifyCustom(param).kind === 'service';
    ctx.logger.warn(
      service
        ? 'Decorated Service parameter cannot be resolved: the request will fail because no DI container is registered'
        : 'Decorated parameter cannot be resolved and will be undefined',
      {
        controller: className(target),
        handler: route.handler,
        parameterIndex: param.index,
        customType: param.customType ?? '(none)',
        hint: service
          ? 'Register DiPlugin to provide the DI container used by @Params(Service(...)).'
          : 'Register a resolver with registerParameterResolver() for this custom type. ' +
            'The built-in @Params(Ctx()) is unaffected by package duplication or version skew: ' +
            'its marker is process-global, and a duplicated copy fails earlier, at controller ' +
            'registration.',
      },
    );
  }
}

/**
 * Warns once for each `Param('<name>')` source whose name is in none of the
 * method's full paths: it is always `undefined`. Methods with a `*` path are not
 * checked, because a wildcard has a name of its own.
 */
function warnPathParametersNotInPath(
  ctx: IPluginContext,
  target: Constructor,
  routes: readonly RouteMetadata[],
  prefix: string,
): void {
  if (ctx.logger === undefined) return;
  const seen = new Set<string>();
  for (const route of routes) {
    if (seen.has(route.handler)) continue;
    seen.add(route.handler);
    const paths = routes
      .filter((other) => other.handler === route.handler)
      .map((other) => joinPaths(prefix, other.path));
    if (paths.some((path) => path.includes('*'))) continue;
    const names = new Set(
      paths
        .flatMap((path) => path.split('/'))
        .filter((segment) => segment.startsWith(':'))
        .map((segment) => segment.slice(1).replace(/\?$/, '')),
    );
    for (const param of route.params) {
      if (param.type !== 'param' || param.name === undefined || names.has(param.name)) continue;
      ctx.logger.warn('Path parameter is not in the route path and will be undefined', {
        controller: className(target),
        handler: route.handler,
        parameter: param.name,
        path: paths.join(', '),
      });
    }
  }
}

/**
 * Registers all routes for a controller: instantiates it, then for each
 * route metadata entry builds a {@linkcode RouteDefinition} (merging class-
 * and method-level middleware/schema) and registers it on the router.
 */
function registerController(
  ctx: IPluginContext,
  target: Constructor,
  resolver: BindingResolver,
  deferredBindings: DeferredBinding[],
  registryBindings: Map<Constructor, DeferredBinding>,
  validation: IValidationService | undefined,
  enforceSchemas: boolean,
  enforceRoles: boolean,
  authorization: IAuthorizationService | undefined,
  viewEngineAvailable: () => boolean,
  idempotency: IIdempotencyService | undefined,
  policies: IAuthorizationPolicyService | undefined,
  middlewareSlots: TokenMiddlewareSlot[],
): void {
  const ctrlMeta = metadataStore.getController(target);
  if (ctrlMeta === undefined) {
    return;
  }
  const meta = metadataStore.getService(target);
  const token = serviceToken(meta, target);
  const container = ctx.container;
  const overridden = container === undefined ? ctx.services.has(token) : container.has(token);
  if (container === undefined && !overridden) assertRegistryScope(className(target), meta?.scope);
  registerInContainer(ctx, target, meta, resolver, deferredBindings, true);
  let instance: unknown;
  let resolveInstance: (() => unknown) | undefined;
  try {
    instance = resolveClassInstance(target, ctx);
  } catch (error) {
    // DI closes only after compileAll succeeds: a graph validation failure
    // during bootstrap therefore comes from an open container. This also
    // covers controllers whose recipes were registered by an earlier plugin.
    // Read the named error contract without a runtime import of another plugin.
    const openGraph =
      container !== undefined &&
      error instanceof Error &&
      error.name === 'ContainerValidationError';
    const plainOverride = overridden && !carriesInterceptedMethods(target);
    if (!openGraph && !plainOverride) throw error;
    if (container === undefined) {
      registryBindings.set(target, { token, target, controller: true });
    } else if (
      plainOverride &&
      !deferredBindings.some((binding) => binding.target === target && binding.controller)
    ) {
      // A transient can resolve during the bind probe and fail during controller construction.
      deferredBindings.push({ token, target, controller: true });
    }
    instance = target.prototype;
    let resolved = false;
    let controller: unknown;
    resolveInstance = () => {
      if (!resolved) {
        controller = instantiate(target, ctx, resolver);
        resolved = true;
      }
      return controller;
    };
  }
  if (resolveInstance === undefined) bindIfDecoratedInstance(instance, target, resolver);
  const routes = metadataStore.getRoutesFor(target);
  warnPathParametersNotInPath(ctx, target, routes, ctrlMeta.path);
  const bindings = new Set<string>();
  const repeatedBindings = new Set<string>();
  for (const route of routes) {
    if (bindings.has(route.handler)) repeatedBindings.add(route.handler);
    bindings.add(route.handler);
  }
  for (const route of routes) {
    if (route.name !== undefined && repeatedBindings.has(route.handler)) {
      throw new TypeError(
        `@RouteName requires a single HTTP binding on ${target.name}.${route.handler}.`,
      );
    }
  }
  for (const route of routes) {
    // The version is a route property, not a path segment: the kernel applies
    // the application's versioning strategy (under `'uri'` it registers the
    // same `/v1/...` path this used to join here).
    const fullPath = joinPaths(ctrlMeta.path, route.path);
    // Register-time refusals name the route the way the configured strategy
    // serves it: with the version in the path under `'uri'`, without one
    // otherwise (`/users` under `'header'`/`'media-type'`). The router is the
    // one source of that rule.
    const labelPath = ctx.router.prefixesVersionsInPaths()
      ? joinPaths(ctrlMeta.version ?? '', fullPath)
      : fullPath;
    warnUnresolvableParameters(ctx, target, route);
    let render: RenderRoute | undefined;
    if (route.view !== undefined) {
      // Boot refusal only: the engine itself is resolved per request by the
      // render branch through resolveViewEngine, not snapshotted here.
      requireViewEngine(viewEngineAvailable(), target, route, labelPath);
      render = { view: route.view };
    }
    const shaping = validateResponseShaping(route, routeLabel(target, route, labelPath));
    const handler = createHandler(
      target,
      instance,
      route.handler,
      route.params,
      render,
      shaping,
      resolveInstance,
      declaresResponseSchema(route),
    );
    // D14: function entries pass through unchanged; a capability token entry
    // becomes a slot resolved once per application at `onInit`. The label is
    // what every token refusal names.
    const slotLabel = routeLabel(target, route, labelPath);
    const middleware: MiddlewareFunction[] = composeGuards(ctrlMeta, route).map((entry) =>
      createMiddlewareSlot(entry, middlewareSlots, slotLabel),
    );
    if (enforceRoles) {
      appendAuthorizationMiddleware(ctx, target, ctrlMeta, route, middleware, authorization);
    }
    // `@RequirePolicy` (M110a): after `@Roles`/`@Permissions`, before the
    // interceptor/middleware/filter band and validation. Always enforced —
    // `enforceRoles` governs only the role/permission metadata that shipped
    // inert before M89a; `@RequirePolicy` has no inert history to preserve.
    const requiresPolicyPrincipal = appendPolicyMiddleware(
      metadataStore,
      routeLabel(target, route, labelPath),
      route.policies ?? [],
      middleware,
      policies,
    );
    // `@ScopedRoles`/`@ScopedPermissions` (M110b): the same band, after
    // `@RequirePolicy`, and always enforced for the same reason.
    const requiresScopedPrincipal = appendScopedRbacMiddleware(
      routeLabel(target, route, labelPath),
      ctrlMeta,
      route,
      middleware,
      policies,
    );
    middleware.push(
      ...composeMiddleware(ctrlMeta, route).map((entry) =>
        createMiddlewareSlot(entry, middlewareSlots, slotLabel),
      ),
    );
    if (enforceSchemas) {
      appendValidationMiddleware(ctx, target, route, middleware, validation);
    }
    // Appended AFTER the validation band whether or not `enforceSchemas` is on,
    // so a `@ValidateBody` route always runs idempotency after every band
    // except the `position: 'after-idempotency'` middleware (M109a §3.9).
    appendIdempotencyMiddleware(target, route, labelPath, middleware, idempotency);
    // D13: `position: 'after-idempotency'` entries run after the idempotency
    // middleware — and on a route WITHOUT `@Idempotent`, at the same point
    // (after validation, before the handler). Class-level before method-level.
    for (const entry of [
      ...(ctrlMeta.middlewareAfterIdempotency ?? []),
      ...(route.middlewareAfterIdempotency ?? []),
    ]) {
      middleware.push(createMiddlewareSlot(entry, middlewareSlots, slotLabel));
    }
    if (route.mcpTool !== undefined) {
      middleware.push(
        withMcpToolMetadata((_ctx, next) => next(), {
          ...route.mcpTool,
          name: route.mcpTool.name ?? route.openapi?.operationId ?? route.handler,
        }),
      );
    }
    const schema = buildRouteSchema(
      ctrlMeta,
      route,
      enforceRoles,
      requiresPolicyPrincipal || requiresScopedPrincipal,
    );
    const routeDef: RouteDefinition = {
      handler,
      ...(middleware.length > 0 ? { middleware } : {}),
      ...(schema !== undefined ? { schema } : {}),
      ...(route.name !== undefined ? { name: route.name } : {}),
      ...(route.maxBodyBytes !== undefined ? { maxBodyBytes: route.maxBodyBytes } : {}),
      ...(ctrlMeta.version !== undefined ? { version: ctrlMeta.version } : {}),
    };
    registerOnRouter(ctx, route.method, fullPath, routeDef, routeLabel(target, route, labelPath));
  }
}

/** Replays custom decorator records against registered `DecoratorHandler`s. */
function replayCustomDecorators(ctx: IPluginContext): void {
  if (!ctx.services.has(CAPABILITIES.DECORATOR_HANDLER)) {
    return;
  }
  const handlers = ctx.services.getAll<{ name: string; handler: DecoratorHandler }>(
    CAPABILITIES.DECORATOR_HANDLER,
  );
  const byName = new Map<string, DecoratorHandler[]>();
  for (const h of handlers) {
    const list = byName.get(h.name) ?? [];
    list.push(h.handler);
    byName.set(h.name, list);
  }
  for (const record of metadataStore.getCustomDecorators()) {
    const list = byName.get(record.name);
    if (list === undefined) {
      continue;
    }
    for (const handler of list) {
      if (record.propertyKey !== undefined) {
        handler(record.metadata, record.target, record.propertyKey);
      } else {
        handler(record.metadata, record.target);
      }
    }
  }
}

/**
 * Creates the DecoratorPlugin.
 *
 * The plugin registers the shared {@linkcode metadataStore} under
 * `CAPABILITIES.METADATA_STORE` (so `ctx.metadata` resolves to it), then
 * registers routes and services from the explicit lists and/or auto-discovered
 * classes, and replays custom decorators against any registered
 * `DecoratorHandler`s.
 *
 * @param options - Plugin configuration
 * @returns The plugin instance
 * @example
 * ```typescript
 * import { DecoratorPlugin } from '@setu-ts/decorator-plugin';
 *
 * app.register(DecoratorPlugin({
 *   controllers: [UserController, OrderController],
 * }));
 * ```
 * @throws {Error} During registration for invalid decorated metadata or captive controller dependencies
 * @since 0.1.0
 */
export function DecoratorPlugin(options?: DecoratorPluginOptions): IPlugin {
  const opts = readOptions(options);
  const ingress = dedup(opts.ingress ?? []);
  return {
    name: PLUGIN_NAME,
    version: VERSION,
    provides: [CAPABILITIES.METADATA_STORE],
    // Real dependency edges (not priority luck): a REPLACEMENT provider
    // registered at a higher priority number still lands before this plugin,
    // so the register-time resolution of all three capabilities sees it.
    // `database` and `cache`: the start-time walk reads them in `onInit`,
    // so an application whose decorated methods name a provider that is
    // registered LATER is still covered.
    optionalDependencies:
      ingress.length === 0
        ? [
            CAPABILITIES.VALIDATION,
            CAPABILITIES.AUTHORIZATION,
            CAPABILITIES.AUTHORIZATION_POLICIES,
            CAPABILITIES.VIEW,
            CAPABILITIES.IDEMPOTENCY,
            CAPABILITIES.DATABASE,
            CAPABILITIES.CACHE,
          ]
        : [
            CAPABILITIES.VALIDATION,
            CAPABILITIES.AUTHORIZATION,
            CAPABILITIES.AUTHORIZATION_POLICIES,
            CAPABILITIES.VIEW,
            CAPABILITIES.IDEMPOTENCY,
            CAPABILITIES.DATABASE,
            CAPABILITIES.CACHE,
            CAPABILITIES.QUEUE,
            CAPABILITIES.SCHEDULER,
            CAPABILITIES.EVENTS,
            CAPABILITIES.MESSAGING,
            CAPABILITIES.WEBSOCKET,
            CAPABILITIES.COMMAND_BUS,
            CAPABILITIES.QUERY_BUS,
            CAPABILITIES.GRPC,
          ],
    priority: PLUGIN_PRIORITY.LOW,

    async register(ctx: IPluginContext): Promise<void> {
      if (!ctx.services.has(CAPABILITIES.METADATA_STORE)) {
        ctx.services.register(CAPABILITIES.METADATA_STORE, metadataStore);
      }

      // The binding resolver every decorated instance of this application
      // reads through: its IDENTITY is the binding's owner, so a second
      // application's DecoratorPlugin refuses to rebind the instance. Every
      // class this application binds is checked: at the start walk when
      // bound before `onInit`, at its bind after.
      const boundWalk: BoundClassWalk = {
        started: false,
        pending: [],
        checked: new WeakSet(),
        deferredCapabilities: undefined,
      };
      const bindingResolver: BindingResolver = {
        has: (token: string): boolean =>
          ctx.services.has(token) || ctx.container?.has(token) === true,
        get: (token: string): unknown =>
          ctx.services.has(token)
            ? ctx.services.get<object>(token)
            : ctx.container?.resolve<unknown>(token),
        onBound: (target: Constructor): void => noteBoundClass(ctx, boundWalk, target),
        logger: () => ctx.logger,
      };
      // Pre-registered tokens that could not resolve on the eager probe.
      const deferredBindings: DeferredBinding[] = [];
      const registryBindings = new Map<Constructor, DeferredBinding>();

      // Resolved ONCE per application start, not per request: the provider is
      // fixed at registration time (optionalDependencies guarantees a
      // replacement provider has already registered).
      const enforceSchemas = opts.enforceSchemas ?? true;
      const enforceRoles = opts.enforceRoles ?? true;
      const validation = ctx.services.has(CAPABILITIES.VALIDATION)
        ? ctx.services.get<IValidationService>(CAPABILITIES.VALIDATION)
        : undefined;
      // Registration-time view of the authorization capability: it decides
      // ONLY whether the startup warning fires. The appended middleware
      // re-resolves CAPABILITIES.AUTHORIZATION per request, so a provider
      // registered later is honoured and the fail-closed refusal applies
      // exactly while none exists.
      const authorization = ctx.services.has(CAPABILITIES.AUTHORIZATION)
        ? ctx.services.get<IAuthorizationService>(CAPABILITIES.AUTHORIZATION)
        : undefined;
      // Resolved once, beside VALIDATION and AUTHORIZATION (M109a §3.9).
      const idempotency = ctx.services.has(CAPABILITIES.IDEMPOTENCY)
        ? ctx.services.get<IIdempotencyService>(CAPABILITIES.IDEMPOTENCY)
        : undefined;
      // Authorization policies (M110a): resolved once, to register class-form
      // policies and to validate every `@RequirePolicy` at register(). The appended
      // middleware re-resolves per request, like the role middleware.
      const policyService = ctx.services.has(CAPABILITIES.AUTHORIZATION_POLICIES)
        ? ctx.services.get<IAuthorizationPolicyService>(CAPABILITIES.AUTHORIZATION_POLICIES)
        : undefined;
      let discoveredControllers: Constructor[] = [];
      let discoveredServices: Constructor[] = [];
      if (opts.autoDiscover === true && opts.controllersPath !== undefined) {
        const result = await discoverControllers(
          { path: opts.controllersPath },
          ctx.runtime,
          metadataStore,
        );
        discoveredControllers = [...result.controllers];
        discoveredServices = [...result.services];
        if (result.errors.length > 0 && ctx.logger !== undefined) {
          for (const e of result.errors) {
            ctx.logger.warn('Decorator discovery error', { file: e.file, error: e.error });
          }
        }
      }

      // First, so that no warning about a class without metadata hides the
      // cause. `flattenModules` checks the members of each module.
      for (const target of [
        ...(opts.controllers ?? []),
        ...(opts.services ?? []),
        ...ingress,
        ...(opts.policies ?? []),
        ...(opts.modules ?? []),
        ...discoveredControllers,
        ...discoveredServices,
      ]) {
        assertSameCopy(target);
      }

      warnControllersWithoutMetadata(ctx, opts.controllers ?? []);

      const fromModules = flattenModules(opts.modules ?? [], ctx);

      const controllers = dedup([
        ...(opts.controllers ?? []),
        ...fromModules.controllers,
        ...discoveredControllers,
      ]);
      const services = dedup([
        ...fromModules.providers,
        ...(opts.services ?? []),
        ...discoveredServices,
      ]);
      warnDecoratedMethodsWithoutVerb(ctx, controllers);
      for (const target of new Set([...controllers, ...services]))
        warnInheritedConstructor(ctx, target);
      const policies = dedup(opts.policies ?? []);
      warnCrossFamilyMisregistration(ctx, controllers, services, policies, ingress);

      assertUniqueClassTokens(
        ctx.container !== undefined,
        services,
        [
          ...policies,
          ...controllers.filter((target) => metadataStore.getController(target) !== undefined),
          ...ingress,
        ],
        fromModules.providers,
        fromModules.factories,
      );

      for (const entry of fromModules.factories) {
        registerFactory(ctx, entry, bindingResolver);
      }

      const listed = new Map(
        services.map((target) => [serviceToken(metadataStore.getService(target), target), target]),
      );
      for (const svc of services) {
        registerService(
          ctx,
          svc,
          bindingResolver,
          deferredBindings,
          registryBindings,
          listed,
          controllers.includes(svc),
        );
      }

      // Resolved AFTER the service loop (an `@Injectable({ token: CAPABILITIES.VIEW })`
      // engine lands in the container there), and only when the first `@Render`
      // route asks: an application with no rendered route never constructs the
      // engine. Resolving (not just checking presence) makes an engine that cannot
      // be built from the root (a scoped provider, a throwing constructor) fail the
      // start with its own error instead of answering 500 on every rendered request.
      // One exception, the same one controllers make: while the DI container is
      // still open, an engine whose dependencies come from a later plugin throws
      // `ContainerValidationError`; it is present, and is resolved once more after
      // the container closes, during bootstrap.
      let viewEngineResolved: boolean | undefined;
      const viewEngineAvailable = (): boolean => {
        viewEngineResolved ??= viewEngineResolvable(ctx);
        return viewEngineResolved;
      };
      // Policy classes AFTER the service loop (a policy may inject a service
      // registered there) and BEFORE controllers (a route's `@RequirePolicy` names them).
      registerPolicyClasses(metadataStore, policies, policyService, (policy) => {
        const meta = metadataStore.getService(policy);
        if (ctx.container === undefined && !ctx.services.has(serviceToken(meta, policy))) {
          assertRegistryScope(className(policy), meta?.scope);
        }
        registerInContainer(ctx, policy, meta, bindingResolver, deferredBindings);
        return instantiate(policy, ctx, bindingResolver);
      });
      // D14: every capability token a registered route declares as middleware
      // becomes a slot here, resolved ONCE PER APPLICATION at `onInit` — after
      // every plugin has registered, so a token a later plugin registers is
      // still seen. The list is this application's own: a second application
      // registering the same class resolves its own values, never the first's.
      const middlewareSlots: TokenMiddlewareSlot[] = [];
      for (const ctrl of controllers) {
        registerController(
          ctx,
          ctrl,
          bindingResolver,
          deferredBindings,
          registryBindings,
          validation,
          enforceSchemas,
          enforceRoles,
          authorization,
          viewEngineAvailable,
          idempotency,
          policyService,
          middlewareSlots,
        );
      }
      if (middlewareSlots.length > 0) {
        ctx.lifecycle.onInit(() => {
          resolveMiddlewareSlots(ctx, middlewareSlots);
        });
      }
      replayCustomDecorators(ctx);

      // Every decorated method's provider is checked in `onInit` — after
      // EVERY plugin has registered, so a named `database.<name>` or
      // `cache.<name>` token a later plugin registers is still seen. Policies,
      // ingress classes, and every class first met as a bound instance (a
      // `@Module` factory product, an override's runtime class) are included:
      // they are bound like services, and their decorated methods read the
      // same capabilities. The hook is registered only when there is
      // something for it to do — a registered class carrying one of the four
      // decorators, a deferred override bind, a class already bound, or a DI
      // container that may bind one later: a lazy factory product, or an
      // override resolved through a class alias (a class bound after the hook
      // ran is checked at its bind, which needs `started` set). An application
      // using none registers no hook.
      const registeredClasses = dedup([
        ...controllers,
        ...services,
        ...(opts.policies ?? []),
        ...ingress,
      ]);
      const mayBindLater =
        ctx.container !== undefined &&
        (fromModules.factories.length > 0 ||
          controllers.length > 0 ||
          services.length > 0 ||
          (opts.policies ?? []).length > 0);
      const needsCheckHook =
        mayBindLater ||
        deferredBindings.length > 0 ||
        registryBindings.size > 0 ||
        boundWalk.pending.length > 0 ||
        registeredClasses.some((target) => carriesInterceptedMethods(target));
      if (needsCheckHook)
        ctx.lifecycle.onInit(() => {
          retryDeferredBindings(ctx, deferredBindings, bindingResolver);
          for (const { token, target, controller } of registryBindings.values()) {
            if (carriesInterceptedMethods(target)) {
              bindIfDecoratedInstance(ctx.services.get<object>(token), target, bindingResolver);
              continue;
            }
            ctx.lifecycle.onBootstrap(() => {
              let instance: object;
              try {
                instance = ctx.services.get<object>(token);
              } catch (error) {
                if (controller) throw error;
                return;
              }
              bindIfDecoratedInstance(instance, target, bindingResolver);
            });
          }
          // Classes bound so far join the start-time provider check; one
          // bound from now on is checked at its bind.
          boundWalk.started = true;
          const walked = dedup([
            ...registeredClasses.filter((target) => carriesInterceptedMethods(target)),
            ...boundWalk.pending,
          ]);
          if (ctx.container !== undefined) {
            const deferredCapabilities: Array<() => void> = [];
            boundWalk.deferredCapabilities = deferredCapabilities;
            // DiPlugin queues the close from its bootstrap hook. Queue the
            // member checks behind that close: graph validation cannot see
            // which methods a provider's instance implements.
            afterContainerCloses(ctx, () => {
              boundWalk.deferredCapabilities = undefined;
              for (const check of deferredCapabilities) check();
            });
          }
          if (walked.length > 0) {
            assertDecoratedCapabilities(ctx, walked, boundWalk.deferredCapabilities);
          }
          for (const target of walked) boundWalk.checked.add(target);
        });
      // No hook: nothing is bound before start or can be bound by the
      // container later, so a bind now (a plugin-built ingress instance) is
      // checked on the spot.
      if (!needsCheckHook) boundWalk.started = true;

      if (ingress.length > 0) {
        // Inherited class-level HTTP declarations can apply through the
        // listed ingress class's routes or through the declaring class's routes.
        const inControllers = new Set<Constructor>(controllers);
        ctx.lifecycle.onInit(async () => {
          // Ingress classes register here, after the hook above, so their
          // deferred override binds get their own final retry.
          const ingressDeferred: DeferredBinding[] = [];
          await registerIngresses(ctx, ingress, inControllers, (target) => {
            const meta = metadataStore.getService(target);
            if (ctx.container === undefined && !ctx.services.has(serviceToken(meta, target))) {
              assertRegistryScope(className(target), meta?.scope);
            }
            registerInContainer(ctx, target, meta, bindingResolver, ingressDeferred);
            return instantiate(target, ctx, bindingResolver);
          });
          retryDeferredBindings(ctx, ingressDeferred, bindingResolver);
        });
      }
    },
  };
}
