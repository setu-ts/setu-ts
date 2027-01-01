/**
 * Metadata storage for the decorator system.
 *
 * Decorators write metadata into a {@linkcode MetadataStore}; the
 * `DecoratorPlugin` reads it during registration and calls the kernel's
 * programmatic APIs. No reflection is used — metadata is stored in plain
 * `Map`s keyed by class reference (ARCHITECTURE.md §12, AI_GUIDELINES §3.3).
 *
 * The store is exposed to other plugins via `CAPABILITIES.METADATA_STORE`
 * (typed as {@linkcode IMetadataStore}); the concrete value shapes
 * (`ControllerMetadata`, `RouteMetadata`, …) are owned by this package.
 *
 * @module
 */
import type {
  BatchSubscribeOptions,
  Component,
  Constructor,
  InjectionToken,
  CronScheduleOptions,
  IdempotentRouteOptions,
  IIngressBehavior,
  IMetadataStore,
  IPipelineBehavior,
  ModuleFactoryProvider,
  PolicyDefinition,
  ProcessOptions,
  RegistryFactory,
  RouteMcpToolMetadata,
  ScheduleOptions,
  ScopeSource,
  SubscribeOptions,
  WebSocketRouteOptions,
} from '@setu-ts/common';

import { CLASS_POSITION_KEY, constructorChain, takePending } from './pending.ts';
import type { HttpMethod, RetryPolicy } from '@setu-ts/common';
// Type-only back-import (the `pending.ts` pattern): the decorators import the
// store's bridge, so the store must not import them at runtime.
import type { TransactionalOptions } from '../decorators/transactional.ts';
import type { MiddlewareEntry } from '../internal.ts';

/**
 * What the start walk reads from one recorded `@Cacheable` application: the
 * named cache, if any, and the key option. The key function's parameter tuple
 * is the decorator factory's own type parameter, so the key is recorded
 * erased.
 *
 * @since 0.14.1
 */
export interface RecordedCacheableOptions {
  /** Named cache suffix; absent means the bare `CAPABILITIES.CACHE` token. */
  readonly cache?: string;
  /** The key option, erased: the walk refuses one that is not a function. */
  readonly key?: unknown;
}

/**
 * What the start walk reads from one recorded `@CacheEvict` application. A
 * by-key application carries `key` (erased here — its parameter tuple lives
 * on the decorator factory); the whole-instance arm carries `allEntries`;
 * both or neither is refused at start.
 *
 * @since 0.14.1
 */
export interface RecordedCacheEvictOptions {
  /** Named cache suffix; absent means the bare `CAPABILITIES.CACHE` token. */
  readonly cache?: string;
  /** The key option, erased: the walk refuses one that is not a function. */
  readonly key?: unknown;
  /** Present and `true` on the whole-instance arm. */
  readonly allEntries?: true;
}

/**
 * Where a request parameter is sourced from.
 *
 * @since 0.1.0
 */
export type ParameterType = 'body' | 'query' | 'param' | 'header' | 'cookie' | 'custom';

/**
 * Metadata captured by a parameter decorator, later resolved by the
 * {@linkcode resolveParameters} function.
 *
 * @since 0.1.0
 */
export interface ParameterMetadata {
  /** Positional index of the parameter in the handler signature. */
  index: number;
  /** Source of the parameter value. */
  type: ParameterType;
  /** Name for named sources (`@Query('page')`, `@Param('id')`, …). */
  name?: string;
  /** Custom parameter type name (from a `Custom(name)` source). */
  customType?: string;
  /** Extra payload captured by a custom parameter decorator. */
  metadata?: Readonly<Record<string, unknown>>;
}

/**
 * Validation/OpenAPI schema fragments attached to a route.
 *
 * @since 0.1.0
 */
export interface RouteSchemaMetadata {
  /** Request body schema. */
  body?: unknown;
  /** Query parameter schema. */
  query?: unknown;
  /** Path parameter schema. */
  params?: unknown;
  /**
   * `true` when `@ValidateBody(schema, { forms: true })` opted the body
   * validator into urlencoded and multipart bodies; absent otherwise.
   */
  bodyForms?: boolean;
}

/**
 * OpenAPI operation metadata attached to a route.
 *
 * @since 0.1.0
 */
export interface OpenApiMetadata {
  /** Operation id. */
  operationId?: string;
  /** Short summary. */
  summary?: string;
  /** Longer description. */
  description?: string;
  /** Whether the operation is deprecated. @since 0.13.0 */
  deprecated?: boolean;
  /** Whether the operation is omitted from OpenAPI. @since 0.13.0 */
  excludeFromDocument?: boolean;
  /** Responses keyed by status code. */
  responses?: Record<string, unknown>;
  /** Operation tags (method-level). */
  tags?: string[];
}

/**
 * A single HTTP verb + path binding on a handler method.
 *
 * @since 0.1.0
 */
export interface RouteBinding {
  /** HTTP method. */
  readonly method: HttpMethod;
  /** Route path (relative to the controller base path). */
  readonly path: string;
}

/**
 * Metadata captured by class-level decorators (`@Controller`, `@Version`,
 * `@ApiTags`, class-level `@UseGuards`, …), keyed by class.
 *
 * @since 0.1.0
 */
export interface ControllerMetadata {
  /** Base path prefix for all routes in this controller. */
  path: string;
  /** API version assigned to every route of the controller (e.g. `'v1'`). */
  version?: string;
  /** Class-level middleware appended to every route. */
  middleware: MiddlewareEntry[];
  /**
   * Class-level middleware declared with `position: 'after-idempotency'`,
   * appended after the idempotency middleware (or, on a route without
   * `@Idempotent`, after the validation band). Absent when none was declared.
   */
  middlewareAfterIdempotency?: MiddlewareEntry[];
  /** Class-level guards appended to every route. */
  guards: MiddlewareEntry[];
  /** Class-level interceptors appended to every route. */
  interceptors: MiddlewareEntry[];
  /** Class-level error filters appended to every route. */
  filters: MiddlewareEntry[];
  /** Class-level OpenAPI tags inherited by every route. */
  tags: string[];
  /** Default roles for all routes (overridden by method-level `@Roles`). */
  roles?: string[];
  /** Default permissions for all routes (overridden by method-level `@Permissions`). */
  permissions?: string[];
  /** Default `@ScopedRoles` for all routes (overridden by the method's, M110b). */
  scopedRoles?: ScopedRequirement;
  /** Default `@ScopedPermissions` for all routes (overridden by the method's, M110b). */
  scopedPermissions?: ScopedRequirement;
}

