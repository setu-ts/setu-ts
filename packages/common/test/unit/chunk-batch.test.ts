/**
 * M149 D8 (plan §3.17 R6) — `chunkBatch`, the ONE batch splitter every broker's
 * `subscribeBatch` routes a delivery through (in `messaging-plugin` and
 * `cloudflare-plugin` alike, M149 I6). It enforces `maxSize` on any delivery
 * that arrives larger, so the 250-message split into 100 + 100 + 50 is one
 * implementation, not five.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { chunkBatch } from '../../src/index.ts';

describe('chunkBatch (R6)', () => {
  it('splits a 250-message delivery into 100 + 100 + 50', () => {
    const items = Array.from({ length: 250 }, (_, index) => index);

    const chunks = chunkBatch(items, 100);

    expect(chunks.map((chunk) => chunk.length)).toEqual([100, 100, 50]);
    // Order is delivery order: the chunks concatenate to the input.
    expect(chunks.flat()).toEqual(items);
  });

  it('returns one chunk for a delivery of exactly maxSize or fewer', () => {
    expect(chunkBatch([1, 2, 3], 3)).toEqual([[1, 2, 3]]);
    expect(chunkBatch([1, 2], 3)).toEqual([[1, 2]]);
  });

  it('yields no chunks for an empty delivery, so the handler never sees an empty batch', () => {
    expect(chunkBatch([], 100)).toEqual([]);
  });

  it('never produces an empty chunk for any size above zero', () => {
    for (const maxSize of [1, 7, 1000]) {
      const items = Array.from({ length: 37 }, (_, index) => index);
      const chunks = chunkBatch(items, maxSize);
      expect(chunks.every((chunk) => chunk.length > 0 && chunk.length <= maxSize)).toBe(true);
      expect(chunks.flat()).toEqual(items);
    }
  });

  it('refuses a maxSize that is not a whole number of at least 1, instead of dropping items or looping', () => {
    for (const maxSize of [Number.NaN, 0, -1, 0.5, Number.POSITIVE_INFINITY]) {
      expect(() => chunkBatch([1, 2, 3], maxSize)).toThrow(RangeError);
    }
  });
});

it('refuses text given as the items list', () => {
  expect(() => chunkBatch('items' as unknown as readonly string[], 3)).toThrow(/'items'.*list/);
});
