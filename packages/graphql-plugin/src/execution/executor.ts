/**
 * GraphQL executor — parse, operation-kind guard, validate, and execute.
 *
 * The pipeline is ordered so that the operation-kind guard runs **after** parse
 * and **before** validate, and so that a cached document is never re-parsed:
 * the guard reads the AST the cache already holds.
 *
 * @module
 */

import type {
  GraphqlDocumentNodeLike,
  GraphqlExecutionResultLike,
  GraphqlGraphQLErrorLike,
  GraphqlRuntime,
  GraphqlSchemaLike,
} from '../interfaces/graphql-runtime.ts';
import { describeError } from '@setu-ts/common';
import type { DocumentCache } from './document-cache.ts';
import { exceedsNesting, variablesExceedNesting } from '../security/nesting-limit.ts';

/**
 * The outcome of one execution pass.
 *
 * `status` is the HTTP status implied under strict
 * (`application/graphql-response+json`) negotiation; `executed` records whether
 * the GraphQL operation actually ran, which is what separates a *request* error
 * (parse, validate, operation resolution) from a *field* error. A field error
 * that nulls `data` is still a `200` — the request itself succeeded.
 */
export interface ExecutionPhaseOutcome {
  /** HTTP status implied by the phase that produced this outcome. */
  status: number;
  /** True when the operation was handed to `execute`. */
  executed: boolean;
  /** The result to serialize. */
  result: GraphqlExecutionResultLike;
}

/**
 * Execution options for the executor.
 */
export interface ExecuteOptions {
  schema: GraphqlSchemaLike;
  runtime: GraphqlRuntime;
  documentCache: DocumentCache;
  /** The rule list assembled once at construction time. */
  validationRules: unknown[];
  /**
   * Lexical-token budget passed to the parser; `0` or omitted disables it.
   * Checked before validation, so an oversized document never reaches a rule.
   */
  maxTokens?: number;
  /**
   * Maximum nesting of `{` and `[`, checked on the source before `parse`;
   * `0` or omitted disables it. A deeper document gets a parse-error outcome
   * without ever reaching the parser.
   */
  maxNestingDepth?: number;
}

/**
 * Build a synthetic, client-facing error carrying a stable code.
 *
 * The shape matches what `mask-errors.ts` treats as exposable (a `message` and
 * no `originalError`), so these survive masking verbatim.
 */
export function codedError(message: string, code: string): GraphqlGraphQLErrorLike {
  return {
    message,
    extensions: { code },
    toJSON() {
      return { message, extensions: { code } };
    },
  };
}

/**
 * The `extensions.code` carried by every parse failure the executor reports —
 * a syntax error, a document or variable nesting over the limit, or a document
 * too complex for the engine.
 */
export const PARSE_ERROR_CODE = 'GRAPHQL_PARSE_FAILED';

/**
 * The `extensions.code` given to a validation error that has none of its own.
 * The depth limit's and an application rule's codes stay.
 */
export const VALIDATION_ERROR_CODE = 'GRAPHQL_VALIDATION_FAILED';

/**
 * Normalize a thrown parse failure into an error the wire can carry.
 *
 * A real `graphql` syntax error is already a `GraphQLError` with `locations`
 * and no `originalError`, so it passes through untouched. The copy carries the
 * parse code on every transport.
 */
export function toParseError(thrown: unknown): GraphqlGraphQLErrorLike {
  const err = thrown as Partial<GraphqlGraphQLErrorLike> & { message?: string };
  const message =
    typeof err?.message === 'string' && err.message.length > 0 ? err.message : 'Parse error';
  const locations = err?.locations;
  return {
    message,
    ...(locations && { locations }),
    extensions: { code: PARSE_ERROR_CODE },
    toJSON() {
      return {
        message,
        ...(locations && { locations }),
        extensions: { code: PARSE_ERROR_CODE },
      };
    },
  };
}

/**
 * The fixed client error a document that exhausts the engine's call stack is
 * answered with. The engine's own message (`Maximum call stack size exceeded`)
 * names an implementation detail and is never shown.
 */
const TOO_COMPLEX_MESSAGE = 'Document is too complex to process';