/**
 * Metadata captured by `@Injectable`/`@Inject`, keyed by class.
 *
 * @since 0.1.0
 */
export interface ServiceMetadata {
  /** Lifecycle scope. */
  scope?: 'singleton' | 'scoped' | 'transient';
  /** Capability token to register the service under. */
  token?: string;
  /** Constructor injection tokens, in argument order. */
  inject?: readonly (string | InjectionToken<unknown>)[];
}

/**
 * Concrete metadata written by `@Module`.
 *
 * Module declarations are owned by this package rather than `IMetadataStore`:
 * the common port deliberately exposes only metadata other packages consume.
 *
 * @since 0.2.0
 */
export interface ModuleMetadata {
  /** Controller classes this module contributes. */
  readonly controllers: readonly Constructor[];
  /**
   * Providers this module contributes: classes, and factory entries naming
   * their own token (`ModuleFactoryProvider`, since 0.13.0).
   */
  readonly providers: readonly (Constructor | ModuleFactoryProvider)[];
  /** Imported module classes, expanded before this module's own entries. */
  readonly imports: readonly Constructor[];
}

/** Metadata captured by a non-HTTP ingress decorator. */
export type IngressMetadata =
  | {
      readonly kind: 'queue';
      readonly handler: string;
      readonly name: string;
      readonly options?: ProcessOptions;
    }
  | {
      /**
       * One `@OnJobEvent` method, mapped onto the matching `ProcessOptions`
       * callback of the class's `@Processor` registrations (since 0.14.0).
       * `method` is `false` only when the decorator was applied at class
       * level, which registration refuses.
       */
      readonly kind: 'job-event';
      readonly handler: string;
      readonly event: 'completed' | 'failed' | 'progress';
      readonly method: boolean;
      readonly jobName?: string;
    }
  | {
      readonly kind: 'scheduler-cron';
      readonly handler: string;
      readonly expression: string;
      readonly options?: CronScheduleOptions;
    }
  | {
      readonly kind: 'scheduler-every';
      readonly handler: string;
      readonly intervalMs: number;
      readonly options?: ScheduleOptions;
    }
  | {
      readonly kind: 'scheduler-delay';
      readonly handler: string;
      readonly delayMs: number;
      readonly options?: ScheduleOptions;
    }
  | { readonly kind: 'event'; readonly handler: string; readonly type: string }
  | {
      readonly kind: 'messaging';
      readonly handler: string;
      readonly topic: string;
      readonly options?: SubscribeOptions;
    }
  | {
      /**
       * One `@Respond(topic)` responder method, registered through
       * `broker.respond` (since 0.14.0). No ingress behaviours apply: the RPC
       * responder RETURNS a value where ingress handlers are void, so
       * `PipelinedBroker.respond` is deliberately unwrapped.
       */
      readonly kind: 'messaging-respond';
      readonly handler: string;
      readonly topic: string;
      readonly options?: SubscribeOptions;
    }
  | {
      /**
       * One `@SubscribeBatch(topic)` batch-consumer method, registered through
       * `broker.subscribeBatch` (since 0.14.0). Its `@UseIngressBehaviors`
       * chain sees a `kind: 'messaging-batch'` envelope, as
       * `PipelinedBroker.subscribeBatch` builds.
       */
      readonly kind: 'messaging-batch';
      readonly handler: string;
      readonly topic: string;
      readonly options?: BatchSubscribeOptions;
    }
  | {
      /**
       * One `@Subscription()` method whose return — a subscription definition
       * or a factory producing one — is subscribed through `broker.subscribe`
       * (since 0.14.0).
       */
      readonly kind: 'subscription';
      readonly handler: string;
    }
  | { readonly kind: 'gateway'; readonly path: string; readonly options?: WebSocketRouteOptions }
  | { readonly kind: 'websocket-open'; readonly handler: string }
  | { readonly kind: 'websocket-message'; readonly handler: string }
  | {
      readonly kind: 'websocket-event';
      readonly handler: string;
      /** The event name this method handles. */
      readonly event: string;
    }
  | { readonly kind: 'websocket-close'; readonly handler: string }
  | { readonly kind: 'command'; readonly handler: string; readonly type: string }
  | { readonly kind: 'query'; readonly handler: string; readonly type: string }
  | {
      /** One `@GrpcService(definition)` application on the class (since 0.14.0). */
      readonly kind: 'grpc-service';
      /** The service descriptor, as given to the decorator. */
      readonly definition: unknown;
    }
  | {
      /** One `@GrpcMethod(name?)` handler of a `@GrpcService` class (since 0.14.0). */
      readonly kind: 'grpc-method';
      readonly handler: string;
      /** The connect-es local name the handler answers under. */
      readonly localName: string;
    }
  | {
      readonly kind: 'ingress-behaviors';
      readonly handler: string;
      readonly behaviors: readonly (IIngressBehavior | RegistryFactory<IIngressBehavior>)[];
    }
  | {
      readonly kind: 'pipeline-behaviors';
      readonly handler: string;
      readonly behaviors: readonly IPipelineBehavior[];
    };

/**
 * One response header declared by `@ResponseHeader(name, value)`.
 *
 * Header names are case-insensitive (RFC 9110 §5.1), so the plugin refuses a
 * handler declaring the same name twice rather than letting the second
 * silently overwrite the first.
 *
 * @since 0.7.0
 */
