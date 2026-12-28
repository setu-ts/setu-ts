/**
 * The keys stored responses live under. Every part is length-prefixed and an absent part is
 * written differently from an empty one, so two different choices never share a key.
 *
 * @module
 */

/** Marks the key space of stored responses; the digit changes with their format. */
const RESPONSE_PREFIX = 'setu:response:1|';

/** Marks one `Vary` variant of a stored response. */
const VARIANT_PREFIX = 'setu:response-variant:1|';

/** The longest request value a variant may depend on. */
const MAX_VARY_VALUE_LENGTH = 1_024;

/** The HTTP token grammar: the only names `Headers.get` answers without throwing. */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/** A value that tells responses apart. */
export type ResponseCacheVaryValue = string | number | boolean | undefined;

/** What {@linkcode responseCacheKey} builds a key from. */
export interface ResponseCacheKeyInput {
  /** What the application, or the default, names the response: usually the URL. */
  readonly base: string;
  /** The request method. */
  readonly method: string;
  /** The resolved tenant id, if any. */
  readonly tenant?: string | undefined;
  /** The resolved locale, if any. */
  readonly locale?: string | undefined;
  /** Further values that tell responses apart, in order. `1` and `'1'` are different values. */
  readonly vary?: readonly ResponseCacheVaryValue[] | undefined;
}

/**
 * The key a response is stored under.
 *
 * @param input - The parts of the key
 * @returns The key, in a space of its own (see {@linkcode isResponseCacheKey})
 * @since 0.15.0
 */
export function responseCacheKey(input: ResponseCacheKeyInput): string {
  const vary = input.vary ?? [];
  return [
    `${RESPONSE_PREFIX}m${part(input.method.toUpperCase())}`,
    `t${part(input.tenant)}`,
    `l${part(input.locale)}`,
    `v${vary.length}:${vary.map(varyPart).join('')}`,
    input.base,
  ].join('|');
}

/**
 * Whether a key belongs to the space of stored responses.
 *
 * @param key - Any cache key
 * @returns `true` for a key from {@linkcode responseCacheKey} or {@linkcode variantKey}
 * @since 0.15.0
 */
export function isResponseCacheKey(key: string): boolean {
  return key.startsWith(RESPONSE_PREFIX) || key.startsWith(VARIANT_PREFIX);
}

/**
 * The names in a `Vary` value.
 *
 * @param vary - The header value
 * @param localeInKey - Whether the key already holds the locale; `Accept-Language` is then left out
 * @returns Lowercased names, sorted, each once; or `'*'`
 * @since 0.15.0
 */
export function varyNames(vary: string | null, localeInKey = false): readonly string[] | '*' {
  const names = new Set(
    (vary ?? '')
      .split(',')
      .map((name) => name.trim().toLowerCase())
      .filter((name) => name !== '' && !(localeInKey && name === 'accept-language')),
  );
  return names.has('*') ? '*' : [...names].sort();
}

/**
 * The key of the variant that belongs to a request's own values for the `Vary` names.
 *
 * @param key - The response's key
 * @param generation - A random value that ends all older variants when it changes
 * @param names - The names, from {@linkcode varyNames}
 * @param headers - The request headers
 * @param subtle - Web Crypto, for the SHA-256 of the values
 * @returns The key, or `undefined` when a name is not a valid header name, or a value is too long
 *   to depend on
 * @since 0.15.0
 */
export async function variantKey(
  key: string,
  generation: string,
  names: readonly string[],
  headers: Headers,
  subtle: SubtleCrypto,
): Promise<string | undefined> {
  let material = `${names.length}|`;
  for (const name of names) {
    if (!HEADER_NAME.test(name)) return undefined;
    const value = headers.get(name);
    if (value !== null && value.length > MAX_VARY_VALUE_LENGTH) return undefined;
    material += part(name) + part(value ?? undefined);
  }
  const digest = await subtle.digest('SHA-256', new TextEncoder().encode(material));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${VARIANT_PREFIX}${hex}${part(generation)}${key}`;
}

/** The part of one `vary` value. A number or a boolean is marked, so it never equals a text. */
function varyPart(value: ResponseCacheVaryValue): string {
  if (value === undefined || typeof value === 'string') return part(value);
  return `${typeof value === 'number' ? 'n' : 'b'}${part(String(value))}`;
}

/** One length-prefixed part: `-` when absent, `<length>:<value>` otherwise. */
function part(value: string | undefined): string {
  return value === undefined ? '-' : `${value.length}:${value}`;
}
