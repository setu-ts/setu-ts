/**
 * The edge-cache key text `cacheApiMiddleware` stores under, and eviction by
 * that key.
 *
 * @module
 * @since 0.14.0
 */

import { describeValueKind, optionChecks } from '@setu-ts/common';
import type { ICacheApi } from './cache-api.ts';
import { givenCacheApi, resolveCacheApi } from './cache-api.ts';

/**
 * What {@linkcode cacheApiKey} builds a key from.
 * @since 0.14.0
 */
export interface CacheApiKeyInput {
  /** The request URL, as the handler sees it. */
  readonly url: string;
  /** The resolved tenant id (`ctx.request.tenant?.id`), if any. */
  readonly tenant?: string;
  /** The resolved locale (`ctx.request.locale`), if any. */
  readonly locale?: string;
}

/**
 * What {@linkcode purgeCacheApi} evicts.
 * @since 0.14.0
 */
export interface PurgeCacheApiTarget {
  /** The URL whose entries are evicted. */
  readonly url: string;
  /** The tenant id the entries were stored for, if any. */
  readonly tenant?: string;
  /**
   * The locales to evict. Omitted, only the entry stored with no locale is
   * evicted; list every locale the URL was served in to evict them all.
   */
  readonly locales?: readonly string[];
}

/** The query parameters the key adds, in this order; the last one names the entry's format. */
const TENANT = 'setu-cache-tenant';
const LOCALE = 'setu-cache-locale';
const VERSION = 'setu-cache-v';

/** The format of stored entries. Another number leaves the entries of older releases unread. */
const VERSION_VALUE = '1';

/**
 * The default cache key: the request URL, then the resolved tenant and locale when there are any,
 * then the version of the entry format.
 *
 * The parameters are appended to the URL's own TEXT. The query is never re-serialized: that would
 * give `?p=%32` and `?p=2` one entry, whose response may repeat the exact text of either.
 *
 * Answers `undefined` — the request is then served uncached — whenever no key can keep that
 * request apart from another:
 *
 * - **the URL already contains one of the added parameters.**
 * - **the URL text is not in its parsed form.** Workers and Bun normalize the URL before the
 *   handler sees it, but Deno (and Node, for some targets) hand the handler the request target as
 *   sent — `/a/./b`, `/a\b`, a raw `"` or `<` in the query, an upper-case host — while the Cache
 *   API parses a key before it matches. Such a request would fill the entry of its normalized
 *   sibling.
 * - **the URL carries a fragment.** Deno, Node and Bun deliver one when a client sends it, while
 *   the Cache API ignores fragments when it matches. A browser never sends one.
 * - **a tenant id or locale is not well-formed UTF-16** (a lone surrogate), which
 *   `encodeURIComponent` cannot encode.
 *
 * Exported so an application can name, and evict, exactly the entry the middleware stored (see
 * {@linkcode purgeCacheApi}); the middleware's default key calls this function.
 *
 * @param input - The request URL, and the resolved tenant id and locale, if any
 * @returns The key, or `undefined` when no key can keep the request apart
 * @example
 * ```typescript
 * cacheApiKey({ url: 'https://shop.example/catalog', locale: 'de' });
 * // → 'https://shop.example/catalog?setu-cache-locale=de&setu-cache-v=1'
 * ```
 * @since 0.14.0
 */
export function cacheApiKey(input: CacheApiKeyInput): string | undefined {
  const { url, tenant, locale } = input;
  const reserved = [TENANT, LOCALE, VERSION].some((name) => url.includes(`${name}=`));
  if (reserved || url.includes('#') || !isParsedForm(url)) {
    return undefined;
  }
  let key = url;
  for (const [name, value] of [
    [TENANT, tenant],
    [LOCALE, locale],
    [VERSION, VERSION_VALUE],
  ] as const) {
    if (value === undefined) continue;
    const encoded = encodeValue(value);
    if (encoded === undefined) {
      return undefined;
    }
    key += `${key.includes('?') ? '&' : '?'}${name}=${encoded}`;
  }
  return key;
}

/**
 * Whether a key holds a tenant and a locale the way {@linkcode cacheApiKey} writes them. Internal:
 * not exported from the package barrel.
 *
 * @param key - The key to read
 * @param requestUrl - The URL of the request; one that names the parameters itself proves nothing
 * @param scope - The tenant and the locale the key has to hold, if any
 * @returns `true` when the key ends with exactly these parameters
 */