export interface ResponseHeaderMetadata {
  /** The header name, exactly as the decorator was given it. */
  readonly name: string;
  /** The header value. */
  readonly value: string;
}

/**
 * The redirect declared by `@Redirect(url, status?)`.
 *
 * @since 0.7.0
 */
export interface RedirectMetadata {
  /** The `Location` header value. */
  readonly url: string;
  /** The redirect status — an integer in `[300, 399]`; `302` by default. */
  readonly status: number;
}

/**
 * Materialized route metadata — one entry per (controller, HTTP verb). Built
 * from a {@linkcode MethodMeta} accumulator's bindings. The
 * `DecoratorPlugin` composes each entry with its controller's class-level
 * metadata before registering the route.
 *
 * @since 0.1.0
 */
export interface RouteMetadata {
  /** HTTP method. */
  readonly method: HttpMethod;
  /** Route path (relative to the controller base path). */
  readonly path: string;
  /** Handler method name on the controller instance. */
  readonly handler: string;
  /** Handler parameters. */
  readonly params: readonly ParameterMetadata[];
  /** Method-level middleware. */
  readonly middleware: readonly MiddlewareEntry[];
  /**
   * Method-level middleware declared with `position: 'after-idempotency'`,
   * appended after the idempotency middleware (or, on a route without
   * `@Idempotent`, after the validation band). Absent when none was declared.
   */
  readonly middlewareAfterIdempotency?: readonly MiddlewareEntry[];
  /** Method-level guards. */
  readonly guards: readonly MiddlewareEntry[];
  /** Method-level interceptors. */
  readonly interceptors: readonly MiddlewareEntry[];
  /** Method-level error filters. */
  readonly filters: readonly MiddlewareEntry[];
  /** Validation schemas. */
  readonly schema?: RouteSchemaMetadata;
  /** OpenAPI operation metadata. */
  readonly openapi?: OpenApiMetadata;
  /** Whether the route bypasses auth (`@Public`). */
  readonly isPublic?: boolean;
  /** Required roles (`@Roles`). */
  readonly roles?: readonly string[];
  /** Required permissions (`@Permissions`). */
  readonly permissions?: readonly string[];
  /**
   * The view component attached by `@Render(Component)` — the route answers
   * HTML rendered from the handler's returned props bag instead of JSON.
   */
  readonly view?: Component<unknown>;
  /** Success status declared by `@HttpCode(status)`. */
  readonly httpCode?: number;
  /** Stable route name declared by `@RouteName(name)`. */
  readonly name?: string;
  /** Body-size limit declared by `@MaxBodyBytes(bytes)`. */
  readonly maxBodyBytes?: number;
  /** Redirect declared by `@Redirect(url, status?)`. */
  readonly redirect?: RedirectMetadata;
  /** Response headers declared by `@ResponseHeader(name, value)`. */
  readonly responseHeaders?: readonly ResponseHeaderMetadata[];
  /** Idempotency options declared by `@Idempotent(options?)` (M109a). */
  readonly idempotent?: IdempotentRouteOptions;
  /** Tool metadata declared by `@McpTool` (M133). */
  readonly mcpTool?: RouteMcpToolMetadata;
  /** Policy requirements declared by `@RequirePolicy`, top to bottom (M110a). */
  readonly policies?: readonly PolicyRequirement[];
  /** Roles required in a scope, any of which suffices (`@ScopedRoles`, M110b). */
  readonly scopedRoles?: ScopedRequirement;
  /** Permissions required in a scope, all of them (`@ScopedPermissions`, M110b). */
  readonly scopedPermissions?: ScopedRequirement;
}

/**
 * One `@ScopedRoles` / `@ScopedPermissions` declaration (M110b): the catalogue
 * names, and where the scope comes from (absent: the request tenant).
 *
 * Internal: not exported from the package barrel.
 */
export interface ScopedRequirement {
  /** The role or permission names. */
  readonly names: readonly string[];
  /** The scope source; absent means `scopeFromTenant()`. */
  readonly scope?: ScopeSource;
}

/**
 * One `@RequirePolicy(policy, ability, target?)` requirement on a route (M110a).
 *
 * `policy` is a `@Policy` class or a `PolicyDefinition`; both are resolved to a
 * policy NAME at `register()`. `target` is a value, or an extractor called per
 * request.
 *
 * @since 0.9.0
 */
export interface PolicyRequirement {
  /** The policy: a `@Policy` class or a definition. */
  readonly policy: Constructor | PolicyDefinition;
  /** The ability name. */
  readonly ability: string;
  /**
   * The target value or extractor, when supplied. An omitted target and an
   * explicit `undefined` evaluate identically.
   */
  readonly target?: unknown;
}

/**
 * What `@Policy` and `@Ability` record about a policy class (M110a).
 *
 * @since 0.9.0
 */
export interface PolicyClassMetadata {
  /** The policy name from `@Policy(name)`; absent when only `@Ability` ran. */
  readonly name?: string;
  /** Ability method names → whether each opted in to anonymous principals. */
  readonly abilities: ReadonlyMap<string, boolean>;
}

/**
 * Internal accumulator for a single handler method. Decorators merge into
 * this regardless of TypeScript's decorator application order (parameter and
 * cross-cutting decorators run before the HTTP-verb decorator that adds the
 * binding). {@linkcode MetadataStore.routes} expands each binding into a
 * separate {@linkcode RouteMetadata}.
 *
 * @since 0.1.0
 */
