/** Builds the address attributes of a request span. */

import type { IRedactionService, SpanAttributeValue } from '@setu-ts/common';

/** Query-string handling mode for telemetry URLs. */
export type QueryParametersMode = 'omit' | 'redact';

/**
 * The parts of a request's address a server span names: `url.scheme`,
 * `url.path`, `server.address` and `server.port`. The fragment and any user and
 * password are left out, and so is the query, unless `mode` is `'redact'` and
 * there is a redaction service; then `url.query` carries the redacted query.
 *
 * @param url - Request URL
 * @param mode - Query-string handling mode
 * @param redaction - Optional service for query values in `'redact'` mode
 * @returns The attributes
 */
export function urlAttributes(
  url: string,
  mode: QueryParametersMode,
  redaction: IRedactionService | undefined,
): Record<string, SpanAttributeValue> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    // Not a full URL: only what comes before a query or fragment.
    return { 'url.path': url.split(/[?#]/, 1)[0]! };
  }
  const attributes: Record<string, SpanAttributeValue> = {
    'url.scheme': parsed.protocol.slice(0, -1),
    'url.path': parsed.pathname,
    // An IPv6 address without the brackets a URL puts around it.
    'server.address': parsed.hostname.replace(/^\[|\]$/g, ''),
  };
  if (parsed.port !== '') attributes['server.port'] = Number(parsed.port);
  if (mode === 'redact' && redaction !== undefined && parsed.search !== '') {
    const query = new URLSearchParams();
    for (const [name, value] of parsed.searchParams) {
      query.append(name, String(redaction.redactValue(`query.${name}`, value)));
    }
    attributes['url.query'] = query.toString();
  }
  return attributes;
}
