/**
 * GraphQL plugin options and related types.
 *
 * @module
 */

import type {
  GraphqlConnectionInfo,
  IPrincipal,
  IRequestContext,
  IServiceRegistry,
  ITenant,
} from '@setu-ts/common';
import type { GraphqlModuleLike, GraphqlSchemaLike } from './graphql-runtime.ts';

/**
 * Resolver map for schema-first construction.
 *
 * Keys are type names, values are objects mapping field names to resolvers
 * or scalar resolver maps ({@linkcode GraphqlScalarResolver}).
 */
export type ResolverMap = Record<string, TypeResolverMap | GraphqlScalarResolver>;

/**
 * The resolver entries for one object or interface type.
 *
 * A field maps to a plain {@linkcode FieldResolver}, or — for a field of the
 * `Subscription` root type — to a {@linkcode SubscriptionResolver} carrying the
 * event source.
 *
 * The field entry is {@linkcode AnyFieldResolver} (X6-4): a map stores resolvers
 * it never calls itself — graphql does, with values only it knows — so the entry
 * type must accept ANY resolver instantiation. Under `strictFunctionTypes` the
 * bare all-`unknown` `FieldResolver` cannot: a narrowly annotated resolver
 * (`FieldResolver<IssueRow, DefaultGraphqlContext, { id: string }>`) has
 * narrower parameters, which is a contravariance error against `unknown`.
 */
export type TypeResolverMap = Record<
  string,
  AnyFieldResolver | AnySubscriptionResolver | (() => unknown) // __resolveType for interfaces
>;

/**
 * The entry type for a field resolver stored in a {@linkcode TypeResolverMap}.
 *
 * Declared with **method syntax**, which TypeScript compares **bivariantly**
 * even under `strictFunctionTypes` — the documented escape hatch for exactly
 * this case. That buys both halves at once, and both are load-bearing:
 *
 * 1. A narrowly annotated resolver assigns (`(parent: IssueRow) => parent.title`),
 *    which is X6-4's goal and what the all-`unknown` `FieldResolver` rejected.
 * 2. An UNANNOTATED resolver still receives these declared parameter types
 *    contextually, so `(_source, args) => rows.find((r) => r.id === args.id)`
 *    infers `args` as `Record<string, unknown>` and compiles.
 *
 * Instantiating `FieldResolver` at `never` buys only (1). It makes every
 * parameter of an unannotated resolver infer `never`, so `args.id` becomes
 * `Property 'id' does not exist on type 'never'` — which broke `apps/graphql-demo`,
 * whose resolvers are written the ordinary unannotated way. Bivariance is the
 * only form that serves both authoring styles.
 */

export type AnyFieldResolver = {
  resolver(
    source: unknown,
    args: Record<string, unknown>,
    context: unknown,
    info: unknown,
  ): unknown;
}['resolver'];

/**
 * The entry type for a SUBSCRIPTION resolver stored in a
 * {@linkcode TypeResolverMap}.
 *
 * The bivariant counterpart of {@linkcode AnyFieldResolver}, for the same
 * reason and by the same mechanism: `TypeResolverMap` bound the bare
 * `SubscriptionResolver`, whose defaults are all `unknown`, so a typed
 * subscription entry — `resolve: (payload: Book) => payload.title` — was
 * rejected under `strictFunctionTypes` with
 * `Type 'unknown' is not assignable to type 'Book'`. That is X6-4's defect
 * surviving on the subscription arm.
 *
 * `subscribe` is declared with method syntax (bivariant) and `resolve` reuses
 * {@linkcode AnyFieldResolver}, so a typed subscription assigns while an
 * unannotated one still gets its parameters contextually. Instantiating
 * `SubscriptionResolver` at `never` would buy the first and lose the second,
 * which is the regression the field arm already hit.
 */
export interface AnySubscriptionResolver {
  /** Produces the event source for this subscription field. */
  subscribe(
    source: unknown,
    args: Record<string, unknown>,
    context: unknown,
    info: unknown,
  ): AsyncIterable<unknown> | Promise<AsyncIterable<unknown>>;
  /** Maps each emitted payload to the field value. Optional. */
  resolve?: AnyFieldResolver;
}