export interface MethodMeta {
  /** Handler method name. */
  readonly handler: string;
  /** HTTP verb + path bindings (one per `@Get`/`@Post`/…). */
  readonly bindings: RouteBinding[];
  /** Handler parameters. */
  readonly params: ParameterMetadata[];
  /**
   * Whether `@Params` was applied to this method, even with no sources. An
   * empty application declares no parameters, so the merge drops inherited
   * ones instead of keeping them for an empty list.
   */
  paramsDeclared?: boolean;
  /** Method-level middleware. */
  readonly middleware: MiddlewareEntry[];
  /**
   * Method-level middleware declared with `position: 'after-idempotency'`
   * (mutable twin).
   */
  readonly middlewareAfterIdempotency: MiddlewareEntry[];
  /** Method-level guards. */
  readonly guards: MiddlewareEntry[];
  /** Method-level interceptors. */
  readonly interceptors: MiddlewareEntry[];
  /** Method-level error filters. */
  readonly filters: MiddlewareEntry[];
  /** Validation schemas. */
  schema?: RouteSchemaMetadata;
  /** OpenAPI operation metadata. */
  openapi?: OpenApiMetadata;
  /** Whether the route bypasses auth (`@Public`). */
  isPublic?: boolean;
  /** Required roles (`@Roles`). */
  roles?: string[];
  /** Required permissions (`@Permissions`). */
  permissions?: string[];
  /** The view component attached by `@Render(Component)` (mutable twin). */
  view?: Component<unknown>;
  /** Success status declared by `@HttpCode(status)` (mutable twin). */
  httpCode?: number;
  /**
   * Stable route name declared by `@RouteName(name)` (mutable twin). It
   * requires exactly one HTTP binding. Decorator registration throws
   * `TypeError` for a named method with multiple bindings, before registering
   * its routes. Applied twice, the decorator above wins.
   */
  name?: string;
  /**
   * Body-size limit declared by `@MaxBodyBytes(bytes)` (mutable twin). Absent,
   * never `undefined`, when the method carries no such decorator.
   */
  maxBodyBytes?: number;
  /** Redirect declared by `@Redirect(url, status?)` (mutable twin). */
  redirect?: RedirectMetadata;
  /**
   * Response headers declared by `@ResponseHeader(name, value)` (mutable
   * twin). Decorators apply bottom-up, so this accumulates in reverse source
   * order — which is immaterial because a duplicate name is refused at
   * `register()`, leaving no header able to overwrite another.
   */
  responseHeaders?: ResponseHeaderMetadata[];
  /** Idempotency options declared by `@Idempotent(options?)` (mutable twin, M109a). */
  idempotent?: IdempotentRouteOptions;
  /** Tool metadata declared by `@McpTool` (mutable twin, M133). */
  mcpTool?: RouteMcpToolMetadata;
  /**
   * Policy requirements declared by `@RequirePolicy` (mutable twin, M110a). Decorators
   * apply bottom-up, so each `@RequirePolicy` PREPENDS — the list reads top to bottom,
   * which is the order the requirements are evaluated in.
   */
  policies?: PolicyRequirement[];
  /** `@ScopedRoles` (mutable twin, M110b). */
  scopedRoles?: ScopedRequirement;
  /** `@ScopedPermissions` (mutable twin, M110b). */
  scopedPermissions?: ScopedRequirement;
  /**
   * Every `@Transactional` application on this method, in application order
   * (mutable twin). A SECOND application of the same decorator is refused at
   * start; a single entry marks the method as intercepted, so the plugin
   * binds every instance it builds of the class.
   */
  transactional?: TransactionalOptions[];
  /**
   * Every `@Cacheable` application on this method, in application order
   * (mutable twin; second application refused at start).
   */
  cacheable?: RecordedCacheableOptions[];
  /**
   * Every `@CacheEvict` application on this method, in application order
   * (mutable twin; second application refused at start).
   */
  cacheEvict?: RecordedCacheEvictOptions[];
  /**
   * Every `@Retryable` application on this method, in application order
   * (mutable twin; a second application is refused at start). Each entry is
   * the `retry` value the replacement passes to `wrap` — `true` for a bare
   * `@Retryable()`, otherwise the partial policy — merged over the plugin's
   * `defaultRetry` by `ResilienceService#wrap`, so the decorated call and a
   * hand-written `resilience.wrap` with the same value share ONE merge.
   */
  retryable?: Array<boolean | Partial<RetryPolicy>>;
}

/**
 * A custom decorator record captured by {@linkcode createDecorator}, replayed
 * against registered {@linkcode DecoratorHandler}s at registration time.
 *
 * @since 0.1.0
 */
export interface CustomDecoratorRecord {
  /** Decorator name (convention: `plugin-name:decorator`). */
  readonly name: string;
  /** Captured metadata payload. */
  readonly metadata: Readonly<Record<string, unknown>>;
  /** Decorated class. */
  readonly target: Constructor;
  /** Decorated method name (omitted for class decorators). */
  readonly propertyKey?: string;
}

/** Creates a fresh, empty controller metadata object. */
function emptyController(path: string): ControllerMetadata {
  return { path, middleware: [], guards: [], interceptors: [], filters: [], tags: [] };
}

/** Creates a fresh, empty method metadata accumulator. */
function emptyMethod(handler: string): MethodMeta {
  return {
    handler,
    bindings: [],
    params: [],
    middleware: [],
    middlewareAfterIdempotency: [],
    guards: [],
    interceptors: [],
    filters: [],
  };
}

/** Appends pipeline entries and replaces fields declared by the nearer class. */
function mergeControllerRecords(
  base: ControllerMetadata,
  own: Partial<ControllerMetadata>,
): ControllerMetadata {
  const { middlewareAfterIdempotency: ownAfterIdempotency, ...fields } = own;
  const middlewareAfterIdempotency = [
    ...(base.middlewareAfterIdempotency ?? []),
    ...(ownAfterIdempotency ?? []),
  ];
  return {
    ...base,
    ...fields,
    path: own.path ?? base.path,
    middleware: [...base.middleware, ...(own.middleware ?? [])],
    guards: [...base.guards, ...(own.guards ?? [])],
    interceptors: [...base.interceptors, ...(own.interceptors ?? [])],
    filters: [...base.filters, ...(own.filters ?? [])],
    tags: [...base.tags, ...(own.tags ?? [])],
    ...(middlewareAfterIdempotency.length > 0 ? { middlewareAfterIdempotency } : {}),
  };
}

