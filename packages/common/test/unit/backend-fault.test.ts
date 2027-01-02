/**
 * `toBackendFault`: the classification as a data table (M131a §3.6).
 *
 * Every row is a MEASURED thrown shape (ioredis 5.11.1 / node-redis 6.3.0
 * against a stopped and a paused Redis 7, and ioredis's own flush path for a
 * dropped connection), not an inference. The table covers the two classes per
 * dispatch state, the pass-through of an unrecognised shape, the cause chain,
 * and the already-wrapped / `PublishTimeoutError` non-rewrap.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import {
  BackendOutcomeUnknownError,
  BackendUnavailableError,
  httpStatusHintOf,
  retryHintOf,
  toBackendFault,
  withRetryHint,
} from '../../src/index.ts';

const SOURCE = 'queue-plugin: enqueue';

/** A measured ioredis / node-redis thrown shape. */
function err(name: string, message: string, extra: Record<string, unknown> = {}): Error {
  const e = new Error(message);
  e.name = name;
  Object.assign(e, extra);
  return e;
}

/** What `toBackendFault` must answer. */
type Outcome = typeof BackendUnavailableError | typeof BackendOutcomeUnknownError | 'pass';
const U = BackendUnavailableError;
const O = BackendOutcomeUnknownError;

/** The classification table: measured shape → the class it must produce, or pass-through. */
const TABLE: ReadonlyArray<readonly [label: string, shape: unknown, expected: Outcome]> = [
  ...[
    'EHOSTUNREACH',
    'ENETUNREACH',
    'ECONNRESET',
    'EPIPE',
    'ETIMEDOUT',
    'ECONNREFUSED',
    'ENOTFOUND',
    'EAI_AGAIN',
  ].flatMap((code) =>
    [undefined, 'connect', 'getaddrinfo', 'read', 'write'].map(
      (syscall) =>
        [
          `${code} at ${syscall}`,
          { code, syscall },
          ['ECONNRESET', 'EPIPE', 'ETIMEDOUT'].includes(code) ||
          (['EHOSTUNREACH', 'ENETUNREACH'].includes(code) &&
            (syscall === 'read' || syscall === 'write'))
            ? O
            : U,
        ] as const,
    ),
  ),
  // Refused before any send — 503.
  [
    'node-redis stopped: first-connect ECONNREFUSED (cause code)',
    err('Error', 'Redis connection failed: connect ECONNREFUSED 127.0.0.1:63799', {
      cause: err('Error', 'connect ECONNREFUSED 127.0.0.1:63799', { code: 'ECONNREFUSED' }),
    }),
    U,
  ],
  ['node-redis: client closed', err('Error', 'The client is closed'), U],
  ['node-redis: client offline', err('Error', 'The client is offline'), U],
  ['node-redis: connection timeout', err('Error', 'Connection timeout'), U],
  [
    'ioredis: offline queue disabled',
    err('Error', "Stream isn't writeable and enableOfflineQueue options is false"),
    U,
  ],
  [
    'a host that does not resolve',
    err('Error', 'getaddrinfo ENOTFOUND r', { code: 'ENOTFOUND' }),
    U,
  ],
  // Lost connection or expired bound — 504: ioredis rejects commands already
  // sent with these errors, and a driver writes a queued command as soon as a
  // socket opens.
  [
    'ioredis: MaxRetriesPerRequestError',
    err(
      'MaxRetriesPerRequestError',
      'Reached the max retries per request limit (which is 1). Refer to "maxRetriesPerRequest" option for details.',
    ),
    O,
  ],
  ['ioredis: connection closed', err('Error', 'Connection is closed.'), O],
  ['node-redis: socket closed unexpectedly', err('Error', 'Socket closed unexpectedly'), O],
  ['node-redis: destroyed with commands outstanding', err('Error', 'Disconnects client'), O],
  ['a reset', err('Error', 'read ECONNRESET', { code: 'ECONNRESET' }), O],
  ['a broken pipe', err('Error', 'write EPIPE', { code: 'EPIPE' }), O],
  ['a socket timeout', err('Error', 'read ETIMEDOUT', { code: 'ETIMEDOUT' }), O],
  [
    'a reset as a string errno in the cause chain',
    err('Error', 'wrapped', { cause: err('Error', 'reset', { errno: 'ECONNRESET' }) }),
    O,
  ],
  ['command timed out', err('Error', 'Command timed out'), O],
  [
    'node-redis socket timeout (paused server)',
    err('Error', "Socket timeout timeout. Expecting data, but didn't receive any in 300ms."),
    O,
  ],
  // node-postgres (M135 audit F2, the messages database-plugin's classifier
  // measured in M128): a lost or timed-out connection.
  ['pg: connection lost mid-statement', err('Error', 'Connection terminated unexpectedly'), O],
  ['pg: query read timeout', err('Error', 'Query read timeout'), O],
  ['pg: pool connect timeout', err('Error', 'timeout exceeded when trying to connect'), U],
  [
    'pg: new connection timeout',
    err('Error', 'Connection terminated due to connection timeout'),
    U,
  ],
  // undici, as `fetch` wraps it (M135 audit F2): `TypeError: fetch failed` with
  // the socket error as cause.
  [
    'undici: other side closed',
    err('TypeError', 'fetch failed', {
      cause: err('SocketError', 'other side closed', { code: 'UND_ERR_SOCKET' }),
    }),
    O,
  ],
  [
    'undici: headers timeout',
    err('TypeError', 'fetch failed', {
      cause: err('HeadersTimeoutError', 'Headers Timeout Error', {
        code: 'UND_ERR_HEADERS_TIMEOUT',
      }),
    }),
    O,
  ],
  [
    'undici: body timeout',
    err('BodyTimeoutError', 'Body Timeout Error', { code: 'UND_ERR_BODY_TIMEOUT' }),
    O,
  ],
  [
    'undici: connect timeout',
    err('TypeError', 'fetch failed', {
      cause: err('ConnectTimeoutError', 'Connect Timeout Error', {
        code: 'UND_ERR_CONNECT_TIMEOUT',
      }),
    }),
    U,
  ],
  // Deno 2.8's `fetch`: no `code`, the failed step in the text of its cause.
  [
    'Deno fetch: refused or unknown host',
    err('TypeError', 'fetch failed', {
      cause: err(
        'Error',
        'error sending request for url (http://nope.invalid/x): client error (Connect): dns error: failed to lookup address information: Name or service not known',
      ),
    }),
    U,
  ],
  [
    'Deno fetch: closed before the answer',
    err('TypeError', 'fetch failed', {
      cause: err(
        'Error',
        'error sending request from 127.0.0.1:58590 for http://127.0.0.1:34057/x (127.0.0.1:34057): client error (SendRequest): connection closed before message completed',
      ),
    }),
    O,
  ],
  [
    'Deno fetch: reset before the answer',
    err('TypeError', 'fetch failed', {
      cause: err('Error', 'Connection reset by peer (os error 104)'),
    }),
    O,
  ],
  [
    'Deno fetch: closed while the body was read',
    err('TypeError', 'error reading a body from connection'),
    O,
  ],
  ['another error that quotes the text', err('Error', 'said: client error (Connect)'), 'pass'],
  ['qdrant client timeout', err('QdrantClientTimeoutError', 'This operation was aborted'), O],
  [
    'pg connect timeout as measured (wrapping a termination)',
    err('Error', 'Connection terminated due to connection timeout', {
      cause: err('Error', 'Connection terminated unexpectedly'),
    }),
    U,
  ],
  // Pass-through — unrecognised.
  ['a programming error', err('Error', 'Cannot read properties of undefined'), 'pass'],
  [
    'a Redis WRONGTYPE',
    err('Error', 'WRONGTYPE Operation against a key holding the wrong kind of value'),
    'pass',
  ],
  ['a plain value', 'not an error', 'pass'],
];

