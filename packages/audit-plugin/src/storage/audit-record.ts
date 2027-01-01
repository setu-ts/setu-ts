/**
 * Pure transforms for audit records: deep-freeze, query-match, row
 * serialize/deserialize.
 *
 * @module
 */
import type { AuditQuery, StoredAuditEntry } from '../interfaces/index.ts';

/**
 * Recursively freezes any plain object or array, returning it for chaining.
 */
function deepFreeze<T extends Record<string | number, unknown>>(obj: T): T {
  for (const key of Object.keys(obj)) {
    const value = obj[key];
    if (value != null && typeof value === 'object') {
      if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) {
          const item = value[i];
          if (item != null && typeof item === 'object') {
            deepFreeze(item as Record<string | number, unknown>);
          }
        }
      } else {
        deepFreeze(value as Record<string | number, unknown>);
      }
      // Assign through `as` to satisfy the readonly constraint from Object.freeze chain.
      (obj as Record<keyof T, unknown>)[key as keyof T] = Object.freeze(value);
    }
  }
  return Object.freeze(obj);
}

/**
 * Deep-freezes an audit record (including nested `before`/`after`/`metadata`).
 * Throws on mutation in strict mode.
 *
 * @param record - The record to freeze (mutation-safe copy)
 * @returns The same reference, now deep-frozen
 */
export function freezeAuditRecord(record: StoredAuditEntry): StoredAuditEntry {
  const copy: StoredAuditEntry = {
    action: record.action,
    resource: record.resource,
    resourceId: record.resourceId,
    userId: record.userId,
    result: record.result,
    before: record.before ? structuredClone(record.before) : undefined,
    after: record.after ? structuredClone(record.after) : undefined,
    metadata: record.metadata ? structuredClone(record.metadata) : undefined,
    integrity: record.integrity ? structuredClone(record.integrity) : undefined,
    id: record.id,
    timestamp: record.timestamp,
  };
  // Deep-freeze the base and nested objects recursively.
  if (copy.before) deepFreeze(copy.before);
  if (copy.after) deepFreeze(copy.after);
  if (copy.metadata) deepFreeze(copy.metadata);
  if (copy.integrity) deepFreeze(copy.integrity);
  Object.freeze(copy);
  return copy;
}

/**
 * Evaluates whether a {@linkcode StoredAuditEntry} matches every criterion in
 * the {@linkcode AuditQuery}. Omitted fields are unconstrained. Absent
 * `resourceId`/`userId` never match a set value.
 */
export function matchAuditQuery(entry: StoredAuditEntry, criteria: AuditQuery): boolean {
  if (criteria.action !== undefined && entry.action !== criteria.action) {
    return false;
  }
  if (criteria.resource !== undefined && entry.resource !== criteria.resource) {
    return false;
  }
  if (criteria.resourceId !== undefined && entry.resourceId !== criteria.resourceId) {
    return false;
  }
  if (criteria.userId !== undefined && entry.userId !== criteria.userId) {
    return false;
  }
  if (criteria.result !== undefined && entry.result !== criteria.result) {
    return false;
  }
  if (criteria.from !== undefined && entry.timestamp < criteria.from) {
    return false;
  }
  if (criteria.to !== undefined && entry.timestamp > criteria.to) {
    return false;
  }
  return true;
}

/**
 * Serializes a {@linkcode StoredAuditEntry} to a flat row for database insertion.
 * Nested objects (`before`/`after`/`metadata`) are JSON-stringified.
 */
export function toAuditRow(record: StoredAuditEntry): Record<string, unknown> {
  return {
    id: record.id,
    timestamp: record.timestamp,
    action: record.action,
    resource: record.resource,
    resource_id: record.resourceId ?? null,
    user_id: record.userId ?? null,
    result: record.result,
    before: record.before ? JSON.stringify(record.before) : null,
    after: record.after ? JSON.stringify(record.after) : null,
    metadata: record.metadata ? JSON.stringify(record.metadata) : null,
    // Only a signed entry carries the column, so an audit table created
    // before integrity existed keeps working while integrity is off.
    ...(record.integrity === undefined ? {} : { integrity: JSON.stringify(record.integrity) }),
  };
}

/**
 * Whether an entry stands for a stored record that cannot be read: its
 * integrity stamp is empty. A signed stamp never is.
 *
 * @param entry - The entry read back from storage
 * @returns `true` when the entry stands for an unreadable record
 */
export function isUnreadableEntry(entry: StoredAuditEntry): boolean {
  return entry.integrity?.keyId === '' && entry.integrity.mac === '';
}

/**
 * Orders entries ascending by `timestamp` (stable — equal timestamps keep their
 * input order) and applies the query `limit` by returning the newest `limit`
 * records, still ascending. `limit <= 0` returns none; an omitted or
 * out-of-range `limit` returns all. Unreadable entries stay in the answer
 * however the limit cuts: a limited read must not hide a damaged record, also
 * from `verifyAuditEntries`. Shared by every in-process backend so the
 * ordering/limit contract has one implementation.
 *
 * @param entries - Already-filtered entries in insertion order
 * @param limit - Optional cap from {@linkcode AuditQuery.limit}
 * @returns A new array; the input is not mutated
 */