/** Merges documentation field by field, responses by status, and tags without duplicates. */
function mergeOpenapi(
  base: MethodMeta['openapi'],
  own: MethodMeta['openapi'],
): NonNullable<MethodMeta['openapi']> {
  const responses = { ...base?.responses, ...own?.responses };
  const tags = [...new Set([...(base?.tags ?? []), ...(own?.tags ?? [])])];
  return {
    ...base,
    ...own,
    ...(Object.keys(responses).length > 0 ? { responses } : {}),
    ...(tags.length > 0 ? { tags } : {}),
  };
}

/** Merges fields declared by two classes for the same method. */
function mergeMethodRecords(base: MethodMeta, own: MethodMeta): MethodMeta {
  const ownHeaders = new Set(own.responseHeaders?.map(({ name }) => name.toLowerCase()));
  // `@Redirect` writes the status and `Location`, so either side replaces the
  // inherited declaration of the same thing. Both on one class stay for
  // registration to refuse.
  const inherited = { ...base };
  if (own.redirect !== undefined) {
    delete inherited.httpCode;
    ownHeaders.add('location');
  }
  if (own.httpCode !== undefined) delete inherited.redirect;
  const headers = [
    ...(base.responseHeaders ?? []).filter(({ name }) => !ownHeaders.has(name.toLowerCase())),
    ...(own.responseHeaders ?? []),
  ];
  const schema = { ...base.schema, ...own.schema };
  // `forms` belongs to the body schema it was declared with.
  if (own.schema?.body !== undefined && own.schema.bodyForms === undefined) delete schema.bodyForms;
  // Keep same-class duplicate headers for registration to validate.
  return {
    ...inherited,
    ...own,
    bindings: own.bindings.length > 0 ? own.bindings : base.bindings,
    // An empty `@Params()` declares a method without parameters.
    params: own.paramsDeclared === true || own.params.length > 0 ? own.params : base.params,
    guards: [...base.guards, ...own.guards],
    middleware: [...base.middleware, ...own.middleware],
    middlewareAfterIdempotency: [
      ...base.middlewareAfterIdempotency,
      ...own.middlewareAfterIdempotency,
    ],
    interceptors: [...base.interceptors, ...own.interceptors],
    filters: [...base.filters, ...own.filters],
    ...(base.schema !== undefined || own.schema !== undefined ? { schema } : {}),
    ...(base.openapi !== undefined || own.openapi !== undefined
      ? { openapi: mergeOpenapi(base.openapi, own.openapi) }
      : {}),
    ...(base.responseHeaders !== undefined || own.responseHeaders !== undefined
      ? { responseHeaders: headers }
      : {}),
    ...(base.policies !== undefined || own.policies !== undefined
      ? { policies: [...(base.policies ?? []), ...(own.policies ?? [])] }
      : {}),
  };
}

/** The effective method record leaves interception with the declaring class. */
function inheritedMethod(own: MethodMeta): MethodMeta {
  const inherited = { ...own };
  delete inherited.transactional;
  delete inherited.cacheable;
  delete inherited.cacheEvict;
  delete inherited.retryable;
  return inherited;
}

type GatewayEntry = Extract<IngressMetadata, { kind: 'gateway' }>;

/** Reports which inherited entries an own primary declaration replaces. */
function isPrimary(
  entry: IngressMetadata,
): entry is Exclude<
  IngressMetadata,
  { kind: 'gateway' | 'grpc-service' | 'ingress-behaviors' | 'pipeline-behaviors' }
> {
  return (
    'handler' in entry &&
    entry.kind !== 'ingress-behaviors' &&
    entry.kind !== 'pipeline-behaviors' &&
    entry.handler !== CLASS_POSITION_KEY &&
    (entry.kind !== 'job-event' || entry.method)
  );
}

/** Keeps overridden gateway options local, while retaining base handshake guards. */
function mergeGatewayGuards(
  entry: GatewayEntry,
  baseGuards: NonNullable<WebSocketRouteOptions['guards']>,
): GatewayEntry {
  if (baseGuards.length === 0) return entry;
  return {
    ...entry,
    options: { ...entry.options, guards: [...baseGuards, ...(entry.options?.guards ?? [])] },
  };
}

/** Merges one class's ingress declarations, keeping repeats on that class. */
function mergeIngress(
  base: readonly IngressMetadata[],
  own: readonly IngressMetadata[],
): IngressMetadata[] {
  const primaries = new Set(own.filter(isPrimary).map((entry) => entry.handler));
  const gateway = own.some((entry) => entry.kind === 'gateway');
  const grpc = own.some((entry) => entry.kind === 'grpc-service');
  const baseGuards = gateway
    ? base.flatMap((entry) => (entry.kind === 'gateway' ? (entry.options?.guards ?? []) : []))
    : [];
  return [
    ...base.filter((entry) => {
      if (entry.kind === 'gateway') return !gateway;
      if (entry.kind === 'grpc-service') return !grpc;
      return !isPrimary(entry) || !primaries.has(entry.handler);
    }),
    ...own.map((entry) =>
      entry.kind === 'gateway' ? mergeGatewayGuards(entry, baseGuards) : entry,
    ),
  ];
}

/** Shared empty result for classes that marked no parameter `@Optional`. */
const EMPTY_INDICES: ReadonlySet<number> = new Set<number>();

interface IOwnMetadata {
  readonly controllers: Map<Constructor, ControllerMetadata>;
  readonly declaredPaths: Set<Constructor>;
  readonly methods: Map<Constructor, Map<string, MethodMeta>>;
}

const ownMetadata = new WeakMap<MetadataStore, IOwnMetadata>();

/** Reports whether discovery should treat this class as a controller. */
export function declaresController(store: MetadataStore, target: Constructor): boolean {
  return ownMetadata.get(store)?.declaredPaths.has(target) === true;
}

/** Returns the controller record declared on this class. */
export function getOwnController(
  store: MetadataStore,
  target: Constructor,
): ControllerMetadata | undefined {
  drainOwn(store, target);
  return ownMetadata.get(store)?.controllers.get(target);
}