/**
 * A field resolver function.
 *
 * Generic with `unknown` defaults, matching graphql-js's own
 * `GraphQLFieldResolver<TSource, TContext, TArgs>` shape. The defaults keep
 * every existing resolver assignable; a narrow annotation —
 * `FieldResolver<IssueRow, DefaultGraphqlContext, { id: string }>` — assigns
 * cleanly too, which under `strictFunctionTypes` was impossible while the
 * parameters were non-generic `unknown` (X6-4).
 *
 * @typeParam TSource - The parent value the field resolves from.
 * @typeParam TContext - The resolver context (see {@linkcode DefaultGraphqlContext}).
 * @typeParam TArgs - The field's argument object.
 */
export type FieldResolver<
  TSource = unknown,
  TContext = unknown,
  TArgs = Record<string, unknown>,
> = (source: TSource, args: TArgs, context: TContext, info: unknown) => unknown;

/**
 * A subscription field's resolver pair.
 *
 * `subscribe` returns the async iterable the field streams from and is
 * attached to the schema field's `subscribe` slot; the optional `resolve` maps
 * each emitted payload to the field value, exactly as graphql defines it.
 *
 * Without this arm a subscription is unexpressible in the schema-first map:
 * an entry has to be a function, and assigning `{ subscribe }` to a field's
 * `resolve` leaves `subscribe` unset, which makes `graphql.subscribe()` throw
 * "Subscription field must return Async Iterable".
 *
 * @since 0.3.0
 */
export interface SubscriptionResolver<
  TSource = unknown,
  TContext = unknown,
  TArgs = Record<string, unknown>,
> {
  /** Produces the event source for this subscription field. */
  subscribe: (
    source: TSource,
    args: TArgs,
    context: TContext,
    info: unknown,
  ) => AsyncIterable<unknown> | Promise<AsyncIterable<unknown>>;
  /** Maps each emitted payload to the field value. Optional. */
  resolve?: FieldResolver<TSource, TContext, TArgs>;
}

/**
 * Custom scalar resolver methods.
 *
 * Supply any subset of `serialize`, `parseValue`, and `parseLiteral`; omitted
 * members leave graphql's identity default in place.
 *
 * @since 0.3.0
 */
export interface GraphqlScalarResolver {
  /** Serialize an internal value to JSON-safe output. */
  serialize?(value: unknown): unknown;
  /** Parse a client input value (variable). */
  parseValue?(value: unknown): unknown;
  /**
   * Parse a literal AST value (inline argument).
   *
   * @param node - The literal AST node
   * @param variables - Variable values in scope, when graphql supplies them
   */
  parseLiteral?(node: unknown, variables?: Record<string, unknown> | null): unknown;
}

/**
 * Subscription transport configuration.
 *
 * @since 0.3.0
 */
export interface GraphqlSubscriptionsOptions {
  /**
   * WebSocket transport options. `false` disables WS subscriptions;
   * `{}` enables with defaults. Absent defaults to enabled when
   * `CAPABILITIES.WEBSOCKET` is available.
   */
  websocket?: GraphqlWsTransportOptions | false;
  /**
   * SSE transport options. `false` disables SSE subscriptions;
   * `{}` enables with defaults. Present by default.
   */
  sse?: GraphqlSseTransportOptions | false;
}

/**
 * WebSocket transport options for GraphQL subscriptions.
 *
 * @since 0.3.0
 */
export interface GraphqlWsTransportOptions {
  /** The WebSocket endpoint path; defaults to `path` without a trailing `/`, then `/ws` (`/graphql/` → `/graphql/ws`). */
  path?: string;
  /**
   * Milliseconds to wait for `connection_init` before closing with code 4408.
   * Default `3000`.
   */
  connectionInitWaitMs?: number;
  /**
   * Milliseconds between protocol `ping` frames. `0` disables.
   * Default `0`.
   */
  heartbeatMs?: number;
  /**
   * Called on `connection_init` BEFORE the ack. Only `true` or an omitted answer accepts. Other answers close
   * the socket with `4403: Forbidden`. May write to `conn.data` to establish
   * identity for the default resolver context.
   */
  onConnect?: (info: GraphqlConnectionInfo) => boolean | void | Promise<boolean | void>;
}

/**
 * SSE transport options for GraphQL subscriptions.
 *
 * @since 0.3.0
 */
export interface GraphqlSseTransportOptions {
  /** The SSE endpoint path; defaults to `path` without a trailing `/`, then `/stream` (`/graphql/` → `/graphql/stream`). */
  path?: string;
  /**
   * Milliseconds between `:keep-alive` comment frames. `0` disables.
   * Default `0`.
   */
  heartbeatMs?: number;
}

