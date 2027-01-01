import { describe, expect, it } from 'vitest';
import type { IPlugin, IResilienceService } from '@setu-ts/common';
import { ResiliencePlugin } from '../../src/plugin/resilience-plugin.ts';
import { createFakeContext } from '../fixtures/fake-context.ts';
import manifest from '../../deno.json' with { type: 'json' };
import { INVALID_BREAKER_POLICIES } from '../fixtures/breaker-policies.ts';
import { breakerPolicyRangeError } from '@setu-ts/common';

it.each(INVALID_BREAKER_POLICIES)(
  'refuses invalid default breaker %s at construction',
  (_label, policy) => {
    const { registeredServices } = createFakeContext();
    expect(() => ResiliencePlugin({ defaultCircuitBreaker: policy })).toThrow(
      breakerPolicyRangeError(policy)!,
    );
    expect(registeredServices.size).toBe(0);
  },
);

it('registers a valid rate default', () => {
  const { ctx, registeredServices } = createFakeContext();
  ResiliencePlugin({
    defaultCircuitBreaker: {
      failureRateThreshold: 65,
      minimumCalls: 7,
      windowMs: 1000,
      resetTimeoutMs: 500,
    },
  }).register(ctx);
  expect(registeredServices.size).toBe(1);
});

describe('ResiliencePlugin', () => {
  it('returns an IPlugin with the correct shape', () => {
    const plugin: IPlugin = ResiliencePlugin();
    expect(plugin.name).toBe('resilience-plugin');
    expect(plugin.version).toBe(manifest.version);
    expect(plugin.provides).toEqual(['resilience']);
    expect(plugin.priority).toBe(500);
  });

  it('register() registers an IResilienceService under the resilience token', () => {
    const plugin = ResiliencePlugin();
    const { ctx, registeredServices } = createFakeContext();
    plugin.register(ctx);

    expect(registeredServices.has('resilience')).toBe(true);
    const service = registeredServices.get('resilience') as IResilienceService;
    expect(typeof service.wrap).toBe('function');
  });

  it('registers no health indicator and no onClose hook', () => {
    const plugin = ResiliencePlugin();
    const { ctx, registeredHealth, closeCallbacks } = createFakeContext();
    plugin.register(ctx);

    expect(registeredHealth.size).toBe(0);
    expect(closeCallbacks.length).toBe(0);
  });

  it('passes default policies through to the registered service', async () => {
    const plugin = ResiliencePlugin({
      defaultRetry: { limit: 2, delayMs: 5, backoff: 'fixed' },
    });
    const { ctx, registeredServices } = createFakeContext();
    plugin.register(ctx);

    const service = registeredServices.get('resilience') as IResilienceService;
    let calls = 0;
    const guarded = service.wrap(
      () => {
        calls++;
        return calls < 2 ? Promise.reject(new Error('boom')) : Promise.resolve('ok');
      },
      { retry: true },
    );
    expect(await guarded()).toBe('ok');
    expect(calls).toBe(2);
  });
});

it('refuses a defaultBulkhead with maxConcurrent below 1 at construction', () => {
  const { registeredServices } = createFakeContext();
  expect(() => ResiliencePlugin({ defaultBulkhead: { maxConcurrent: 0 } })).toThrow(
    'ResiliencePlugin.defaultBulkhead: maxConcurrent must be a safe integer of at least 1, or Infinity',
  );
  expect(registeredServices.size).toBe(0);
});

it.each([
  { limit: 0, delayMs: 0 },
  { limit: 1, delayMs: -1 },
  { limit: NaN, delayMs: 0 },
])('M131b 3.12 rejects invalid defaultRetry at construction: %j', (policy) => {
  const { registeredServices } = createFakeContext();
  expect(() => ResiliencePlugin({ defaultRetry: { ...policy, backoff: 'fixed' } })).toThrow(
    RangeError,
  );
  expect(registeredServices.size).toBe(0);
});