/** Returns the method records declared on this class. */
export function getOwnMethods(
  store: MetadataStore,
  target: Constructor,
): ReadonlyMap<string, MethodMeta> {
  drainOwn(store, target);
  return ownMetadata.get(store)?.methods.get(target) ?? new Map();
}

/** Applies the writes deferred by this class's member decorators. */
function drainOwn(store: MetadataStore, target: Constructor): void {
  for (const write of takePending(target)) {
    write(store, target);
  }
}

/**
 * Concrete {@linkcode IMetadataStore}. Decorators call the `merge*`/`add*`
 * methods; the `DecoratorPlugin` and other consumers read the readonly
 * `controllers`, `services`, and `routes` maps.
 *
 * A single module-level instance ({@linkcode metadataStore}) is shared by all
 * decorators in the process — decorators are applied at class-definition
 * time and have no context to receive a store instance.
 *
 * @since 0.1.0
 */
export class MetadataStore implements IMetadataStore {
  private readonly _controllerPaths = new Set<Constructor>();
  private readonly _controllers = new Map<Constructor, ControllerMetadata>();
  private readonly _services = new Map<Constructor, ServiceMetadata>();
  private readonly _methods = new Map<Constructor, Map<string, MethodMeta>>();
  private readonly _custom: CustomDecoratorRecord[] = [];
  private readonly _ctorOptional = new Map<Constructor, Set<number>>();
  private readonly _modules = new Map<Constructor, ModuleMetadata>();
  private readonly _ingress = new Map<Constructor, IngressMetadata[]>();
  private readonly _policyClasses = new Map<
    Constructor,
    { name?: string; readonly abilities: Map<string, boolean> }
  >();

  constructor() {
    ownMetadata.set(this, {
      controllers: this._controllers,
      declaredPaths: this._controllerPaths,
      methods: this._methods,
    });
  }

  /** Controller metadata keyed by the class that declared it. */
  get controllers(): Map<Constructor, Readonly<Record<string, unknown>>> {
    return this._controllers as unknown as Map<Constructor, Readonly<Record<string, unknown>>>;
  }

  /** Service metadata keyed by the class that declared it. */
  get services(): Map<Constructor, Readonly<Record<string, unknown>>> {
    return this._services as unknown as Map<Constructor, Readonly<Record<string, unknown>>>;
  }

  /**
   * Materialized route metadata, one entry per (controller, HTTP verb).
   * Each class lists only its own route declarations.
   */
  get routes(): Map<Constructor, ReadonlyArray<Readonly<Record<string, unknown>>>> {
    const out = new Map<Constructor, ReadonlyArray<Readonly<Record<string, unknown>>>>();
    for (const [target, methods] of this._methods) {
      const list: RouteMetadata[] = [];
      for (const meta of methods.values()) {
        for (const binding of meta.bindings) {
          list.push(this.materializeRoute(meta, binding));
        }
      }
      out.set(target, list as unknown as ReadonlyArray<Readonly<Record<string, unknown>>>);
    }
    return out;
  }

  /**
   * Merges a partial into a class's controller metadata, creating it if
   * absent. Arrays append; scalar fields replace.
   *
   * @param target - The decorated class
   * @param partial - Fields to merge
   */
  mergeController(target: Constructor, partial: Partial<ControllerMetadata>): void {
    if (partial.path !== undefined) this._controllerPaths.add(target);
    const existing = this._controllers.get(target) ?? emptyController('');
    this._controllers.set(target, mergeControllerRecords(existing, partial));
  }

  /** Returns the effective controller metadata for a class. */
  getController(target: Constructor): ControllerMetadata | undefined {
    let result: ControllerMetadata | undefined;
    for (const owner of constructorChain(target).reverse()) {
      const own = getOwnController(this, owner);
      if (own === undefined) continue;
      if (result === undefined) {
        result = own;
      } else {
        result = mergeControllerRecords(result, {
          ...own,
          path: this._controllerPaths.has(owner) ? own.path : result.path,
        });
      }
    }
    if (result !== undefined && result !== this._controllers.get(target)) {
      return { ...result, tags: [...new Set(result.tags)] };
    }
    return result;
  }

  /** Reports whether a class has effective controller metadata. */
  hasController(target: Constructor): boolean {
    return this.getController(target) !== undefined;
  }

  /**
   * Merges a partial into a class's service metadata, creating it if absent.
   *
   * @param target - The decorated class
   * @param partial - Fields to merge
   */
  mergeService(target: Constructor, partial: Partial<ServiceMetadata>): void {
    const existing = this._services.get(target) ?? {};
    const merged: ServiceMetadata = { ...existing };
    if (partial.scope !== undefined) {
      merged.scope = partial.scope;
    }
    if (partial.token !== undefined) {
      merged.token = partial.token;
    }
    if (partial.inject !== undefined) {
      merged.inject = partial.inject;
    }
    this._services.set(target, merged);
  }

  /**
   * Marks one constructor parameter as optional, keyed by its argument index.
   *
   * Stored separately from the token map because `@Optional` and `@Inject` are
   * independent decorators on the same parameter and may be applied in either
   * order; recording them in one structure would make the result depend on that
   * order.
   *
   * @param target - The decorated class
   * @param index - Zero-based constructor argument index
   */
  mergeCtorOptional(target: Constructor, index: number): void {
    const indices = this._ctorOptional.get(target) ?? new Set<number>();
    indices.add(index);
    this._ctorOptional.set(target, indices);
  }

  /**
   * Returns the optional indices paired with the effective injection list.
   *
   * @param target - The class to look up
   * @returns The optional argument indices; empty when none were declared
   */
  ctorOptional(target: Constructor): ReadonlySet<number> {
    const chain = constructorChain(target);
    for (const owner of chain) drainOwn(this, owner);
    const owner = this.#injectionOwner(chain) ?? target;
    return this._ctorOptional.get(owner) ?? EMPTY_INDICES;
  }