/**
 * Whether a thrown value is the engine running out of call stack. V8 (Node,
 * Deno, Workers) and JavaScriptCore (Bun) both throw a `RangeError` whose
 * message starts `Maximum call stack size exceeded`. Any other `RangeError` —
 * an application validation rule calling `'x'.repeat(-1)`, say — is a bug to
 * surface and log, not a document to refuse.
 */
function isStackOverflow(thrown: unknown): boolean {
  if (!(thrown instanceof RangeError)) return false;
  // An injected parser may throw a RangeError whose `message` is not a string.
  const message: unknown = thrown.message;
  return typeof message === 'string' && message.startsWith('Maximum call stack size exceeded');
}

/**
 * Copy a validation error, giving it `extensions.code` when it has none.
 *
 * The validated document and its errors are CACHED: the copy answers the
 * request while the cached original keeps its own `extensions` untouched, so
 * a repeat request builds its answer from an unmutated error.
 *
 * An error that already carries a code — the depth limit's, an application
 * rule's — is returned as is.
 *
 * @param error - A validation error from the cache or from `validate`
 * @returns The error to put on the wire
 */
export function withValidationCode(error: GraphqlGraphQLErrorLike): GraphqlGraphQLErrorLike {
  if (error.extensions?.code !== undefined) return error;
  const { message, locations, path, originalError } = error;
  const coded: GraphqlGraphQLErrorLike = {
    message,
    ...(locations !== undefined ? { locations: [...locations] } : {}),
    ...(path !== undefined ? { path: [...path] } : {}),
    extensions: { ...error.extensions, code: VALIDATION_ERROR_CODE },
    ...(originalError !== undefined ? { originalError } : {}),
    toJSON() {
      return {
        message,
        ...(locations !== undefined ? { locations } : {}),
        ...(path !== undefined ? { path } : {}),
        extensions: { ...error.extensions, code: VALIDATION_ERROR_CODE },
      };
    },
  };
  // The tag is how masking tells graphql's own errors from application errors.
  return Object.assign(coded, { [Symbol.toStringTag]: 'GraphQLError' });
}

/**
 * The parse-error-shaped outcome both the nesting check and a stack overflow
 * short-circuit with.
 */
function fixedParseFailure(message: string): PreparedDocument {
  return {
    ok: false,
    outcome: {
      status: 400,
      executed: false,
      result: { errors: [toParseError(new Error(message))] },
    },
  };
}

/** The operation kinds a resolved document can carry. */
export type GraphqlOperationKind = 'query' | 'mutation' | 'subscription';

/**
 * The result of {@linkcode checkOperation}: a refusal, or the resolved kind.
 *
 * Returning the kind is what lets the caller dispatch between `execute` and
 * `subscribe` without a second `getOperationAST` walk.
 */
export type OperationCheck =
  { refused: ExecutionPhaseOutcome } | { refused: null; operation: GraphqlOperationKind };

/**
 * Guard the resolved operation: refuse an unresolvable operation, a mutation
 * over `GET` on every transport, and — on the `http` transport only — a
 * subscription.
 *
 * Runs against an already-parsed document, so a cache hit costs no parse.
 *
 * @param runtime - The GraphQL runtime
 * @param document - The parsed document
 * @param options - Options controlling the transport arm
 * @returns A refusal to short-circuit with, or the resolved operation kind
 */
