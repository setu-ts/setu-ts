/**
 * AuditService — implements {@linkcode IAuditLogger}, stamping records with an
 * internally generated `id` and `timestamp`, then delegating to storage.
 *
 * @module
 */
import type { AuditEntry, AuditLogOptions, IAuditLogger, IRedactionService } from '@setu-ts/common';
import type { IRuntimeServices } from '@setu-ts/common';
import { createRedactionService, DEFAULT_SECRET_FIELD_PATTERNS } from '@setu-ts/common';
import type {
  AuditIntegrityOptions,
  IAuditStorage,
  StoredAuditEntry,
} from '../interfaces/index.ts';
import { freezeAuditRecord } from '../storage/audit-record.ts';
import { signAuditEntry, validateIntegrityOptions } from '../integrity/integrity.ts';
import { AuditScopeUnsupportedError } from '../errors.ts';

/**
 * The chunk size, in bytes, of the base64 binary-string builder: a large
 * payload is fed to `String.fromCharCode` in chunks, because the spread
 * argument limit of `String.fromCharCode(...bytes)` throws on big arrays —
 * the same chunked reading the session codec and the realtime codec take.
 */
const BASE64_CHUNK = 0x8000;

/** The masking of a service that was given no `redaction` of its own. */
const DEFAULT_REDACTION: IRedactionService = createRedactionService({
  fields: Object.fromEntries(DEFAULT_SECRET_FIELD_PATTERNS.map((path) => [path, 'secret'])),
});

/**
 * Copies a body with each `Map` as an object and each `Set` as a list. JSON
 * writes both as `{}`, and masking has to see the names inside them, so this
 * runs before the redaction.
 *
 * @param value - The body, or a value inside it
 * @param seen - The copies made so far, so that a cycle ends
 * @returns The copy, or the value itself when it is no container
 */
function expandCollections(value: unknown, seen: Map<object, unknown> = new Map()): unknown {
  if (typeof value !== 'object' || value === null) return value;
  const known = seen.get(value);
  if (known !== undefined) return known;
  if (Array.isArray(value) || value instanceof Set) {
    const items: unknown[] = [];
    seen.set(value, items);
    for (const item of value) items.push(expandCollections(item, seen));
    return items;
  }
  const fields = value instanceof Map ? value : fieldsOf(value);
  if (fields === undefined) return value;
  const record: Record<string, unknown> = {};
  seen.set(value, record);
  for (const [key, item] of fields) setOwn(record, String(key), expandCollections(item, seen));
  return record;
}

/**
 * The fields of a plain object, or of an instance of an application's class,
 * such as an ORM entity. A value JSON writes in a form of its own (a `Date`, a
 * buffer, anything with a `toJSON`) has none, and neither does one that throws
 * when it is read: the redaction answers for those.
 */
function fieldsOf(value: object): [string, unknown][] | undefined {
  if (isPlainObject(value)) return Object.entries(value);
  try {
    const { toJSON } = value as { readonly toJSON?: unknown };
    if (typeof toJSON === 'function') return undefined;
    if (Object.prototype.toString.call(value) !== '[object Object]') return undefined;
    return Object.entries(value);
  } catch {
    return undefined;
  }
}

/**
 * Normalizes one value for the audit trail: a `bigint` becomes its
 * decimal string, and an `ArrayBuffer` or any view over one — `Uint8Array`,
 * `Buffer`, `DataView`, … — becomes the standard base64 of the bytes IT sees
 * (its own `byteOffset` and `byteLength`, never the whole backing buffer).
 * These are the two shapes JSON cannot represent: the database storage
 * serializes with `JSON.stringify`, which refuses a `bigint` outright, and a
 * view would flatten into its indices.
 *
 * Plain objects and arrays are rebuilt recursively; EVERYTHING ELSE — a
 * `Date`, a `Map`, a class instance, a primitive — passes through untouched
 * to the existing redaction, freeze and signing code.
 *
 * ONE normalization point: {@linkcode AuditService.log} runs it over `before`,
 * `after` and `metadata` after redaction and BEFORE freezing and signing, so
 * automatic recording — which logs through the same service — and `log()`
 * are covered by the same call. The caller's objects are never mutated: the
 * rebuilt copies are what the record carries.
 *
 * Internal — not exported from the package barrel.
 *
 * @param value - The value to normalize
 * @returns The JSON-representable stand-in, or the value itself
 * @since 0.14.0
 */
