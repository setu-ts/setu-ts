/**
 * GraphQL service implementation.
 *
 * @module
 */

import { callbackAnswers } from '@setu-ts/common/checks';
import { checks, count, validationRules } from '../interfaces/option-checks.ts';
import type {
  GraphqlExecutionOutcome,
  GraphqlExecutionResult,
  GraphqlOperationContext,
  GraphqlRequestParams,
  GraphqlSubscriptionOutcome,
  IGraphqlService,
  IPrincipal,
  IRequestContext,
  IServiceRegistry,
  ITenant,
} from '@setu-ts/common';
import type { GraphqlLogger } from '../interfaces/options.ts';
import type { GraphqlRuntime, GraphqlSchemaLike } from '../interfaces/graphql-runtime.ts';
import type { DefaultGraphqlContext, GraphqlContextInput } from '../interfaces/options.ts';
import { parsePostBody } from '../http/request-parser.ts';
import type { ParseError } from '../http/request-parser.ts';
import { DocumentCache } from '../execution/document-cache.ts';
import { executeGraphql, toInternalError } from '../execution/executor.ts';
import { subscribeGraphql } from '../execution/subscribe.ts';
import { formatMaskedErrors, maskErrors } from '../security/mask-errors.ts';
import { createDepthLimitRule } from '../security/depth-limit.ts';
import { createMaxNodesRule } from '../security/max-nodes.ts';

type GraphqlServiceRequest = Omit<
  GraphqlRequestParams,
  'variables' | 'operationName' | 'extensions'
> & {
  operationName?: string | null;
  variables?: Record<string, unknown> | null;
  extensions?: Record<string, unknown> | null;
};

function parseRequest(
  input: GraphqlServiceRequest,
): GraphqlRequestParams | { error: GraphqlExecutionOutcome } {
  try {
    return parsePostBody(input);
  } catch (error) {
    const { message, code } = error as ParseError;
    return { error: { status: 400, result: { errors: [{ message, extensions: { code } }] } } };
  }
}

/** Options {@linkcode maskStream} forwards to {@linkcode maskErrors}. */
interface MaskOptions {
  maskInternalErrors: boolean;
  formatError?: ((error: unknown) => unknown | Promise<unknown>) | undefined;
  formatAnswers: ReturnType<typeof callbackAnswers>;
  logger?: GraphqlLogger;
}

async function maskAndFormat(
  result: Parameters<typeof maskErrors>[0],
  options: Parameters<typeof maskStream>[1],
): Promise<GraphqlExecutionResult> {
  // Apply formatError after masking both internal and exposed errors.
  const masked = maskErrors(result, options);
  return (
    options.formatError === undefined
      ? masked
      : await formatMaskedErrors(masked, options.formatError, options.formatAnswers, options.logger)
  ) as GraphqlExecutionResult;
}

/**
 * The method that decides whether an operation may be a mutation, derived from
 * the request it arrived on. Fails closed: only a `POST` request counts as
 * `POST`, so a cross-site navigation (a `GET`, sent with `SameSite=Lax`
 * cookies) or any other verb cannot run a mutation. `undefined` with no
 * request context — a server-side call, which is not method-checked.
 *
 * One rule for both {@linkcode GraphqlService.execute} and
 * {@linkcode GraphqlService.subscribe}.
 *
 * @param requestContext - The request the operation arrived on, if any
 * @returns `'POST'`, `'GET'`, or `undefined` without a request
 */
function operationMethodOf(requestContext?: IRequestContext): 'GET' | 'POST' | undefined {
  if (requestContext === undefined) return undefined;
  return requestContext.request.method === 'POST' ? 'POST' : 'GET';
}

/**
 * Structural guard for a value an `onConnect` hook may have written to
 * `conn.data` under the `'user'` key. The hook's contract is to store an
 * `IPrincipal`; anything else (a string id, a raw token) is dropped rather
 * than placed on a member typed `IPrincipal` — the context must never carry a
 * value that does not satisfy the type it is declared as.
 */
function isPrincipal(value: unknown): value is IPrincipal {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { id?: unknown }).id === 'string'
  );
}

