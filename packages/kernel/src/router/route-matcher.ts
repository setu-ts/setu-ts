/**
 * Route matcher utilities — path decoding guard and pattern-parsing helpers
 * for the kernel router.
 *
 * As of Milestone 22, route *matching* is delegated to Hono inside the
 * [`Router`](./router.ts).  This module exports:
 *
 * - {@linkcode isPathDecodable} — used by the application to reject malformed
 *   percent-escapes with a 400 **before** routing.
 * - {@linkcode Segment}, {@linkcode parsePattern}, {@linkcode staticSegmentCount},
 *   {@linkcode wildcardSegmentCount} — parsing primitives shared with the Router's
 *   tie-break logic.
 *
 * @module
 */

interface StaticSegment {
  type: 'static';
  value: string;
}

interface ParamSegment {
  type: 'param';
  name: string;
}

interface WildcardSegment {
  type: 'wildcard';
}

/**
 * A parsed route segment — a static path component, a `:name` parameter
 * placeholder, or the `*` wildcard.
 *
 * The wildcard arm was added in M70g. Before it, `*` parsed as a STATIC segment,
 * so `/*` scored the same specificity as `/openapi.json` and the tie was decided
 * by registration order alone — which silently removed every single-segment
 * plugin route registered after an application catch-all.
 *
 * @since 0.1.0
 */
export type Segment = StaticSegment | ParamSegment | WildcardSegment;

/**
 * Parses a route pattern like `/users/:id` into segments.
 *
 * @param pattern - The route pattern to parse
 * @returns An array of `Segment` objects
 * @internal Used only at registration time for tie-break statics counting.
 */
export function parsePattern(pattern: string): readonly Segment[] {
  const normalized = pattern === '/' ? '/' : pattern.replace(/\/+$/, '');
  if (normalized === '/') {
    return [{ type: 'static', value: '' }];
  }
  return normalized
    .slice(1)
    .split('/')
    .map((part) => {
      if (part.startsWith(':')) {
        return { type: 'param', name: part.slice(1) };
      }
      // The tie-break counts only whole `*` segments as wildcards. A final
      // `prefix*` counts as static because it names a literal prefix.
      if (part === '*') {
        return { type: 'wildcard' };
      }
      return { type: 'static', value: part };
    });
}

/**
 * Adds the leading slash Hono and the kernel's keys use.
 *
 * @param path - The pattern as the caller wrote it
 * @returns The pattern with exactly one leading slash
 * @since 0.14.0
 */
export function withLeadingSlash(path: string): string {
  return path.charCodeAt(0) === 47 ? path : `/${path}`;
}

/**
 * One segment of a registered pattern, as URL generation needs it.
 *
 * @since 0.14.0
 */
export type UrlSegment =
  | { readonly type: 'static'; readonly value: string }
  | { readonly type: 'param'; readonly name: string; readonly optional: boolean }
  | { readonly type: 'wildcard'; readonly prefix: string };

/**
 * A registered pattern parsed for URL generation.
 *
 * @since 0.14.0
 */
export interface ParsedUrlPattern {
  /** Segments in path order. */
  readonly segments: readonly UrlSegment[];
  /** Whether the registered pattern ended with `/`. */
  readonly trailingSlash: boolean;
}

/**
 * Parses a registered route pattern into the segments URL generation fills.
 *
 * Unlike {@linkcode parsePattern}, which only counts specificity, this keeps a
 * final optional parameter's `?` and a final `prefix*` wildcard's literal
 * prefix. It reads the same grammar the router already validates, so it runs
 * only on patterns registration accepted.
 *
 * @param pattern - The registered pattern (a leading slash is added when absent)
 * @returns The parsed segments and trailing-slash flag
 * @since 0.14.0
 * @internal URL generation inside the router only.
 */
export function parseUrlPattern(pattern: string): ParsedUrlPattern {
  const withSlash = pattern.length === 0 ? '/' : pattern.startsWith('/') ? pattern : `/${pattern}`;
  const trailingSlash = withSlash.length > 1 && withSlash.endsWith('/');
  const body = trailingSlash ? withSlash.slice(0, -1) : withSlash;
  if (body === '/') {
    return { segments: [], trailingSlash };
  }
  return {
    segments: body
      .slice(1)
      .split('/')
      .map((part): UrlSegment => {
        if (part.startsWith(':')) {
          const optional = part.endsWith('?');
          return { type: 'param', name: part.slice(1, optional ? -1 : undefined), optional };
        }
        if (part === '*') {
          return { type: 'wildcard', prefix: '' };
        }
        // Registration admits a suffix wildcard only on the final segment.
        if (part.endsWith('*')) {
          return { type: 'wildcard', prefix: part.slice(0, -1) };
        }
        return { type: 'static', value: part };
      }),
    trailingSlash,
  };
}