  /**
   * Replaces a class's optional-argument set outright.
   *
   * `mergeService` REPLACES `inject` while {@linkcode mergeCtorOptional}
   * ACCUMULATES, so two stacked `@Inject(...)` decorators would leave the
   * winning token list paired with the loser's optional indices — silently
   * marking a required dependency absent-tolerant, or naming an index the
   * shorter replacement list cannot cover, which `effectiveOptional` then
   * refuses at startup. `Inject` writes both fields through one call each so the
   * last decorator to apply owns the whole declaration.
   *
   * @param target - The decorated class
   * @param indices - The complete set of optional argument indices
   */
  setCtorOptional(target: Constructor, indices: Iterable<number>): void {
    const set = new Set(indices);
    if (set.size === 0) {
      this._ctorOptional.delete(target);
      return;
    }
    this._ctorOptional.set(target, set);
  }

  /**
   * Returns the effective service metadata, keeping the token class-local.
   *
   * @param target - The class to look up
   * @returns The metadata, if any
   */
  getService(target: Constructor): ServiceMetadata | undefined {
    const chain = constructorChain(target);
    for (const owner of chain) drainOwn(this, owner);
    const nearest = chain.map((owner) => this._services.get(owner));
    if (nearest.every((entry) => entry === undefined)) return undefined;
    const scope = nearest.find((entry) => entry?.scope !== undefined)?.scope;
    const token = this._services.get(target)?.token;
    const injectionOwner = this.#injectionOwner(chain);
    const inject =
      injectionOwner === undefined ? undefined : this._services.get(injectionOwner)?.inject;
    return {
      ...(scope === undefined ? {} : { scope }),
      ...(token === undefined ? {} : { token }),
      ...(inject === undefined ? {} : { inject }),
    };
  }

