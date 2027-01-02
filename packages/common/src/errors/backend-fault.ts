/**
 * Backend-fault classification: whether a thrown driver error means the request
 * was NOT applied (503) or MAY HAVE BEEN applied (504).
 *
 * `QueueService.add`, the realtime-backplane `publish` and the messaging
 * `publish` all throw the raw driver error when the Redis (or other) backend
 * fails. Before this module each reached `errorHandler` as a plain `Error` and
 * was answered as a masked `500`, which tells the caller nothing: the X88-5 runs
 * showed every 500'd job had in fact been applied, so a `500` that reads "the
 * server failed" is wrong. `toBackendFault` classifies the thrown shape and
 * wraps it in one of two branded errors, keeping the original as `cause` for
 * the log (never served, because a driver message can quote a key or value).
 *
 * The classification is MEASURED, not inferred (M131a §3.6): with ioredis 5.11.1
 * and node-redis 6.3.0 against a stopped (closed port) and a paused Redis 7,
 * the thrown shapes are:
 *
 * - stopped, ioredis: `MaxRetriesPerRequestError` / "Reached the max retries per
 *   request limit (which is 1). Refer to \"maxRetriesPerRequest\" option for
 *   details.", or "Command timed out" when the command bound is shorter than
 *   the retry budget → 504 (the same shapes reject commands already sent).
 * - stopped, node-redis: first command `Error` / "Redis connection failed:
 *   connect ECONNREFUSED 127.0.0.1:<port>" (cause.code `ECONNREFUSED`) → 503;
 *   later commands `Error` / "Command timed out" (node-redis has no retry
 *   budget, so a queued command waits for the bound) → 504.
 * - paused, both: `Error` / "Command timed out" → 504.
 *
 * Only a refusal that comes BEFORE any send answers 503: a refused or
 * unresolvable connection, a client that is closed or offline, ioredis with its
 * offline queue switched off, and node-redis's first-connect failure. Every
 * other recognised shape answers 504, a stopped server's retry and timeout
 * shapes included. ioredis rejects commands already written to the socket with
 * `MaxRetriesPerRequestError` and "Connection is closed." (its `flushQueue`
 * empties the sent-command queue too), and both drivers write a command queued
 * while disconnected as soon as a socket opens — during the handshake, after a
 * pause, after a reconnect. Three security-audit rounds each found another
 * window where a "not sent" decision built on driver events was false (M131a),
 * so a lost connection or an expired bound is never claimed to be "not applied".
 *
 * node-redis's `destroy()` fails every command that is queued or waits for its
 * reply with "Disconnects client", and does not say which of them were sent, so
 * that text answers 504 as well.
 *
 * node-postgres's lost-connection and timeout messages, and undici's socket and
 * timeout codes under `fetch failed`, joined the table in M135 (security audit
 * F2): a pgvector or Qdrant outage otherwise answered its first request with a
 * masked `500`.
 *
 * Deno's `fetch` gives its cause no `code`, only the text of the step that
 * failed; the three texts measured on Deno joined the table in M152b.
 *
 * Only those measured shapes enter the table; anything unrecognised passes
 * through unchanged (the masked `500`), because an unrecognised fault is not
 * proven to be either safe.
 *
 * @module
 */
import { isConnectionFaultCode } from './connection-fault.ts';
import { retryHintOf, withRetryHint } from './retry-hint.ts';
import { withHttpStatusHint } from './status-hint.ts';

/**
 * The two backend-fault classes, discriminated by whether the request was
 * applied.
 */
export type BackendFault = BackendUnavailableError | BackendOutcomeUnknownError;

/**
 * Thrown when a backend was unavailable and the call changed nothing: the
 * connection was never established, the offline queue rejected the command, the
 * client is closed, or a read got no answer in time. Repeating the call is
 * safe. Work the same HTTP request did before it may have been saved, which is
 * why the served `detail` promises nothing about the request.
 *
 * The response is `503 Service Unavailable` with a fixed `detail`; the driver
 * error is kept as `cause` for the log and never served.
 *
 * @example
 * ```typescript
 * import { toBackendFault } from '@setu-ts/common';
 *
 * try {
 *   await queue.add('jobs', payload);
 * } catch (error) {
 *   const fault = toBackendFault(error, 'queue-plugin: enqueue');
 *   if (fault instanceof BackendUnavailableError) {
 *     // The job was not applied; retry is safe.
 *   }
 * }
 * ```
 *
 * @since 0.12.0
 */
