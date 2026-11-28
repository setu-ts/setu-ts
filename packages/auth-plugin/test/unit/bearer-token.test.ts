/**
 * One bearer-token reader (M143l fix round 3, H2): the issuer strategy and the
 * plugin's audience recorder parse the header with the same helper.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import { bearerTokenOf } from '../../src/strategies/bearer-token.ts';

describe('bearerTokenOf', () => {
  it('accepts a lower-case scheme', () => {
    expect(bearerTokenOf('bearer abc.def.ghi', 'bearer')).toBe('abc.def.ghi');
  });

  it('accepts a mixed-case header scheme and a mixed-case configured scheme', () => {
    expect(bearerTokenOf('Bearer abc.def.ghi', 'bearer')).toBe('abc.def.ghi');
    expect(bearerTokenOf('bEaReR abc.def.ghi', 'BEARER')).toBe('abc.def.ghi');
  });

  it('refuses two spaces', () => {
    expect(bearerTokenOf('Bearer  abc.def.ghi', 'bearer')).toBeUndefined();
  });

  it('refuses a missing token', () => {
    expect(bearerTokenOf('Bearer', 'bearer')).toBeUndefined();
    expect(bearerTokenOf('Bearer ', 'bearer')).toBeUndefined();
    expect(bearerTokenOf(null, 'bearer')).toBeUndefined();
  });

  it('refuses the wrong scheme', () => {
    expect(bearerTokenOf('Basic abc.def.ghi', 'bearer')).toBeUndefined();
  });
});