describe('toBackendFault (M131a §3.6)', () => {
  it('classifies every measured shape in the table', () => {
    for (const [label, shape, expected] of TABLE) {
      const fault = toBackendFault(shape, SOURCE);
      if (expected === 'pass') {
        expect(fault, `pass-through: ${label}`).toBeUndefined();
        continue;
      }
      expect(fault, `classified: ${label}`).toBeInstanceOf(expected);
      expect(fault?.source, `source: ${label}`).toBe(SOURCE);
      // The original is kept as cause for the log, never served.
      expect((fault as { cause: unknown }).cause, `cause: ${label}`).toBe(shape);
    }
  });

  it('brands 503 with a detail that promises nothing about the request', () => {
    const fault = toBackendFault(err('Error', 'The client is closed'), SOURCE);
    const hint = httpStatusHintOf(fault as Error);
    expect(hint?.status).toBe(503);
    expect(hint?.detail).toBe('The backend is unavailable.');
  });

  it('brands 504 with the "may have been applied" detail', () => {
    const fault = toBackendFault(err('Error', 'Command timed out'), SOURCE);
    const hint = httpStatusHintOf(fault as Error);
    expect(hint?.status).toBe(504);
    expect(hint?.detail).toBe('The backend did not answer; the request may have been applied.');
  });

  it('returns an already-wrapped fault unchanged (no nesting)', () => {
    const original = new BackendUnavailableError(SOURCE, {
      cause: err('Error', 'The client is closed'),
    });
    expect(toBackendFault(original, 'other-source')).toBe(original);
  });

  it('does not rewrap a PublishTimeoutError (it carries its own 504 hint)', () => {
    // A structural stand-in: the messaging publish site checks `instanceof
    // PublishTimeoutError` before calling toBackendFault, so this asserts the
    // helper itself declines a non-driver shape rather than double-wrapping.
    const pte = err('PublishTimeoutError', 'publish timed out');
    expect(toBackendFault(pte, SOURCE)).toBeUndefined();
  });

  it('walks a bounded cause chain, stopping at a cycle', () => {
    const inner = err('Error', 'Command timed out');
    const outer = err('Error', 'wrapper', { cause: inner });
    expect(toBackendFault(outer, SOURCE)).toBeInstanceOf(BackendOutcomeUnknownError);
    // A self-referential cause must not loop.
    const cyclic = err('Error', 'wrapper');
    cyclic.cause = cyclic;
    expect(toBackendFault(cyclic, SOURCE)).toBeUndefined();
  });
});

it.each([
  ['ECONNREFUSED', U, 503],
  ['EPIPE', O, 504],
] as const)(
  'keeps the first negative retry hint for %s and leaves status on the cause',
  (code, ErrorClass, status) => {
    const driver = withRetryHint(Object.assign(new Error('driver'), { code, status: 418 }), {
      retryable: false,
    });
    const outer = Object.assign(new Error('outer', { cause: driver }), { code, status: 419 });
    const wrapped = toBackendFault(outer, SOURCE);
    expect(wrapped).toBeInstanceOf(ErrorClass);
    expect(retryHintOf(wrapped)).toEqual({ retryable: false });
    expect(httpStatusHintOf(wrapped)?.status).toBe(status);
    expect(wrapped).not.toHaveProperty('status');
    expect(wrapped?.cause).toBe(outer);
    expect(wrapped?.cause).toHaveProperty('status', 419);
    expect(toBackendFault(wrapped, SOURCE)).toBe(wrapped);
    withRetryHint(outer, { retryable: true });
    expect(retryHintOf(toBackendFault(outer, SOURCE))).toBeUndefined();
  },
);