/**
 * APQ (Automatic Persisted Queries) options.
 *
 * @since 0.3.0
 */
export interface GraphqlApqOptions {
  /**
   * TTL in seconds for cache-store entries. Default `300`. It must be a finite
   * number above 0: `NaN`, `Infinity`, `0` or a negative value is refused with a
   * `RangeError` when the plugin is created. The in-memory fallback (no
   * `CAPABILITIES.CACHE`) keeps entries until evicted and does not read it.
   */
  ttlSeconds?: number;
  /**
   * Maximum entries in the in-memory LRU fallback. Default `1000`. It must be a
   * whole number of at least 1: any other value (`NaN`, `Infinity`, `0`, a
   * negative or fractional number) is refused with a `RangeError` when the
   * plugin registers, whether or not a cache store is registered.
   */
  maxEntries?: number;
}

/**
 * The error sink the plugin hands to the service and the route handler.
 *
 * Structural on purpose, so the plugin does not depend on the logger plugin.
 * Its second argument is the raw thrown value, which `IPluginContext.logger`
 * would take as the whole metadata record: the plugin adapts the context logger
 * (the error goes under an `error` key, where the logger serializes and redacts
 * it), so a caller constructing `GraphqlService` itself should do the same.
 */
export interface GraphqlLogger {
  error(message: string, error?: unknown): void;
}

/**
 * Context input for custom context building.
 *
 * Widened in M51b to carry an optional {@linkcode GraphqlConnectionInfo} when
 * the operation arrives over a WebSocket subscription.
 */
export interface GraphqlContextInput {
  services: unknown;
  request?: unknown;
  /**
   * The HTTP request context: present over HTTP and the GraphQL SSE transport,
   * absent over the WebSocket transport and on a server-side call made without
   * one.
   */
  requestContext?: IRequestContext;
  /** Present when the operation arrives over a WebSocket subscription. */
  connection?: GraphqlConnectionInfo;
}

/**
 * Default context shape that resolvers receive.
 *
 * Typed against `@setu-ts/common` (X6-4) so a resolver can reach the service
 * registry and the auth/tenancy principals without hand-written casts.
 *
 * The per-transport shape is deliberate (X6-6):
 * - **HTTP** — `requestContext` is present, `connection` absent.
 * - **WebSocket** — `connection` is present, `requestContext` **absent** (not
 *   `undefined`): the runtime closes the upgrade request once the handshake
 *   response is returned, so a synthesized context would be dead by the time
 *   a resolver runs. The upgrade request's headers and query live on
 *   {@linkcode GraphqlConnectionInfo.headers} and `.query`.
 */
export interface DefaultGraphqlContext {
  /** The live service registry (request-scoped over HTTP, plugin-level over WS). */
  services: IServiceRegistry;
  /** The HTTP request context. Absent over the WebSocket transport. */
  requestContext?: IRequestContext;
  /** The authenticated principal, when the auth middleware published one. */
  user?: IPrincipal;
  /** The resolved tenant, when tenancy resolved one. */
  tenant?: ITenant;
  /** The WebSocket connection info. Present only over the WS transport. */
  connection?: GraphqlConnectionInfo;
}

/**
 * Schema-first arm options.
 */
export interface GraphqlSchemaFirstOptions {
  /** SDL string defining the schema. */
  typeDefs: string;
  /** Resolver map to attach to the schema. */
  resolvers: ResolverMap;
  /** Disallow code-first option. */
  schema?: never;
}

/**
 * Code-first arm options.
 */
export interface GraphqlCodeFirstOptions {
  /** Pre-built schema from the application. */
  schema: GraphqlSchemaLike;
  /** Disallow schema-first options. */
  typeDefs?: never;
  resolvers?: never;
}

/**
 * Union of schema construction options — mutually exclusive arms.
 *
 * Supplying both arms results in a compile error due to the `?: never` fields.
 */