  /** Selects the class that contributes the token list and optional indices. */
  #injectionOwner(chain: readonly Constructor[]): Constructor | undefined {
    // A list belongs to the constructor it was written for, so the search ends
    // at the nearest class that declares constructor parameters.
    const owner = chain.find(
      (entry) => entry.length > 0 || this._services.get(entry)?.inject !== undefined,
    );
    return owner !== undefined && this._services.get(owner)?.inject !== undefined
      ? owner
      : undefined;
  }

  /** Reports whether a class has effective service metadata. */
  hasService(target: Constructor): boolean {
    return this.getService(target) !== undefined;
  }

  /**
   * Merges a partial module declaration into a class's metadata.
   *
   * Every module member is additive, matching the existing collection-valued
   * decorator metadata behavior.
   *
   * @param target - The decorated module class
   * @param partial - Module members to record
   */
  mergeModule(target: Constructor, partial: Partial<ModuleMetadata>): void {
    const existing = this._modules.get(target) ?? { controllers: [], providers: [], imports: [] };
    this._modules.set(target, {
      controllers: [...existing.controllers, ...(partial.controllers ?? [])],
      providers: [...existing.providers, ...(partial.providers ?? [])],
      imports: [...existing.imports, ...(partial.imports ?? [])],
    });
  }

  /**
   * Returns a class's module declaration, if it has one.
   *
   * @param target - The class to inspect
   * @returns Module metadata, or `undefined` for a class without `@Module`
   */
  getModule(target: Constructor): ModuleMetadata | undefined {
    drainOwn(this, target);
    return this._modules.get(target);
  }

  /**
   * Records one non-HTTP ingress declaration for a class.
   *
   * @internal
   */
  addIngress(target: Constructor, metadata: IngressMetadata): void {
    const entries = this._ingress.get(target) ?? [];
    entries.push(metadata);
    this._ingress.set(target, entries);
  }

  /**
   * Returns the effective non-HTTP ingress declarations for a class.
   *
   * @internal
   */
  getIngress(target: Constructor): readonly IngressMetadata[] {
    let result: readonly IngressMetadata[] = [];
    for (const owner of constructorChain(target).reverse()) {
      drainOwn(this, owner);
      const own = this._ingress.get(owner);
      if (own !== undefined) result = mergeIngress(result, own);
    }
    return result;
  }

  /**
   * Records a policy class's name (`@Policy`).
   *
   * @param target - The policy class
   * @param name - The policy name
   * @internal
   */
  setPolicyName(target: Constructor, name: string): void {
    this.#policyClass(target).name = name;
  }

  /**
   * Records one ability method of a policy class (`@Ability`).
   *
   * @param target - The policy class
   * @param method - The ability method name
   * @param anonymous - Whether it opted in to anonymous principals
   * @internal
   */
  addPolicyAbility(target: Constructor, method: string, anonymous: boolean): void {
    this.#policyClass(target).abilities.set(method, anonymous);
  }

  /**
   * Returns the effective policy name and abilities for a class.
   *
   * @param target - The class to inspect
   * @returns The policy metadata, or `undefined` when neither decorator ran
   * @internal
   */
  getPolicyClass(target: Constructor): PolicyClassMetadata | undefined {
    let result: PolicyClassMetadata | undefined;
    for (const owner of constructorChain(target).reverse()) {
      drainOwn(this, owner);
      const own = this._policyClasses.get(owner);
      if (own === undefined) continue;
      result = {
        ...result,
        ...own,
        abilities: new Map([...(result?.abilities ?? []), ...own.abilities]),
      };
    }
    return result;
  }

  /** Returns the mutable policy-class record, creating it if absent. */
  #policyClass(target: Constructor): { name?: string; readonly abilities: Map<string, boolean> } {
    let entry = this._policyClasses.get(target);
    if (entry === undefined) {
      entry = { abilities: new Map() };
      this._policyClasses.set(target, entry);
    }
    return entry;
  }

  /**
   * Returns the (mutable) method accumulator for a controller method,
   * creating it if absent.
   *
   * @param target - The controller class
   * @param handler - The method name
   * @returns The method metadata accumulator
   */
  getOrCreateMethod(target: Constructor, handler: string): MethodMeta {
    let methods = this._methods.get(target);
    if (methods === undefined) {
      methods = new Map();
      this._methods.set(target, methods);
    }
    let meta = methods.get(handler);
    if (meta === undefined) {
      meta = emptyMethod(handler);
      methods.set(handler, meta);
    }
    return meta;
  }

  /**
   * Adds an HTTP verb + path binding to a method (`@Get`, `@Post`, …).
   *
   * @param target - The controller class
   * @param handler - The method name
   * @param method - The HTTP method
   * @param path - The route path
   */
  addRouteBinding(target: Constructor, handler: string, method: HttpMethod, path: string): void {
    const meta = this.getOrCreateMethod(target, handler);
    meta.bindings.push({ method, path });
  }

  /**
   * Merges a partial into a method's accumulator. Arrays append; scalar
   * fields replace. Parameter decorators append to `params`.
   *
   * @param target - The controller class
   * @param handler - The method name
   * @param mutate - A function that mutates the accumulator
   */
  mutateMethod(target: Constructor, handler: string, mutate: (meta: MethodMeta) => void): void {
    const meta = this.getOrCreateMethod(target, handler);
    mutate(meta);
  }

  /**
   * Appends a parameter to a method's accumulator.
   *
   * @param target - The controller class
   * @param handler - The method name
   * @param param - The parameter metadata
   */
  storeParam(target: Constructor, handler: string, param: ParameterMetadata): void {
    this.mutateMethod(target, handler, (meta) => {
      meta.params.push(param);
    });
  }

  /**
   * Returns the effective method records for a class.
   *
   * @param target - The controller class
   * @returns Method name → accumulator
   */
  getMethods(target: Constructor): ReadonlyMap<string, MethodMeta> {
    const result = new Map<string, MethodMeta>();
    for (const owner of constructorChain(target).reverse()) {
      for (const [name, declared] of getOwnMethods(this, owner)) {
        if (name === CLASS_POSITION_KEY && owner !== target) continue;
        const own = owner === target ? declared : inheritedMethod(declared);
        const base = result.get(name);
        result.set(name, base === undefined ? own : mergeMethodRecords(base, own));
      }
    }
    return result;
  }

  /**
   * Returns the materialized {@linkcode RouteMetadata} entries for a
   * controller — one per (method, HTTP verb). Unlike the
   * {@linkcode IMetadataStore.routes} getter (loosely typed for external
   * consumers), this returns the concrete shape the plugin composes routes
   * from.
   *
   * @param target - The controller class
   * @returns Materialized route metadata (empty when none)
   */
  getRoutesFor(target: Constructor): RouteMetadata[] {
    const methods = this.getMethods(target);
    const list: RouteMetadata[] = [];
    for (const meta of methods.values()) {
      for (const binding of meta.bindings) {
        list.push(this.materializeRoute(meta, binding));
      }
    }
    return list;
  }

  /**
   * Records a custom decorator for replay at registration time.
   *
   * @param record - The custom decorator record
   */
  addCustomDecorator(record: CustomDecoratorRecord): void {
    this._custom.push(record);
  }

  /**
   * Returns all recorded custom decorators.
   *
   * @returns The custom decorator records
   */
  getCustomDecorators(): readonly CustomDecoratorRecord[] {
    return this._custom;
  }

  /**
   * Removes all stored metadata. Intended for test isolation — decorators
   * applied at module-evaluation time are NOT re-run, so callers that rely on
   * decorated fixtures should not clear between tests using those fixtures.
   */
  clear(): void {
    this._controllerPaths.clear();
    this._controllers.clear();
    this._services.clear();
    this._methods.clear();
    this._custom.length = 0;
    this._ctorOptional.clear();
    this._modules.clear();
    this._ingress.clear();
    this._policyClasses.clear();
  }

  /**
   * Builds a single materialized {@linkcode RouteMetadata} from a method
   * accumulator and one of its bindings.
   */
  private materializeRoute(meta: MethodMeta, binding: RouteBinding): RouteMetadata {
    return {
      method: binding.method,
      path: binding.path,
      handler: meta.handler,
      params: [...meta.params],
      middleware: [...meta.middleware],
      ...(meta.middlewareAfterIdempotency.length > 0
        ? { middlewareAfterIdempotency: [...meta.middlewareAfterIdempotency] }
        : {}),
      guards: [...meta.guards],
      interceptors: [...meta.interceptors],
      filters: [...meta.filters],
      ...(meta.schema !== undefined ? { schema: meta.schema } : {}),
      ...(meta.openapi !== undefined ? { openapi: meta.openapi } : {}),
      ...(meta.isPublic ? { isPublic: true } : {}),
      ...(meta.roles !== undefined ? { roles: [...meta.roles] } : {}),
      ...(meta.permissions !== undefined ? { permissions: [...meta.permissions] } : {}),
      ...(meta.view !== undefined ? { view: meta.view } : {}),
      ...(meta.httpCode !== undefined ? { httpCode: meta.httpCode } : {}),
      ...(meta.name !== undefined ? { name: meta.name } : {}),
      ...(meta.maxBodyBytes !== undefined ? { maxBodyBytes: meta.maxBodyBytes } : {}),
      ...(meta.idempotent !== undefined ? { idempotent: meta.idempotent } : {}),
      ...(meta.mcpTool !== undefined ? { mcpTool: meta.mcpTool } : {}),
      ...(meta.redirect !== undefined ? { redirect: meta.redirect } : {}),
      ...(meta.responseHeaders !== undefined ? { responseHeaders: [...meta.responseHeaders] } : {}),
      ...(meta.policies !== undefined ? { policies: [...meta.policies] } : {}),
      ...(meta.scopedRoles !== undefined ? { scopedRoles: meta.scopedRoles } : {}),
      ...(meta.scopedPermissions !== undefined
        ? { scopedPermissions: meta.scopedPermissions }
        : {}),
    };
  }
}

/**
 * The process-wide singleton decorators write to. The `DecoratorPlugin`
 * registers this same instance under `CAPABILITIES.METADATA_STORE` so
 * `ctx.metadata` resolves to it.
 *
 * @since 0.1.0
 */
export const metadataStore: MetadataStore = new MetadataStore();
