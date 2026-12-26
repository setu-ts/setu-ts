import { describe, expect, it } from 'vitest';
import { modulusBits } from '../../src/utils/rsa-size.ts';

describe('modulusBits', () => {
  it.each<[readonly number[], number]>([
    [[], 0],
    [[0, 0], 0],
    [[1], 1],
    [[0x80], 8],
    [[0, 0, 0x7f, 0xff], 15],
    [[0xff, 0], 16],
  ])('reads %j as %d bits', (bytes, bits) => {
    expect(modulusBits(Uint8Array.from(bytes))).toBe(bits);
  });
});
