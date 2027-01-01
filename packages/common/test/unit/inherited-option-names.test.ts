import { expect, it } from 'vitest';
import { breakerPolicyRangeError, createBreakerWindow } from '../../src/services/breaker-window.ts';
import { retryDelayFor } from '../../src/services/retry-delay.ts';

/** Options whose old name is a getter on the prototype, as a configuration class has it. */
function inheriting(oldName: string, own: object): never {
  const base = Object.defineProperty({}, oldName, { get: () => 5 });
  return Object.assign(Object.create(base), own) as never;
}

it.each([
  ['timeout', 'windowMs'],
  ['resetTimeout', 'resetTimeoutMs'],
])('refuses an inherited breaker %s', (oldName, newName) => {
  const policy = inheriting(oldName, { threshold: 1, windowMs: 10, resetTimeoutMs: 10 });
  expect(breakerPolicyRangeError(policy)?.message).toContain(newName);
  expect(() => createBreakerWindow(policy, () => 0)).toThrow(newName);
});

it.each([
  ['delay', 'delayMs'],
  ['maxDelay', 'maxDelayMs'],
])('refuses an inherited retry %s', (oldName, newName) => {
  expect(() => retryDelayFor(inheriting(oldName, { delayMs: 1 }), 1)).toThrow(newName);
});