export function checkOperation(
  runtime: GraphqlRuntime,
  document: GraphqlDocumentNodeLike,
  options: {
    operationName?: string;
    method?: 'GET' | 'POST';
    transport: 'http' | 'stream';
  },
): OperationCheck {
  const name =
    options.operationName && options.operationName.length > 0 ? options.operationName : undefined;
  const ast = runtime.getOperationAST(document, name);

  if (!ast) {
    return {
      refused: {
        status: 400,
        executed: false,
        result: {
          errors: [
            codedError(
              'Could not resolve which operation to execute. Provide `operationName`.',
              'OPERATION_RESOLUTION_FAILED',
            ),
          ],
        },
      },
    };
  }

  const operation = (ast.operation ?? 'query') as GraphqlOperationKind;

  // HTTP transport: refuse subscriptions
  if (options.transport === 'http' && operation === 'subscription') {
    return {
      refused: {
        status: 400,
        executed: false,
        result: {
          errors: [
            codedError(
              'Subscriptions are not supported over HTTP',
              'SUBSCRIPTIONS_NOT_SUPPORTED_OVER_HTTP',
            ),
          ],
        },
      },
    };
  }

  // Every transport: refuse a mutation over GET. A GET is what a cross-site
  // top-level navigation sends, with `SameSite=Lax` cookies attached, so the
  // SSE `GET <path>/stream` ran mutations while this rule sat in the http arm.
  if (operation === 'mutation' && options.method === 'GET') {
    return {
      refused: {
        status: 405,
        executed: false,
        result: {
          errors: [codedError('Mutations are not allowed over GET', 'METHOD_NOT_ALLOWED')],
        },
      },
    };
  }

  return { refused: null, operation };
}

/**
 * The outcome of the shared parse → guard → validate prologue.
 */
export type PreparedDocument =
  | { ok: false; outcome: ExecutionPhaseOutcome }
  | { ok: true; document: GraphqlDocumentNodeLike; operation: GraphqlOperationKind };

/**
 * Parse, guard, and validate a document — the prologue both pipelines share.
 *
 * Owning it in ONE place is what keeps the document cache honest: the cache
 * holds the parsed document AND its validation result, so a repeat request
 * costs neither a parse nor a validate, on any transport. It also guarantees
 * that the depth limit, the introspection rule, and the application's own
 * validation rules apply identically over HTTP, WebSocket, and SSE.
 *
 * @param query - The raw query document
 * @param options - Execution options plus the transport arm
 * @returns A short-circuit outcome, or the document and its operation kind
 */
export function prepareDocument(
  query: string,
  options: ExecuteOptions & {
    operationName?: string;
    method?: 'GET' | 'POST';
    variableValues?: Record<string, unknown>;
    transport: 'http' | 'stream';
  },
): PreparedDocument {
  const { runtime, schema, documentCache, validationRules } = options;

  // Variables are request data the source scan cannot see, and graphql coerces
  // a value for a recursive input type recursively. Bound them with the same
  // limit, on every request: unlike the document, they are never cached.
  if (
    options.maxNestingDepth !== undefined &&
    options.maxNestingDepth > 0 &&
    options.variableValues !== undefined &&
    variablesExceedNesting(options.variableValues, options.maxNestingDepth)
  ) {
    return fixedParseFailure(`Variables nesting exceeds ${options.maxNestingDepth} levels`);
  }

  // Parse (a cache hit reuses both the document and its validation result).
  const cached = documentCache.get(query);
  let document: GraphqlDocumentNodeLike;
  let validationErrors: readonly GraphqlGraphQLErrorLike[] | null;

  if (cached) {
    document = cached.document;
    validationErrors = cached.validationErrors;
  } else {
    // Bound the source's nesting before the recursive parser sees it. A
    // document over the limit is answered exactly like a parse error, for the
    // cost of one linear scan and no parse.
    if (
      options.maxNestingDepth !== undefined &&
      options.maxNestingDepth > 0 &&
      exceedsNesting(query, options.maxNestingDepth)
    ) {
      return fixedParseFailure(`Document nesting exceeds ${options.maxNestingDepth} levels`);
    }
    try {
      document =
        options.maxTokens !== undefined && options.maxTokens > 0
          ? runtime.parse(query, {
              maxLexicalTokens: options.maxTokens,
              maxTokens: options.maxTokens,
            })
          : runtime.parse(query);
    } catch (e) {
      // graphql's parser is recursive: a deeply nested document that slipped
      // past the nesting bound can still exhaust the call stack. The engine's
      // message is never exposed.
      if (isStackOverflow(e)) {
        return fixedParseFailure(TOO_COMPLEX_MESSAGE);
      }
      return {
        ok: false,
        outcome: { status: 400, executed: false, result: { errors: [toParseError(e)] } },
      };
    }
    validationErrors = null;
  }

  // Operation-kind guard: after parse, before validate — so a refused
  // operation never pays for validation.
  const check = checkOperation(runtime, document, {
    ...(options.operationName ? { operationName: options.operationName } : {}),
    ...(options.method ? { method: options.method } : {}),
    transport: options.transport,
  });
  if (check.refused) {
    return { ok: false, outcome: check.refused };
  }

  if (!cached) {
    // A validation rule can itself recurse (graphql's
    // `OverlappingFieldsCanBeMerged` walks the selection tree). A stack
    // overflow that escapes validation is answered with the fixed client error
    // and is deliberately NOT cached: the query was never actually validated.
    // Any other thrown value, other RangeErrors included, propagates: over HTTP
    // and SSE the kernel logs it and answers 500 (or the error's 4xx status);
    // the WebSocket handler reports it and answers that operation with the
    // masked internal error (or the caller error's code).
    try {
      validationErrors = runtime.validate(schema, document, validationRules);
    } catch (e) {
      if (isStackOverflow(e)) {
        return fixedParseFailure(TOO_COMPLEX_MESSAGE);
      }
      throw e;
    }
    documentCache.set(query, { document, validationErrors });
  }

  if (validationErrors && validationErrors.length > 0) {
    return {
      ok: false,
      outcome: {
        status: 400,
        executed: false,
        // Coded copies: the cached originals are answered verbatim elsewhere
        // and must stay untouched.
        result: { errors: validationErrors.map(withValidationCode) },
      },
    };
  }

  return { ok: true, document, operation: check.operation };
}