/**
 * Counts the literal path components in a pattern.
 *
 * Neither a `:param` nor a `*` wildcard counts: both match text the pattern does
 * not name, so neither makes the route more specific.
 *
 * @param segments - The parsed segments array
 * @returns The count of static segments
 * @internal Used only at registration time for tie-break specificity.
 */
export function staticSegmentCount(segments: readonly Segment[]): number {
  let count = 0;
  for (const segment of segments) {
    if (segment.type === 'static') {
      count++;
    }
  }
  return count;
}

/**
 * Counts the `*` wildcard segments in a pattern.
 *
 * The router's second tie-break key, read ASCENDING: between two routes with the
 * same number of literal components, the one matching less arbitrary text is the
 * more specific. That is what puts `/a/:id` ahead of `/a/*`, which before M70g
 * lost in both registration orders because `*` was counted as a literal.
 *
 * @param segments - The parsed segments array
 * @returns The count of wildcard segments
 * @internal Used only at registration time for tie-break specificity.
 */
export function wildcardSegmentCount(segments: readonly Segment[]): number {
  let count = 0;
  for (const segment of segments) {
    if (segment.type === 'wildcard') {
      count++;
    }
  }
  return count;
}

/** Characters the URL parser percent-encodes in a path, besides control and non-ASCII text. */
const ENCODED_PATTERN_CHARS = new Set([' ', '"', '<', '>', '`', '{', '}', '^']);

/**
 * Whether a character is a hexadecimal digit.
 *
 * @param char - One code unit, or `undefined` past the end of the string
 * @returns `true` for `0-9`, `a-f` and `A-F`
 */
function isHexDigit(char: string | undefined): boolean {
  if (char === undefined) return false;
  const code = char.charCodeAt(0);
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

/**
 * Encodes the text of a route pattern the way a request path carries it.
 *
 * Percent-encodes, code point by code point, the characters a URL parser
 * encodes in a path — space, `"`, `<`, `>`, `` ` ``, `{`, `}`, `^`, control
 * characters and all non-ASCII text — and upper-cases the digits of existing
 * `%xx` escapes. Every other character stays, including `%`, `/`, `:`, `*`,
 * `?`, `\` and `|`, so parameter names and escape sequences keep their shape.
 * A lone surrogate encodes as `%EF%BF%BD`. A pattern needing no change is
 * returned as is.
 *
 * @param pattern - The route pattern as written
 * @returns The pattern with its text percent-encoded
 * @internal Registration and URL generation inside the router only.
 */
export function encodePatternText(pattern: string): string {
  let result: string | undefined;
  let index = 0;
  while (index < pattern.length) {
    const codePoint = pattern.codePointAt(index)!;
    const char = String.fromCodePoint(codePoint);
    if (char === '%' && isHexDigit(pattern[index + 1]) && isHexDigit(pattern[index + 2])) {
      const digits = pattern.slice(index + 1, index + 3).toUpperCase();
      if (digits !== pattern.slice(index + 1, index + 3)) {
        result = (result ?? pattern.slice(0, index)) + `%${digits}`;
      } else if (result !== undefined) {
        result += `%${digits}`;
      }
      index += 3;
      continue;
    }
    if (codePoint <= 0x1f || codePoint >= 0x7f || ENCODED_PATTERN_CHARS.has(char)) {
      const encoded =
        codePoint >= 0xd800 && codePoint <= 0xdfff ? '%EF%BF%BD' : encodeURIComponent(char);
      result = (result ?? pattern.slice(0, index)) + encoded;
      index += char.length;
      continue;
    }
    if (result !== undefined) result += char;
    index += char.length;
  }
  return result ?? pattern;
}

/**
 * Reports whether a path can be percent-decoded without error.
 *
 * A malformed percent-escape (e.g. `%zz`, a truncated `%2`, or a bare `%`)
 * makes {@linkcode decodeURIComponent} throw. The application uses this to
 * reject a malformed request path as a `400` before it reaches routing,
 * where an unguarded decode would otherwise surface as a `500`.
 *
 * A path with no `%` is answered without decoding: `decodeURIComponent` only
 * interprets `%` escapes, so such a path cannot be malformed. Most request
 * paths take this branch, and the decode cost 2% of request CPU on Bun.
 *
 * @param path - The raw (still percent-encoded) request path
 * @returns `true` when the path decodes cleanly, `false` when it is malformed
 * @since 0.1.0
 */
export function isPathDecodable(path: string): boolean {
  if (!path.includes('%')) return true;
  try {
    decodeURIComponent(path);
    return true;
  } catch {
    return false;
  }
}
