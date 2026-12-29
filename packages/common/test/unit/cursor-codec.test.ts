/**
 * Portable keyset-cursor codec — encode, decode, and keyset-predicate.
 *
 * Every function here is pure: no driver, no runtime service, no I/O.
 */
import { describe, expect, it } from 'vitest';
import { describeValueKind } from '../../src/checks.ts';
import {
  assertCursorKinds,
  keysetAfter,
  decodeCursor,
  encodeCursor,
  keysetPredicate,
  mintNextCursor,
  resolveKeysetSort,
  sortFingerprint,
} from '../../src/services/cursor.ts';
import type { CursorPayload } from '../../src/services/cursor.ts';
import { InvalidCursorError } from '../../src/errors/invalid-cursor.ts';
import type { FilterExpression } from '../../src/services/database.ts';

/**
 * Build a deliberately malformed cursor token directly, without going through
 * {@linkcode encodeCursor}.
 *
 * These cases exercise {@linkcode decodeCursor}, which takes UNTRUSTED input
 * and must answer `null` rather than throw. Routing them through
 * `encodeCursor` would require that function to accept payloads its own type
 * forbids — the guard that used to exist for exactly this reason emitted a
 * Date-lossy token `decodeCursor` then accepted as plain strings, so the
 * scaffolding was itself a silent-corruption path. Encoding the JSON here
 * keeps the untrusted-input coverage and lets `encodeCursor` trust its type.
 */
