/**
 * The keys stored responses live under.
 *
 * @module
 */
import type { IRequestContext } from '@setu-ts/common';
import { describeValueKind } from '@setu-ts/common';
import type { ResponseCacheRules, ResponseScope } from '@setu-ts/common/response-cache';
import { checkCacheKey, responseCacheKey, varyValues } from '@setu-ts/common/response-cache';
import { anyText, checks } from './option-checks.ts';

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
  readonly vary?: readonly (string | number | boolean | undefined)[];
}

/**
 * The cache key of a response stored by `cacheMiddleware`, for deleting it after a write. Deleting
 * it removes the response in every `Vary` variant.
 *
 * @param key - The complete request URL as the server sees it, or what the middleware's `key`
 *   option returned
 * @param options - The method, tenant, locale and `vary` values it was stored under
 * @returns The key to pass to `cache.delete()`
 * @throws {TypeError} When the key is blank, or an option has the wrong type
 * @example
 * ```typescript
 * await cache.delete(cachedResponseKey('https://shop.example/products/7', { tenantId: 'acme' }));
 * ```
 * @since 0.15.0
 */
export function cachedResponseKey(key: string, options: CachedResponseKeyOptions = {}): string {
  checkCacheKey(key);
  checks.required.object('options', options);
  const { vary } = options;
  if (vary !== undefined && !Array.isArray(vary)) {
    throw new TypeError(
      `cache-plugin: 'vary' must be a list; received ${describeValueKind(vary)}. For one entry, use [value].`,
    );
  }
  return responseCacheKey({
    base: key,
    method: checks.oneOf('method', options.method, ['GET', 'HEAD']) ?? 'GET',
    tenant: anyText('tenantId', options.tenantId),
    locale: anyText('locale', options.locale),
    vary: vary && varyValues(vary, "cache-plugin: 'vary'"),
  });
}

/**
 * The key of the response to a request, and the tenant and the locale it holds. Both are read
 * once, after the callbacks, so what the key holds is what the caller compares later.
 *
 * @param ctx - The request
 * @param rules - The middleware's rules, which ask its `key` and `vary` callbacks
 * @returns The key and its scope
 * @internal
 */
export async function requestCacheKey(
  ctx: IRequestContext,
  rules: ResponseCacheRules,
): Promise<{ readonly key: string; readonly scope: ResponseScope }> {
  const base = await rules.key(ctx);
  const vary = await rules.vary(ctx);
  const { method, url, tenant, locale } = ctx.request;
  const scope: ResponseScope = { tenant: tenant?.id, locale };
  return { key: responseCacheKey({ base: base ?? url, method, ...scope, vary }), scope };
}