function normalizeAuditValue(value: unknown): unknown {
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (value instanceof ArrayBuffer) {
    return base64OfBytes(new Uint8Array(value));
  }
  if (ArrayBuffer.isView(value)) {
    // A view may sit anywhere in its backing buffer: encode the bytes of the
    // VIEW, respecting its `byteOffset` and `byteLength`.
    return base64OfBytes(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
  }
  if (Array.isArray(value)) {
    const items: unknown[] = [];
    for (const item of value as readonly unknown[]) {
      items.push(normalizeAuditValue(item));
    }
    return items;
  }
  if (isPlainObject(value)) {
    const record: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      // An own `__proto__` key — which `JSON.parse`
      // produces — must stay an OWN key of the copy. Plain assignment runs
      // the inherited `__proto__` SETTER, which would make the value the
      // copy's PROTOTYPE and drop the key from it.
      setOwn(record, key, normalizeAuditValue(value[key]));
    }
    return record;
  }
  return value;
}

/**
 * Makes `key` an own data property of `target` without running an inherited
 * setter — the redaction service's `snapshotCopy` helper, mirrored (it is
 * module-private there): `in` reads no property, so the check itself runs no
 * accessor. An own `__proto__` key from `JSON.parse` is defined as a data
 * property; any other key not already on the copy is assigned.
 *
 * @param target - The copy being rebuilt
 * @param key - The own key to carry over
 * @param value - Its normalized value
 */
function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key in target) {
    Object.defineProperty(target, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  } else {
    target[key] = value;
  }
}

/**
 * Whether `value` is a plain object — an object literal's prototype, or no
 * prototype at all. A `Date`, a `Map`, a class instance and everything else
 * is NOT plain and is left to the existing pipeline. ONE classifier for the
 * package: `AuditService` normalizes plain objects with it, and the
 * recording listener accepts an attribution hook's `metadata` only when it
 * is one.
 *
 * @param value - The value to classify
 * @returns Whether `value` is a plain object
 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Encodes bytes as standard base64 with the web-standard `btoa`, one chunk at
 * a time: `btoa` takes a binary string, so each byte becomes one code unit
 * first, and the chunks keep a large payload inside the spread argument limit
 * of `String.fromCharCode`. No `Buffer`, no runtime-specific API.
 *
 * @param bytes - The bytes to encode
 * @returns The standard base64 of `bytes`
 */
function base64OfBytes(bytes: Uint8Array): string {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += BASE64_CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + BASE64_CHUNK));
  }
  return btoa(binary);
}

/**
 * Audit service backed by an {@linkcode IAuditStorage} port.
 *
 * Implements the committed write-only `IAuditLogger` contract: `log()` stamps
 * the record with `id` (`runtime.uuid()`) and `timestamp` (`runtime.now()`),
 * deep-freezes it (immutability), then appends it to storage.
 *
 * With `integrity` configured, the FINAL frozen record — after
 * redaction, after `id`/`timestamp` — is signed with the current key and the
 * stored record carries the `integrity` stamp beside it.
 *
 * `before`, `after` and `metadata` are normalized after redaction and before
 * freezing and signing: a `bigint` becomes its decimal string and
 * an `ArrayBuffer` or view becomes the base64 of its bytes, so every sink —
 * including the JSON-serializing database one — can store the record, and a
 * signed entry verifies after a JSON round trip.
 *
 * Constructing with `integrity` validates the options through the SAME check
 * the `AuditPlugin` factory runs — at least one key, every key a `string` or
 * `Uint8Array` of at least 32 bytes, and `current` naming a configured key —
 * so the constructor cannot bypass any of the three either.
 */
