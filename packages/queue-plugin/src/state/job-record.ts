/**
 * Job record encoding, bounds and retention shared by the adapters that keep
 * job records (Memory and Redis).
 *
 * A `JobStateRecord` is the stored view of one job that {@linkcode IQueue.getJob}
 * reads. The Memory adapter keeps the record objects directly; the Redis
 * adapter keeps one hash per job at `queue:<name>:record:<id>` whose fields are
 * the encodings produced here. Both adapters must agree on the bounds — the
 * progress bound, the result bound, and what counts as a storable result — so
 * the validators and codecs live in this one module.
 *
 * Internal — never barrel-exported.
 *
 * @module
 */

import type { JobProgress, JobState, JobStateRecord, JsonValue } from '@setu-ts/common';
import { checks, MAX_JOB_ATTEMPTS } from '../options.ts';

/**
 * The `failure.name` stored beside a `completed` job whose resolved value was
 * not kept because it does not round-trip as JSON within the result bound
 * (plan M149 R3).
 *
 * @since 0.14.1
 */
export const JOB_RESULT_NOT_SERIALIZABLE = 'JobResultNotSerializableError';

/**
 * The default bound on one stored result, in bytes of JSON
 * (`QueuePluginOptions.results.maxBytes`).
 *
 * @since 0.14.1
 */
export const DEFAULT_RESULT_MAX_BYTES: number = 65_536;

/**
 * The bound on one stored progress value, in bytes of JSON
 * (`JobProgress`'s object arm).
 *
 * @since 0.14.1
 */
export const PROGRESS_MAX_BYTES: number = 4_096;

/**
 * The largest `timeoutMs` a runtime timer accepts (2^31 − 1 ms), and the
 * upper bound the queue refuses a job or processor timeout above.
 *
 * @since 0.14.1
 */
export const MAX_TIMEOUT_MS: number = 2_147_483_647;

/** Depth bound for the JSON-value walk, so a cyclic value terminates. */
const JSON_MAX_DEPTH = 64;

/**
 * Whether a value round-trips as `JsonValue` unchanged: `null`, strings,
 * finite numbers other than `-0`, booleans, and arrays and plain objects of
 * those. A `bigint` has no JSON form; a `Date` or a class instance encodes to
 * a different value class than it decodes back to; a function is dropped by
 * `JSON.stringify` — none of those round-trips, so none is stored (plan M149
 * R3).
 *
 * The walk is depth-bounded so a cyclic value terminates instead of
 * overflowing; a value deeper than the bound is refused, since such a value
 * is beyond what a job result should be.
 *
 * @param value - The processor's resolved value
 * @returns `true` when JSON encoding loses nothing
 */
export function isJsonValue(value: unknown, depth = 0): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0);
  if (typeof value !== 'object' || depth >= JSON_MAX_DEPTH) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  if (Array.isArray(value)) {
    if (proto !== Array.prototype) return false;
    return value.every((item) => isJsonValue(item, depth + 1));
  }
  if (proto !== Object.prototype && proto !== null) return false;
  for (const key of Object.keys(value)) {
    if (!isJsonValue((value as Record<string, unknown>)[key], depth + 1)) return false;
  }
  return true;
}

/**
 * Validates and encodes one progress value for storage.
 *
 * @param progress - The value the processor passed to `IJob.updateProgress`
 * @returns The JSON encoding to store
 * @throws {RangeError} When the value is a number outside 0–100 (or not
 *   finite), not a plain JSON object, or larger than 4 KiB encoded
 */
export function encodeJobProgress(progress: JobProgress): string {
  if (typeof progress === 'number') {
    if (!Number.isFinite(progress) || progress < 0 || progress > 100) {
      throw new RangeError('queue job progress must be a number from 0 to 100');
    }
    return JSON.stringify(progress);
  }
  // `null` and `undefined` have no prototype to read.
  if (progress === null || progress === undefined || !isJsonObject(progress)) {
    throw new RangeError('queue job progress must be a number from 0 to 100 or a JSON object');
  }
  let json: string | undefined;
  try {
    json = JSON.stringify(progress);
  } catch {
    throw new RangeError('queue job progress must be a JSON object of at most 4096 bytes');
  }
  // The bound is BYTES when encoded: `String.length` counts UTF-16
  // code units, which undercounts non-ASCII by up to 3×.
  if (json !== undefined && encodedBytes(json) > PROGRESS_MAX_BYTES) {
    throw new RangeError('queue job progress must be a JSON object of at most 4096 bytes');
  }
  // A `toJSON` can turn the object into a value that no reader accepts.
  if (json === undefined || !isJobProgress(JSON.parse(json) as JsonValue)) {
    throw new RangeError('queue job progress must be a number from 0 to 100 or a JSON object');
  }
  return json;
}

