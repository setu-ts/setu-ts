import { describe, expect, it } from 'vitest';
import { usablePrincipal } from '../../src/index.ts';
import type { IPrincipal } from '../../src/index.ts';

describe('usablePrincipal', () => {
  it('answers the same object when its id is a non-empty string', () => {
    for (const id of ['u1', '0', ' ', 'x'.repeat(100_000)]) {
      const user = { id };
      expect(usablePrincipal(user)).toBe(user);
    }
  });

  it.each([
    undefined,
    null,
    'alice',
    7,
    [],
    {},
    { id: undefined },
    { id: null },
    { id: '' },
    { id: 42 },
    { id: ['u1'] },
  ])('answers undefined for %j', (value) => {
    expect(usablePrincipal(value as unknown as IPrincipal)).toBeUndefined();
  });
});