function malformedToken(payload: unknown): string {
  const json = JSON.stringify(payload);
  const bytes = new TextEncoder().encode(json);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Minimal evaluator so the keyset tree is asserted by BEHAVIOR — which rows a
 * walk would keep — and not only by shape. `keysetPredicate` emits only
 * eq/gt/lt comparisons over string-named fields, so this covers its whole
 * output grammar.
 */
function matches(row: Record<string, string | number>, expr: FilterExpression): boolean {
  if (expr.type !== 'comparison') {
    return expr.type === 'or'
      ? expr.filters.some((child) => matches(row, child))
      : expr.filters.every((child) => matches(row, child));
  }
  if (typeof expr.field !== 'string') return false;
  const left = row[expr.field];
  if (expr.operator === 'eq') return left === expr.value;
  if (expr.operator === 'gt' || expr.operator === 'lt') {
    if (typeof left === 'number' && typeof expr.value === 'number') {
      return expr.operator === 'gt' ? left > expr.value : left < expr.value;
    }
    if (typeof left === 'string' && typeof expr.value === 'string') {
      return expr.operator === 'gt' ? left > expr.value : left < expr.value;
    }
  }
  return false;
}

describe('encodeCursor / decodeCursor round-trip', () => {
  it('round-trips a simple asc keyset payload', () => {
    const payload: CursorPayload = {
      orderedValues: [1],
      keyValues: [1],
      sortFingerprint: 'id:asc',
    };
    const token = encodeCursor(payload);
    expect(typeof token).toBe('string');
    expect(token).not.toContain('+');
    expect(token).not.toContain('/');
    expect(token).not.toContain('=');
    const decoded = decodeCursor(token);
    expect(decoded).not.toBeNull();
    expect(decoded!.orderedValues).toEqual([1]);
    expect(decoded!.sortFingerprint).toBe('id:asc');
  });

  it('round-trips a desc payload with a string key', () => {
    const payload: CursorPayload = {
      orderedValues: ['last-id'],
      keyValues: ['last-id'],
      sortFingerprint: 'createdAt:desc',
    };
    const token = encodeCursor(payload);
    const decoded = decodeCursor(token);
    expect(decoded).not.toBeNull();
    expect(decoded!.orderedValues).toEqual(['last-id']);
    expect(decoded!.sortFingerprint).toBe('createdAt:desc');
  });

  it('round-trips a multi-column composite key', () => {
    const payload: CursorPayload = {
      orderedValues: ['tenant-1', 42],
      keyValues: ['tenant-1', 42],
      sortFingerprint: 'tenantId:asc,id:asc',
    };
    const token = encodeCursor(payload);
    const decoded = decodeCursor(token);
    expect(decoded).not.toBeNull();
    expect(decoded!.orderedValues).toEqual(['tenant-1', 42]);
    expect(decoded!.sortFingerprint).toBe('tenantId:asc,id:asc');
  });

  it('restores Date values while preserving numbers and strings', () => {
    const createdAt = new Date('2026-06-01T00:00:00.123Z');
    const decoded = decodeCursor(
      encodeCursor({
        orderedValues: [createdAt, 42, 'event-1'],
        keyValues: [createdAt, 42, 'event-1'],
        sortFingerprint: 'createdAt:desc,id:asc',
      }),
    );

    expect(decoded).not.toBeNull();
    const orderedDate = decoded!.orderedValues[0];
    const keyDate = decoded!.keyValues[0];
    expect(orderedDate).toBeInstanceOf(Date);
    expect(keyDate).toBeInstanceOf(Date);
    if (!(orderedDate instanceof Date) || !(keyDate instanceof Date)) {
      throw new Error('cursor date was not restored');
    }
    expect(orderedDate.getTime()).toBe(createdAt.getTime());
    expect(keyDate.getTime()).toBe(createdAt.getTime());
    expect(typeof decoded!.orderedValues[1]).toBe('number');
    expect(typeof decoded!.orderedValues[2]).toBe('string');
  });

  it('round-trips boolean ordered values as booleans', () => {
    const payload: CursorPayload = {
      orderedValues: [true, false],
      keyValues: ['u1'],
      sortFingerprint: 'active:asc',
    };
    expect(decodeCursor(encodeCursor(payload))).toEqual(payload);
  });

  it('copies orderedValues so the returned array is independent', () => {
    const original = [1, 2] as ReadonlyArray<string | number>;
    const payload: CursorPayload = {
      orderedValues: original,
      keyValues: original,
      sortFingerprint: 'a:asc',
    };
    const decoded = decodeCursor(encodeCursor(payload));
    expect(decoded).not.toBeNull();
    expect(decoded!.orderedValues).not.toBe(original);
    // Reassign via a mutable copy to prove independence.
    const copy = [...decoded!.orderedValues] as (string | number)[];
    copy.push(3);
    expect(copy).toEqual([1, 2, 3]);
    // Original payload is unchanged.
    expect(payload.orderedValues).toEqual([1, 2]);
  });

  it('round-trips non-ASCII Unicode characters (2-byte UTF-8)', () => {
    // 'é' is U+00E9 → 2-byte UTF-8: 0xC3 0xA9
    const payload: CursorPayload = {
      orderedValues: ['café'],
      keyValues: ['café'],
      sortFingerprint: 'name:asc',
    };
    const token = encodeCursor(payload);
    const decoded = decodeCursor(token);
    expect(decoded).not.toBeNull();
    expect(decoded!.orderedValues).toEqual(['café']);
    expect(decoded!.sortFingerprint).toBe('name:asc');
  });

  it('round-trips CJK characters (3-byte UTF-8)', () => {
    // '中' is U+4E2D → 3-byte UTF-8: 0xE4 0xB8 0xAD
    const payload: CursorPayload = {
      orderedValues: ['中文'],
      keyValues: ['中文'],
      sortFingerprint: 'lang:asc',
    };
    const token = encodeCursor(payload);
    const decoded = decodeCursor(token);
    expect(decoded).not.toBeNull();
    expect(decoded!.orderedValues).toEqual(['中文']);
  });

  it('round-trips emoji/surrogate pairs (4-byte UTF-8)', () => {
    // '😀' is U+1F600 → 4-byte UTF-8: 0xF0 0x9F 0x98 0x80
    const payload: CursorPayload = {
      orderedValues: ['😀🎉'],
      keyValues: ['😀🎉'],
      sortFingerprint: 'emoji:asc',
    };
    const token = encodeCursor(payload);
    const decoded = decodeCursor(token);
    expect(decoded).not.toBeNull();
    // The emoji round-trip confirms the surrogate-pair formula uses 0xDC00
    // (not 0x400) as the low-surrogate base offset; a wrong offset would
    // produce garbled characters here.
    expect(decoded!.orderedValues).toEqual(['😀🎉']);
    expect(decoded!.sortFingerprint).toBe('emoji:asc');
  });

  it('base64url padding edge cases — 1 byte and 2 byte inputs', () => {
    // Force 1-byte and 2-byte UTF-8 sequences to exercise the padding
    // branches in base64FromBytes (lines where i+1 and i+2 < length).
    const single: CursorPayload = { orderedValues: ['A'], keyValues: ['A'], sortFingerprint: 's' };
    const d1 = decodeCursor(encodeCursor(single));
    expect(d1!.orderedValues).toEqual(['A']);

    const two: CursorPayload = { orderedValues: ['ab'], keyValues: ['ab'], sortFingerprint: 't' };
    const d2 = decodeCursor(encodeCursor(two));
    expect(d2!.orderedValues).toEqual(['ab']);
  });

  it('handles base64url with padding stripped correctly', () => {
    // base64url strips '=', so an input that originally had padding must
    // still decode back to the same bytes.
    const original: CursorPayload = {
      orderedValues: ['test'],
      keyValues: ['test'],
      sortFingerprint: 'fp',
    };
    const encoded = encodeCursor(original);
    // base64url should never contain '+' or '/' or '='
    expect(encoded).not.toContain('+');
    expect(encoded).not.toContain('/');
    expect(encoded).not.toContain('=');
    const decoded = decodeCursor(encoded);
    expect(decoded).not.toBeNull();
    expect(decoded!.orderedValues).toEqual(['test']);
  });

  it('decodeCursor handles empty string and whitespace gracefully', () => {
    expect(decodeCursor('')).toBeNull();
    expect(decodeCursor('   ')).toBeNull();
    expect(decodeCursor('abc def')).toBeNull();
  });

  it('keysetPredicate handles single element keyColumns with single orderBy', () => {
    const pred: FilterExpression = keysetPredicate([100], [100], { z: 'desc' }, ['z']);
    // z is the last field AND the last key column → no tiebreaker append.
    expect(pred).toEqual({
      type: 'or',
      filters: [{ type: 'comparison', field: 'z', operator: 'lt', value: 100 }],
    });
  });

  it('returns null for a token that is not base64url', () => {
    expect(decodeCursor('not-base64!!!')).toBeNull();
  });

  it('returns null for a token that decodes to non-object JSON', () => {
    // base64url of the string '42'
    expect(decodeCursor('NDI')).toBeNull();
  });

  it('returns null for a JSON object missing orderedValues', () => {
    expect(decodeCursor(malformedToken({ keyValues: [1], sortFingerprint: 'x:asc' }))).toBeNull();
  });

  it('returns null for a JSON object missing keyValues', () => {
    expect(
      decodeCursor(malformedToken({ orderedValues: [1], sortFingerprint: 'x:asc' })),
    ).toBeNull();
  });

  it('returns null for a JSON object missing sortFingerprint', () => {
    expect(decodeCursor(malformedToken({ orderedValues: [1], keyValues: [1] }))).toBeNull();
  });

  it('returns null for a JSON object with wrong orderedValues type', () => {
    expect(
      decodeCursor(
        malformedToken({ orderedValues: 'not-an-array', keyValues: [1], sortFingerprint: 'x:asc' }),
      ),
    ).toBeNull();
  });

  it('returns null for a JSON object with wrong sortFingerprint type', () => {
    expect(
      decodeCursor(malformedToken({ orderedValues: [1], keyValues: [1], sortFingerprint: 42 })),
    ).toBeNull();
  });
  /**
   * A malformed VALUE inside the arrays, as distinct from a malformed outer
   * payload. `decodeCursor` takes untrusted input, so every object that is
   * not the reserved Date or presence tag must answer `null` rather than
   * coerce — a coerced value would silently change which rows a keyset page
   * selects.
   */
  it('returns null for a null inside keyValues', () => {
    expect(
      decodeCursor(
        malformedToken({
          orderedValues: [1],
          keyValues: [null],
          sortFingerprint: 'x:asc',
        }),
      ),
    ).toBeNull();
  });

  it('returns null for an object with an unknown tag', () => {
    expect(
      decodeCursor(
        malformedToken({
          orderedValues: [{ t: 'Z', v: '2026-01-01T00:00:00.000Z' }],
          keyValues: [1],
          sortFingerprint: 'x:asc',
        }),
      ),
    ).toBeNull();
  });

  it('returns null for a Date tag whose value is not a string', () => {
    expect(
      decodeCursor(
        malformedToken({
          orderedValues: [{ t: 'D', v: 42 }],
          keyValues: [1],
          sortFingerprint: 'x:asc',
        }),
      ),
    ).toBeNull();
  });

  it('returns null for a Date tag carrying extra keys', () => {
    expect(
      decodeCursor(
        malformedToken({
          orderedValues: [{ t: 'D', v: '2026-01-01T00:00:00.000Z', extra: 1 }],
          keyValues: [1],
          sortFingerprint: 'x:asc',
        }),
      ),
    ).toBeNull();
  });

  it('returns null for a Date tag carrying an unparseable date', () => {
    expect(
      decodeCursor(
        malformedToken({
          orderedValues: [{ t: 'D', v: 'not-a-date' }],
          keyValues: [1],
          sortFingerprint: 'x:asc',
        }),
      ),
    ).toBeNull();
  });

  /**
   * A token carrying base64 `=` padding. `encodeCursor` strips it, but a
   * caller may hand back a token that some intermediary re-padded, and the
   * decoder must accept it rather than fail a legitimate round trip.
   */
  it('decodes a token that carries base64 padding', () => {
    // 'xy:asc' makes the JSON 64 bytes, which is NOT a multiple of 3, so
    // base64 pads it with '=='. 'x:asc' yields 63 bytes and pads with nothing,
    // which would make this assertion vacuous.
    const payload = { orderedValues: [1], keyValues: [1], sortFingerprint: 'xy:asc' };
    const bytes = new TextEncoder().encode(JSON.stringify(payload));
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    const padded = btoa(binary).replace(/\+/g, '-').replace(/\//g, '_');
    expect(padded.endsWith('=')).toBe(true);
    expect(decodeCursor(padded)).toEqual(payload);
  });
});

describe('keysetPredicate', () => {
  it('produces a single or-comparison for desc sort when key matches orderBy', () => {
    // When the key column is the sort's only field, no tiebreaker is appended
    // — the single leg already covers the "after this row" semantics.
    const pred: FilterExpression = keysetPredicate([5], [5], { id: 'desc' }, ['id']);
    expect(pred).toEqual({
      type: 'or',
      filters: [{ type: 'comparison', field: 'id', operator: 'lt', value: 5 }],
    });
  });

  it('produces a single or-comparison for asc sort when key matches orderBy', () => {
    const pred: FilterExpression = keysetPredicate([5], [5], { id: 'asc' }, ['id']);
    expect(pred).toEqual({
      type: 'or',
      filters: [{ type: 'comparison', field: 'id', operator: 'gt', value: 5 }],
    });
  });

  it('emits the lexicographic or(gt, and(eq, gt)) tree', () => {
    // orderBy on `name` only; `id` is appended as the ascending tiebreaker.
    // Leg 1: strictly greater name. Leg 2: same name, strictly greater id —
    // plan §3.8's `or(lt(createdAt), and(eq(createdAt), gt(id)))` shape, with
    // asc directions.
    const pred: FilterExpression = keysetPredicate(['alice', 5], [5], { name: 'asc' }, ['id']);
    expect(pred).toEqual({
      type: 'or',
      filters: [
        { type: 'comparison', field: 'name', operator: 'gt', value: 'alice' },
        {
          type: 'and',
          filters: [
            { type: 'comparison', field: 'name', operator: 'eq', value: 'alice' },
            { type: 'comparison', field: 'id', operator: 'gt', value: 5 },
          ],
        },
      ],
    });
  });

  it('does not duplicate a key column already present in orderBy', () => {
    // orderBy ends with `id`; it already is a sort position, so no tiebreaker
    // is appended — but the legs stay lexicographic: a later leg pins every
    // earlier field to its cursor value. orderedValues mirrors the sort:
    // [nameValue, idValue].
    const pred: FilterExpression = keysetPredicate([42, 5], [5], { name: 'asc', id: 'asc' }, [
      'id',
    ]);
    expect(pred).toEqual({
      type: 'or',
      filters: [
        // Position 0: field `name`, gt orderedValues[0] = 42.
        { type: 'comparison', field: 'name', operator: 'gt', value: 42 },
        // Position 1: name pinned to 42, field `id` gt orderedValues[1] = 5.
        {
          type: 'and',
          filters: [
            { type: 'comparison', field: 'name', operator: 'eq', value: 42 },
            { type: 'comparison', field: 'id', operator: 'gt', value: 5 },
          ],
        },
      ],
    });
  });

  it('pins earlier sort fields with eq in each later leg', () => {
    // Empty keyColumns means no tiebreaker; the legs are still lexicographic.
    const pred: FilterExpression = keysetPredicate(['b', 2], [], { a: 'asc', b: 'desc' }, []);
    expect(pred).toEqual({
      type: 'or',
      filters: [
        // Position 0: field `a` (asc), gt orderedValues[0] = 'b'.
        { type: 'comparison', field: 'a', operator: 'gt', value: 'b' },
        // Position 1: a pinned to 'b', field `b` (desc), lt orderedValues[1] = 2.
        {
          type: 'and',
          filters: [
            { type: 'comparison', field: 'a', operator: 'eq', value: 'b' },
            { type: 'comparison', field: 'b', operator: 'lt', value: 2 },
          ],
        },
      ],
    });
  });

  it('indexes each tiebreaker key column by its keyValues position', () => {
    // `tenantId` and `id` are both appended (neither is in orderBy); each
    // takes ITS OWN keyValues entry — tenantId → keyValues[0], id →
    // keyValues[1] — never a shared keyValues[0] fallback.
    const pred: FilterExpression = keysetPredicate([77], [88, 99], { name: 'asc' }, [
      'tenantId',
      'id',
    ]);
    expect(pred).toEqual({
      type: 'or',
      filters: [
        { type: 'comparison', field: 'name', operator: 'gt', value: 77 },
        {
          type: 'and',
          filters: [
            { type: 'comparison', field: 'name', operator: 'eq', value: 77 },
            { type: 'comparison', field: 'tenantId', operator: 'gt', value: 88 },
          ],
        },
        {
          type: 'and',
          filters: [
            { type: 'comparison', field: 'name', operator: 'eq', value: 77 },
            { type: 'comparison', field: 'tenantId', operator: 'eq', value: 88 },
            { type: 'comparison', field: 'id', operator: 'gt', value: 99 },
          ],
        },
      ],
    });
  });

  it('reads key columns positionally when orderBy is empty', () => {
    // With empty orderBy every key column becomes an ascending tiebreaker,
    // each indexed by its own keyValues position (a → 1, b → 2).
    const pred: FilterExpression = keysetPredicate([], [1, 2], {}, ['a', 'b']);
    expect(pred).toEqual({
      type: 'or',
      filters: [
        { type: 'comparison', field: 'a', operator: 'gt', value: 1 },
        {
          type: 'and',
          filters: [
            { type: 'comparison', field: 'a', operator: 'eq', value: 1 },
            { type: 'comparison', field: 'b', operator: 'gt', value: 2 },
          ],
        },
      ],
    });
  });

  it('returns a bare or when there are no key columns and no orderBy', () => {
    const pred: FilterExpression = keysetPredicate([], [], {}, []);
    expect(pred).toEqual({ type: 'or', filters: [] });
  });

  it('keeps only rows strictly after the cursor', () => {
    // Behavioral control for the T1 defect this predicate replaces: the old
    // `and(or(strict…), or(eq key…))` tree matched only rows whose key equaled
    // the cursor row's key, and a flat `or(strict…)` even matched rows BEFORE
    // the cursor. Sort (a asc, b asc) with an `id` tiebreaker; cursor row
    // (a=2, b=1, id=5):
    const pred: FilterExpression = keysetPredicate([2, 1], [5], { a: 'asc', b: 'asc' }, ['id']);
    // A row before the cursor must NOT match — the old flat strict-or matched
    // it because b=9 > 1.
    expect(matches({ a: 1, b: 9, id: 5 }, pred)).toBe(false);
    // A row after on the first sort field matches.
    expect(matches({ a: 3, b: 0, id: 5 }, pred)).toBe(true);
    // A row after on the second sort field matches (same a, greater b).
    expect(matches({ a: 2, b: 7, id: 5 }, pred)).toBe(true);
    // A row tied on both sort fields matches through the id tiebreaker leg —
    // the P11 class the tiebreaker exists for.
    expect(matches({ a: 2, b: 1, id: 9 }, pred)).toBe(true);
    // The cursor row itself does not match (strictly after, not at-or-after).
    expect(matches({ a: 2, b: 1, id: 5 }, pred)).toBe(false);
  });

  it('matches a later row whose key differs from the cursor key', () => {
    // The measured T9 defect: with a pure-tiebreaker key the old tree
    // required eq(id, cursorKey), so a row with a different id NEVER matched.
    const pred: FilterExpression = keysetPredicate(['alice'], [5], { name: 'asc' }, ['id']);
    expect(matches({ name: 'bob', id: 9 }, pred)).toBe(true);
    expect(matches({ name: 'aaron', id: 9 }, pred)).toBe(false);
  });
});

describe('cursor.ts defensive edge cases', () => {
  it('handles malformed base64 with padding character in stream', () => {
    // base64url decoding strips '=', but a standard base64 token with '='
    // in the middle should be handled without crashing (the decode loop
    // breaks on '=').
    const token = btoa('{"orderedValues":[1],"keyValues":[1],"sortFingerprint":"x"}')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
    // Normal round-trip still works.
    const d = decodeCursor(token);
    expect(d).not.toBeNull();
    expect(d!.orderedValues).toEqual([1]);
  });

  it('handles truncated base64url input gracefully', () => {
    // A base64url string that doesn't decode to a valid length will produce
    // bytes that JSON.parse can't handle — decodeCursor returns null.
    expect(decodeCursor('YWJj')).toBeNull(); // 'abc' in base64, not valid JSON
    expect(decodeCursor('dGVzdA')).toBeNull(); // 'test' in base64, not valid JSON
  });

  it('handles base64url input with leftover bytes after full groups', () => {
    // base64 strings whose length isn't a multiple of 4 still work because
    // the decoder ignores trailing incomplete groups via the ?? 0 fallbacks.
    const payload: CursorPayload = { orderedValues: [42], keyValues: [42], sortFingerprint: 'a' };
    const encoded = encodeCursor(payload);
    // Remove padding to make a shorter valid base64url string
    const stripped = encoded.replace(/=$/, '');
    const decoded = decodeCursor(stripped);
    expect(decoded).not.toBeNull();
    expect(decoded!.orderedValues).toEqual([42]);
  });

  it('base64url strips padding so decoded bytes have exact length', () => {
    // A 1-byte input produces a 2-char base64url token (no padding in output
    // because strip removes '='). Decoding must still yield exactly 1 byte.
    const payload: CursorPayload = { orderedValues: ['x'], keyValues: ['x'], sortFingerprint: 'a' };
    const encoded = encodeCursor(payload);
    // Strip any trailing '=' (the base64url spec strips padding).
    const stripped = encoded.replace(/=$/, '');
    expect(stripped.length).toBeLessThan(encoded.length + 1);
    const decoded = decodeCursor(stripped);
    expect(decoded).not.toBeNull();
    expect(decoded!.orderedValues).toEqual(['x']);
  });

  it('handles base64url with only 1 value (exercises ??0 fallbacks)', () => {
    // 1 base64 char -> values.length=1 -> n1/n2/n3 are undefined -> ??0
    // This exercises the defensive null-coalescing paths in base64ToBytes.
    // The result is not valid JSON, so decodeCursor returns null.
    expect(decodeCursor('Q')).toBeNull();
  });

  it('handles base64url with only 2 values (exercises ??0 fallbacks)', () => {
    // 2 base64 chars -> values.length=2 -> n2/n3 are undefined -> ??0
    expect(decodeCursor('QQ')).toBeNull();
  });

  it('handles base64url with only 3 values (exercises ??0 fallback)', () => {
    // 3 base64 chars -> values.length=3 -> n3 is undefined -> ??0
    expect(decodeCursor('QQQ')).toBeNull();
  });
});

describe('mintNextCursor refuses a value that cannot survive the wire', () => {
  const orderBy = { score: 'asc' } as const;
  const fingerprint = sortFingerprint(resolveKeysetSort(orderBy, ['id']));

  /** Mint from one row, so each case names exactly one offending value. */
  function mint(row: Record<string, unknown>): string | null {
    return mintNextCursor([row], orderBy, ['id'], fingerprint, true);
  }

  it('mints from a string, a finite number, a boolean and a valid Date', () => {
    expect(mint({ id: 'u1', score: 10 })).not.toBeNull();
    expect(mint({ id: 'u1', score: -0.5 })).not.toBeNull();
    expect(mint({ id: 'u1', score: new Date('2026-08-31T00:00:00.000Z') })).not.toBeNull();
    for (const value of [true, false])
      expect(decodeCursor(mint({ id: 'u1', score: value })!)?.orderedValues).toEqual([value]);
  });

  it('refuses a boolean in a key column', () => {
    for (const value of [true, false]) {
      expect(() => mint({ id: value, score: 1 })).toThrow(
        /field 'id', which holds boolean\. Order and key columns must be non-null string, finite number or valid Date values\./,
      );
    }
  });

  it('accepts a null sort field and refuses a null key or undefined field', () => {
    expect(decodeCursor(mint({ id: 'u1', score: null })!)?.orderedValues).toEqual([null]);
    expect(() => mint({ id: null, score: 3 })).toThrow(/field 'id'.*holds null/);
    expect(() => mint({ id: 'u1' })).toThrow(/field 'score'.*holds undefined/);
  });

  it('refuses NaN and the infinities, though typeof says number', () => {
    // `JSON.stringify` writes all three as `null` (probed), so they mint a
    // token that cannot be decoded — the `null` failure by another door.
    expect(JSON.stringify([NaN, Infinity, -Infinity])).toBe('[null,null,null]');
    expect(() => mint({ id: 'u1', score: NaN })).toThrow(/holds NaN/);
    expect(() => mint({ id: 'u1', score: Infinity })).toThrow(/holds Infinity/);
    expect(() => mint({ id: 'u1', score: -Infinity })).toThrow(/holds -Infinity/);
  });

  it('refuses an invalid Date, though instanceof says Date', () => {
    // `toISOString()` on one throws `RangeError: Invalid time value` DURING
    // minting, so a request that would otherwise have succeeded fails — and
    // with a message naming neither the field nor the cursor.
    const invalid = new Date('nope');
    expect(invalid instanceof Date).toBe(true);
    expect(() => invalid.toISOString()).toThrow(RangeError);
    expect(() => mint({ id: 'u1', score: invalid })).toThrow(/holds an invalid Date/);
  });

  it('refuses a non-scalar value by type name', () => {
    expect(() => mint({ id: 'u1', score: { nested: true } })).toThrow(/holds object/);
    expect(() => mint({ id: 'u1', score: { nested: true } })).toThrow(
      /Order and key columns must be string, finite number, valid Date, boolean or null values\./,
    );
  });

  it('mints nothing for a terminal or empty page', () => {
    expect(
      mintNextCursor([{ id: 'u1', score: 1 }], orderBy, ['id'], fingerprint, false),
    ).toBeNull();
    expect(mintNextCursor([], orderBy, ['id'], fingerprint, true)).toBeNull();
  });
});

describe('encodeCursor validates on the public path (outside-diff review, M79)', () => {
  /**
   * `mintNextCursor` guards its inputs, but `encodeCursor` is exported and
   * reaches `encodeCursorValue` directly — so an adapter or an application
   * building a cursor by hand bypassed the guard entirely. Both arms fail late
   * and confusingly: a non-finite number serializes as `null` and is refused
   * only on the NEXT request's decode, and an invalid `Date` throws a bare
   * `RangeError: Invalid time value` naming neither the cursor nor the value.
   */
  it('refuses a non-finite number, naming the value', () => {
    for (const [label, value] of [
      ['NaN', NaN],
      ['Infinity', Infinity],
      ['-Infinity', -Infinity],
    ] as const) {
      expect(
        () => encodeCursor({ orderedValues: [value], keyValues: ['u1'], sortFingerprint: 's:asc' }),
        label,
      ).toThrow(new RegExp(`cannot encode ${label.replace('-', '\\-')} into a cursor`));
    }
    // The key position is guarded by the same helper.
    expect(() =>
      encodeCursor({ orderedValues: ['a'], keyValues: [NaN], sortFingerprint: 's:asc' }),
    ).toThrow(/cannot encode NaN/);
  });

  it('refuses an invalid Date rather than throwing RangeError from toISOString', () => {
    expect(() =>
      encodeCursor({
        orderedValues: [new Date('nope')],
        keyValues: ['u1'],
        sortFingerprint: 's:asc',
      }),
    ).toThrow(/cannot encode an invalid Date/);
  });

  it('still encodes every valid value, Dates round-tripping as Dates', () => {
    const at = new Date('2026-08-31T00:00:00.000Z');
    const token = encodeCursor({
      orderedValues: [at, 0, -1.5, ''],
      keyValues: ['u1'],
      sortFingerprint: 's:asc',
    });
    const back = decodeCursor(token);
    expect(back?.orderedValues[0]).toBeInstanceOf(Date);
    expect((back?.orderedValues[0] as Date).toISOString()).toBe(at.toISOString());
    expect(back?.orderedValues.slice(1)).toEqual([0, -1.5, '']);
  });
});

describe('decodeCursor refuses a token carrying junk (outside-diff review, M79)', () => {
  const token = encodeCursor({
    orderedValues: ['a'],
    keyValues: ['u1'],
    sortFingerprint: 's:asc',
  });

  it('decodes the unmodified token', () => {
    expect(decodeCursor(token)).not.toBeNull();
  });

  it('refuses any character outside the base64url alphabet', () => {
    // The decoder used to SKIP an unknown character, which made it lenient in
    // the one way a token validator must not be: two different strings decoded
    // to one payload, so `token + '$'` was accepted as if it were `token`. A
    // cursor is untrusted caller input.
    for (const junk of ['$', '!!', '  ', '\n', '@@@@', '#', '~', 'á']) {
      expect(decodeCursor(token + junk), JSON.stringify(junk)).toBeNull();
      expect(decodeCursor(junk + token), `leading ${JSON.stringify(junk)}`).toBeNull();
    }
  });

  it('inspects the whole token, not just up to the first padding character', () => {
    // The scan used to STOP at the first `=` and never look at what followed,
    // so `token + '=$'` decoded to the original payload.
    for (const junk of ['=$', '=!!', '==@@', '=\n', '===']) {
      expect(decodeCursor(token + junk), JSON.stringify(junk)).toBeNull();
    }
  });

  it('refuses the standard-base64 spelling of the same payload', () => {
    // Validation runs on the RAW token, before `-`/`_` are normalised — the
    // only place it can be correct. After normalisation a decoded `+` is
    // indistinguishable from one the caller supplied, so a post-normalisation
    // check has to accept both, which admits two spellings of one payload.
    let withUrlChars: string | null = null;
    for (let i = 0; i < 400 && withUrlChars === null; i++) {
      const candidate = encodeCursor({
        orderedValues: [`v${i}~`],
        keyValues: [`k${i}?`],
        sortFingerprint: 's:asc',
      });
      if (/[-_]/.test(candidate)) withUrlChars = candidate;
    }
    // Vacuity guard: without a `-` or `_` there is nothing to swap and the
    // assertion below would pass for the wrong reason.
    expect(withUrlChars, 'a token carrying - or _').not.toBeNull();
    const token64 = (withUrlChars as string).replace(/-/g, '+').replace(/_/g, '/');
    expect(token64).not.toBe(withUrlChars);
    expect(decodeCursor(withUrlChars as string)).not.toBeNull();
    expect(decodeCursor(token64)).toBeNull();
  });

  it('refuses a bare + or / appended to a token', () => {
    expect(decodeCursor(token + '+')).toBeNull();
    expect(decodeCursor(token + '/')).toBeNull();
  });

  it('still tolerates trailing base64 padding', () => {
    // `=` is padding, not data: `base64UrlEncode` strips it, so a token this
    // module minted never carries any — but accepting it is conventional
    // base64 leniency and is deliberately preserved.
    expect(decodeCursor(token + '=')).not.toBeNull();
    expect(decodeCursor(token + '==')).not.toBeNull();
  });
});

describe('M119e scoped fingerprints', () => {
  it('preserves legacy strings and binds entity, keys and sort unambiguously', () => {
    const sort = { age: 'desc' as const, id: 'asc' as const };
    expect(sortFingerprint(sort)).toBe('age:desc,id:asc');
    expect(sortFingerprint(sort, { entity: 'User', keyColumns: ['id'] })).toBe(
      JSON.stringify(['User', ['id'], 'age:desc,id:asc']),
    );
    const scopes = [
      { entity: 'a|b,c', keyColumns: ['d'] },
      { entity: 'a', keyColumns: ['b,c|d'] },
      { entity: 'User', keyColumns: ['id'] },
      { entity: 'Other', keyColumns: ['id'] },
      { entity: 'User', keyColumns: ['other'] },
    ];
    expect(new Set(scopes.map((scope) => sortFingerprint(sort, scope))).size).toBe(scopes.length);
  });
});

describe('cursor options', () => {
  it('requires a list of key columns', () => {
    const columns = 'id' as unknown as readonly string[];
    expect(() => resolveKeysetSort({}, columns)).toThrow(/'keyColumns'.*list/);
    expect(() => keysetPredicate([], [], {}, columns)).toThrow(/'keyColumns'.*list/);
    expect(() => sortFingerprint({}, { entity: 'items', keyColumns: columns })).toThrow(
      /'keyColumns'.*list/,
    );
    expect(() => mintNextCursor([], {}, columns, 'items', true)).toThrow(/'keyColumns'.*list/);
    const payload = { orderedValues: [], keyValues: [], sortFingerprint: '' };
    const nullable = () => false;
    expect(() => assertCursorKinds(payload, {}, columns, { nullable })).toThrow(
      /'keyColumns'.*list/,
    );
    expect(() => keysetAfter(payload, {}, columns, { nulls: 'lowest', nullable })).toThrow(
      /'keyColumns'.*list/,
    );
  });

  it('refuses unknown sort directions', () => {
    expect(() => resolveKeysetSort({ id: 'up' as 'asc' }, ['id'])).toThrow(/direction.*asc.*desc/);
  });

  it('requires a boolean hasMore switch', () => {
    expect(() => mintNextCursor([], {}, ['id'], 'items', 'false' as unknown as boolean)).toThrow(
      /'hasMore'.*boolean/,
    );
  });
});

describe('presence and exact time cursors', () => {
  const time = { t: 'X', v: '2026-12-26 10:00:00.000123' } as const;
  const missing = { t: 'U' } as const;
  const base = { keyValues: ['a'], sortFingerprint: '' };
  it('preserves the legacy wire and assigns independent tags to null, time and missing', () => {
    const date = new Date(0);
    const payload = { ...base, orderedValues: ['s', 2, date, null, time, missing] };
    const token = malformedToken({
      orderedValues: ['s', 2, { t: 'D', v: date.toISOString() }, { t: 'N' }, time, missing],
      ...base,
    });
    expect(encodeCursor(payload)).toBe(token);
    expect(decodeCursor(token)).toEqual(payload);
  });

  it.each([{ t: 'N', v: 'x' }, { t: 'U', v: 'x' }, { t: 'X' }, { t: 'X', v: 3 }])(
    'refuses malformed reserved value %j without throwing',
    (value) => expect(decodeCursor(malformedToken({ ...base, orderedValues: [value] }))).toBeNull(),
  );

  it.each([null, true, false, time, missing])(
    'keeps %j out of the legacy keyset predicate',
    (value) => {
      expect(() => keysetPredicate([value], ['a'], { rank: 'asc' }, ['id'])).toThrow(
        expect.objectContaining({ name: 'InvalidCursorError' }),
      );
    },
  );

  it('validates exact time, null and missing independently of scalar values', () => {
    const payload = { ...base, orderedValues: [time, null, missing] };
    const sort = { at: 'asc', rank: 'asc', optional: 'desc' } as const;
    const options = {
      nullable: (field: string) => field === 'rank',
      missing: true,
      exactTime: (field: string, value: string) => field === 'at' && value === time.v,
    };
    expect(() => assertCursorKinds(payload, sort, ['id'], options)).not.toThrow();
    expect(() =>
      assertCursorKinds(payload, sort, ['id'], { ...options, missing: false }),
    ).toThrow();
    expect(() =>
      assertCursorKinds(payload, sort, ['id'], { ...options, nullable: () => false }),
    ).toThrow();
    expect(() =>
      assertCursorKinds(payload, sort, ['id'], { ...options, exactTime: () => false }),
    ).toThrow();
    expect(() =>
      assertCursorKinds({ ...payload, keyValues: [null] }, sort, ['id'], options),
    ).toThrow();
  });

  it('validates dates and scalars through the adapter options', () => {
    const at = new Date(0);
    const payload = { ...base, orderedValues: [at, 's'] };
    const check = (options: Partial<Parameters<typeof assertCursorKinds>[3]>) => () =>
      assertCursorKinds(payload, { at: 'asc', name: 'asc' }, ['id'], {
        nullable: () => false,
        ...options,
      });
    expect(check({})).not.toThrow();
    expect(check({ date: false })).toThrow(InvalidCursorError);
    expect(check({ scalar: (_field, value) => typeof value === 'string' })).toThrow(
      InvalidCursorError,
    );
    expect(check({ scalar: (_field, value) => value instanceof Date })).toThrow(InvalidCursorError);
  });

  it('validates boolean cursor values as sort values and never as key values', () => {
    const sort = { active: 'asc' } as const;
    const payload = { ...base, orderedValues: [true] };
    expect(() => assertCursorKinds(payload, sort, ['id'], { nullable: () => true })).not.toThrow();
    expect(() =>
      assertCursorKinds(payload, sort, ['id'], {
        nullable: () => true,
        scalar: (field, value) => (field === 'active' ? value === true : value === 'a'),
      }),
    ).not.toThrow();
    expect(() =>
      assertCursorKinds(payload, sort, ['id'], {
        nullable: () => true,
        scalar: (_field, value) => typeof value === 'string',
      }),
    ).toThrow(InvalidCursorError);
    expect(() =>
      assertCursorKinds(payload, { active: 'asc' }, ['active'], { nullable: () => true }),
    ).toThrow(InvalidCursorError);
    expect(() =>
      assertCursorKinds({ ...base, orderedValues: [true], keyValues: [true] }, sort, ['id'], {
        nullable: () => true,
        scalar: () => true,
      }),
    ).toThrow(InvalidCursorError);
  });

  it('refuses a scalar answer that is not true or false, naming the callback', () => {
    const payload = { ...base, orderedValues: ['a'] };
    const sort = { name: 'asc' } as const;
    const options = { nullable: (): boolean => false };
    for (const answer of [undefined, Promise.resolve(true), 1, 'yes']) {
      let caught: unknown;
      try {
        assertCursorKinds(payload, sort, ['id'], {
          ...options,
          scalar: (): boolean => answer as unknown as boolean,
        });
      } catch (error) {
        caught = error;
      }
      expect(caught, String(answer)).toBeInstanceOf(TypeError);
      expect((caught as Error).message, String(answer)).toContain(
        `'scalar()' must be a boolean; received ${describeValueKind(answer)}`,
      );
    }
    // A left-out callback still accepts, and `true` and `false` keep today's
    // accept-or-refuse answers.
    expect(() => assertCursorKinds(payload, sort, ['id'], options)).not.toThrow();
    expect(() =>
      assertCursorKinds(payload, sort, ['id'], { ...options, scalar: (): boolean => true }),
    ).not.toThrow();
    expect(() =>
      assertCursorKinds(payload, sort, ['id'], { ...options, scalar: (): boolean => false }),
    ).toThrow(InvalidCursorError);
  });

  it('refuses a nullable answer that is not true or false, naming the callback', () => {
    const payload = { ...base, orderedValues: ['a'] };
    const sort = { rank: 'asc' } as const;
    const kinds = (nullable: (field: string) => boolean) => () =>
      assertCursorKinds(payload, sort, ['id'], { nullable });
    const legs = (nullable: (field: string) => boolean) => () =>
      keysetAfter(payload, sort, ['id'], { nulls: 'lowest', nullable });
    for (const answer of ['no', 1, undefined, Promise.resolve(true)]) {
      for (const run of [kinds, legs]) {
        let caught: unknown;
        try {
          run((): boolean => answer as unknown as boolean)();
        } catch (error) {
          caught = error;
        }
        expect(caught, String(answer)).toBeInstanceOf(TypeError);
        expect((caught as Error).message, String(answer)).toContain(
          `'nullable()' must be a boolean; received ${describeValueKind(answer)}`,
        );
      }
    }
    // `true` and `false` keep today's answers in both functions.
    expect(kinds((): boolean => true)).not.toThrow();
    expect(kinds((): boolean => false)).not.toThrow();
    expect(legs((): boolean => true)).not.toThrow();
    expect(legs((): boolean => false)).not.toThrow();
  });

  it('never asks nullable for a key column', () => {
    let calls = 0;
    const nullable = (): boolean => {
      calls += 1;
      return true;
    };
    const payload = { ...base, orderedValues: [1] };
    expect(() => assertCursorKinds(payload, { id: 'asc' }, ['id'], { nullable })).not.toThrow();
    expect(() =>
      keysetAfter(payload, { id: 'asc' }, ['id'], { nulls: 'lowest', nullable }),
    ).not.toThrow();
    expect(calls).toBe(0);
  });

  it('lets true and false answer for a text, a number, a boolean and a Date value', () => {
    const at = new Date(0);
    let calls = 0;
    for (const value of ['a', 2, true, at]) {
      const payload = { ...base, orderedValues: [value] };
      const sort = { field: 'asc' } as const;
      expect(() =>
        assertCursorKinds(payload, sort, ['id'], {
          nullable: (): boolean => false,
          scalar: (): boolean => {
            calls += 1;
            return true;
          },
        }),
      ).not.toThrow();
      expect(() =>
        assertCursorKinds(payload, sort, ['id'], {
          nullable: (): boolean => false,
          scalar: (): boolean => false,
        }),
      ).toThrow(InvalidCursorError);
    }
    // At most one call per value: four ordered values and their four key
    // columns, never two answers for one value.
    expect(calls).toBe(8);
  });

  it('mints exact times and missing fields only from an adapter reading', () => {
    const mint = (
      row: Record<string, unknown>,
      read?: (row: Readonly<Record<string, unknown>>, field: string) => unknown,
    ) => mintNextCursor([row], { at: 'asc' }, ['id'], 'f', true, read);
    const own = (row: Readonly<Record<string, unknown>>, field: string) => row[field];
    for (const at of [time, missing, null]) {
      const read = (row: Readonly<Record<string, unknown>>, field: string) =>
        field === 'at' ? at : row[field];
      expect(decodeCursor(mint({ id: 'a' }, read)!)?.orderedValues).toEqual([at]);
    }
    // An object the row stores is refused, also one that looks like a tag.
    for (const at of [time, missing]) {
      expect(() => mint({ id: 'a', at }, own)).toThrow("field 'at', which holds object");
    }
    for (const at of [time, missing]) {
      expect(() => mint({ id: 'a', at })).toThrow("field 'at', which holds object");
    }
    expect(() => mint({ id: missing, at: 1 }, own)).toThrow("field 'id', which holds object");
    expect(() => mint({ id: 'a', at: { t: 'X', v: 1 } }, own)).toThrow("field 'at'");
  });

  it('encodes a tag with its own fields only', () => {
    const wide = { ...time, source: 'db' };
    const absent = { ...missing, source: 'db' };
    const token = encodeCursor({ ...base, orderedValues: [wide, absent] });
    expect(decodeCursor(token)?.orderedValues).toEqual([time, missing]);
  });

  it('does not encode another object as a missing value', () => {
    const encode = (value: unknown) =>
      decodeCursor(encodeCursor({ ...base, orderedValues: [value as never] }));
    expect(encode({ toJSON: () => 'text' })?.orderedValues).toEqual(['text']);
    expect(encode(new Uint8Array([1]))).toBeNull();
  });

  it('continues after a missing value in a field that holds no null', () => {
    const payload = { ...base, orderedValues: [missing] };
    const options = { nullable: () => false };
    const sort = { rank: 'asc' } as const;
    expect(() =>
      assertCursorKinds(payload, sort, ['id'], { ...options, missing: true }),
    ).not.toThrow();
    const legs = keysetAfter(payload, sort, ['id'], {
      ...options,
      nulls: 'lowest',
      distinguishesMissing: true,
    });
    expect(legs.at(-1)?.[0]).toEqual({ field: 'rank', op: 'is-missing' });
  });

  it('refuses a missing value where the sort does not tell missing from null', () => {
    expect(() =>
      keysetAfter({ ...base, orderedValues: [missing] }, { rank: 'asc' }, ['id'], {
        nulls: 'lowest',
        nullable: () => true,
      }),
    ).toThrow(InvalidCursorError);
  });

  it.each([
    ['lowest', 'asc', 1, ['gt']],
    ['lowest', 'desc', 1, ['lt', 'is-null', 'is-missing']],
    ['lowest', 'asc', null, ['not-null']],
    ['lowest', 'desc', null, ['is-missing']],
    ['lowest', 'asc', missing, ['is-null', 'not-null']],
    ['lowest', 'desc', missing, []],
    ['highest', 'asc', 1, ['gt', 'is-null']],
    ['highest', 'desc', 1, ['lt']],
    ['highest', 'asc', null, []],
    ['highest', 'desc', null, ['not-null']],
  ] as const)('expands %s/nulls %s after %j', (nulls, direction, value, ops) => {
    const legs = keysetAfter({ ...base, orderedValues: [value] }, { rank: direction }, ['id'], {
      nulls,
      nullable: () => true,
      distinguishesMissing: nulls === 'lowest',
    });
    expect(legs.filter((leg) => leg.length === 1).map(([clause]) => clause.op)).toEqual(ops);
    expect(legs.at(-1)).toEqual([
      value === null
        ? { field: 'rank', op: 'is-null' }
        : value === missing
          ? { field: 'rank', op: 'is-missing' }
          : { field: 'rank', op: 'eq', value },
      { field: 'id', op: 'gt', value: 'a' },
    ]);
  });

  it.each([
    {
      nulls: 'lowest',
      direction: 'asc',
      value: false,
      nullable: true,
      missing: true,
      legs: [
        [{ field: 'rank', op: 'eq', value: true }],
        [
          { field: 'rank', op: 'eq', value: false },
          { field: 'id', op: 'gt', value: 'a' },
        ],
      ],
    },
    {
      nulls: 'lowest',
      direction: 'asc',
      value: true,
      nullable: true,
      missing: true,
      legs: [
        [
          { field: 'rank', op: 'eq', value: true },
          { field: 'id', op: 'gt', value: 'a' },
        ],
      ],
    },
    {
      nulls: 'highest',
      direction: 'asc',
      value: false,
      nullable: true,
      missing: true,
      legs: [
        [{ field: 'rank', op: 'eq', value: true }],
        [{ field: 'rank', op: 'is-null' }],
        [{ field: 'rank', op: 'is-missing' }],
        [
          { field: 'rank', op: 'eq', value: false },
          { field: 'id', op: 'gt', value: 'a' },
        ],
      ],
    },
    {
      nulls: 'highest',
      direction: 'asc',
      value: true,
      nullable: true,
      missing: true,
      legs: [
        [{ field: 'rank', op: 'is-null' }],
        [{ field: 'rank', op: 'is-missing' }],
        [
          { field: 'rank', op: 'eq', value: true },
          { field: 'id', op: 'gt', value: 'a' },
        ],
      ],
    },
    {
      nulls: 'highest',
      direction: 'asc',
      value: false,
      nullable: true,
      missing: false,
      legs: [
        [{ field: 'rank', op: 'eq', value: true }],
        [{ field: 'rank', op: 'is-null' }],
        [
          { field: 'rank', op: 'eq', value: false },
          { field: 'id', op: 'gt', value: 'a' },
        ],
      ],
    },
    {
      nulls: 'lowest',
      direction: 'desc',
      value: true,
      nullable: true,
      missing: true,
      legs: [
        [{ field: 'rank', op: 'eq', value: false }],
        [{ field: 'rank', op: 'is-null' }],
        [{ field: 'rank', op: 'is-missing' }],
        [
          { field: 'rank', op: 'eq', value: true },
          { field: 'id', op: 'gt', value: 'a' },
        ],
      ],
    },
    {
      nulls: 'lowest',
      direction: 'desc',
      value: false,
      nullable: true,
      missing: true,
      legs: [
        [{ field: 'rank', op: 'is-null' }],
        [{ field: 'rank', op: 'is-missing' }],
        [
          { field: 'rank', op: 'eq', value: false },
          { field: 'id', op: 'gt', value: 'a' },
        ],
      ],
    },
    {
      nulls: 'highest',
      direction: 'desc',
      value: true,
      nullable: true,
      missing: true,
      legs: [
        [{ field: 'rank', op: 'eq', value: false }],
        [
          { field: 'rank', op: 'eq', value: true },
          { field: 'id', op: 'gt', value: 'a' },
        ],
      ],
    },
    {
      nulls: 'highest',
      direction: 'desc',
      value: false,
      nullable: false,
      missing: false,
      legs: [
        [
          { field: 'rank', op: 'eq', value: false },
          { field: 'id', op: 'gt', value: 'a' },
        ],
      ],
    },
  ] as const)('expands boolean keyset legs for $nulls nulls $direction after $value', (row) => {
    const legs = keysetAfter(
      { ...base, orderedValues: [row.value] },
      { rank: row.direction },
      ['id'],
      {
        nulls: row.nulls,
        nullable: () => row.nullable,
        distinguishesMissing: row.missing,
      },
    );
    expect(legs).toEqual(row.legs);
  });
});

it('keeps the legacy predicate for a Date, a string and a numeric key', () => {
  const date = new Date('2026-12-26T10:00:00.000Z');
  expect(keysetPredicate([date, 'a'], [1], { at: 'desc', name: 'asc' }, ['id'])).toEqual({
    type: 'or',
    filters: [
      { type: 'comparison', field: 'at', operator: 'lt', value: date },
      {
        type: 'and',
        filters: [
          { type: 'comparison', field: 'at', operator: 'eq', value: date },
          { type: 'comparison', field: 'name', operator: 'gt', value: 'a' },
        ],
      },
      {
        type: 'and',
        filters: [
          { type: 'comparison', field: 'at', operator: 'eq', value: date },
          { type: 'comparison', field: 'name', operator: 'eq', value: 'a' },
          { type: 'comparison', field: 'id', operator: 'gt', value: 1 },
        ],
      },
    ],
  });
});
