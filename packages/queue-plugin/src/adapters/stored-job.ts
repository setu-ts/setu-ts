/**
 * Reads one stored job body back, for the adapters that keep a job as JSON
 * text.
 *
 * A store can hold a body an earlier version wrote as well as one this
 * version writes, so the read repairs what `add()` would refuse today rather
 * than dropping the job: a `maxAttempts` of `null` is the `Infinity` an
 * earlier version wrote, a body without `data` is the `undefined` payload an
 * earlier version wrote, and header values `add()` never checked are dropped
 * instead of delivered. A body this read refuses is not a job this queue can
 * claim, run or settle.
 *
 * The read never throws and never logs: a body it cannot read is answered
 * with `null`, and the caller decides what happens to it.
 *
 * Internal — never barrel-exported.
 *
 * @module
 */

import type { StoredJob } from '../interfaces/index.ts';
import { MAX_JOB_ATTEMPTS } from '../options.ts';
import { MAX_TIMEOUT_MS } from '../state/job-record.ts';

/**
 * The largest `priority` a job accepts; `QueueService` refuses the same range
 * at `add()`.
 */
const MAX_PRIORITY = 9;

/**
 * A stored job read back from its body: the stored shape, except `data` is
 * absent when the body carries none.
 *
 * @since 0.15.0
 */
export type ReadStoredJob = Omit<StoredJob, 'data'> & { readonly data?: unknown };

/**
 * Reads a finite number, or `null` when the value is anything else.
 *
 * @param value - The value as stored
 * @returns The number, or `null`
 */
function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Reads the body's `id`. A call that gives no id takes the one in the body;
 * a call that gives one must meet it.
 *
 * @param body - The stored body
 * @param expected - The id the call is for, or `null` to take the body's
 * @returns The job id, or `null` when the body carries no text id that meets it
 */
function storedJobId(body: Record<string, unknown>, expected: string | null): string | null {
  const given = body['id'];
  if (typeof given !== 'string') return null;
  return expected === null || expected === given ? given : null;
}

/**
 * Reads one stored job body back as a job, or `null` when the body is not a
 * job this queue can claim, run or settle.
 *
 * The read refuses a body that is no JSON text, no object, or that carries a
 * different `id` or `name`, no finite `attempts` or `availableAtMs`, no
 * `maxAttempts` (a `maxAttempts` of `null` is read as the attempt ceiling), or
 * a `priority` or `timeoutMs` outside the range `add()` accepts. It repairs
 * the rest: `attempts` is brought into 0 to the ceiling and made whole,
 * `maxAttempts` into 1 to the ceiling and made whole, and header values that
 * are not text are dropped while the job is kept.
 *
 * @param raw - The stored body
 * @param name - The job name the read is for
 * @param id - The job id the read is for, or `null` to take the id in the body
 * @returns The job, or `null` when the body is not one
 * @since 0.15.0
 */
export function parseStoredJob(
  raw: unknown,
  name: string,
  id: string | null,
): ReadStoredJob | null {
  if (typeof raw !== 'string') return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const body = value as Record<string, unknown>;

  const jobId = storedJobId(body, id);
  if (jobId === null) return null;
  if (body['name'] !== name) return null;

  const attempts = readCount(body['attempts'], 0, MAX_JOB_ATTEMPTS);
  if (attempts === null) return null;
  const availableAtMs = finiteNumber(body['availableAtMs']);
  if (availableAtMs === null) return null;
  // A `null` budget is the `Infinity` a stored body can still carry.
  const storedMaxAttempts = body['maxAttempts'];
  if (storedMaxAttempts === undefined) return null;
  const maxAttempts =
    storedMaxAttempts === null
      ? MAX_JOB_ATTEMPTS
      : readCount(storedMaxAttempts, 1, MAX_JOB_ATTEMPTS);
  if (maxAttempts === null) return null;

  const priority = readPriority(body['priority']);
  if (priority === null) return null;
  const timeoutMs = readTimeoutMs(body['timeoutMs']);
  if (timeoutMs === null) return null;
  const headers = readHeaders(body['headers']);

  return {
    id: jobId,
    name,
    attempts,
    maxAttempts,
    availableAtMs,
    // Absent, never `undefined`: a body without `data` is a job without a
    // payload, and a present-but-`undefined` property would hide that from
    // anything testing for the member.
    ...(Object.hasOwn(body, 'data') ? { data: body['data'] } : {}),
    ...(headers === undefined ? {} : { headers }),
    ...(priority === undefined ? {} : { priority }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  };
}

/**
 * Reads a stored count, brought into `min` to `max` and made whole.
 *
 * @param value - The value as stored
 * @param min - The inclusive lower bound
 * @param max - The inclusive upper bound
 * @returns The whole count within the bounds, or `null` when the value cannot be one
 */
function readCount(value: unknown, min: number, max: number): number | null {
  const number = finiteNumber(value);
  return number === null ? null : Math.min(Math.max(Math.trunc(number), min), max);
}

/**
 * Reads the stored `priority`. Present and outside the range `add()`
 * accepts refuses the body; absent leaves the member off.
 *
 * @param value - The value as stored
 * @returns The priority, `undefined` when absent, or `null` when not valid
 */
function readPriority(value: unknown): number | undefined | null {
  if (value === undefined) return undefined;
  const number = finiteNumber(value);
  if (number === null || !Number.isInteger(number) || number < 0 || number > MAX_PRIORITY) {
    return null;
  }
  return number;
}

/**
 * Reads the stored `timeoutMs`. Present and outside the whole-number
 * millisecond range `add()` accepts refuses the body; absent leaves the
 * member off.
 *
 * @param value - The value as stored
 * @returns The limit, `undefined` when absent, or `null` when not valid
 */
function readTimeoutMs(value: unknown): number | undefined | null {
  if (value === undefined) return undefined;
  const number = finiteNumber(value);
  if (number === null || !Number.isInteger(number) || number < 1 || number > MAX_TIMEOUT_MS) {
    return null;
  }
  return number;
}

/**
 * Reads the stored headers, dropping every value that is not text and
 * keeping the job. A `headers` member that is no object is left off.
 *
 * @param value - The value as stored
 * @returns The text headers, or `undefined` when the body carried no object
 */
function readHeaders(value: unknown): Readonly<Record<string, string>> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const kept: Record<string, string> = {};
  // `defineProperty`, not assignment: a stored header named `__proto__` must
  // stay an own property of the result, not move its prototype.
  for (const key of Object.keys(value)) {
    const header: unknown = (value as Record<string, unknown>)[key];
    if (typeof header === 'string') {
      Object.defineProperty(kept, key, {
        value: header,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return kept;
}

/**
 * Renders a sender-chosen job id for a log line: JSON-quoted, so a CR/LF or a
 * quote cannot forge a second record in a plain-text logger, and cut to 128
 * characters, so a large id cannot flood the log.
 *
 * @param id - The envelope id, as the sender wrote it
 * @returns The quoted, bounded id
 */
export function logId(id: string): string {
  return JSON.stringify(id.length > 128 ? `${id.slice(0, 128)}…` : id);
}