/** Whether the object arm of `JobProgress` is a plain JSON object. */
function isJsonObject(value: object): boolean {
  if (Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Validates one processor result against the result bound and the JSON
 * round-trip rule.
 *
 * A value that round-trips as `JsonValue` and encodes within `maxBytes` is
 * kept. Anything else — a `bigint`, a `Date`, a class instance, a function, a
 * value over the bound — is refused: the job still completes, no result is
 * stored, and the record carries
 * `failure: { name: 'JobResultNotSerializableError' }` beside
 * `state: 'completed'`.
 *
 * @param result - The processor's resolved value
 * @param maxBytes - The bound in bytes of JSON
 * @returns The kept value, or `ok: false` when it is not stored
 */
export function encodeJobResult(
  result: unknown,
  maxBytes: number,
): { ok: true; value: string } | { ok: false } {
  try {
    if (!isJsonValue(result)) return { ok: false };
    const json = JSON.stringify(result);
    if (json === undefined) return { ok: false };
    // The bound is BYTES when encoded, not UTF-16 code units.
    if (encodedBytes(json) > maxBytes) return { ok: false };
    return { ok: true, value: json };
  } catch {
    return { ok: false };
  }
}

/** The JSON's size in UTF-8 bytes — the unit the bounds are written in. */
function encodedBytes(json: string): number {
  return new TextEncoder().encode(json).length;
}

/** The record hash fields, as the Redis adapter stores and reads them. */
export type JobRecordFields = Record<string, string>;

/**
 * Builds the record fields written when a job is enqueued.
 *
 * @param id - The job id
 * @param name - The job name
 * @param state - `waiting` when the job is due now, `delayed` otherwise
 * @param enqueuedAtMs - The enqueue time in epoch milliseconds
 * @returns The hash fields
 */
export function enqueueRecordFields(
  id: string,
  name: string,
  state: JobState,
  enqueuedAtMs: number,
): JobRecordFields {
  return { id, name, state, attempts: '0', enqueuedAt: String(enqueuedAtMs) };
}

/** The states a stored record may carry; any other value is damage. */
const RECORD_STATES: ReadonlySet<string> = new Set([
  'waiting',
  'delayed',
  'active',
  'completed',
  'failed',
]);

/** The span of a JavaScript date, in milliseconds. */
const MAX_DATE_MS = 8_640_000_000_000_000;

/**
 * Reads one stored JSON field.
 *
 * @param text - The field as stored
 * @returns The value in an object, which tells a stored JSON `null` from a
 * text that is no JSON; `null` for the latter
 */
function parseStoredJson(text: string): { readonly value: JsonValue } | null {
  try {
    return { value: JSON.parse(text) as JsonValue };
  } catch {
    return null;
  }
}

/**
 * Reads one stored number.
 *
 * @param text - The field as stored
 * @param max - The largest accepted value
 * @returns The number, or `null` when the text is empty, no number, negative
 * or above `max`
 */
function parseStoredNumber(text: string, max: number): number | null {
  const value = text.trim() === '' ? Number.NaN : Number(text);
  return value >= 0 && value <= max ? value : null;
}

/** Whether a stored value is one that `encodeJobProgress` writes. */
function isJobProgress(value: JsonValue): value is JobProgress {
  if (typeof value === 'number') return value >= 0 && value <= 100;
  return typeof value === 'object' && value !== null && isJsonObject(value);
}

/**
 * Rebuilds the committed record from stored hash fields. A field that does
 * not survive its read — a state outside the known states, an attempt count
 * or a timestamp that is no possible one, a progress no processor can report,
 * a result that is no JSON — refuses the whole record: a half-readable record
 * would present damaged storage as a job state.
 *
 * @param fields - The stored fields, with `id` and `name` present
 * @returns The record, or `null` when the fields do not describe a job
 */
export function decodeJobRecord(fields: JobRecordFields): JobStateRecord | null {
  const { id, name, state, attempts, enqueuedAt } = fields;
  if (id === undefined || name === undefined || state === undefined) return null;
  if (!RECORD_STATES.has(state)) return null;
  const storedAttempts = parseStoredNumber(attempts ?? '0', Number.MAX_VALUE);
  if (storedAttempts === null) return null;
  const enqueuedMs = parseStoredNumber(enqueuedAt ?? '0', MAX_DATE_MS);
  if (enqueuedMs === null) return null;
  const finishedMs =
    fields['finishedAt'] === undefined
      ? undefined
      : parseStoredNumber(fields['finishedAt'], MAX_DATE_MS);
  if (finishedMs === null) return null;
  const progressRead =
    fields['progress'] === undefined ? undefined : parseStoredJson(fields['progress']);
  if (progressRead === null) return null;
  if (progressRead !== undefined && !isJobProgress(progressRead.value)) return null;
  const resultRead = fields['result'] === undefined ? undefined : parseStoredJson(fields['result']);
  if (resultRead === null) return null;
  const failureName = fields['failure'];
  return {
    id,
    name,
    state: state as JobState,
    // The count a body carries is brought to the same ceiling when it is read.
    attempts: Math.min(Math.trunc(storedAttempts), MAX_JOB_ATTEMPTS),
    ...(progressRead === undefined ? {} : { progress: progressRead.value as JobProgress }),
    ...(resultRead === undefined ? {} : { result: resultRead.value }),
    ...(failureName === undefined || failureName === '' ? {} : { failure: { name: failureName } }),
    enqueuedAt: new Date(enqueuedMs),
    ...(finishedMs === undefined ? {} : { finishedAt: new Date(finishedMs) }),
  };
}

/**
 * The resolved `QueuePluginOptions.results`: the bounds the record-keeping
 * adapters apply, or `false` when no records are kept at all.
 *
 * @since 0.14.1
 */
export interface QueueResultsOptions {
  /**
   * Bound on one stored result, in bytes of JSON. A whole number from 1 to
   * 2147483647; default 65536 (64 KiB).
   *
   * @since 0.14.0
   */
  readonly maxBytes?: number;
  /**
   * How long a completed job's record is kept, in milliseconds. A whole
   * number from 1 to 2147483647; default 24 hours.
   *
   * @since 0.14.0
   */
  readonly retainCompletedMs?: number;
  /**
   * How long a failed job's record is kept, in milliseconds. A whole number
   * from 1 to 2147483647; default 7 days.
   *
   * @since 0.14.0
   */
  readonly retainFailedMs?: number;
  /**
   * Most finished records kept per job name on the Memory adapter, oldest
   * dropped first. A whole number from 1 to 2147483647; default 1000. Redis
   * relies on expiry instead.
   *
   * @since 0.14.0
   */
  readonly maxRecords?: number;
}

export const DEFAULT_RETAIN_COMPLETED_MS: number = 24 * 60 * 60 * 1000;
export const DEFAULT_RETAIN_FAILED_MS: number = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_MAX_RECORDS: number = 1000;

/**
 * Validates the `results` option of the plugin and of the exported adapters that
 * keep job records.
 *
 * @param results - The configured bounds, `false`, or `undefined`
 * @returns The resolved bounds, `false` when records are disabled, or
 *   `undefined` when the option was not supplied
 * @throws {TypeError} When the value is neither `false` nor an options object
 * @throws {RangeError} For any supplied value outside its declared range
 * @since 0.14.1
 */
export function resolveResultsOptions(
  results: QueueResultsOptions | false | undefined,
): Required<QueueResultsOptions> | false | undefined {
  if (results === undefined || results === false) return results;
  const {
    maxBytes = DEFAULT_RESULT_MAX_BYTES,
    retainCompletedMs = DEFAULT_RETAIN_COMPLETED_MS,
    retainFailedMs = DEFAULT_RETAIN_FAILED_MS,
    maxRecords = DEFAULT_MAX_RECORDS,
  } = checks.required.object('results', results);
  for (const [name, value] of [
    ['maxBytes', maxBytes],
    ['retainCompletedMs', retainCompletedMs],
    ['retainFailedMs', retainFailedMs],
    ['maxRecords', maxRecords],
  ] as const) {
    if (!Number.isInteger(value) || value < 1 || value > MAX_TIMEOUT_MS) {
      throw new RangeError(
        `queue-plugin: options.results.${name} must be a whole number from 1 to ${MAX_TIMEOUT_MS}`,
      );
    }
  }
  return { maxBytes, retainCompletedMs, retainFailedMs, maxRecords };
}

/**
 * The bounds an adapter that keeps job records applies: the defaults when the
 * option was left out.
 *
 * @param results - The configured bounds, `false`, or `undefined`
 * @returns The resolved bounds, or `false` when records are disabled
 * @throws {TypeError} When the value is neither `false` nor an options object
 * @throws {RangeError} For any supplied value outside its declared range
 */
export function resolveAdapterResults(
  results: QueueResultsOptions | false = {},
): Required<QueueResultsOptions> | false {
  return resolveResultsOptions(results) as Required<QueueResultsOptions> | false;
}
