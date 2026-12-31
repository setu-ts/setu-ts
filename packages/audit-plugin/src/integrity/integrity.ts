/**
 * Keyed integrity for audit entries: a canonical JSON of every
 * field but `integrity`, an HMAC-SHA-256 signature of it keyed by a configured
 * secret, and the verifier an operator runs over a read-back trail.
 *
 * The MAC detects an edited or forged entry by anyone without the key. It
 * detects neither the deletion of an entry nor the truncation of the trail.
 *
 * @module
 * @since 0.14.0
 */
import { optionChecks } from '@setu-ts/common';
import type { AuditIntegrityOptions, StoredAuditEntry } from '../interfaces/index.ts';

const encoder = new TextEncoder();

/** The minimum integrity key length in UTF-8 bytes, the same floor as the field keyring. */
const MIN_INTEGRITY_KEY_BYTES = 32;

/** A hex string of even length, or nothing. */
const HEX = /^[0-9a-fA-F]+$/;

/**
 * Validates the configured integrity options — ONE validation, called by BOTH
 * the `AuditPlugin` factory and the exported `AuditService` constructor, so
 * neither entry point can run a weaker one:
 *
 * 1. the key set holds at least one key;
 * 2. every key is one of the two shapes `AuditIntegrityOptions` declares — a
 *    `string`, counted as its UTF-8 bytes, or a `Uint8Array`, counted as its
 *    bytes — and carries at least `MIN_INTEGRITY_KEY_BYTES` bytes. Anything
 *    else is refused: a number, an `ArrayBuffer`, or an object that merely
 *    carries a `length` property is not a key this module can measure, let
 *    alone sign with. The declared union is the whole truth;
 * 3. `current` names a key of the set.
 *
 * No message, log line or error ever contains key bytes — only the key id,
 * which is an identifier the operator chose, never a secret.
 *
 * @param integrity - The configured options, exactly as `AuditIntegrityOptions`
 *   declares them
 * @throws {RangeError} When the key set is empty, a key is not a `string` or
 *   `Uint8Array` of at least 32 bytes, or `current` names no key
 * @since 0.14.0
 */
export function validateIntegrityOptions(integrity: AuditIntegrityOptions): AuditIntegrityOptions {
  const checks = optionChecks('audit-plugin', {
    error: (message) => new RangeError(message),
  }).required;
  const checked = checks.object('integrity', integrity);
  const keys = checks.record('integrity.keys', checked.keys);
  const current = checks.text('integrity.current', checked.current);
  const entries = Object.entries(keys);
  if (entries.length === 0) {
    throw new RangeError('AuditPlugin integrity requires at least one key');
  }
  for (const [keyId, key] of entries) {
    // The declared union is what the TYPE says; a runtime caller can still
    // hand over anything, so the shape is re-checked from a widened value.
    const candidate: unknown = key;
    let byteLength: number | undefined;
    if (typeof candidate === 'string') {
      byteLength = encoder.encode(candidate).byteLength;
    } else if (candidate instanceof Uint8Array) {
      byteLength = candidate.byteLength;
    }
    if (byteLength === undefined || byteLength < MIN_INTEGRITY_KEY_BYTES) {
      throw new RangeError(
        `AuditPlugin integrity key '${keyId}' is shorter than ${MIN_INTEGRITY_KEY_BYTES} bytes`,
      );
    }
  }
  if (!Object.hasOwn(keys, current)) {
    throw new RangeError(
      `AuditPlugin integrity current key '${current}' is not one of the configured keys`,
    );
  }
  return {
    current,
    keys: Object.fromEntries(
      entries.map(([id, key]) => [id, typeof key === 'string' ? key : new Uint8Array(key)]),
    ),
  };
}

/**
 * Serializes an audit entry to its canonical JSON: every field but
 * `integrity` — `id` and `timestamp` included — with keys sorted at every
 * object depth, keys whose value is `undefined` dropped, and arrays kept in
 * order. Two entries with the same content serialize identically whatever
 * order their keys were written in, so the MAC is stable across a storage
 * round trip.
 *
 * @param entry - The stored entry to serialize
 * @returns The canonical JSON string
 * @since 0.14.0
 */
