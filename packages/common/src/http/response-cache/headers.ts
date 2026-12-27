/**
 * Which headers a stored response keeps, and how they join the headers of a later request.
 *
 * @module
 */
import { varyNames } from './keys.ts';

/**
 * Response headers that describe one request or one connection, so no replay of a stored response
 * sends them. Lowercase. Used by response caches and by idempotent replays.
 * @since 0.15.0
 */
export const SINGLE_RESPONSE_HEADERS: readonly string[] = [
  'set-cookie',
  'set-cookie2',
  'ratelimit',
  'ratelimit-policy',
  'ratelimit-limit',
  'ratelimit-remaining',
  'ratelimit-reset',
  'retry-after',
  'x-request-id',
  'request-id',
  'traceparent',
  'tracestate',
  'date',
  'age',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'www-authenticate',
  'idempotent-replayed',
];

/** Never stored by a response cache: the list above, the other hop-by-hop fields, and timings. */
const NEVER_STORED: ReadonlySet<string> = new Set([
  ...SINGLE_RESPONSE_HEADERS,
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'upgrade',
  'server-timing',
]);

/**
 * One header of a stored response: name and value, and whether the value is added to what the
 * current request already has instead of replacing it.
 * @since 0.15.0
 */
export type StoredHeader = readonly [name: string, value: string, mode: 'set' | 'add'];

/**
 * What the handler and everything below the cache did to the response headers. Headers a
 * middleware outside the cache had already set are left out: on a replay that middleware has run
 * again, for the request being answered.
 *
 * @param before - The response headers when the cache was entered
 * @param after - The response headers after the handler
 * @returns The headers to store
 * @since 0.15.0
 */
export function headerDifference(before: Headers, after: Headers): readonly StoredHeader[] {
  const perConnection = new Set(listItems(after.get('connection')));
  const stored: StoredHeader[] = [];
  for (const [name, value] of after) {
    if (NEVER_STORED.has(name) || perConnection.has(name)) continue;
    const old = before.get(name);
    if (name === 'vary') {
      const added = addedItems(old, value);
      if (added.length > 0) stored.push([name, added.join(', '), 'add']);
    } else if (name === 'content-type' || old === null) {
      stored.push([name, value, 'set']);
    } else if (old !== '' && value.startsWith(`${old}, `)) {
      stored.push([name, value.slice(old.length + 2), 'add']);
    } else if (value !== old) {
      stored.push([name, value, 'set']);
    }
  }
  return stored;
}

/**
 * The headers to set on the current response so that it carries the stored ones. A header the
 * current request set and the stored response did not touch is not in the result.
 *
 * @param current - The current response headers
 * @param stored - The headers of the stored response
 * @returns Names and complete values to set, each name once
 * @since 0.15.0
 */
export function mergeStoredHeaders(
  current: Headers,
  stored: readonly StoredHeader[],
): readonly (readonly [string, string])[] {
  const merged = new Headers();
  for (const [name, value, mode] of stored) {
    const now = merged.get(name) ?? current.get(name);
    if (mode === 'set' || now === null || now === '') {
      merged.set(name, value);
    } else if (name.toLowerCase() === 'vary') {
      const either = [varyNames(now), varyNames(value)].includes('*');
      merged.set(name, either ? '*' : [now, ...addedItems(now, value)].join(', '));
    } else {
      merged.set(name, `${now}, ${value}`);
    }
  }
  return [...merged];
}

/** The items of a comma list that another list does not have, in any case, each once. */
function addedItems(old: string | null, value: string): string[] {
  const had = new Set(listItems(old));
  return value
    .split(',')
    .map((item) => item.trim())
    .filter((item) => {
      const name = item.toLowerCase();
      if (name === '' || had.has(name)) return false;
      had.add(name);
      return true;
    });
}

/** The lowercased items of a comma list. */
function listItems(value: string | null): string[] {
  return (value ?? '')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item !== '');
}
