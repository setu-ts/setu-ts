/**
 * Authentication interceptor factories.
 *
 * Provides `createBearerAuthInterceptor` and `createApiKeyAuthInterceptor` that
 * accept a literal string or an async provider function, setting the appropriate
 * header only when the request has not already supplied one.
 *
 * @module
 */

import { callbackAnswers, optionChecks } from '@setu-ts/common/checks';
import { validateIdempotencyHeaderName } from '../http/idempotency-key.ts';
import type { ClientRequestContext, ClientRequestInterceptor } from '../http/contracts.ts';

const checks = optionChecks('sdk');

/**
 * The request contexts whose API key {@linkcode createApiKeyAuthInterceptor}
 * set. Module-level and keyed weakly, so a context lives only as long as its
 * request. The HTTP client reads it through
 * {@linkcode requestCarriesApiKey}; nothing here is exported from the package
 * barrel.
 */
const API_KEY_CONTEXTS = new WeakSet<object>();

/**
 * Whether the API-key interceptor set its key on this request context.
 *
 * The client follows the redirects of such a request itself, on the same
 * origin only.
 *
 * @param ctx - The request context the interceptor received
 * @returns `true` when the interceptor set the key on it
 * @since 0.15.0
 */
export function requestCarriesApiKey(ctx: ClientRequestContext): boolean {
  return API_KEY_CONTEXTS.has(ctx);
}

/**
 * Create a request interceptor that sets `Authorization: Bearer <token>`.
 *
 * Accepts a static token or an async provider. The header is only set when the
 * request does not already carry an `authorization` header, allowing per-endpoint
 * credential override.
 *
 * @param token - Static bearer token or async provider returning one.
 * @returns A request interceptor.
 * @since 0.1.0
 */
export function createBearerAuthInterceptor(
  token: string | (() => string | Promise<string>),
): ClientRequestInterceptor {
  const provider =
    typeof token === 'string'
      ? checks.required.text('token', token)
      : checks.required.func('token', token);
  const answers = callbackAnswers('sdk', 'token');
  return async (ctx: ClientRequestContext) => {
    if (ctx.headers.has('authorization')) return;
    const value = typeof provider === 'function' ? answers.text(await provider()) : provider;
    ctx.headers.set('Authorization', `Bearer ${value}`);
  };
}

/**
 * Create a request interceptor that sets an API-key header.
 *
 * The default header name is `X-API-Key`. The header is only set when the
 * request does not already carry that header.
 *
 * @param key - Static API key or async provider returning one.
 * @param headerName - Header name (default `X-API-Key`).
 * @returns A request interceptor.
 * @since 0.1.0
 */
export function createApiKeyAuthInterceptor(
  key: string | (() => string | Promise<string>),
  headerName = 'X-API-Key',
): ClientRequestInterceptor {
  const provider =
    typeof key === 'string' ? checks.required.text('key', key) : checks.required.func('key', key);
  const header = checks.required.text('headerName', headerName);
  if (!validateIdempotencyHeaderName(header)) {
    throw new TypeError("sdk: 'headerName' must be an HTTP token.");
  }
  const answers = callbackAnswers('sdk', 'key');
  return async (ctx: ClientRequestContext) => {
    if (ctx.headers.has(header)) return;
    const value = typeof provider === 'function' ? answers.text(await provider()) : provider;
    ctx.headers.set(header, value);
    // Only a key THIS interceptor set marks the request: a caller-supplied
    // key header is the caller's own redirect decision.
    API_KEY_CONTEXTS.add(ctx);
  };
}