export class BackendUnavailableError extends Error {
  /** Discriminant for consumers that cannot use `instanceof` across realms. */
  override readonly name = 'BackendUnavailableError';

  /**
   * The source label the producer named (e.g. `queue-plugin: enqueue`),
   * for the log.
   */
  readonly source: string;

  /**
   * @param source - The source label, for the log
   * @param options - The driver error as `cause`
   */
  constructor(source: string, options: { cause: unknown }) {
    super(`${source}: the backend was unavailable; the request was not applied`, {
      cause: options.cause,
    });
    this.source = source;
    withHttpStatusHint(this, {
      status: 503,
      title: 'Service Unavailable',
      detail: 'The backend is unavailable.',
    });
  }
}

/**
 * Thrown when a backend call was dispatched but its answer never came back, or
 * does not say whether the command was applied: it may have been.
 * Repeating it unchanged risks a duplicate, so the caller must use an
 * idempotency key.
 *
 * The response is `504 Gateway Timeout` with a fixed `detail`; the driver error
 * is kept as `cause` for the log and never served.
 *
 * @since 0.12.0
 */
export class BackendOutcomeUnknownError extends Error {
  /** Discriminant for consumers that cannot use `instanceof` across realms. */
  override readonly name = 'BackendOutcomeUnknownError';

  /**
   * The source label the producer named, for the log.
   */
  readonly source: string;

  /**
   * @param source - The source label, for the log
   * @param options - The driver error as `cause`
   */
  constructor(source: string, options: { cause: unknown }) {
    super(`${source}: the backend did not answer; the request may have been applied`, {
      cause: options.cause,
    });
    this.source = source;
    withHttpStatusHint(this, {
      status: 504,
      title: 'Gateway Timeout',
      detail: 'The backend did not answer; the request may have been applied.',
    });
  }
}

/** Maximum number of objects inspected, including the original error. */
const MAX_CAUSE_DEPTH = 5;

/** What one object in the cause chain says: refused before any send, or not. */
type BackendFaultKind = 'unavailable' | 'outcome-unknown';

/**
 * Network codes a command already on the socket can also fail with. The
 * `UND_ERR_*` codes are undici's, under a `fetch failed` TypeError (an HTTP
 * client such as Qdrant's): the socket closed, or the response did not arrive.
 */
