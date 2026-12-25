import { describe, expect, it } from 'vitest';
import { sweepExpired } from '../../src/stores/sweep-expired.ts';

const expired = (value: number): boolean => value === 0;

describe('sweepExpired', () => {
  it('hands every expired key to the delete callback and nothing else', () => {
    const map = new Map([
      ['a', 0],
      ['b', 1],
      ['c', 0],
    ]);
    const removed: string[] = [];
    expect(
      sweepExpired(map, 3, expired, (key) => {
        removed.push(key);
        map.delete(key);
      }),
    ).toBe(1_024);
    expect(removed).toEqual(['a', 'c']);
    expect([...map.keys()]).toEqual(['b']);
  });

  it('deletes from the map itself without a callback, and only at the threshold', () => {
    const map = new Map([
      ['a', 0],
      ['b', 1],
    ]);
    expect(sweepExpired(map, 3, expired)).toBe(3);
    expect(map.size).toBe(2);
    sweepExpired(map, 2, expired);
    expect([...map.keys()]).toEqual(['b']);
  });
});
