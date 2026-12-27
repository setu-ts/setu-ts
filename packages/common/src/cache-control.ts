/**
 * The directives of a `Cache-Control` header value, for the components that decide what a cache
 * may store (`cache-plugin`, `cloudflare-plugin`, `session-plugin`), so they read one header the
 * same way.
 *
 * @module
 */

/**
 * One directive of a `Cache-Control` value.
 * @since 0.15.0
 */
export interface CacheControlDirective {
  /** The directive name, lowercased. */
  readonly name: string;
  /** The argument with its quotes and escapes resolved; absent for a directive without `=`. */
  readonly value?: string;
}

/**
 * The directives of a `Cache-Control` value with their arguments (RFC 9111 §5.2). Directives split
 * at commas outside quoted-string arguments, honouring backslash escapes inside them.
 *
 * @param cacheControl - The header value
 * @returns The directives in order, or `undefined` when a quoted-string is never closed
 * @example
 * ```typescript
 * parseCacheControl('public, max-age="60"');
 * // [{ name: 'public' }, { name: 'max-age', value: '60' }]
 * ```
 * @since 0.15.0
 */
export function parseCacheControl(
  cacheControl: string,
): readonly CacheControlDirective[] | undefined {
  const directives: CacheControlDirective[] = [];
  let name = '';
  let value: string | undefined;
  // Whitespace around an argument is dropped, whitespace inside its quotes is part of it.
  let begun = false;
  let gap = '';
  let quoted = false;
  const finish = (): void => {
    const directive = name.trim().toLowerCase();
    directives.push(value === undefined ? { name: directive } : { name: directive, value });
    name = '';
    value = undefined;
    begun = false;
    gap = '';
  };
  for (let i = 0; i < cacheControl.length; i++) {
    const char = cacheControl[i]!;
    if (quoted) {
      if (char === '"') {
        quoted = false;
      } else {
        const literal = char === '\\' ? (cacheControl[++i] ?? '') : char;
        // Text quoted before any `=` belongs to no directive name.
        if (value !== undefined) value += literal;
      }
    } else if (char === '"') {
      quoted = true;
      if (value !== undefined) value += gap;
      begun = true;
      gap = '';
    } else if (char === ',') {
      finish();
    } else if (value !== undefined) {
      if (char.trim() === '') {
        if (begun) gap += char;
      } else {
        value += gap + char;
        begun = true;
        gap = '';
      }
    } else if (char === '=') {
      value = '';
      begun = false;
    } else {
      name += char;
    }
  }
  if (quoted) {
    return undefined;
  }
  finish();
  return directives;
}

/**
 * The directive names of a `Cache-Control` value, lowercased (RFC 9111 §5.2). Directives split at
 * commas outside quoted-string arguments, honouring backslash escapes inside them, so a comma or a
 * directive name inside an argument (`x="a,public"`) is not read as a directive.
 *
 * @param cacheControl - The header value
 * @returns The directive names in order, or `undefined` when a quoted-string is never closed: the
 *   value is malformed, and each caller decides which way that fails safe
 * @example
 * ```typescript
 * cacheControlDirectives('public, max-age=60, x="a,private"'); // ['public', 'max-age', 'x']
 * ```
 * @since 0.14.0
 */
export function cacheControlDirectives(cacheControl: string): readonly string[] | undefined {
  return parseCacheControl(cacheControl)?.map((directive) => directive.name);
}
