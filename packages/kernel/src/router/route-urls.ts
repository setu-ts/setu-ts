/**
 * URL generation for named routes, built from the pattern registration already
 * parsed.
 *
 * The builder is deliberately strict: a path that would not route back to the
 * named route is refused with a `TypeError` rather than produced. Every value
 * is encoded per segment. A named parameter occupies one segment. A wildcard
 * value preserves its slash separators and encodes the segments between them.
 *
 * @module
 */
import { encodePatternText, parseUrlPattern } from './route-matcher.ts';

/** Names the offending parameter in a refusal. */
const DOT_SEGMENTS = new Set(['.', '..']);

/**
 * Builds the origin-relative path for a registered pattern.
 *
 * @param pattern - The registered route pattern
 * @param params - Parameter values, including `'*'` for a wildcard
 * @param query - Optional query-string entries
 * @returns The encoded path, optionally with a query string
 * @throws {TypeError} When a parameter is missing, extra, empty or a dot segment
 * @since 0.14.0
 * @internal Called by {@linkcode Router.urlFor} only.
 */
export function buildRouteUrl(
  pattern: string,
  params: Readonly<Record<string, string>>,
  query?: Readonly<Record<string, string>>,
): string {
  const { segments, trailingSlash } = parseUrlPattern(pattern);
  const consumed = new Set<string>();
  const path: string[] = [];
  for (const segment of segments) {
    switch (segment.type) {
      case 'static':
        path.push(encodePatternText(segment.value));
        break;
      case 'param': {
        consumed.add(segment.name);
        const value = Object.hasOwn(params, segment.name) ? params[segment.name] : undefined;
        if (value === undefined) {
          if (segment.optional) break;
          throw new TypeError(`urlFor: route '${pattern}' requires parameter '${segment.name}'.`);
        }
        path.push(encodeSegment(value, pattern, segment.name));
        break;
      }
      case 'wildcard': {
        consumed.add('*');
        const value = Object.hasOwn(params, '*') ? params['*'] : undefined;
        if (value === undefined) {
          throw new TypeError(`urlFor: route '${pattern}' requires the wildcard value '*'.`);
        }
        const parts = value.split('/');
        for (const part of parts) {
          if (part === '') {
            throw new TypeError(
              `urlFor: wildcard segment for route '${pattern}' must not be empty.`,
            );
          }
          if (DOT_SEGMENTS.has(part)) {
            throw new TypeError(
              `urlFor: wildcard segment for route '${pattern}' must not be '.' or '..'.`,
            );
          }
        }
        path.push(
          encodePatternText(segment.prefix) +
            parts.map((part) => encodeURIComponent(part)).join('/'),
        );
        break;
      }
    }
  }
  for (const name of Object.keys(params)) {
    if (!consumed.has(name)) {
      throw new TypeError(`urlFor: route '${pattern}' has no parameter '${name}'.`);
    }
  }
  let url = `/${path.join('/')}`;
  if (trailingSlash && url !== '/') url += '/';
  if (query !== undefined) {
    const entries = Object.keys(query).map(
      (key) => `${encodeURIComponent(key)}=${encodeURIComponent(query[key]!)}`,
    );
    if (entries.length > 0) url += `?${entries.join('&')}`;
  }
  return url;
}

/**
 * Encodes one parameter value, refusing an empty or dot-segment value.
 *
 * @param value - The caller's value
 * @param pattern - The route pattern, for the refusal message
 * @param name - The parameter name, for the refusal message
 * @returns The percent-encoded segment
 */
function encodeSegment(value: string, pattern: string, name: string): string {
  if (value === '') {
    throw new TypeError(`urlFor: parameter '${name}' for route '${pattern}' must not be empty.`);
  }
  if (DOT_SEGMENTS.has(value)) {
    throw new TypeError(
      `urlFor: parameter '${name}' for route '${pattern}' must not be '.' or '..'.`,
    );
  }
  return encodeURIComponent(value);
}
