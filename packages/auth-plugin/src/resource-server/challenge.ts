/**
 * The one writer of `WWW-Authenticate: Bearer` challenges (M132 §3.3).
 *
 * Every 401 producer in the plugin — guards, policy guards, decorator
 * middleware, a thrown `AuthorizationDeniedError` — gets the header from the
 * `bearer-challenge` middleware rather than from each refusal site, so
 * `ErrorResponseInit` (which has no header field) stays untouched.
 *
 * No request-supplied byte ever reaches the header: values come from
 * configuration, from build-time-validated scope tokens, or from fixed error
 * codes, and `formatBearerChallenge` quotes them.
 *
 * @module
 */

import type { IRequestContext, MiddlewareFunction } from '@setu-ts/common';
import { REQUIRED_SCOPES_STATE_KEY, httpStatusHintOf } from '@setu-ts/common';
import { ROUTE_STRATEGIES_STATE_KEY } from '../guards/index.ts';
import { isScopeToken } from './claims.ts';

/** The fixed error codes an RFC 6750 challenge may carry. */
export type BearerErrorCode = 'invalid_token' | 'insufficient_scope';

/** Values a {@linkcode formatBearerChallenge} call may carry. */
export interface BearerChallengeOptions {
  /** The RFC 6750 `error` attribute. */
  readonly error?: BearerErrorCode;
  /** Scopes for the RFC 6750 `scope` attribute, in the order to list them. */
  readonly scopes?: readonly string[];
  /** The RFC 9728 `resource_metadata` URL. */
  readonly resourceMetadata?: string;
}

/** Escapes a value for an HTTP quoted-string. */
function quote(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * Builds one `WWW-Authenticate: Bearer` value.
 *
 * Parameters are omitted when absent; a bare `Bearer` is what RFC 6750 §3.1
 * wants when the request carried no credentials. `scopes` is listed only when
 * non-empty.
 *
 * @param options - Error code, required scopes, and resource metadata URL
 * @returns The header value
 */
export function formatBearerChallenge(options: BearerChallengeOptions = {}): string {
  const parameters: string[] = [];
  if (options.error !== undefined) {
    parameters.push(`error="${quote(options.error)}"`);
  }
  if (options.scopes !== undefined && options.scopes.length > 0) {
    parameters.push(`scope="${quote(options.scopes.join(' '))}"`);
  }
  if (options.resourceMetadata !== undefined) {
    parameters.push(`resource_metadata="${quote(options.resourceMetadata)}"`);
  }
  return parameters.length === 0 ? 'Bearer' : `Bearer ${parameters.join(', ')}`;
}

/**
 * Whether the request carried a credential in the header and scheme the bearer
 * strategies read (`jwt.header`/`jwt.scheme`, `Authorization: Bearer` by
 * default), so a refusal means the token was invalid rather than absent.
 */
function carriesBearer(ctx: IRequestContext, header: string, scheme: string): boolean {
  const value = ctx.request.headers.get(header);
  if (value === null) {
    return false;
  }
  return value.split(' ')[0]?.toLowerCase() === scheme;
}

/** Reads required scopes recorded by `requireScopes` or the MCP access gate, if valid. */
function requiredScopesOf(ctx: IRequestContext): readonly string[] | undefined {
  const value = ctx.state.get(REQUIRED_SCOPES_STATE_KEY);
  if (!Array.isArray(value) || value.length === 0) {
    return undefined;
  }
  const scopes: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || !isScopeToken(entry)) {
      return undefined;
    }
    scopes.push(entry);
  }
  return scopes;
}

/** Deps for {@linkcode bearerChallenge}. */
export interface BearerChallengeDeps {
  /** The RFC 9728 metadata URL, when `resourceServer` is configured. */
  readonly resourceMetadata?: string;
  /**
   * The per-host metadata URL (M143l §3.7), when `resourceServer.resourceHosts`
   * is configured. Read once per challenge so the `resource_metadata` names the
   * request's host when the predicate accepts it.
   */
  readonly resourceMetadataFor?: (ctx: IRequestContext) => string;
  /** The header the bearer strategies read (`jwt.header`); default `authorization`. */
  readonly header?: string;
  /** The scheme the bearer strategies read (`jwt.scheme`); default `bearer`. */
  readonly scheme?: string;
  /**
   * The header the API-key strategy reads (`options.apiKey.header`, default
   * `X-API-Key`), set only when an API-key strategy is configured (M143l §3.5,
   * rule 1). A `401` to a request that presented it and no bearer credential
   * gets no challenge: a Bearer challenge names a scheme the request did not
   * use.
   */
  readonly apiKeyHeader?: string;
}