export function orderAndLimit(entries: StoredAuditEntry[], limit?: number): StoredAuditEntry[] {
  const ordered = [...entries].sort((a, b) => a.timestamp - b.timestamp);
  if (limit === undefined || limit >= ordered.length) return ordered;
  if (limit <= 0) return [];
  const kept = new Set(ordered.slice(ordered.length - limit));
  return ordered.filter((entry) => kept.has(entry) || isUnreadableEntry(entry));
}

/**
 * The stamp an unreadable `integrity` column comes back as: an
 * EMPTY stamp — no key id and no MAC — that `verifyAuditEntries` reports
 * `mac-mismatch` under every key set. A column that does not parse,
 * or parses to something that is not a stamp object, is one failed entry,
 * never a `SyntaxError` that kills the whole trail — and never the `missing`
 * report an absent column keeps. The column's own text is never part of it:
 * it reaches no error, no log line and no report. A signed stamp never
 * carries this shape — its MAC is 64 hex characters — so the verifier can
 * tell it from a real stamp by shape alone.
 */
const UNREADABLE_INTEGRITY: StoredAuditEntry['integrity'] = Object.freeze({
  keyId: '',
  mac: '',
});

/** What stands in for a stored body that is no JSON any more. */
const UNREADABLE_BODY: Readonly<Record<string, unknown>> = Object.freeze({ unreadable: true });

/**
 * The entry of a stored record that cannot be read at all, such as a damaged
 * line. It is part of the answer, with no `id` and the unreadable stamp, so
 * that a reader sees it and `verifyAuditEntries` reports it.
 *
 * @param timestamp - The time of the record before it, so that it keeps its place
 * @returns The entry
 */
export function unreadableEntry(timestamp: number): StoredAuditEntry {
  return freezeAuditRecord({
    id: '',
    timestamp,
    action: 'unreadable',
    resource: 'unreadable',
    result: 'failure',
    integrity: UNREADABLE_INTEGRITY,
  });
}

/** Reads a JSON body column; an absent one stays absent and any other unreadable value is marked. */
function parseBodyColumn(column: unknown): Readonly<Record<string, unknown>> | undefined {
  if (column === undefined || column === null) return undefined;
  if (typeof column !== 'string') return UNREADABLE_BODY;
  let parsed: unknown;
  try {
    parsed = JSON.parse(column);
  } catch {
    return UNREADABLE_BODY;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return UNREADABLE_BODY;
  }
  return parsed as Readonly<Record<string, unknown>>;
}

/**
 * Reads a row's `integrity` column.
 *
 * - A non-string column (null or absent) means the entry was written without
 *   a stamp: it comes back ABSENT, never as a different value — an absent
 *   stamp breaks `verifyAuditEntries`' `missing` report and its round trip.
 *   Unchanged behaviour.
 * - A string column that parses to a plain object is that object: a real
 *   stamp, returned as-is and verified normally.
 * - A string column that does not parse, or parses to a number, string,
 *   boolean, null or array, comes back as {@linkcode UNREADABLE_INTEGRITY}:
 *   a corrupt column is a reported failure, never a thrown error, and the
 *   column's text never leaves this function.
 */
function parseIntegrityColumn(column: unknown): StoredAuditEntry['integrity'] {
  if (typeof column !== 'string') return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(column);
  } catch {
    return UNREADABLE_INTEGRITY;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return UNREADABLE_INTEGRITY;
  }
  // A plain object is stamp-shaped enough for the verifier, which reads the
  // field back as `unknown` and defends every shape below it itself.
  return parsed as StoredAuditEntry['integrity'];
}

/**
 * Deserializes a flat row back into a {@linkcode StoredAuditEntry}, applying
 * {@linkcode freezeAuditRecord} so the returned record is immutable.
 */
export function fromAuditRow(row: Record<string, unknown>): StoredAuditEntry {
  const before = parseBodyColumn(row.before);
  const after = parseBodyColumn(row.after);
  const metadata = parseBodyColumn(row.metadata);
  const integrity = parseIntegrityColumn(row.integrity);
  // Neither can be told from a real value once it is read, so a signed row
  // that holds one must not verify.
  const damaged =
    (row.result !== 'success' && row.result !== 'failure') ||
    [before, after, metadata].includes(UNREADABLE_BODY);
  const entry: StoredAuditEntry = {
    action: String(row.action),
    resource: String(row.resource),
    // An unknown result is never read as a success.
    result: row.result === 'success' ? 'success' : 'failure',
    before,
    after,
    metadata,
    // The `null`-column → absent-stamp behaviour lives in
    // `parseIntegrityColumn`, unchanged; a corrupt column comes back as the
    // unreadable stamp instead of throwing.
    integrity: damaged && integrity !== undefined ? UNREADABLE_INTEGRITY : integrity,
    resourceId:
      row.resource_id !== null && row.resource_id !== undefined
        ? String(row.resource_id)
        : undefined,
    userId: row.user_id !== null && row.user_id !== undefined ? String(row.user_id) : undefined,
    id: String(row.id),
    timestamp: Number(row.timestamp),
  };
  return freezeAuditRecord(entry);
}
