/** The common synchronous redaction service implementation. */

import { optionChecks } from '../checks.ts';
import { serializeError } from '../errors/serialize-error.ts';
import { createFieldMatcher } from './field-matcher.ts';
import type { RedactionPolicy } from './policy.ts';
import { eraseRedactor } from './redactors.ts';
import type { RedactionContext, Redactor } from './redactors.ts';

/** A synchronous service that redacts individual values and structured records. */
export interface IRedactionService {
  /** Redacts a value when its field path is classified. */
  redactValue(path: string, value: unknown): unknown;
  /**
   * Returns a redacted snapshot of a structured record: every object and array
   * it walks is read once and copied, so the result holds exactly the values
   * that were checked. The caller's record is never mutated. Redaction sees the
   * value as `JSON.stringify` would write it: `toJSON` is applied once, and any
   * object is walked by its own enumerable fields, so a class instance is
   * redacted (and written) as a plain object.
   */
  redactRecord(record: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>>;
}

const MAX_REDACTION_DEPTH = 32;

const SCHEME_CHAR = /[a-z0-9+.-]/i;
const SCHEME_START = /[a-z]/i;
const WHITESPACE = /\s/;
const LINE_BREAK = /[\n\r\u2028\u2029]/;
const AUTHORITY_END = /[/?#]/;
const DIGIT = /[0-9]/;

/**
 * Masks a URL's userinfo in a string: `scheme://user:password@host` becomes
 * `scheme://***@host`. This is the default policy's one value-based rule — it
 * runs on every string value the redaction seam sees, and `describeError`
 * applies it to every message — so a malformed `REDIS_URL` (which often holds
 * a password) is not echoed into a log line or stderr.
 *
 * A URL is malformed precisely when its password carries a character it should
 * have encoded, so the rule leans toward hiding. It is a best-effort rule for
 * credentials pasted into text, not a URL parser; the common README lists the
 * shapes it masks and its known limits, and the test table holds each case:
 *
 * - The userinfo runs to the LAST `@` of the URL's word, so an unencoded `@`,
 *   `/`, `#`, `?` or `://` in the password is masked with it.
 * - A password holding whitespace is masked to the next `@` on the line when the
 *   text before the whitespace has a non-port `:`; a username holding
 *   whitespace when the next word is `name:password@host`; a password holding
 *   `@` then whitespace when the text after that `@` has no `.`, `:` or `/`.
 * - Untouched: a URL with no `@`, an email (no `://`), an `@` in a path or
 *   query with no `:` before it. Over-masked, on purpose: a path `@` after a
 *   port. Not masked: anything across a line break.
 *
 * Every string is inspected, whatever its length, in one linear pass from the
 * right: each position's next whitespace, next `@`, first `:` and so on are
 * known when its `://` is reached, and a scheme's walk back stops at the
 * previous non-scheme character.
 *
 * @param value - The string to inspect
 * @returns The string with any URL userinfo masked, or unchanged
 * @since 0.12.0
 */
export function maskUrlUserinfo(value: string): string {
  if (!value.includes('://')) return value;
  // Facts about the token (whitespace-free run) starting at the current index.
  let tokenEnd = value.length;
  let firstAt = -1;
  let lastAt = -1;
  let firstColon = -1;
  let colonPortLike = false;
  let firstAuthorityEnd = -1;
  let digitsToTokenEnd = true;
  // Rightmost `.`, `:` or `/` in the token: none after its last `@` means the
  // text after that `@` does not look like a host.
  let rightmostHostMark = -1;
  // The first `@` after the current token, on the same line.
  let nextAtAfterToken = -1;
  // The word right after the current token: its first `@`, and whether a `:`
  // comes before that `@` (a `user:password@` shape).
  let nextWordFirstAt = -1;
  let nextWordUserinfo = false;
  // Masked ranges [start, end), found right to left.
  const ranges: [number, number][] = [];
  for (let index = value.length - 1; index >= 0; index--) {
    const char = value[index]!;
    if (WHITESPACE.test(char)) {
      if (LINE_BREAK.test(char)) {
        nextAtAfterToken = nextWordFirstAt = -1;
        nextWordUserinfo = false;
      } else if (index + 1 < tokenEnd) {
        // Crossing from a non-empty word into whitespace: that word is now
        // "the next word" for the text to its left.
        if (firstAt !== -1) nextAtAfterToken = firstAt;
        nextWordFirstAt = firstAt;
        nextWordUserinfo = firstColon !== -1 && firstAt !== -1 && firstColon < firstAt;
      }
      tokenEnd = index;
      rightmostHostMark = -1;
      firstAt = lastAt = firstColon = firstAuthorityEnd = -1;
      colonPortLike = false;
      digitsToTokenEnd = true;
    } else {
      const digitsAfter = digitsToTokenEnd;
      digitsToTokenEnd = DIGIT.test(char) && digitsToTokenEnd;
      if (rightmostHostMark === -1 && (char === '.' || char === ':' || char === '/')) {
        rightmostHostMark = index;
      }
      if (char === '@') {
        firstAt = index;
        if (lastAt === -1) lastAt = index;
      } else if (char === ':' && !value.startsWith('//', index + 1)) {
        firstColon = index;
        colonPortLike = index + 1 < tokenEnd && digitsAfter;
      } else if (AUTHORITY_END.test(char)) {
        firstAuthorityEnd = index;
      }
    }
    if (index < 3 || !value.startsWith('://', index - 3)) continue;
    // `index` is the first character after a `://`; the facts describe it.
    const separator = index - 3;
    let schemeStart = separator;
    while (schemeStart > 0 && SCHEME_CHAR.test(value[schemeStart - 1]!)) schemeStart--;
    while (schemeStart < separator && !SCHEME_START.test(value[schemeStart]!)) schemeStart++;
    if (schemeStart === separator) continue;
    let end = -1;
    const colonBeforeLastAt = firstColon !== -1 && firstColon < lastAt;
    if (
      lastAt > index &&
      (firstAuthorityEnd === -1 || firstAt < firstAuthorityEnd || colonBeforeLastAt)
    ) {
      end = lastAt;
      // `redis://:p@SECRET wd@host`: a password holding `@` then whitespace.
      // The text after the token's last `@` has no `.`, `:` or `/`, so it may
      // be the rest of the password rather than a host; when the next word has
      // an `@`, the userinfo runs to it.
      if (colonBeforeLastAt && rightmostHostMark < lastAt && nextWordFirstAt !== -1) {
        end = nextWordFirstAt;
      }
    } else if (
      lastAt === -1 &&
      nextAtAfterToken !== -1 &&
      // `redis://:pw x@host`: a non-port `:` before the whitespace, or
      // `redis://us er:pw@host`: the next word is `name:password@host`.
      // A `:` straight after `://` has no host before it, so it is never a port.
      ((firstColon !== -1 &&
        (!colonPortLike || firstColon === index) &&
        (firstAuthorityEnd === -1 || firstColon < firstAuthorityEnd)) ||
        nextWordUserinfo)
    ) {
      end = nextAtAfterToken;
    }
    if (end !== -1) ranges.push([index, end]);
  }
  if (ranges.length === 0) return value;
  ranges.reverse();
  let out = '';
  let copied = 0;
  let current = ranges[0]!;
  for (let at = 1; at <= ranges.length; at++) {
    const next = ranges[at];
    if (next !== undefined && next[0] <= current[1]) {
      current = [current[0], Math.max(current[1], next[1])];
      continue;
    }
    out += value.slice(copied, current[0]) + '***';
    copied = current[1];
    if (next !== undefined) current = next;
  }
  return out + value.slice(copied);
}

/**
 * Compiles a policy into a synchronous redaction service.
 *
 * @param policy - Field classifications and redactor selection
 * @returns A compiled redaction service
 */
export function createRedactionService(
  policy: RedactionPolicy,
  options?: { readonly caseSensitive?: boolean },
): IRedactionService {
  const checks = optionChecks('common');
  const match = createFieldMatcher(policy.fields, options?.caseSensitive);
  const defaultRedactor = checks.func('defaultRedactor', policy.defaultRedactor) ?? eraseRedactor;
  const redactors = checks.record('redactors', policy.redactors);
  const redactValue = (path: string, value: unknown): unknown => {
    const matched = match(path);
    if (matched === undefined) return typeof value === 'string' ? maskUrlUserinfo(value) : value;
    const classification = matched.classification;
    const context: RedactionContext = { path, classification };
    // Precedence: the field pattern's own redactor, then the redactor keyed by
    // its classification, then the policy default, then erase.
    // `matched.redactor` is read as an OWN property: a plain read would reach
    // a polluted `Object.prototype.redactor` and emit every matched value raw.
    const fieldRedactor = Object.hasOwn(matched, 'redactor') ? matched.redactor : undefined;
    const redactor: Redactor =
      fieldRedactor ??
      (redactors !== undefined && Object.hasOwn(redactors, classification)
        ? redactors[classification]!
        : defaultRedactor);
    return redactor(value, context);
  };
  return {
    redactValue,
    redactRecord(record: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
      // The record's own `toJSON` is NOT applied: the record is walked by its
      // own fields and a function-valued `toJSON` is left out of the copy, so
      // the result is always a record — a `toJSON` answering a string would
      // otherwise hand every caller a string typed as a record (M143v review).
      const form = jsonForm(record, '', false);
      if (typeof form !== 'object' || form === null) {
        return form as Readonly<Record<string, unknown>>;
      }
      return descend(form, '', 0, redactValue, {
        active: undefined,
        traversable: undefined,
      }) as Readonly<Record<string, unknown>>;
    },
  };
}

/**
 * The copies under construction on the current traversal path, keyed by the
 * caller's object, so a cycle resolves to its copy. Created when the walk
 * first enters a traversable child: a flat record (every request-log entry)
 * never needs one.
 */
interface Traversal {
  active: Map<object, unknown[] | Record<string, unknown>> | undefined;
  /**
   * Each object's FIRST traversability answer for this redaction, created
   * with `active`. A Proxy reached twice — a sibling alias or a cycle — could
   * answer "plain" once and "not plain" the next time, and the second
   * reference was returned unredacted (PR #518 review). A flat record is never
   * re-entered, so it needs no cache.
   */
  traversable: Map<object, boolean> | undefined;
}

/**
 * Copies and walks an object the path did not redact — the record itself, or
 * a child whose own path matched no pattern. Each child is first reduced to
 * its JSON form (V13-326), and the object's traversability is checked HERE and
 * nowhere else: a Proxy can answer two prototype reads differently, and a
 * caller-side check that said "plain" followed by this one saying "not plain"
 * returned the original object — its nested secrets unredacted (PR #518
 * review).
 */
function descend(
  direct: object,
  path: string,
  depth: number,
  redactValue: (path: string, value: unknown) => unknown,
  traversal: Traversal,
): unknown {
  let traversable = traversal.traversable?.get(direct);
  if (traversable === undefined) {
    traversable = isTraversable(direct);
    traversal.traversable?.set(direct, traversable);
  }
  if (!traversable) return direct;
  if (depth >= MAX_REDACTION_DEPTH) {
    return eraseRedactor(direct, { path, classification: '' });
  }
  const activeCopy = traversal.active?.get(direct);
  if (activeCopy !== undefined) return activeCopy;

  // One read per property: the copy and the redaction decisions both come from
  // this snapshot. Reading twice let a getter hand the copy a secret-bearing
  // object and the traversal a clean one, so the secret was never redacted.
  // Every object that reaches here has had its `toJSON` applied already (by
  // `jsonForm`), or is the record, whose `toJSON` is deliberately not applied,
  // so a function-valued `toJSON` entry is left out of the copy:
  // `JSON.stringify` calls `toJSON` once per value and would skip that
  // function, but a copy keeping it would have it called by the serializer,
  // outside redaction — a nested `toJSON` result wrote its secret raw (M143v
  // review).
  const entries: [PropertyKey, unknown][] = Array.isArray(direct)
    ? [...direct.entries()]
    : Object.entries(direct).filter(
        ([key, child]) => !(key === 'toJSON' && typeof child === 'function'),
      );
  const copy = Array.isArray(direct)
    ? entries.map(([, child]) => child)
    : // Traversable and not an array: copied from its own enumerable entries,
      // whatever its prototype — a class instance becomes a plain object of
      // its own fields, exactly what `JSON.stringify` writes for it (V13-326).
      snapshotCopy(direct as Record<string, unknown>, entries);
  let entered = false;
  try {
    for (const [key, child] of entries) {
      const childPath = path === '' ? String(key) : `${path}.${String(key)}`;
      // Redaction runs on the JSON form of the child (V13-326): the path match,
      // the default URL-userinfo mask on strings and the descent all see what
      // `JSON.stringify` would write, so a `toJSON` result cannot bypass the
      // seam. The child was read once, above; `jsonForm` reads no property of
      // the record again.
      const form = jsonForm(child, String(key));
      // The child's own path decides first, once. A match or a primitive is
      // final; any other object is handed to `descend`, which alone decides
      // whether it can be walked.
      let decided = redactValue(childPath, form);
      // The default URL-userinfo mask runs on every string value, classified or
      // not: a URL that carries credentials is a secret wherever it appears.
      if (typeof decided === 'string') decided = maskUrlUserinfo(decided);
      let redacted: unknown;
      if (decided !== form || typeof form !== 'object' || form === null) {
        redacted = decided;
      } else {
        if (!entered) {
          (traversal.active ??= new Map()).set(direct, copy);
          (traversal.traversable ??= new Map()).set(direct, true);
          entered = true;
        }
        redacted = descend(form, childPath, depth + 1, redactValue, traversal);
      }
      if (redacted !== child) {
        if (Array.isArray(copy)) {
          copy[Number(key)] = redacted;
        } else {
          copy[String(key)] = redacted;
        }
      }
    }
  } finally {
    if (entered) traversal.active!.delete(direct);
  }
  // Always the snapshot, never the caller's object, even when nothing changed:
  // returning `direct` let the serializer read a getter again after redaction
  // and write a value redaction never checked (pino's redactor copies too).
  return copy;
}

/**
 * Rebuilds `{ ...value }` from already-read string entries, adding the
 * enumerable symbol-keyed values a spread would also copy (read once each,
 * never traversed). Every key becomes an own data property, as
 * `Object.fromEntries` would make it, so no setter runs with an unredacted
 * value: a key the empty copy already INHERITS — `__proto__`, or a setter
 * placed on a polluted `Object.prototype` — is defined, any other is assigned
 * (PR #518 review; assignment is cheaper than `fromEntries` on Node).
 */
function snapshotCopy(
  value: Record<string, unknown>,
  entries: readonly [PropertyKey, unknown][],
): Record<string, unknown> {
  const copy: Record<PropertyKey, unknown> = {};
  for (const [key, child] of entries) {
    setOwn(copy, key, child);
  }
  for (const symbol of Object.getOwnPropertySymbols(value)) {
    if (Object.prototype.propertyIsEnumerable.call(value, symbol)) {
      setOwn(copy, symbol, Reflect.get(value, symbol));
    }
  }
  return copy;
}

/**
 * Makes `key` an own data property of `target` without running an inherited
 * setter. `in` reads no property, so the check itself runs no accessor.
 */
function setOwn(target: Record<PropertyKey, unknown>, key: PropertyKey, child: unknown): void {
  if (key in target) {
    Object.defineProperty(target, key, {
      value: child,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  } else {
    target[key] = child;
  }
}

/**
 * What a value is. The answer always comes from an internal slot, read by a
 * built-in brand method (`Date.prototype.getTime`, the `ArrayBuffer`
 * `byteLength` getter, the boxes' `valueOf`) that throws for any other value;
 * the prototype and the tag only choose WHICH one brand method to run.
 * `Symbol.toStringTag` is caller-settable (a plain object tagged `'Date'`
 * skipped the walk) and a prototype can be swapped (a boxed string moved onto
 * another prototype keeps its slot), so neither is trusted (M143v review).
 *
 * The check runs on every object of every log line, so nothing throws unless a
 * hint lies (M143v review: a throwing brand check per kind made redaction 50 to
 * 270 times slower). In order:
 *
 * 1. `ArrayBuffer.isView` → binary; `Error.isError` → error; `Array.isArray` →
 *    ordinary. All read slots without a throw.
 * 2. One guarded prototype read. `Object.prototype` or `null` → ordinary, after
 *    the String check below. `Date.prototype`, `ArrayBuffer.prototype` or a
 *    box's prototype → that kind's brand method only.
 * 3. Any other prototype (a class instance, a `Map`, a `URL`, a subclass, a
 *    value from another realm) → `Object.prototype.toString`, whose built-in
 *    tag comes from the slots: `[object Date]`, `[object ArrayBuffer]` or a
 *    box's tag runs that brand method only; any other tag is ordinary, after
 *    the String check. Only here can a caller's `Symbol.toStringTag` getter
 *    run, and a throw from it reads as no tag.
 *
 * The String check: a boxed string always has an own `length` that is a
 * non-writable, non-enumerable, non-configurable number, whatever its tag or
 * prototype, so such a `length` runs the string brand method. It runs for a
 * plain prototype, for a tag naming no kind, and whenever a non-String hinted
 * brand method fails — so a boxed string is never walked character by
 * character: it is converted with `String(box)`, as `JSON.stringify` converts
 * it, and the result masked. A plain `{ length: 2 }` is writable and
 * enumerable, so it costs nothing.
 *
 * A `Date`, buffer or numeric or boolean box moved onto a plain prototype (or
 * given a tag naming another kind) is walked as an ordinary object. That hides
 * no secret: a moved `Date` or buffer writes `{}` in both, unless it has or inherits a
 * `toJSON`, which is applied; the walk writes `{}` where `JSON.stringify`
 * writes a moved boolean box's boolean or a moved number box's `null` (a moved
 * BigInt box makes `JSON.stringify` throw). A Proxy carries no slot, so every
 * brand method fails for one: its kind is `'object'` whatever its traps answer.
 * On a runtime without `Error.isError`, the guarded `instanceof Error` fallback
 * reads the prototype.
 */
type ValueKind = 'binary' | 'date' | 'error' | 'boxed' | 'object';

const arrayBufferByteLength = Object.getOwnPropertyDescriptor(
  ArrayBuffer.prototype,
  'byteLength',
)!.get!;

/** `Error.isError` where the runtime has it (ES2026); `undefined` elsewhere. */
const nativeIsError = (Error as { isError?: (value: unknown) => boolean }).isError;

/** The brand method that reads each boxed primitive's slot. */
const BOX_BRANDS: readonly ((this: unknown) => unknown)[] = [
  String.prototype.valueOf,
  Number.prototype.valueOf,
  Boolean.prototype.valueOf,
  BigInt.prototype.valueOf,
];

/** Runs a brand method: its result when the value carries the slot, else `NO_SLOT`. */
const NO_SLOT: unique symbol = Symbol('no slot');
function readSlot(brand: (this: unknown) => unknown, value: object): unknown {
  try {
    return brand.call(value);
  } catch {
    return NO_SLOT;
  }
}

/** One kind's brand method, chosen by a hint: the hint names the kind, the slot decides. */
interface Hinted {
  readonly brand: (this: unknown) => unknown;
  readonly kind: ValueKind;
}

const DATE_HINT: Hinted = { brand: Date.prototype.getTime, kind: 'date' };
const BUFFER_HINT: Hinted = { brand: arrayBufferByteLength, kind: 'binary' };
const BOX_HINTS: readonly Hinted[] = BOX_BRANDS.map((brand) => ({ brand, kind: 'boxed' }));

/** Each built-in prototype this realm knows, and the one brand method it hints. */
const PROTOTYPE_HINTS = new Map<object, Hinted>([
  [Date.prototype, DATE_HINT],
  [ArrayBuffer.prototype, BUFFER_HINT],
  [String.prototype, BOX_HINTS[0]!],
  [Number.prototype, BOX_HINTS[1]!],
  [Boolean.prototype, BOX_HINTS[2]!],
  [BigInt.prototype, BOX_HINTS[3]!],
]);

/** Each built-in tag, and the one brand method it hints. */
const TAG_HINTS = new Map<string, Hinted>([
  ['[object Date]', DATE_HINT],
  ['[object ArrayBuffer]', BUFFER_HINT],
  ['[object String]', BOX_HINTS[0]!],
  ['[object Number]', BOX_HINTS[1]!],
  ['[object Boolean]', BOX_HINTS[2]!],
  ['[object BigInt]', BOX_HINTS[3]!],
]);

/**
 * Runs a hint's brand method: the hinted kind when the slot is there. A hint
 * that lied falls back to the String check, so a boxed string moved onto
 * `Number.prototype` or tagged `'Date'` is still found (M143v review).
 */
function confirm(hint: Hinted, value: object): ValueKind {
  if (readSlot(hint.brand, value) !== NO_SLOT) return hint.kind;
  return hint === BOX_HINTS[0] ? 'object' : stringOrObject(value);
}

/**
 * A boxed string's own `length` — a non-writable, non-enumerable,
 * non-configurable number — runs the string brand method; anything else is an
 * ordinary object.
 */
function stringOrObject(value: object): ValueKind {
  let length: PropertyDescriptor | undefined;
  try {
    length = Object.getOwnPropertyDescriptor(value, 'length');
  } catch {
    return 'object';
  }
  if (
    length === undefined ||
    typeof length.value !== 'number' ||
    length.writable !== false ||
    length.enumerable !== false ||
    length.configurable !== false
  ) {
    return 'object';
  }
  return confirm(BOX_HINTS[0]!, value);
}

/**
 * Whether a value is an `Error`. `Error.isError` reads the internal slot; on a
 * runtime without it, the guarded `instanceof` fallback (one prototype read, as
 * {@linkcode serializeError} does) is used.
 */
function isErrorValue(value: object, isError: ((value: unknown) => boolean) | undefined): boolean {
  if (isError !== undefined) return isError(value);
  try {
    return value instanceof Error;
  } catch {
    return false;
  }
}

/**
 * The kind of an object, from its internal slots. Internal: exported from this
 * module for its unit test (the `Error.isError` fallback), not from the barrel.
 *
 * @param value - Any object
 * @param isError - `Error.isError`, injectable so the fallback can be tested
 * @returns The kind
 */
export function valueKind(
  value: object,
  isError: ((value: unknown) => boolean) | undefined = nativeIsError,
): ValueKind {
  if (ArrayBuffer.isView(value)) return 'binary';
  if (isErrorValue(value, isError)) return 'error';
  let proto: object | null;
  try {
    // `Array.isArray` throws for a revoked Proxy, as a prototype trap may.
    if (Array.isArray(value)) return 'object';
    proto = Object.getPrototypeOf(value) as object | null;
  } catch {
    return 'object';
  }
  if (proto === Object.prototype || proto === null) return stringOrObject(value);
  const byPrototype = PROTOTYPE_HINTS.get(proto);
  if (byPrototype !== undefined) return confirm(byPrototype, value);
  let tag = '';
  try {
    tag = Object.prototype.toString.call(value);
  } catch {
    // A throwing tag getter reads as no tag.
  }
  const byTag = TAG_HINTS.get(tag);
  return byTag === undefined ? stringOrObject(value) : confirm(byTag, value);
}

/**
 * What `JSON.stringify` writes for a boxed primitive (ECMA-262
 * SerializeJSONProperty step 4, applied after `toJSON`): a `String` box is
 * converted with `String(box)` and a `Number` box with `ToNumber` (unary plus), so a box
 * whose `toString`, `valueOf` or `Symbol.toPrimitive` hides its value writes
 * what that returns (M143v review); a conversion that throws yields
 * {@linkcode UNSERIALIZABLE_VALUE}. A `Boolean` or `BigInt` box gives the
 * primitive in its slot, as the spec reads it. The slot decides which box it
 * is. A value that is not a box is returned unchanged.
 */
function unbox(value: object): unknown {
  const [stringBrand, numberBrand, ...slotBrands] = BOX_BRANDS;
  try {
    if (readSlot(stringBrand!, value) !== NO_SLOT) return String(value);
    // Unary plus is exactly `ToNumber`: a `valueOf` answering a bigint throws.
    if (readSlot(numberBrand!, value) !== NO_SLOT) return +(value as unknown as number);
  } catch {
    return UNSERIALIZABLE_VALUE;
  }
  for (const brand of slotBrands) {
    const primitive = readSlot(brand, value);
    if (primitive !== NO_SLOT) return primitive;
  }
  return value;
}

/**
 * The value a `toJSON` that cannot produce one is replaced with: a getter that
 * throws while being read, or a call that throws. Redaction never lets caller
 * code decide what it writes by throwing, and never lets the throw escape the
 * walk (V13-326).
 */
const UNSERIALIZABLE_VALUE = '[unserializable value]';

/**
 * The JSON form of a value — what `JSON.stringify` would write for it — so
 * redaction sees the serialized form, not the live graph (V13-326). An own or
 * inherited `toJSON` is read once and called once with the property key, the
 * way `JSON.stringify` calls it (never again on its result); a `toJSON` getter
 * or call that throws yields {@linkcode UNSERIALIZABLE_VALUE}. A boxed
 * primitive is written as `JSON.stringify` writes it: its `toJSON` result when
 * it has one (own or inherited), else its {@linkcode unbox} form — except the
 * record itself (`applyToJSON` false), which stays an object.
 * Two kinds of object keep their meaning instead of being serialized, checked
 * before `toJSON` by {@linkcode valueKind}: a `Date`, an `ArrayBuffer` or an
 * `ArrayBuffer.isView` value (typed arrays and `Buffer`) passes through
 * unchanged, as today, unless it carries an own `toJSON`, which is applied; and
 * an `Error` becomes its {@linkcode serializeError}
 * form — the form the logger already gives a top-level error — which is then
 * walked, so its message and stack are masked and a custom log sink still
 * receives them. With `applyToJSON` false (the record itself, in
 * `redactRecord`), no `toJSON` is read or called.
 */
function jsonForm(value: unknown, key: string, applyToJSON = true): unknown {
  if (typeof value !== 'object' || value === null) return value;
  const kind = valueKind(value);
  if (kind === 'error') return serializeError(value);
  // The record itself (`applyToJSON` false) is never serialized through its
  // `toJSON`, so `redactRecord` always answers a record.
  if (!applyToJSON) return value;
  // Own or inherited, read once: a Proxy may answer each read differently, and
  // a getter may throw — the constant stands in for a `toJSON` that cannot run.
  let toJSON: unknown;
  try {
    toJSON = (value as { toJSON?: unknown }).toJSON;
  } catch {
    return UNSERIALIZABLE_VALUE;
  }
  // A box is unwrapped AFTER its `toJSON`, as `JSON.stringify` does: a box
  // whose own or class `toJSON` hides its value writes what that returns
  // (M143v review). The record itself (`applyToJSON` false) returned above,
  // still an object, so `redactRecord` always answers a record.
  if (typeof toJSON !== 'function') return kind === 'boxed' ? unbox(value) : value;
  // A `Date` or binary value whose `toJSON` is the built-in one passes through
  // unchanged, and the serializer writes it as it always has. Any other
  // `toJSON` — own, or on a subclass's prototype — is applied like any
  // other, or the serializer would call it outside redaction (M143v review).
  if ((kind === 'binary' || kind === 'date') && isBuiltInToJSON(value, toJSON)) return value;
  let result: unknown;
  try {
    result = (toJSON as (key: string) => unknown).call(value, key);
  } catch {
    return UNSERIALIZABLE_VALUE;
  }
  return typeof result === 'object' && result !== null && valueKind(result) === 'boxed'
    ? unbox(result)
    : result;
}

/** How far up a prototype chain `isBuiltInToJSON` looks for the `toJSON` holder. */
const MAX_PROTOTYPE_STEPS = 32;

/**
 * Whether a `Date`'s or binary value's `toJSON` is the platform's own, proved
 * by identity, never by how the function prints (a callable Proxy prints as
 * native code): `Date.prototype.toJSON` itself, or the `toJSON` of a host
 * `Buffer` class — inherited (an own `toJSON` is always the caller's and is
 * applied), held as a data property by a prototype that sits directly on
 * `Uint8Array.prototype` and whose `constructor` is named `Buffer`, and the
 * very function that was read. Typed arrays and `ArrayBuffer` have no built-in
 * `toJSON`. `common` names no runtime global, so a host `Buffer` is recognised
 * by shape; an application class that names itself `Buffer` and extends
 * `Uint8Array` is trusted like the host one. A `Date` from another realm has
 * that realm's `toJSON`, so it is applied: it is written as its ISO string, as
 * `JSON.stringify` writes it. The walk is bounded, and a walk that throws or
 * runs out (a Proxy prototype) answers "not built-in", so the `toJSON` is
 * applied through the guarded call (M143v CodeRabbit review).
 */
function isBuiltInToJSON(value: object, toJSON: unknown): boolean {
  if (toJSON === Date.prototype.toJSON) return true;
  try {
    // The value carries a slot, so it is no Proxy and `hasOwn` runs no trap.
    if (Object.hasOwn(value, 'toJSON')) return false;
    let holder: object | null = Object.getPrototypeOf(value) as object | null;
    for (let step = 0; holder !== null && !Object.hasOwn(holder, 'toJSON'); step++) {
      if (step >= MAX_PROTOTYPE_STEPS) return false;
      holder = Object.getPrototypeOf(holder) as object | null;
    }
    if (holder === null || Object.getPrototypeOf(holder) !== Uint8Array.prototype) return false;
    if (Object.getOwnPropertyDescriptor(holder, 'toJSON')?.value !== toJSON) return false;
    const ctor = Object.getOwnPropertyDescriptor(holder, 'constructor')?.value as unknown;
    return typeof ctor === 'function' && ctor.name === 'Buffer';
  } catch {
    return false;
  }
}

/**
 * Limits structural traversal: every non-null object except the binary values
 * and dates that keep their meaning. An array, or any other object whatever its
 * prototype, is copied from its own enumerable entries — a class instance
 * becomes a plain object of its own fields, exactly what `JSON.stringify`
 * writes for it (V13-326). The kind comes from {@linkcode valueKind}, whose
 * answer always comes from a slot, so a Proxy is always an ordinary object; the
 * per-object cache in `descend` still holds the first answer.
 */
function isTraversable(value: unknown): value is Record<string, unknown> | unknown[] {
  if (typeof value !== 'object' || value === null) return false;
  if (Array.isArray(value)) return true;
  const kind = valueKind(value);
  return kind !== 'binary' && kind !== 'date';
}