/** Structural guard for a value written to `conn.data` under `'tenant'`. */
function isTenant(value: unknown): value is ITenant {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { id?: unknown }).id === 'string'
  );
}

/**
 * Wrap a live subscription so every emitted payload is masked, and a throw
 * from the source becomes a final masked error payload rather than a rejection
 * the transport has to invent a wire shape for.
 *
 * Hand-written rather than an async generator, so `return()` reaches the source
 * at once, even before the first `next()` and while a `next()` is pending (a
 * source that itself queues `return()` behind a pending `next()`, as an async
 * generator does, still settles that `next()` first; its value is dropped). An
 * async generator ends without running its body when returned before it
 * starts, which skipped the source's `return()`: a client that completed an
 * operation while `subscribe()` was resolving left a producer (a PubSub
 * listener, a database watch) open for the life of the process. The source is
 * released exactly once — on `return()`, when it finishes, or after its
 * failure becomes the final masked payload. A failed release reaches one
 * place: the caller of the `return()` that started it, or the logger when the
 * stream ended on its own (a later `return()` then resolves).
 *
 * @param source - The live subscription from graphql
 * @param options - Masking options
 * @returns An async iterator of masked payloads
 */
function maskStream(
  source: AsyncIterable<GraphqlExecutionResult>,
  options: MaskOptions,
): AsyncIterableIterator<GraphqlExecutionResult> {
  const iterator = source[Symbol.asyncIterator]();
  let released = false;
  let returned = false;
  // The source's release, started once: every later `return()` awaits the same
  // promise, so none reports done before the source has actually closed (or
  // misses that its close failed).
  let releasing: Promise<void> | undefined;
  // Set when the stream ended on its own and started the release: its failure
  // is then logged here, so a later consumer `return()` does not hand the same
  // error to a transport that would report it a second time.
  let releasedByStream = false;
  // `return()` from the consumer: the source's own release outcome is the
  // caller's to handle (the WebSocket transport reports it; SSE drops it).
  const release = (): Promise<void> => {
    if (releasing === undefined) {
      released = true;
      releasing = (async () => {
        await iterator.return?.();
      })();
    }
    return releasing;
  };
  // The stream ending on its own (done, or a source failure turned into the
  // final payload): a failed release is logged here and never replaces what
  // the consumer receives.
  const releaseQuietly = async (): Promise<void> => {
    if (releasing === undefined) releasedByStream = true;
    try {
      await release();
    } catch (error) {
      try {
        options.logger?.error('GraphQL subscription release failed', error);
      } catch {
        // Reporting must never replace the stream's final payload.
      }
    }
  };
  // A failure while a payload is masked (a failing `formatError` is handled in
  // `formatMaskedErrors`) ends the stream with a generic error on the wire; the operator is
  // told why, once.
  const reportFormatFailure = (error: unknown): void => {
    try {
      options.logger?.error('GraphQL subscription payload could not be formatted', error);
    } catch {
      // Reporting must never replace the failure the consumer receives.
    }
  };
  const finished: IteratorResult<GraphqlExecutionResult> = { done: true, value: undefined };

  // One pull at a time, in order: a consumer that asks for two results before
  // the first settles gets them in the order the source produced them.
  // `return()` stays outside this queue, so it reaches the source at once.
  let queue: Promise<unknown> = Promise.resolve();
  const pull = async (): Promise<IteratorResult<GraphqlExecutionResult>> => {
    if (released) return finished;
    let step: IteratorResult<GraphqlExecutionResult>;
    try {
      step = await iterator.next();
    } catch (e) {
      // A source that rejects its pending `next()` because it was returned
      // is ending, not failing: nothing is delivered after `return()`.
      if (released) return finished;
      let payload: GraphqlExecutionResult;
      try {
        payload = await maskAndFormat({ errors: [toInternalError(e)] }, options);
      } catch (formatFailure) {
        reportFormatFailure(formatFailure);
        throw formatFailure;
      } finally {
        // Released even when masking itself throws (a logger that throws): the
        // source must not leak.
        await releaseQuietly();
      }
      // A consumer `return()` that arrived while the release was in flight
      // ends the stream: nothing after it.
      if (returned) return finished;
      return { done: false, value: payload };
    }
    // A source that queues `return()` behind a pending `next()` (an async
    // generator does) still settles that `next()` with a value: drop it.
    if (released) return finished;
    if (step.done) {
      await releaseQuietly();
      return finished;
    }
    try {
      const value = await maskAndFormat(step.value, options);
      // A consumer `return()` during an awaited `formatError` ends the stream.
      return released ? finished : { done: false, value };
    } catch (error) {
      // Masking threw: the stream cannot continue, so release the source
      // before the failure reaches the consumer.
      reportFormatFailure(error);
      await releaseQuietly();
      throw error;
    }
  };

  const masked: AsyncIterableIterator<GraphqlExecutionResult> = {
    [Symbol.asyncIterator]: () => masked,
    next: () => {
      const result = queue.then(pull, pull);
      queue = result.catch(() => undefined);
      return result;
    },
    return: async () => {
      returned = true;
      const closing = release();
      // The stream's own release already logged its failure: wait for the
      // close, but do not pass the same error on.
      if (releasedByStream) await closing.catch(() => undefined);
      else await closing;
      return finished;
    },
  };
  return masked;
}

