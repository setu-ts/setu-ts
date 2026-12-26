import { describe, expect, it } from 'vitest';

import { tenantClaimMatches } from '../../src/utils/tenant-claim.ts';

describe('tenantClaimMatches', () => {
  it.each([
    ['acme', 'acme', true],
    ['acme', 'globex', false],
    ['42', '42', true],
    [42, '42', true],
    [0, '0', true],
    [Number.MAX_SAFE_INTEGER, '9007199254740991', true],
    [42, '43', false],
    [2 ** 53, '9007199254740992', false],
    [-1, '-1', false],
    [-0, '0', false],
    [1.5, '1.5', false],
    [NaN, 'NaN', false],
    [Infinity, 'Infinity', false],
    [true, 'true', false],
    [null, 'null', false],
    [undefined, 'undefined', false],
    [['acme'], 'acme', false],
    [[42], '42', false],
    ['', '', false],
  ])('claim %j on tenant %j: %j', (claim, id, expected) => {
    expect(tenantClaimMatches({ tid: claim }, 'tid', { id })).toBe(expected);
  });

  it.each([{}, { tid: undefined }, { tid: 2 ** 53 }, { tid: 'acme' }])(
    'refuses %j on a tenant whose id is missing',
    (claims) => {
      // What a resolver written without types answers for a row that lacks the column.
      expect(tenantClaimMatches(claims, 'tid', {} as { id: string })).toBe(false);
    },
  );

  it('refuses a token without the claim on a tenant', () => {
    expect(tenantClaimMatches({}, 'tid', { id: 'acme' })).toBe(false);
  });

  it.each([42, 'acme', null])('without a tenant, refuses a token carrying %j', (claim) => {
    expect(tenantClaimMatches({ tid: claim }, 'tid', undefined)).toBe(false);
  });

  it('without a tenant, accepts a token that does not carry the claim', () => {
    expect(tenantClaimMatches({}, 'tid', undefined)).toBe(true);
    expect(tenantClaimMatches({}, 'constructor', undefined)).toBe(true);
  });
});
