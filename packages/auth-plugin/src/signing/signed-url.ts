/**
 * The canonical form of a signed route URL, computed the same way when a URL
 * is signed and when it is verified.
 *
 * @module
 */

/** A placeholder base for parsing origin-relative targets; never part of a canonical form. */
const BASE = 'http://signed-url.invalid';

/** The placeholder's origin: a relative input that parses to any other origin names a host. */
const BASE_ORIGIN = new URL(BASE).origin;

/** The query parameter that carries the signature. */
export const SIGNATURE_PARAMETER = 'signature';

/** A URL split into the parts the signature covers and the signature itself. */
export interface SplitSignedUrl {
  /** The URL's own origin when it was absolute; `undefined` for an origin-relative input. */
  readonly origin: string | undefined;
  /** The WHATWG-normalized path. */
  readonly pathname: string;
  /** The raw query pairs other than `signature`, in their original order. */
  readonly query: readonly string[];
  /** The `signature` value; `undefined` when absent, or when it appears more than once. */
  readonly signature: string | undefined;
}

/**
 * Splits a URL. Both go through the WHATWG parser: the path is normalized (so
 * `/a/../b` and `/b` are one target), and the query is read as the parser
 * serializes it (its percent-encoding applied, a literal `'` becoming `%27`),
 * then kept as that `name=value` text, never decoded and re-encoded, so two
 * different queries cannot sign alike.
 *
 * @param url - An absolute URL, or an origin-relative path with an optional query
 * @returns The parts, or `undefined` when the URL cannot be parsed, names
 *   `signature` more than once, holds a raw space, control character or `#`, or looks relative
 *   but names a host (`/\\host/x`, or a path
 *   whose `..` segments normalise to `//host/x`)
 */
export function splitSignedUrl(url: string): SplitSignedUrl | undefined {
  // The WHATWG parser silently drops tabs and newlines, strips leading and
  // trailing spaces and controls, and a fragment never reaches the server: the
  // link would carry other text than the caller wrote. Encoded (`%09`, `%20`,
  // `%23`) they are kept.
  if (url.includes('#') || hasSpaceOrControl(url)) return undefined;
  // `/\host/x` names a host (WHATWG reads the backslash as a slash), even when
  // that host is the placeholder itself, so it is refused before parsing.
  if (url.startsWith('/\\')) return undefined;
  const relative = url.startsWith('/') && !url.startsWith('//');
  let parsed: URL;
  try {
    parsed = relative ? new URL(url, BASE) : new URL(url);
  } catch {
    return undefined;
  }
  // WHATWG reads `/\host/x` as `http://host/x`: a relative input must stay on the placeholder.
  if (relative && parsed.origin !== BASE_ORIGIN) return undefined;
  // `..` segments can still normalise to `//host/x`, which a browser opens on that host.
  if (relative && parsed.pathname.startsWith('//')) return undefined;
  const raw = parsed.search.length > 1 ? parsed.search.slice(1).split('&') : [];
  const query: string[] = [];
  let signature: string | undefined;
  let seen = 0;
  for (const pair of raw) {
    const equals = pair.indexOf('=');
    const name = equals === -1 ? pair : pair.slice(0, equals);
    // Compared decoded, as URLSearchParams reads it: `%73ignature` is the same
    // parameter, so it can neither slip past signUrl nor add a second value.
    if (decodedName(name) === SIGNATURE_PARAMETER) {
      seen++;
      signature = equals === -1 ? '' : pair.slice(equals + 1);
    } else {
      query.push(pair);
    }
  }
  if (seen > 1) return undefined;
  return {
    origin: relative ? undefined : parsed.origin,
    pathname: parsed.pathname,
    query,
    signature,
  };
}

/**
 * A query parameter name as URLSearchParams decodes it (`+` is a space); a
 * malformed escape keeps the raw text.
 *
 * @param name - The raw name
 * @returns The decoded name
 */
function decodedName(name: string): string {
  try {
    return decodeURIComponent(name.replace(/\+/g, ' '));
  } catch {
    return name;
  }
}

/**
 * The text a signed URL binds: the path and the query without `signature`.
 *
 * @param split - The split URL
 * @returns `pathname[?query]`
 */
export function canonicalTarget(split: SplitSignedUrl): string {
  return split.query.length === 0 ? split.pathname : `${split.pathname}?${split.query.join('&')}`;
}

/**
 * Whether text holds a space, a C0 control character or DEL, which the WHATWG
 * URL parser strips or drops rather than keeps.
 *
 * @param text - The text
 * @returns Whether any such character occurs
 */
export function hasSpaceOrControl(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}
