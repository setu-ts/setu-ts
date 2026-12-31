import { describe, expect, it } from 'vitest';
import { lowerBound } from '../../src/application/body-bound.ts';

describe('lowerBound', () => {
  it.each([
    [undefined, undefined, undefined],
    [10, undefined, 10],
    [undefined, 10, 10],
    [10, 20, 10],
    [20, 10, 10],
  ])('of %s and %s is %s', (current, incoming, expected) => {
    expect(lowerBound(current, incoming)).toBe(expected);
  });
});