/** Configuration for constructing a GraphQL service.
 * @since 0.15.0
 */
export interface GraphqlServiceOptions {
  /** Endpoint path. @since 0.15.0 */
  endpoint: string;
  /** Number of cached documents. Zero disables caching. @since 0.15.0 */
  documentCacheSize: number;
  /** Additional GraphQL validation rules. @since 0.15.0 */
  validationRules?: unknown[];
  /** Maximum field depth. Zero disables the limit. @since 0.15.0 */
  maxDepth: number;
  /**
   * Field budget; `0` or omitted disables the rule. Optional rather than
   * required because the plugin option it mirrors defaults to off, so a
   * caller constructing this service directly should not have to opt out.
   */
  maxNodes?: number;
  /**
   * Lexical-token budget applied by the parser; `0` disables it. Optional
   * for the same reason as `maxNodes` — the plugin option it mirrors has a
   * default, and a caller constructing this service directly should not
   * have to restate it.
   */
  maxTokens?: number;
  /**
   * Maximum nesting of `{` and `[`, checked before parse; `0` disables it.
   * Optional for the same reason as `maxNodes`.
   */
  maxNestingDepth?: number;
  /** Enables schema introspection. @since 0.15.0 */
  introspection: boolean;
  /** Masks internal errors. @since 0.15.0 */
  maskInternalErrors: boolean;
  /** Formats masked and exposed errors. @since 0.15.0 */
  formatError?: (error: unknown) => unknown | Promise<unknown>;
  /** Builds the resolver context. @since 0.15.0 */
  buildContext?: (input: GraphqlContextInput) => unknown | Promise<unknown>;
  /** Root resolver data. @since 0.15.0 */
  rootValue?: unknown;
  /**
   * Sink for masked internal errors, formatter failures and failed subscription releases.
   * Supplied by the plugin as an adapter over `IPluginContext.logger` (the
   * error under an `error` key), or over `runtime.reportError` when no
   * logger is registered; `IRequestContext` carries no logger, so this is the
   * only path by which a masked error reaches an operator. It receives the
   * raw thrown value: do not pass `IPluginContext.logger` itself.
   */
  logger?: GraphqlLogger;
  /** Plugin-level registry (for WS subscription context). */
  serviceRegistry: IServiceRegistry;
}

type ServiceValues = Omit<GraphqlServiceOptions, 'logger' | 'serviceRegistry'>;
/** Validates service options before registration.
 * @since 0.15.0
 */
