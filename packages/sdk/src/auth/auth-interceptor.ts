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
  };
}
