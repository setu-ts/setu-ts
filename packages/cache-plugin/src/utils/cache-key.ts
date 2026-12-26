/**
 * The keys stored responses live under.
 *
 * @module
 */
import type { IRequestContext } from '@setu-ts/common';
import { responseCacheKey } from '@setu-ts/common/response-cache';

/**
 * What tells one stored response from another with the same URL.
 * @since 0.15.0
 */
export interface CachedResponseKeyOptions {
  /** The request method. Default `'GET'`; `HEAD` responses are stored apart. */
  readonly method?: 'GET' | 'HEAD';
  /** The tenant id the response was stored for (`ctx.request.tenant.id`), if any. */
  readonly tenantId?: string;
  /** The locale it was stored for (`ctx.request.locale`), if any. */
  readonly locale?: string;
  /** The values the middleware's `vary` option returned, in the same order. */
  readonly vary?: readonly string[];
}

/**
 * The cache key of a response stored by `cacheMiddleware`, for deleting it after a write. Deleting
 * it removes the response in every `Vary` variant.
 *
 * @param key - The complete request URL as the server sees it, or what the middleware's `key`
 *   option returned
 * @param options - The method, tenant, locale and `vary` values it was stored under
 * @returns The key to pass to `cache.delete()`
 * @example
 * ```typescript
 * await cache.delete(cachedResponseKey('https://shop.example/products/7', { tenantId: 'acme' }));
 * ```
 * @since 0.15.0
 */
export function cachedResponseKey(key: string, options: CachedResponseKeyOptions = {}): string {
  return responseCacheKey({
    base: key,
    method: options.method ?? 'GET',
    tenant: options.tenantId,
    locale: options.locale,
    vary: options.vary,
  });
}

/**
 * The key of the response to a request, from what is known about it now.
 *
 * @param ctx - The request
 * @param base - The `key` option; the URL when omitted
 * @param vary - The `vary` option
 * @returns The key
 * @internal
 */
export function requestCacheKey(
  ctx: IRequestContext,
  base: ((ctx: IRequestContext) => string) | undefined,
  vary: ((ctx: IRequestContext) => readonly string[]) | undefined,
): string {
  const { method, url, tenant, locale } = ctx.request;
  return responseCacheKey({
    base: base === undefined ? url : base(ctx),
    method,
    tenant: tenant?.id,
    locale,
    vary: vary?.(ctx),
  });
}