export class AuditService implements IAuditLogger {
  private readonly integrity: AuditIntegrityOptions | undefined;
  private readonly redaction: IRedactionService;
  /**
   * @param storage - The audit sink every record is appended to
   * @param runtime - Runtime services (`uuid`, `now`, `subtle`)
   * @param redaction - Optional redaction service applied to record bodies
   * @param integrity - Optional keyed-integrity configuration; when given,
   *   it is validated here through the same ONE check the `AuditPlugin`
   *   factory runs
   * @throws {RangeError} When the integrity key set is empty, a key is not a
   *   `string` or `Uint8Array`, or is shorter than 32 bytes, or `current`
   *   names no configured key
   */
  constructor(
    private readonly storage: IAuditStorage,
    private readonly runtime: IRuntimeServices,
    redaction?: IRedactionService | undefined,
    integrity?: AuditIntegrityOptions | undefined,
    private readonly requestId?: (() => string | undefined) | undefined,
  ) {
    this.redaction = redaction ?? DEFAULT_REDACTION;
    this.integrity = integrity === undefined ? undefined : validateIntegrityOptions(integrity);
  }

  /**
   * Appends an entry to the audit trail. Entries are immutable once written.
   *
   * `before`, `after` and `metadata` are redacted, then normalized
   * (`bigint` → decimal string, `ArrayBuffer`/view → base64), then
   * frozen and — with `integrity` configured — signed.
   *
   * @param entry - The audit entry (without id/timestamp)
   * @param options - Optional caller transaction for an atomic database audit write
   * @throws {TypeError} When `options.scope` is the database service rather than
   *   a unit of work — the service's repository writes outside the caller's
   *   transaction. Refused before anything is written or signed, whatever the
   *   storage
   * @throws Propagates any storage rejection (never swallowed)
   */
  async log(entry: AuditEntry, options?: AuditLogOptions): Promise<void> {
    const scope = options?.scope;
    // The database service also has `getRepository`, but its repository writes
    // outside the caller's transaction. Its `transaction` is a function; a unit
    // of work has none. Refuse before anything is stamped, redacted or signed,
    // and before the storage's scope-support check, whatever the storage.
    if (
      scope !== undefined &&
      typeof (scope as { readonly transaction?: unknown }).transaction === 'function'
    ) {
      throw new TypeError(
        'audit: log needs the unit of work the transaction(...) callback received, not the database service',
      );
    }
    const record: {
      -readonly [Key in keyof StoredAuditEntry]: StoredAuditEntry[Key];
    } = {
      action: entry.action,
      resource: entry.resource,
      result: entry.result,
      id: this.runtime.uuid(),
      timestamp: this.runtime.now(),
    };
    if (entry.resourceId !== undefined) record.resourceId = entry.resourceId;
    if (entry.userId !== undefined) record.userId = entry.userId;
    // Redaction FIRST, then the bigint/binary normalization, then
    // the freeze and the signature — the stored record carries JSON-
    // representable values, so every sink can store it and a signed entry
    // verifies after a JSON round trip. Automatic recording reaches this same
    // point: it logs through this service.
    if (entry.before !== undefined) {
      record.before = this.body(entry.before);
    }
    if (entry.after !== undefined) {
      record.after = this.body(entry.after);
    }
    const metadata = withRequestId(entry.metadata, this.requestId?.());
    if (metadata !== undefined) {
      record.metadata = this.body(metadata);
    }
    let frozen = freezeAuditRecord(record);
    if (this.integrity !== undefined) {
      const { current, keys } = this.integrity;
      // The key set was validated when `AuditPlugin(...)` was called, so the
      // current key is present here.
      const signature = await signAuditEntry(frozen, current, keys[current], this.runtime.subtle);
      frozen = freezeAuditRecord({ ...frozen, integrity: signature });
    }
    if (scope !== undefined) {
      if (this.storage.appendIn === undefined) throw new AuditScopeUnsupportedError();
      await this.storage.appendIn(scope, frozen);
    } else {
      await this.storage.append(frozen);
    }
  }

  /** The stored form of `before`, `after` or `metadata`: masked, then made of JSON values only. */
  private body(value: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
    const expanded = expandCollections(value) as Readonly<Record<string, unknown>>;
    return normalizeAuditValue(this.redaction.redactRecord(expanded)) as Readonly<
      Record<string, unknown>
    >;
  }
}

/** Adds the id of the running request, unless the caller stored a `requestId` of its own. */
function withRequestId(
  metadata: Readonly<Record<string, unknown>> | undefined,
  requestId: string | undefined,
): Readonly<Record<string, unknown>> | undefined {
  if (requestId === undefined || (metadata !== undefined && Object.hasOwn(metadata, 'requestId'))) {
    return metadata;
  }
  return { ...metadata, requestId };
}
