/**
 * Tests for the urlencoded form body rewrite (`form-bytes.ts`).
 *
 * Every case reads its pairs through the runtime's own form parser before and
 * after the rewrite and requires them equal, entry by entry and in order, and
 * requires the rewritten bytes to hold no bare pair after the first.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';

import { withEqualsSigns } from '../../src/handler/form-bytes.ts';

const URLENCODED = 'application/x-www-form-urlencoded';
const MULTIPART = 'multipart/form-data; boundary="application/x-www-form-urlencoded"';
const encoder = new TextEncoder();

/** `count` distinct bare pair names, joined with `&`. */
function barePad(count: number): string {
  return Array.from({ length: count }, (_, index) => `b${index}`).join('&');
}

/** Counts the bare pairs after the first, the way the rewrite counts them. */
function barePairsAfterFirst(bytes: Uint8Array): number {
  let bare = 0;
  let first = true;
  let hasEquals = false;
  let start = 0;
  for (let index = 0; index <= bytes.length; index++) {
    const byte = index === bytes.length ? 38 : bytes[index];
    if (byte === 61) {
      hasEquals = true;
    } else if (byte === 38) {
      if (!first && index > start && !hasEquals) bare++;
      first = false;
      start = index + 1;
      hasEquals = false;
    }
  }
  return bare;
}

/** The body's pairs, in order, through the runtime's own form parser. */
async function formEntries(bytes: Uint8Array): Promise<[string, FormDataEntryValue][]> {
  // Cast to `BodyInit` as the callers do: a `Uint8Array` is a valid body, but
  // its `ArrayBufferLike` generic does not line up with `BufferSource`.
  const form = await new Response(bytes as BodyInit, {
    headers: { 'content-type': URLENCODED },
  }).formData();
  return [...form];
}

describe('withEqualsSigns', () => {
  // 1001 bare padding pairs sit inside every case body, so each one passes the
  // rewrite limit.
  const cases: readonly (readonly [string, string])[] = [
    ['repeats of a name', `dup=1&dup=2&${barePad(1001)}`],
    ['percent-escaped names', `%41=%31&%42&${barePad(1001)}`],
    ['plus signs', `a+b=c+d&${barePad(1001)}`],
    ['empty pairs inside', `x=1&&&y=2&${barePad(1001)}`],
    ['a leading question mark', `?a=1&${barePad(1001)}`],
    ['a leading BOM', `\uFEFFa=1&${barePad(1001)}`],
    ['a bare first pair', `first&${barePad(1001)}`],
    ['an empty first pair', `&a=1&${barePad(1001)}`],
    ['a bare last pair', `a=1&${barePad(1001)}&lastbare`],
    ['a trailing ampersand', `a=1&${barePad(1001)}&`],
    ['bare and valued pairs mixed', `a=1&bare&b=2&bare2&${barePad(1001)}`],
    ['a value holding an equals', `a=b=c&${barePad(1001)}`],
    ['non-ASCII bytes', `name=väl&väg=1&${barePad(1001)}`],
  ];

  for (const [name, body] of cases) {
    it(`rewrites ${name} so the runtime reads the same pairs`, async () => {
      const bytes = encoder.encode(body);
      const rewritten = await withEqualsSigns(bytes, URLENCODED);
      expect(rewritten).not.toBe(bytes);
      await expect(formEntries(rewritten)).resolves.toEqual(await formEntries(bytes));
      expect(barePairsAfterFirst(rewritten)).toBe(0);
    });
  }

  it('returns the same body object at 1000 bare pairs after the first', async () => {
    const bytes = encoder.encode(`a=1&${barePad(1000)}`);
    await expect(withEqualsSigns(bytes, URLENCODED)).resolves.toBe(bytes);
  });

  it('rewrites 1001 bare pairs after the first', async () => {
    const bytes = encoder.encode(`a=1&${barePad(1001)}`);
    const rewritten = await withEqualsSigns(bytes, URLENCODED);
    expect(rewritten).not.toBe(bytes);
    expect(rewritten.byteLength).toBe(bytes.byteLength + 1001);
    await expect(formEntries(rewritten)).resolves.toEqual(await formEntries(bytes));
  });

  it.each([['application/json'], [MULTIPART], [null]])(
    'returns the same body object for content-type %j with 1001 bare pairs',
    async (contentType) => {
      const bytes = encoder.encode(`a=1&${barePad(1001)}`);
      await expect(withEqualsSigns(bytes, contentType)).resolves.toBe(bytes);
    },
  );

  it('rewrites a content type whose listed types the runtime reads as urlencoded', async () => {
    const bytes = encoder.encode(`a=1&${barePad(1001)}`);
    const rewritten = await withEqualsSigns(bytes, 'text/plain, application/x-www-form-urlencoded');
    expect(rewritten).not.toBe(bytes);
    await expect(formEntries(rewritten)).resolves.toEqual(await formEntries(bytes));
  });

  it('never counts or changes the first pair', async () => {
    const bytes = encoder.encode(`barefirst&${barePad(1001)}`);
    const rewritten = await withEqualsSigns(bytes, URLENCODED);
    expect(rewritten).not.toBe(bytes);
    // The first pair keeps its exact bytes: nothing was inserted before it.
    expect([...rewritten.subarray(0, 'barefirst&'.length)]).toEqual([
      ...bytes.subarray(0, 'barefirst&'.length),
    ]);
    expect(rewritten.byteLength).toBe(bytes.byteLength + 1001);
  });
});
