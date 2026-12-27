import { describe, expect, it } from 'vitest';

import { WriteAttempts } from '../../src/services/write-attempts.ts';

describe('WriteAttempts', () => {
  const fail = (error: unknown) => () => Promise.reject(error as Error);

  it('tells whether the write succeeded, and logs the first failure of each outage', async () => {
    const lines: unknown[] = [];
    const warn = (_message: string, meta: unknown): void => void lines.push(meta);
    const attempts = new WriteAttempts();
    expect(await attempts.run('set', () => Promise.resolve(), warn)).toBe(true);
    expect(await attempts.run('set', fail(new TypeError('the key')), warn)).toBe(false);
    expect(await attempts.run('delete', fail('text'), warn)).toBe(false);
    expect(await attempts.run('set', () => Promise.resolve(), warn)).toBe(true);
    expect(await attempts.run('delete', fail('text'), warn)).toBe(false);
    expect(lines).toEqual([
      { operation: 'set', error: 'TypeError' },
      { operation: 'delete', error: 'string' },
    ]);
  });

  it('survives a write that throws at once, a missing logger and a failing one', async () => {
    const attempts = new WriteAttempts();
    const thrown = (): Promise<void> => {
      throw new Error('now');
    };
    expect(await attempts.run('set', thrown, undefined)).toBe(false);
    const again = new WriteAttempts();
    expect(
      await again.run('set', thrown, () => {
        throw new Error('logger');
      }),
    ).toBe(false);
  });
});
