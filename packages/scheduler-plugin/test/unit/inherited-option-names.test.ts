import { expect, it } from 'vitest';
import { checkJob } from '../../src/options.ts';

/** Options whose old name is a getter on the prototype, as a configuration class has it. */
function inheriting(oldName: string, own: object): never {
  const base = Object.defineProperty({}, oldName, { get: () => 5 });
  return Object.assign(Object.create(base), own) as never;
}

it('refuses an inherited retry delay', () => {
  const retry = inheriting('delay', { limit: 1, delayMs: 1, backoff: 'fixed' });
  expect(() => checkJob('report', () => {}, { retry })).toThrow('retry.delayMs');
});