export function holdsScope(
  key: string,
  requestUrl: string,
  scope: Omit<CacheApiKeyInput, 'url'>,
): boolean {
  if (namesParameters(requestUrl)) return false;
  const base = 'https://key/';
  const parameters = cacheApiKey({ ...scope, url: base })?.slice(base.length + 1);
  return (
    parameters !== undefined &&
    [`?${parameters}`, `&${parameters}`].some((end) => key.endsWith(end))
  );
}

/**
 * Whether a URL holds the name of a parameter of the key, in any case and also percent-encoded: a
 * key of the application may be built from decoded parts of it. A URL encoded more than three times
 * counts as one that does.
 */
function namesParameters(url: string): boolean {
  let text = url;
  for (let pass = 0; pass <= 3; pass++) {
    const lower = text.toLowerCase();
    if ([TENANT, LOCALE, VERSION].some((name) => lower.includes(name))) return true;
    const decoded = text.replace(/%([0-7][0-9a-f])/gi, (_match, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    );
    if (decoded === text) return false;
    text = decoded;
  }
  return true;
}

/**
 * Percent-encodes a value for the key, or `undefined` when it is
 * not well-formed UTF-16 (`encodeURIComponent` throws `URIError` on a lone
 * surrogate). A `try` rather than `String.prototype.isWellFormed`, which Node
 * 18 lacks.
 */
function encodeValue(value: string): string | undefined {
  try {
    return encodeURIComponent(value);
  } catch {
    return undefined;
  }
}

/** Refuses a value that is no text; the empty text is fine. */
function checkString(name: string, value: unknown): void {
  if (typeof value === 'string') return;
  throw new TypeError(
    `cloudflare-plugin: '${name}' must be text; received ${describeValueKind(value)}.`,
  );
}

/** Reports whether `url` is exactly its own WHATWG serialization. */
function isParsedForm(url: string): boolean {
  // `new URL` + `try` rather than `URL.parse`, which is newer than some of the
  // runtimes this package supports.
  try {
    return new URL(url).href === url;
  } catch {
    return false;
  }
}

/**
 * Evicts the entries `cacheApiMiddleware`'s default key stored for a URL, so
 * a write can be followed by fresh reads.
 *
 * **Local data center only:** `cache.delete` "only purges content of the
 * cache in the data center that the Worker was invoked", as Cloudflare
 * documents; other locations keep their copy until it expires. An application
 * whose middleware uses a custom `key` deletes with its own key instead.
 *
 * @param target - The URL, its tenant, and the locales to evict
 * @param options - `cache` overrides `caches.default` (as the middleware's own
 *   option does)
 * @returns How many entries were deleted; `0` off Cloudflare Workers
 * @example
 * ```typescript
 * app.router.post('/catalog', {
 *   handler: async (ctx) => {
 *     // ... persist the write ...
 *     await purgeCacheApi({ url: new URL('/catalog', ctx.request.url).href, locales: ['en', 'de'] });
 *     return ctx.response.status(204).send();
 *   },
 * });
 * ```
 * @since 0.14.0
 */
export async function purgeCacheApi(
  target: PurgeCacheApiTarget,
  options?: { readonly cache?: ICacheApi },
): Promise<number> {
  const checks = optionChecks('cloudflare-plugin');
  checks.required.object('target', target);
  checks.required.text('target.url', target.url);
  // Any text, as in the key: a tenant id may be one a stricter rule would refuse.
  if (target.tenant !== undefined) checkString('target.tenant', target.tenant);
  const given: readonly string[] = target.locales === undefined ? [] : target.locales;
  if (!Array.isArray(given)) {
    throw new TypeError(
      `cloudflare-plugin: 'target.locales' must be a list; received ${describeValueKind(target.locales)}. For one entry, use [value].`,
    );
  }
  for (const [index, locale] of given.entries()) {
    checkString(`target.locales[${index}]`, locale);
  }
  const cache = givenCacheApi(checks.object('options', options)?.cache) ?? resolveCacheApi();
  if (cache === undefined) return 0;
  const locales: readonly (string | undefined)[] = given.length === 0 ? [undefined] : given;
  let deleted = 0;
  for (const locale of locales) {
    const key = cacheApiKey({
      url: target.url,
      ...(target.tenant === undefined ? {} : { tenant: target.tenant }),
      ...(locale === undefined ? {} : { locale }),
    });
    if (key !== undefined && (await cache.delete(key))) deleted++;
  }
  return deleted;
}