export function readGraphqlServiceOptions(
  options: ServiceValues,
  endpointName = 'endpoint',
  owner: object = options,
): ServiceValues {
  const endpoint = checks.required.path(endpointName, options.endpoint);
  const documentCacheSize = checks.required.number('documentCacheSize', options.documentCacheSize, {
    min: 0,
    max: Number.MAX_SAFE_INTEGER,
    integer: true,
  });
  const rules = validationRules(options.validationRules);
  const formatError = checks.func('formatError', options.formatError);
  const buildContext = checks.func('buildContext', options.buildContext);
  return {
    endpoint,
    documentCacheSize,
    maxDepth: count('maxDepth', options.maxDepth, NaN),
    maxNodes: count('maxNodes', options.maxNodes, 0),
    maxTokens: count('maxTokens', options.maxTokens, 15_000),
    maxNestingDepth: count('maxNestingDepth', options.maxNestingDepth, 200),
    introspection: checks.required.boolean('introspection', options.introspection),
    maskInternalErrors: checks.required.boolean('maskInternalErrors', options.maskInternalErrors),
    ...(rules === undefined ? {} : { validationRules: rules }),
    ...(formatError === undefined ? {} : { formatError: formatError.bind(owner) }),
    ...(buildContext === undefined ? {} : { buildContext: buildContext.bind(owner) }),
    rootValue: options.rootValue,
  };
}

/**
 * GraphQL service implementation.
 */
export class GraphqlService implements IGraphqlService {
  #runtime: GraphqlRuntime;
  #schema: GraphqlSchemaLike;
  #endpoint: string;
  #documentCache: DocumentCache;
  #customValidationRules: unknown[] | undefined;
  #validationRules: unknown[]; // A1: built once at construction, reused per request
  #maxDepth: number;
  #maxNodes: number;
  #maxTokens: number;
  #maxNestingDepth: number;
  #introspection: boolean;
  #maskInternalErrors: boolean;
  #formatError: ((error: unknown) => unknown | Promise<unknown>) | undefined;
  readonly #formatAnswers = callbackAnswers('graphql-plugin', 'formatError');
  readonly #contextAnswers = callbackAnswers('graphql-plugin', 'buildContext');
  #buildContext: ((input: GraphqlContextInput) => unknown | Promise<unknown>) | null;
  #rootValue?: unknown;
  #logger: GraphqlLogger | undefined;
  /** Plugin-level service registry for building context on the WS path. */
  #serviceRegistry: IServiceRegistry;

  constructor(runtime: GraphqlRuntime, schema: GraphqlSchemaLike, options: GraphqlServiceOptions) {
    this.#runtime = runtime;
    this.#schema = schema;
    options = checks.required.object('options', options);
    const values = readGraphqlServiceOptions(options);
    this.#endpoint = values.endpoint;
    this.#documentCache = new DocumentCache(values.documentCacheSize);
    this.#customValidationRules = values.validationRules;
    this.#maxDepth = values.maxDepth;
    this.#maxNodes = values.maxNodes ?? 0;
    this.#maxTokens = values.maxTokens ?? 15_000;
    this.#maxNestingDepth = values.maxNestingDepth ?? 200;
    this.#introspection = values.introspection;
    this.#maskInternalErrors = values.maskInternalErrors;
    this.#formatError = values.formatError;
    this.#buildContext = values.buildContext ?? null;
    this.#rootValue = values.rootValue;
    this.#logger = options.logger;
    this.#serviceRegistry = options.serviceRegistry;

    // A1: Build validation rules once at construction time (not per request)
    this.#validationRules = this.#buildValidationRules();
  }

  get endpoint(): string {
    return this.#endpoint;
  }

  get cachedDocumentCount(): number {
    return this.#documentCache.size;
  }

