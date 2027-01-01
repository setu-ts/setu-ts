import { expect, it } from 'vitest';
import { createClient } from '../../src/sdk.ts';

/** Options whose old name is a getter on the prototype, as a configuration class has it. */
function inheriting(oldName: string, own: object): never {
  const base = Object.defineProperty({}, oldName, { get: () => 5 });
  return Object.assign(Object.create(base), own) as never;
}

it.each([
  ['delay', 'delayMs', 'retry'],
  ['maxDelay', 'maxDelayMs', 'retry'],
  ['timeout', 'windowMs', 'circuitBreaker'],
  ['resetTimeout', 'resetTimeoutMs', 'circuitBreaker'],
])('refuses an inherited %s, naming %s', (oldName, newName, option) => {
  const own =
    option === 'retry'
      ? { limit: 2, delayMs: 1, backoff: 'fixed' }
      : { threshold: 1, windowMs: 10, resetTimeoutMs: 10 };
  expect(() =>
    createClient({ baseUrl: 'http://localhost', [option]: inheriting(oldName, own) }),
  ).toThrow(`renamed to '${newName}'`);
});