/**
 * Whether a Bearer challenge applies to the request (M143l §3.5).
 *
 * Rule 1: it does not apply when the request presented the configured API-key
 * header and no credential in the bearer header — a Bearer challenge names a
 * scheme the request did not use. Rule 2: it does not apply when the route
 * recorded a list of accepted strategies (ROUTE_STRATEGIES_STATE_KEY) that
 * names neither `jwt` nor `issuers`; an absent or malformed entry applies, so
 * a bearer route keeps challenging exactly as today.
 */
function challengeApplies(
  ctx: IRequestContext,
  header: string,
  scheme: string,
  apiKeyHeader: string | undefined,
): boolean {
  if (apiKeyHeader !== undefined) {
    const presented = ctx.request.headers.get(apiKeyHeader);
    if (presented !== null && !carriesBearer(ctx, header, scheme)) {
      return false;
    }
  }
  const recorded = ctx.state.get(ROUTE_STRATEGIES_STATE_KEY);
  if (Array.isArray(recorded)) {
    for (const entry of recorded) {
      if (entry === 'jwt' || entry === 'issuers') {
        return true;
      }
    }
    return false;
  }
  return true;
}

/**
 * The internal `bearer-challenge` middleware.
 *
 * It runs the rest of the chain, then adds a challenge only when the response
 * carries none yet: on `401` with `invalid_token` for a Bearer-carrying request
 * (bare otherwise), on a `403` whose refusal recorded required scopes, and on a
 * thrown error whose status hint is `401` (before rethrowing). Every other
 * status, including a sign-in redirect, is left untouched.
 *
 * A `401` gets no challenge when a Bearer challenge does not apply to the
 * request (M143l §3.5): the request presented the configured API-key header
 * with no bearer credential, or the route recorded an accepted-strategy list
 * naming neither `jwt` nor `issuers`.
 *
 * @param deps - The configured metadata URL, the bearer header and scheme, and
 *   the API-key header when an API-key strategy is configured
 * @returns The middleware function
 */
export function bearerChallenge(deps: BearerChallengeDeps = {}): MiddlewareFunction {
  const resourceMetadata = deps.resourceMetadata;
  const resourceMetadataFor = deps.resourceMetadataFor;
  const header = deps.header ?? 'authorization';
  const scheme = (deps.scheme ?? 'bearer').toLowerCase();
  const apiKeyHeader = deps.apiKeyHeader;
  // The `resource_metadata` follows the request's host when `resourceHosts` is
  // configured (M143l §3.7); the predicate runs before the per-origin cache on
  // every challenge for a non-base host (D21), so a host the application stops
  // accepting falls back to the fixed value on its next request.
  const withMetadata = (
    ctx: IRequestContext,
    options: BearerChallengeOptions,
  ): BearerChallengeOptions => {
    if (resourceMetadata === undefined && resourceMetadataFor === undefined) {
      return options;
    }
    const url = resourceMetadataFor !== undefined ? resourceMetadataFor(ctx) : resourceMetadata;
    return url === undefined ? options : { ...options, resourceMetadata: url };
  };
  return async (ctx: IRequestContext, next: () => Promise<void>): Promise<void> => {
    try {
      await next();
    } catch (error) {
      const snapshot = ctx.response.snapshot();
      if (
        httpStatusHintOf(error)?.status === 401 &&
        !snapshot.headers.has('www-authenticate') &&
        challengeApplies(ctx, header, scheme, apiKeyHeader)
      ) {
        ctx.response.header(
          'WWW-Authenticate',
          formatBearerChallenge(
            withMetadata(ctx, carriesBearer(ctx, header, scheme) ? { error: 'invalid_token' } : {}),
          ),
        );
      }
      throw error;
    }

    const snapshot = ctx.response.snapshot();
    if (snapshot.headers.has('www-authenticate')) {
      return;
    }
    if (snapshot.status === 401) {
      if (!challengeApplies(ctx, header, scheme, apiKeyHeader)) {
        return;
      }
      const options: BearerChallengeOptions = carriesBearer(ctx, header, scheme)
        ? { error: 'invalid_token' }
        : {};
      ctx.response.header('WWW-Authenticate', formatBearerChallenge(withMetadata(ctx, options)));
      return;
    }
    if (snapshot.status === 403) {
      const scopes = requiredScopesOf(ctx);
      if (scopes === undefined) {
        return;
      }
      ctx.response.header(
        'WWW-Authenticate',
        formatBearerChallenge(withMetadata(ctx, { error: 'insufficient_scope', scopes })),
      );
    }
  };
}