export function canonicalAuditJson(entry: StoredAuditEntry): string {
  // The stamp is NOT part of the signed content: verification re-signs a
  // read-back entry exactly as it was signed, its own `integrity` removed.
  const { integrity, ...rest } = entry;
  // `previous` is reserved for linking an entry to the one before it. It is
  // signed when present, so it can never be added to an entry afterwards.
  const previous = integrity?.previous;
  return canonicalJson(previous === undefined ? rest : { ...rest, integrity: { previous } });
}

/**
 * The generic canonical serializer behind {@linkcode canonicalAuditJson}:
 * sorted-key objects, in-order arrays, `undefined`-valued object keys
 * dropped (and serialized as `null` inside arrays, exactly as `JSON` does),
 * and primitives through `JSON.stringify`. Shared by the signing path and the
 * data-change recording, which canonicalizes a composite row key.
 *
 * @param value - Any JSON-representable value
 * @returns The canonical JSON string
 * @since 0.14.0
 */
export function canonicalJson(value: unknown): string {
  // Read a value the way JSON.stringify does: a `Date` (or anything else
  // with `toJSON`) becomes what storage writes, so an entry signed before a
  // database round trip still verifies after it.
  if (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as { toJSON?: unknown }).toJSON === 'function'
  ) {
    return canonicalJson((value as { toJSON: () => unknown }).toJSON());
  }
  if (value === null || typeof value !== 'object') {
    // `JSON.stringify(undefined)` is the value `undefined`, not a string;
    // inside an array that slot is `null`, and a top-level `undefined` never
    // reaches this function (the entry is always an object).
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    const items: string[] = [];
    for (const item of value as readonly unknown[]) {
      items.push(canonicalJson(item));
    }
    return `[${items.join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of Object.keys(record).sort()) {
    const item = record[key];
    if (item === undefined) continue;
    parts.push(`${JSON.stringify(key)}:${canonicalJson(item)}`);
  }
  return `{${parts.join(',')}}`;
}

/**
 * Signs one audit entry: HMAC-SHA-256 through `subtle` over the UTF-8 bytes
 * of {@linkcode canonicalAuditJson}, keyed by `key`. The entry's own
 * `integrity`, if any, is not part of the signed bytes.
 *
 * @param entry - The entry to sign
 * @param keyId - The key id recorded alongside the MAC
 * @param key - The secret key; a string counts as its UTF-8 bytes
 * @param subtle - Web Crypto, from `IRuntimeServices.subtle`
 * @returns The key id and the MAC as 64 lowercase hex characters
 * @since 0.14.0
 */
export async function signAuditEntry(
  entry: StoredAuditEntry,
  keyId: string,
  key: string | Uint8Array,
  subtle: SubtleCrypto,
): Promise<{ keyId: string; mac: string }> {
  // A caller-supplied `Uint8Array` may be a view over any buffer, so it is
  // copied into a fresh `ArrayBuffer`-backed view: the same bytes, and the
  // shape `SubtleCrypto.importKey` takes. A string counts as its UTF-8 bytes.
  const keyBytes = typeof key === 'string' ? encoder.encode(key) : new Uint8Array(key);
  const cryptoKey = await subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = new Uint8Array(
    await subtle.sign('HMAC', cryptoKey, encoder.encode(canonicalAuditJson(entry))),
  );
  let mac = '';
  for (const byte of signature) {
    mac += byte.toString(16).padStart(2, '0');
  }
  return { keyId, mac };
}

/**
 * The outcome of {@linkcode verifyAuditEntries}: `valid` is exactly
 * `failures.length === 0`.
 *
 * @since 0.14.0
 */
export interface AuditVerification {
  /** Whether every entry verified. */
  readonly valid: boolean;
  /** One entry per failed entry, in input order. */
  readonly failures: readonly {
    /** The failed entry's id. */
    readonly id: string;
    /**
     * Why it failed: edited or unreadable, key not supplied, no stamp at all,
     * or (since 0.15.0) a copy of an entry that came before it.
     */
    readonly reason: 'mac-mismatch' | 'unknown-key' | 'missing' | 'repeated';
  }[];
}

/**
 * Verifies a read-back trail against `keys`. Every entry is re-signed and
 * compared byte for byte in constant time — never with `===` on the strings —
 * so no prefix of a mismatch is revealed by an earlier exit. An entry whose
 * `integrity` is absent, `null`, or not an object reports `missing`; one
 * stamped with a key id `keys` does not hold — or whose `keyId` is missing or
 * not a string — reports `unknown-key`; a body that no longer matches its
 * MAC, and a stamp whose `mac` is missing or not a string, report
 * `mac-mismatch`; an EMPTY stamp — an empty `keyId` AND an empty `mac`, the
 * shape an unreadable `integrity` column deserializes to — reports
 * `mac-mismatch` under every key set. A corrupted stamp or malformed stored
 * MAC is a reported failure, never a thrown error: verification must answer
 * for a corrupted trail, not die on it. An entry that verifies but has the id
 * of an earlier one reports `repeated`, so pass entries of one trail, each
 * read once. Deleted entries are not found.
 *
 * @param entries - The entries read back from storage, in any order
 * @param keys - The secret keys by key id, exactly as configured
 * @param subtle - Web Crypto; defaults to `globalThis.crypto.subtle`
 * @returns `valid` is `failures.length === 0`; `failures` lists every failed entry
 * @since 0.14.0
 */
export async function verifyAuditEntries(
  entries: readonly StoredAuditEntry[],
  keys: AuditIntegrityOptions['keys'],
  subtle?: SubtleCrypto,
): Promise<AuditVerification> {
  const crypto = subtle ?? globalThis.crypto.subtle;
  const failures: Array<{
    readonly id: string;
    readonly reason: 'mac-mismatch' | 'unknown-key' | 'missing' | 'repeated';
  }> = [];
  // Only entries that verified: a forged one must not make the real one count
  // as the copy.
  const verified = new Set<string>();
  for (const entry of entries) {
    // A corrupted stamp is a failed entry, never a thrown error: the trail
    // may have been hand-edited, truncated, or read back through a lossy
    // sink, and every shape below is REPORTED like a bad MAC is.
    const integrity: unknown = entry.integrity;
    if (typeof integrity !== 'object' || integrity === null) {
      // Absent, null, or not an object: no stamp at all.
      failures.push({ id: entry.id, reason: 'missing' });
      continue;
    }
    const stamp = integrity as { readonly keyId: unknown; readonly mac: unknown };
    // An EMPTY stamp — no key id and no MAC — is the shape an unreadable
    // `integrity` column deserializes to (`UNREADABLE_INTEGRITY`
    // in storage/audit-record.ts): it can never verify under any key set,
    // so it reports mac-mismatch — not unknown-key, which would name a key
    // the entry never carried, and not missing, which the absent column
    // keeps. A signed stamp never carries this shape: its MAC is 64 hex
    // characters.
    if (stamp.keyId === '' && stamp.mac === '') {
      failures.push({ id: entry.id, reason: 'mac-mismatch' });
      continue;
    }
    if (typeof stamp.keyId !== 'string' || !Object.hasOwn(keys, stamp.keyId)) {
      failures.push({ id: entry.id, reason: 'unknown-key' });
      continue;
    }
    if (typeof stamp.mac !== 'string') {
      failures.push({ id: entry.id, reason: 'mac-mismatch' });
      continue;
    }
    const { mac } = await signAuditEntry(entry, stamp.keyId, keys[stamp.keyId], crypto);
    if (!macsEqual(mac, stamp.mac)) {
      failures.push({ id: entry.id, reason: 'mac-mismatch' });
    } else if (verified.has(entry.id)) {
      failures.push({ id: entry.id, reason: 'repeated' });
    } else {
      verified.add(entry.id);
    }
  }
  return { valid: failures.length === 0, failures };
}

/**
 * Compares two MAC hex strings in constant time: every byte of both is
 * decoded and folded, so the comparison never short-circuits on the first
 * differing byte. A MAC that is not hex of even length can never equal a
 * computed one.
 *
 * @param expected - The MAC recomputed from the entry
 * @param actual - The MAC stored on the entry
 * @returns `true` when every byte matches
 */
function macsEqual(expected: string, actual: string): boolean {
  const left = decodeHex(expected);
  const right = decodeHex(actual);
  if (left === undefined || right === undefined || left.length !== right.length) {
    return false;
  }
  let difference = 0;
  for (let index = 0; index < left.length; index++) {
    difference |= left[index] ^ right[index];
  }
  return difference === 0;
}

/**
 * Decodes a hex string to its bytes.
 *
 * @param hex - The candidate hex string
 * @returns The bytes, or `undefined` when the string is not hex of even length
 */
function decodeHex(hex: string): Uint8Array | undefined {
  if (hex.length % 2 !== 0 || !HEX.test(hex)) {
    return undefined;
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index++) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}
