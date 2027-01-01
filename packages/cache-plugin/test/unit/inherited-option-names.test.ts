import { expect, it } from 'vitest';
import { CachePlugin } from '../../src/plugin/cache-plugin.ts';

/** Options whose old name is a getter on the prototype, as a configuration class has it. */
function inheriting(oldName: string, own: object): never {
  const base = Object.defineProperty({}, oldName, { get: () => 5 });
  return Object.assign(Object.create(base), own) as never;
}

it('refuses an inherited defaultTtl', () => {
  expect(() =>
    CachePlugin({ store: 'memory', options: inheriting('defaultTtl', { maxSize: 10 }) }),
  ).toThrow("renamed to 'defaultTtlSeconds'");
});