export type GraphqlPluginOptions = (GraphqlSchemaFirstOptions | GraphqlCodeFirstOptions) & {
  /**
   * Path for the GraphQL endpoint. Defaults to '/graphql'.
   */
  path?: string;

  /**
   * Enable GraphiQL UI. When omitted, it follows the runtime environment: off
   * when `NODE_ENV` is `production` (read from `IRuntimeServices.env` at
   * registration), on anywhere else. Without a registered runtime it is on.
   * An explicit value always wins.
   */
  graphiql?: boolean;

  /**
   * Enable schema introspection. When omitted, it follows the runtime
   * environment: off when `NODE_ENV` is `production` (read from
   * `IRuntimeServices.env` at registration), on anywhere else. Without a
   * registered runtime it is on. An explicit value always wins.
   */
  introspection?: boolean;

  /**
   * Maximum query depth. Defaults to 10. Set to 0 to disable. A value that is
   * not a non-negative integer (`NaN`, `Infinity`, a negative or fractional
   * number) is refused when the plugin is created.
   *
   * Depth counts through fragment spreads (a field in a fragment counts where
   * the fragment is spread); only fields add a level.
   *
   * Bounds NESTING only. A document can be two levels deep and still ask for
   * a hundred thousand fields, because every alias is a separate field — see
   * {@linkcode GraphqlPluginOptions.maxNodes}, which bounds that dimension.
   */
  maxDepth?: number;

  /**
   * Maximum number of fields a document may resolve, counting every alias
   * separately and expanding each fragment spread at its spread site.
   *
   * Omitted or `0`, unbounded — the released behaviour. The only limit then
   * standing between an alias bomb and the process is the request-body size,
   * which one HTTP request can exhaust: 100,000 aliases at depth 2 is a
   * ~2 MB document.
   *
   * Left off by default because a legitimate large document in an existing
   * application would otherwise start being refused. Pick a budget from the
   * largest query your own clients issue and set it.
   *
   * @since 0.5.0
   */
  maxNodes?: number;

  /**
   * Maximum lexical tokens a document may contain. Defaults to 15000; 0 disables the limit.
   *
   * Checked by graphql's parser before any validation rule runs, so an oversized document costs
   * neither validation nor execution and is answered like a parse error. The standard
   * introspection query is about 160 tokens. A value that is not a non-negative integer is refused
   * when the plugin is created.
   *
   * With `0`, nothing bounds the token count before validation; a document that still exhausts
   * the engine's call stack is answered with `Document is too complex to process`.
   *
   * Needs graphql 16.6 or newer.
   *
   * @since 0.14.0
   */
  maxTokens?: number;

  /**
   * Maximum nesting of `{` and `[` in a document. Defaults to 200; 0 disables the limit.
   *
   * Checked on the source text before parsing, so a deeply nested document costs neither parsing nor
   * validation; it is answered like a parse error. The same limit bounds the nesting of objects and
   * arrays in a request's `variables`, the variables object itself counting as level 1
   * (`Variables nesting exceeds <n> levels`). A value that is not a
   * non-negative integer is
   * refused when the plugin is created.
   *
   * @since 0.14.0
   */
  maxNestingDepth?: number;

  /**
   * Additional validation rules to append.
   */
  validationRules?: unknown[];

  /**
   * Mask internal errors. Defaults to true.
   */
  maskInternalErrors?: boolean;

  /**
   * Custom error formatter applied after masking. When it fails, the client gets
   * `Internal server error` and the failure is logged.
   */
  formatError?: (error: unknown) => unknown | Promise<unknown>;

  /**
   * Maximum number of documents to cache. Defaults to 1000. Set to 0 to disable.
   */
  documentCacheSize?: number;

  /**
   * Custom context builder. Receives the services, plus the request context and
   * its request over HTTP and SSE, or the WebSocket connection over WebSocket.
   */
  buildContext?: (input: GraphqlContextInput) => unknown | Promise<unknown>;

  /**
   * Root value passed to execute.
   */
  rootValue?: unknown;

  /**
   * Injected graphql module to use instead of lazy loading.
   * Required when the application uses its own graphql copy.
   */
  graphqlModule?: GraphqlModuleLike;

  /**
   * Subscription transport configuration. Absent → no transport routes are
   * registered (byte-identical to M51 behavior).
   *
   * @since 0.3.0
   */
  subscriptions?: GraphqlSubscriptionsOptions;

  /**
   * APQ (Automatic Persisted Queries) configuration. Absent → APQ disabled.
   *
   * @since 0.3.0
   */
  apq?: GraphqlApqOptions | false;

  /**
   * Maximum number of requests in a batch. `0` (default) disables batching;
   * an array body is still refused with `400`. Set above `0` to enable.
   *
   * @since 0.3.0
   */
  maxBatchSize?: number;
};