  #buildContextValue(context: GraphqlOperationContext): GraphqlContextInput {
    // C4: `??` binds tighter than `?:`, so the original expression parsed as
    // `(requestContext?.services ?? connection) ? serviceRegistry : {}`.
    // Fix precedence so HTTP uses request-scoped services and WS uses the
    // plugin registry.
    //
    // The final fallback is the plugin registry, NOT `{}`: `execute()` and
    // `subscribe()` both take their context OPTIONALLY, so a server-side call
    // passing only `params` reaches this branch. `DefaultGraphqlContext.services`
    // is typed `IServiceRegistry` (X6-4) precisely so a resolver may call
    // `.get()` without a cast, and handing out `{}` there made that call throw
    // a `TypeError` that the error mask then reported as "Internal server
    // error". The plugin-level registry is always present — the plugin passes
    // `ctx.services` at registration — so there is no case needing `{}`.
    const services = context.requestContext?.services ?? this.#serviceRegistry;
    const request = context.requestContext?.request;
    const connection = context.connection;
    const input: GraphqlContextInput = { services, request };
    if (connection) {
      input.connection = connection;
    }
    // Never assign `undefined`: `exactOptionalPropertyTypes` is on, and the
    // absence of a request context (the WebSocket transport, a server-side
    // call made without one) is exactly the same information as no member.
    if (context.requestContext !== undefined) {
      input.requestContext = context.requestContext;
    }
    return input;
  }

  async execute(
    input: GraphqlServiceRequest,
    requestContext?: IRequestContext,
    method?: 'GET' | 'POST',
  ): Promise<GraphqlExecutionOutcome> {
    const params = parseRequest(input);
    if ('error' in params) return params.error;
    // Build context
    let contextValue: unknown;
    const opContext: GraphqlOperationContext = requestContext ? { requestContext } : {};
    if (this.#buildContext !== null) {
      contextValue = this.#contextAnswers.sync(
        await this.#buildContext(this.#buildContextValue(opContext)),
      );
    } else {
      const ctxInput = this.#buildContextValue(opContext);
      // The HTTP path: `requestContext` present, `connection` absent. Members
      // are added only when defined — `exactOptionalPropertyTypes` forbids
      // writing an explicit `undefined` into an optional member, and the
      // documented per-transport shape (X6-6) is about ABSENCE, not undefined.
      const defaultContext: DefaultGraphqlContext = {
        // `#buildContextValue` types its services as `unknown` (the custom
        // buildContext input is permissively typed); the value is always the
        // request-scoped registry or the plugin-level one, so this is sound.
        services: ctxInput.services as IServiceRegistry,
        ...(requestContext !== undefined && { requestContext }),
        ...(requestContext?.request.user !== undefined && {
          user: requestContext.request.user,
        }),
        ...(requestContext?.request.tenant !== undefined && {
          tenant: requestContext.request.tenant,
        }),
      };
      contextValue = defaultContext;
    }

    // An explicit method wins. Only POST can run a mutation.
    const operationMethod =
      method === undefined ? operationMethodOf(requestContext) : method === 'POST' ? 'POST' : 'GET';

    // Parse → operation guard → validate → execute. The executor owns the
    // status, so `execute()` and the HTTP route can never disagree about it.
    const outcome = await executeGraphql(params.query, {
      schema: this.#schema,
      runtime: this.#runtime,
      documentCache: this.#documentCache,
      validationRules: this.#validationRules, // A1: use pre-built rules
      maxTokens: this.#maxTokens,
      maxNestingDepth: this.#maxNestingDepth,
      operationName: params.operationName ?? '',
      variableValues: params.variables ?? {},
      contextValue,
      rootValue: this.#rootValue,
      ...(operationMethod !== undefined && { method: operationMethod }),
    });

    const maskErrorsOptions = {
      maskInternalErrors: this.#maskInternalErrors,
      formatError: this.#formatError,
      formatAnswers: this.#formatAnswers,
      ...(this.#logger && { logger: this.#logger }),
    };
    const masked = await maskAndFormat(outcome.result, maskErrorsOptions);

    return {
      status: outcome.status,
      result: masked as GraphqlExecutionResult,
    };
  }

  async subscribe(
    input: GraphqlServiceRequest,
    context?: GraphqlOperationContext,
  ): Promise<GraphqlSubscriptionOutcome> {
    const params = parseRequest(input);
    if ('error' in params) return { kind: 'error', ...params.error };
    // Build context
    let contextValue: unknown;
    const opContext = context ?? {};
    if (this.#buildContext !== null) {
      contextValue = this.#contextAnswers.sync(
        await this.#buildContext(this.#buildContextValue(opContext)),
      );
    } else {
      const ctxInput = this.#buildContextValue(opContext);
      // The WS path (X6-6): `requestContext` is NOT synthesized from the
      // upgrade request — the runtime closes it once the handshake response is
      // returned, so a resolver reading `ctx.requestContext.response` or
      // awaiting `ctx.requestContext.signal` would get a plausible object with
      // wrong behaviour. It is declared absent instead, and the upgrade
      // request's headers/query live on `connection.headers` / `connection.query`.
      //
      // The old `Record<string, unknown>` escape is gone: the context is
      // annotated `DefaultGraphqlContext`, and members are added only when
      // defined (absence, not `undefined`, under `exactOptionalPropertyTypes`).
      const defaultContext: DefaultGraphqlContext = {
        // `#buildContextValue` types its services as `unknown` (the custom
        // buildContext input is permissively typed); the value is always the
        // plugin-level registry or the request-scoped one, so this is sound.
        services: ctxInput.services as IServiceRegistry,
        ...(opContext.requestContext !== undefined && {
          requestContext: opContext.requestContext,
        }),
        ...(opContext.requestContext?.request.user !== undefined && {
          user: opContext.requestContext.request.user,
        }),
        ...(opContext.requestContext?.request.tenant !== undefined && {
          tenant: opContext.requestContext.request.tenant,
        }),
        ...(opContext.connection !== undefined && {
          connection: opContext.connection,
          ...(isPrincipal(opContext.connection.data.get('user')) && {
            user: opContext.connection.data.get('user') as IPrincipal,
          }),
          ...(isTenant(opContext.connection.data.get('tenant')) && {
            tenant: opContext.connection.data.get('tenant') as ITenant,
          }),
        }),
      };
      contextValue = defaultContext;
    }

    const subscribeMethod = operationMethodOf(opContext.requestContext);
    const outcome = await subscribeGraphql(params.query, {
      schema: this.#schema,
      runtime: this.#runtime,
      documentCache: this.#documentCache,
      validationRules: this.#validationRules,
      maxTokens: this.#maxTokens,
      maxNestingDepth: this.#maxNestingDepth,
      ...(params.operationName ? { operationName: params.operationName } : {}),
      variableValues: params.variables ?? {},
      contextValue,
      rootValue: this.#rootValue,
      // Fail closed: only a POST may run a mutation (`operationMethodOf`).
      ...(subscribeMethod !== undefined && { method: subscribeMethod }),
    });

    // Apply masking to error/single results
    const maskErrorsOptions = {
      maskInternalErrors: this.#maskInternalErrors,
      formatError: this.#formatError,
      formatAnswers: this.#formatAnswers,
      ...(this.#logger && { logger: this.#logger }),
    };

    if (outcome.kind === 'error') {
      const masked = await maskAndFormat(outcome.result, maskErrorsOptions);
      return { kind: 'error', status: outcome.status, result: masked as GraphqlExecutionResult };
    }
    if (outcome.kind === 'single') {
      const masked = await maskAndFormat(outcome.result, maskErrorsOptions);
      return { kind: 'single', status: outcome.status, result: masked as GraphqlExecutionResult };
    }

    // A live subscription's payloads are masked HERE, not in the transports:
    // masking is one capability, and a per-transport copy is how the WS and SSE
    // paths came to publish raw resolver errors while the HTTP path masked them.
    return {
      kind: 'stream',
      status: outcome.status,
      stream: maskStream(outcome.stream, maskErrorsOptions),
    };
  }

  /**
   * Build validation rules once at construction time.
   * A1: This is called once in the constructor, not per request.
   */
  #buildValidationRules(): unknown[] {
    // Start with GraphQL's standard validation rules
    const rules: unknown[] = [...this.#runtime.specifiedRules];

    // Add depth limit rule
    if (this.#maxDepth > 0) {
      // createDepthLimitRule returns a validation rule function (receives context, returns visitor)
      rules.push(createDepthLimitRule(this.#maxDepth, this.#runtime.GraphQLError));
    }

    // Add breadth limit rule — a different dimension from depth, so both are
    // consulted independently.
    if (this.#maxNodes > 0) {
      rules.push(createMaxNodesRule(this.#maxNodes, this.#runtime.GraphQLError));
    }

    // Add introspection rule if disabled
    if (!this.#introspection) {
      rules.push(this.#runtime.NoSchemaIntrospectionCustomRule);
    }

    // Application rules are appended LAST, per the milestone plan §3.8.
    if (this.#customValidationRules && this.#customValidationRules.length > 0) {
      rules.push(...this.#customValidationRules);
    }

    return rules;
  }

  /**
   * Clear the document cache.
   */
  clearCache(): void {
    this.#documentCache.clear();
  }
}
