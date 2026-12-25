/**
 * The one rule for the host of a served request. The `Host` header, or an
 * HTTP/2 `:authority`, becomes the URL every guard, resolver and link reads,
 * so a value that is no host, or a second one, is refused before the request
 * is mapped (RFC 9112 §3.2). In-process `fetch` and `inject()` own their URL
 * and are not checked.
 *
 * Internal: not exported from the package barrel.
 *
 * @module
 * @since 0.15.0
 */

/**
 * Names `URL` always accepts, so an ordinary request parses nothing. The last
 * label starts with a letter: one that starts with a digit is read as an IPv4
 * address, and punycode is checked by `URL`.
 */
const PLAIN_HOST = /^(?!.*xn--)(?:[a-z0-9_-]+\.)*[a-z][a-z0-9_-]*(?::[0-9]{1,4})?$/i;

/**
 * `uri-host [ ":" port ]` without userinfo, the comma that joins two lines, and
 * `*`: Deno puts an HTTP/2 `:path` that starts with one right behind the host.
 */
const HOST_GRAMMAR = /^(?:\[[0-9a-f:.]+\]|[a-z0-9\-._~%!$&'()+;=]+)(?::[0-9]*)?$/i;

/**
 * The authority of an absolute URL. A backslash is kept in it, and so refused:
 * `URL` reads one as the start of the path.
 */
const AUTHORITY = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i;

/** The authority of the URL Bun and Deno build for a served request. */
const HTTP_AUTHORITY = /^https?:\/\/([^/?#]*)/i;

/**
 * Whether a value is a host, with an optional port, and nothing else.
 *
 * @param value - The `Host` header or an authority
 * @returns `true` when it can stand in a URL without changing any other part
 * @since 0.15.0
 */
export function isValidHost(value: string): boolean {
  if (PLAIN_HOST.test(value)) return true;
  const url = `http://${value}`;
  // `URL` decodes `%22` and `%2A`, so the host it reads is held to the grammar too.
  return HOST_GRAMMAR.test(value) && URL.canParse(url) && HOST_GRAMMAR.test(new URL(url).hostname);
}

/** The parts of a Node request the rule reads. */
export interface HostSource {
  /** Every header as received: name, value, name, value. */
  readonly rawHeaders?: readonly string[];
  /** The request-target. */
  readonly url?: string | undefined;
}

/**
 * Applies the rule to a request Node received. Node keeps only the first of
 * two `Host` lines in `headers`, so the raw list is read.
 *
 * @param incoming - The Node request
 * @returns Why the request is refused, quoting nothing of it, or `undefined`
 * @since 0.15.0
 */
export function refuseNodeHost(incoming: HostSource): string | undefined {
  const raw = incoming.rawHeaders ?? [];
  let hosts = 0;
  for (let i = 0; i < raw.length; i += 2) {
    const name = raw[i]!;
    if (name.length === 4 && name.toLowerCase() === 'host') {
      if (++hosts > 1) return 'Repeated host header';
      if (!isValidHost(raw[i + 1]!)) return 'Invalid host header';
    } else if (name === ':authority' && !isValidHost(raw[i + 1]!)) {
      return 'Invalid authority';
    }
  }
  const authority = AUTHORITY.exec(incoming.url ?? '')?.[1];
  return authority === undefined || isValidHost(authority) ? undefined : 'Invalid authority';
}

/**
 * Applies the rule to a request Deno or Bun received. Both build its URL from
 * the `Host` header or the target before the framework sees it.
 *
 * @param request - The served request
 * @returns Why the request is refused, quoting nothing of it, or `undefined`
 * @since 0.15.0
 */
export function refuseWebHost(request: Request): string | undefined {
  const host = request.headers.get('host');
  if (host !== null && !isValidHost(host)) return 'Invalid host header';
  const authority = HTTP_AUTHORITY.exec(request.url)?.[1];
  return authority !== undefined && isValidHost(authority) ? undefined : 'Invalid authority';
}