/**
 * Normalize a thrown execution failure into a maskable error.
 *
 * The `originalError` is what makes {@linkcode isExposable} report `false`, so
 * a throw escaping `execute`/`subscribe` is masked exactly like any other
 * internal error rather than reaching the client verbatim.
 */
export function toInternalError(thrown: unknown): GraphqlGraphQLErrorLike {
  const original = toError(thrown);
  let message = 'Internal server error';
  try {
    if (typeof original.message === 'string' && original.message.length > 0) {
      message = original.message;
    }
  } catch {
    // An error whose message cannot be read keeps the general text.
  }
  return {
    message,
    originalError: original,
    toJSON() {
      return { message };
    },
  };
}

/**
 * Execute a GraphQL query.
 *
 * @param query - The raw query document
 * @param options - The execution options
 * @returns The phase outcome carrying an HTTP status and the result
 */
export async function executeGraphql(
  query: string,
  options: ExecuteOptions & {
    operationName?: string;
    variableValues?: Record<string, unknown>;
    rootValue?: unknown;
    contextValue?: unknown;
    method?: 'GET' | 'POST';
  },
): Promise<ExecutionPhaseOutcome> {
  const { runtime, schema } = options;

  const prepared = prepareDocument(query, { ...options, transport: 'http' });
  if (!prepared.ok) {
    return prepared.outcome;
  }
  const { document } = prepared;

  const execArgs: {
    schema: GraphqlSchemaLike;
    document: GraphqlDocumentNodeLike;
    rootValue?: unknown;
    contextValue?: unknown;
    variableValues?: Record<string, unknown>;
    operationName?: string;
  } = {
    schema,
    document,
    rootValue: options.rootValue,
    contextValue: options.contextValue,
    variableValues: options.variableValues ?? {},
  };
  if (options.operationName && options.operationName.length > 0) {
    execArgs.operationName = options.operationName;
  }

  const result = await runtime.execute(execArgs);

  // A value the schema refused — a variable or argument graphql could not
  // coerce — is reported with no `data` at all and is a REQUEST error, not a
  // field error: it answers 400 under strict negotiation, like a parse or
  // validation failure. `data: null` (every field nulled) is still execution,
  // so it stays 200.
  if (result.data === undefined && result.errors !== undefined && result.errors.length > 0) {
    return { status: 400, executed: false, result };
  }

  // The operation ran. Field errors — including one that nulls `data` — are not
  // request errors, so this is a 200 even under strict negotiation.
  return { status: 200, executed: true, result };
}

/** The thrown value as an `Error`. A value that cannot become text is described. */
function toError(thrown: unknown): Error {
  try {
    return thrown instanceof Error ? thrown : new Error(String(thrown));
  } catch {
    return new Error(describeError(thrown));
  }
}
