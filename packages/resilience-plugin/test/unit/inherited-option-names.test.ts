import { expect, it } from 'vitest';
import { ResiliencePlugin } from '../../src/plugin/resilience-plugin.ts';
import { ResilienceService } from '../../src/services/resilience-service.ts';
import { FakeRuntime } from '../fixtures/fake-runtime.ts';

/** Options whose old name is a getter on the prototype, as a configuration class has it. */
function inheriting(oldName: string, own: object): never {
  const base = Object.defineProperty({}, oldName, { get: () => 5 });
  return Object.assign(Object.create(base), own) as never;
}

const breaker = { threshold: 1, windowMs: 10, resetTimeoutMs: 10 };
const retry = { limit: 2, delayMs: 1, backoff: 'fixed' };

it.each([
  ['timeout', 'timeoutMs', (name: string) => inheriting(name, {})],
  ['timeout', 'windowMs', (name: string) => ({ circuitBreaker: inheriting(name, breaker) })],
  [
    'resetTimeout',
    'resetTimeoutMs',
    (name: string) => ({ circuitBreaker: inheriting(name, breaker) }),
  ],
  ['delay', 'delayMs', (name: string) => ({ retry: inheriting(name, retry) })],
  ['maxDelay', 'maxDelayMs', (name: string) => ({ retry: inheriting(name, retry) })],
])('refuses an inherited %s, naming %s, in wrap and policy', (oldName, newName, build) => {
  const service = new ResilienceService(new FakeRuntime());
  expect(() => service.policy(build(oldName))).toThrow(`renamed to '${newName}'`);
  expect(() => service.wrap(() => Promise.resolve(1), build(oldName))).toThrow(
    `renamed to '${newName}'`,
  );
});

it('refuses inherited old names in the plugin defaults', () => {
  expect(() => ResiliencePlugin({ defaultRetry: inheriting('maxDelay', retry) })).toThrow(
    'maxDelayMs',
  );
  expect(() => ResiliencePlugin({ defaultCircuitBreaker: inheriting('timeout', breaker) })).toThrow(
    'windowMs',
  );
});
