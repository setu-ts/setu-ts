import { describe, expect, it } from 'vitest';
import { familyOfTokenId } from '../../src/services/refresh-family.ts';

describe('familyOfTokenId', () => {
  it.each([
    ['family.token', 'family'],
    ['family.token.more', 'family'],
    ['issued-before-families', 'issued-before-families'],
    ['', ''],
  ])('reads %j as %j', (jti, family) => {
    expect(familyOfTokenId(jti)).toBe(family);
  });
});