const IN_FLIGHT_CODES: ReadonlySet<string> = new Set([
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

/**
 * node-postgres messages for a lost or timed-out connection (the anchors
 * database-plugin's classifier measured in M128). The first two may follow a
 * statement already sent; the last two come before any statement is sent.
 */
const PG_OUTCOME_UNKNOWN_MESSAGES: ReadonlySet<string> = new Set([
  'Connection terminated unexpectedly',
  'Query read timeout',
]);
const PG_UNAVAILABLE_MESSAGES: ReadonlySet<string> = new Set([
  'timeout exceeded when trying to connect',
  'Connection terminated due to connection timeout',
]);

/**
 * What Deno's `fetch` says of a request that failed, in the message of its
 * cause: `Connect` is before anything was sent, the other two are not.
 */
const DENO_CONNECT_FAILED = /^error sending request .*: client error \(Connect\)/s;
const DENO_REQUEST_LOST =
  /^error sending request .*: client error \(SendRequest\)|^Connection reset by peer \(os error \d+\)$/s;

/**
 * Classifies one object in a thrown error's cause chain.
 *
 * A command timeout (`Command timed out`) and a lost connection (`ECONNRESET`,
 * `EPIPE`, `ETIMEDOUT`, `MaxRetriesPerRequestError`, "Connection is closed.",
 * "Socket closed unexpectedly", "Disconnects client") are outcome-unknown: each can follow a command
 * already written, or one a driver will still write. A refusal before sending
 * (the other connection-fault codes, ioredis's disabled offline queue, or a
 * client that is closed / offline / never connected) is unavailable.
 *
 * @param entry - One object in the cause chain
 * @returns The classification, or `undefined` when the object is unrecognised
 */
function classify(entry: Record<string, unknown>): BackendFaultKind | undefined {
  const name = entry.name;
  const message = typeof entry.message === 'string' ? entry.message : '';
  // 504: the bound expired, or the connection was lost. The command may
  // already have been written, or a driver may still write it.
  if (message === 'Command timed out') return 'outcome-unknown';
  // node-redis with `socketTimeout` against a paused server (the measured shape
  // `isConnectionFault` also recognises): an expired bound, like the above.
  if (
    name === 'Error' &&
    /^Socket timeout timeout\. Expecting data, but didn't receive any in \d+ms\.$/.test(message)
  ) {
    return 'outcome-unknown';
  }
  const code = typeof entry.code === 'string' ? entry.code : entry.errno;
  if (typeof code === 'string' && IN_FLIGHT_CODES.has(code)) return 'outcome-unknown';
  if (
    (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') &&
    (entry.syscall === 'read' || entry.syscall === 'write')
  )
    return 'outcome-unknown';
  if (name === 'MaxRetriesPerRequestError') return 'outcome-unknown';
  // @qdrant/js-client-rest 1.20.0 with its `timeout` option set, against a
  // server that never answers (measured, M135).
  if (name === 'QdrantClientTimeoutError') return 'outcome-unknown';
  if (name === 'Error' && PG_OUTCOME_UNKNOWN_MESSAGES.has(message)) return 'outcome-unknown';
  if (name === 'Error' && DENO_REQUEST_LOST.test(message)) return 'outcome-unknown';
  // Deno's `fetch`, when the connection closes before the whole body arrived.
  if (name === 'TypeError' && message.startsWith('error reading a body from connection')) {
    return 'outcome-unknown';
  }
  if (
    name === 'Error' &&
    (message === 'Connection is closed.' ||
      message === 'Socket closed unexpectedly' ||
      message === 'Disconnects client')
  ) {
    return 'outcome-unknown';
  }
  // 503: refused before sending — the connection never reached the backend.
  if (isConnectionFaultCode(entry.code) || isConnectionFaultCode(entry.errno)) return 'unavailable';
  if (code === 'UND_ERR_CONNECT_TIMEOUT') return 'unavailable';
  if (name === 'Error' && PG_UNAVAILABLE_MESSAGES.has(message)) return 'unavailable';
  if (name === 'Error' && DENO_CONNECT_FAILED.test(message)) return 'unavailable';
  if (
    name === 'Error' &&
    (message === "Stream isn't writeable and enableOfflineQueue options is false" ||
      message === 'The client is closed' ||
      message === 'The client is offline' ||
      message === 'Connection timeout')
  ) {
    return 'unavailable';
  }
  return undefined;
}

/**
 * Walks a thrown value's cause chain (bounded, cycle-safe) and returns the
 * first recognised classification and retry hint.
 *
 * @param error - The thrown value, possibly wrapping a driver error as cause
 * @returns The classification and whether the first hint forbids retry
 */
function classifyChain(error: unknown): { kind: BackendFaultKind | undefined; noRetry: boolean } {
  const seen = new Set<object>();
  let current = error;
  let kind: BackendFaultKind | undefined;
  let hint: ReturnType<typeof retryHintOf>;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth++) {
    if (current === null || typeof current !== 'object' || seen.has(current)) break;
    seen.add(current);
    hint ??= retryHintOf(current);
    try {
      const entry = current as Record<string, unknown>;
      kind ??= classify(entry);
      if (kind !== undefined && hint !== undefined) break;
      current = entry.cause;
    } catch {
      break;
    }
  }
  return { kind, noRetry: hint?.retryable === false };
}

/**
 * Classifies a thrown driver error into a backend fault, keeping the original
 * as `cause`. The first retry hint in the chain decides whether to carry a
 * refusal to retry onto the new fault.
 *
 * An already-wrapped fault is returned unchanged, so a call site that wraps
 * twice does not nest. An unrecognised shape returns `undefined`; the caller
 * rethrows the original and it takes the ordinary masked-`500` path, because an
 * unrecognised fault is not proven to be either safe. `PublishTimeoutError` is
 * NOT rewrapped here — it keeps its own name and carries the `504` hint itself
 * (M131a §3.6); the messaging `publish` site checks for it before calling this.
 *
 * @param error - The thrown driver error
 * @param source - The source label for the log (e.g. `queue-plugin: enqueue`)
 * @returns The wrapped fault, or `undefined` when the shape is unrecognised
 * @since 0.12.0
 */
export function toBackendFault(error: unknown, source: string): BackendFault | undefined {
  if (error instanceof BackendUnavailableError || error instanceof BackendOutcomeUnknownError) {
    return error;
  }
  const { kind, noRetry } = classifyChain(error);
  if (kind === undefined) return undefined;
  const fault =
    kind === 'unavailable'
      ? new BackendUnavailableError(source, { cause: error })
      : new BackendOutcomeUnknownError(source, { cause: error });
  return noRetry ? withRetryHint(fault, { retryable: false }) : fault;
}
