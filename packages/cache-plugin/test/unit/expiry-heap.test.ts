import { describe, expect, it } from 'vitest';

import type { Expiring } from '../../src/utils/expiry-heap.ts';
import { ExpiryHeap } from '../../src/utils/expiry-heap.ts';

const item = (expiresAt: number): Expiring => ({ expiresAt, removed: false });

describe('ExpiryHeap', () => {
  it('gives entries back in the order they end, and none before its time', () => {
    const heap = new ExpiryHeap<Expiring>();
    const ends = Array.from({ length: 200 }, (_, i) => (i * 7_919) % 1_009);
    for (const end of ends) heap.push(item(end));
    const out: number[] = [];
    for (let next = heap.popExpired(500); next !== undefined; next = heap.popExpired(500)) {
      out.push(next.expiresAt);
    }
    const due = ends.filter((end) => out.includes(end)).sort((a, b) => a - b);
    expect(out).toEqual(due);
    expect(out.every((end) => end <= 500)).toBe(true);
    expect(heap.size).toBe(200 - out.length);
    expect(heap.popExpired(499)).toBeUndefined();
  });

  it('skips removed entries, and drops them when it is compacted', () => {
    const heap = new ExpiryHeap<Expiring>();
    const items = [3, 1, 2, 5, 4].map(item);
    for (const each of items) heap.push(each);
    items[1]!.removed = true;
    items[3]!.removed = true;
    heap.compact();
    expect(heap.size).toBe(3);
    items[2]!.removed = true;
    expect(heap.popExpired(10)?.expiresAt).toBe(3);
    expect(heap.popExpired(10)?.expiresAt).toBe(4);
    expect(heap.popExpired(10)).toBeUndefined();
  });
});
