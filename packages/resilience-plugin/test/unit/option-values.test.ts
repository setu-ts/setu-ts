/**
 * The resilience policies, read through the shared checks by the plugin and by
 * `wrap` and `policy`.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { ILogger, RetryPolicy, WrapOptions } from '@setu-ts/common';

import { ResiliencePlugin } from '../../src/index.ts';
import type { ResiliencePluginOptions } from '../../src/index.ts';
import { ResilienceService } from '../../src/services/resilience-service.ts';
import { FakeRuntime } from '../fixtures/fake-runtime.ts';
import {
  ODD_VALUE_MARKER,
  oddValues,
  refusedValues,
} from '../../../common/test/fixtures/odd-values.ts';

/** How one options member is read, and what it accepts. */
interface Checked {
  readonly kind: Parameters<typeof refusedValues>[0];
  /** An accepted value. */
  readonly control: unknown;
  readonly build: (value: unknown) => unknown;
  /** Labels of odd values accepted beyond the check's own. */
  readonly accept?: readonly string[];
  /** Labels among the check's accepted values that are refused here. */
  readonly refuseAlso?: readonly string[];
  /** The member's name in the message, when it differs. */
  readonly named?: string;
}

/** A member with no check here, and why. */
type Case = Checked | { readonly skip: string };

function make(entry: { make: () => unknown }): unknown {
  const value = entry.make();
  if (value instanceof Promise) void value.catch(() => undefined);
  return value;
}

function messageOf(build: () => unknown): string | undefined {
  try {
    build();
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** One interface's members: each accepts its control and refuses every other odd value. */
function optionCases<T>(title: string, cases: Record<keyof Required<T>, Case>): void {
  describe(title, () => {
    for (const [member, row] of Object.entries<Case>(cases)) {
      if ('skip' in row) continue;
      const refused = [
        ...refusedValues(row.kind, row.accept),
        ...oddValues.filter(({ label }) => row.refuseAlso?.includes(label) === true),
      ];
      it(`${member} accepts a correct value`, () => {
        expect(messageOf(() => row.build(row.control))).toBeUndefined();
      });
      it.each(refused)(`${member} refuses $label`, (entry) => {
        const message = messageOf(() => row.build(make(entry)));
        expect(message).toContain(row.named ?? member);
        expect(message).not.toContain(ODD_VALUE_MARKER);
      });
    }
  });
}

const breaker = { threshold: 2, windowMs: 1000, resetTimeoutMs: 1000 };
const retry: RetryPolicy = { limit: 3, delayMs: 0, backoff: 'fixed' };
const bulkhead = { maxConcurrent: 1 };
const defaults: ResiliencePluginOptions = {
  defaultCircuitBreaker: breaker,
  defaultRetry: retry,
  defaultBulkhead: bulkhead,
};
const plugin = (member: string) => (value: unknown) => ResiliencePlugin({ [member]: value });
// A switch or a policy: both booleans are accepted besides an object.
const switches = ['undefined', 'true', 'false'];

optionCases<ResiliencePluginOptions>('ResiliencePlugin options', {
  defaultCircuitBreaker: {
    kind: 'object',
    control: breaker,
    build: plugin('defaultCircuitBreaker'),
    accept: ['undefined'],
  },
  defaultRetry: {
    kind: 'object',
    control: retry,
    build: plugin('defaultRetry'),
    accept: ['undefined'],
  },
  defaultBulkhead: {
    kind: 'object',
    control: bulkhead,
    build: plugin('defaultBulkhead'),
    accept: ['undefined'],
  },
});

describe.each(['wrap', 'policy'] as const)('%s', (entry) => {
  const build = (member: string) => (value: unknown) => {
    const service = new ResilienceService(new FakeRuntime(), defaults);
    const options = { [member]: value } as WrapOptions;
    return entry === 'wrap'
      ? service.wrap(() => Promise.resolve(1), options)
      : service.policy(options);
  };

  optionCases<WrapOptions>('options', {
    circuitBreaker: {
      kind: 'object',
      control: breaker,
      build: build('circuitBreaker'),
      accept: switches,
    },
    retry: { kind: 'object', control: retry, build: build('retry'), accept: switches },
    bulkhead: { kind: 'object', control: bulkhead, build: build('bulkhead'), accept: switches },
    timeoutMs: {
      kind: 'number',
      control: 1000,
      build: build('timeoutMs'),
      accept: ['undefined'],
      refuseAlso: ['zero', 'negative'],
    },
  });
});

it.each(refusedValues('func'))('wrap refuses the function $label', (odd) => {
  const service = new ResilienceService(new FakeRuntime());
  expect(messageOf(() => service.wrap(make(odd) as () => Promise<void>))).toContain(
    "'wrap function'",
  );
});

describe('the answer of retryOn', () => {
  /** Runs a call that always fails twice through one policy. */
  async function run(answer: () => unknown): Promise<{ calls: number; warnings: string[] }> {
    const warnings: string[] = [];
    const logger = {
      warn: (message: string) => void warnings.push(message),
      debug: () => {},
    } as unknown as ILogger;
    const policy = new ResilienceService(new FakeRuntime(), undefined, logger).policy({
      retry: { ...retry, retryOn: answer as () => boolean },
    });
    let calls = 0;
    for (let round = 0; round < 2; round++) {
      await expect(
        policy.execute(() => {
          calls++;
          return Promise.reject(new Error('failed'));
        }),
      ).rejects.toThrow('failed');
    }
    return { calls, warnings };
  }

  it.each([
    ['true', () => true, 6],
    ['a promise of true', () => Promise.resolve(true), 6],
    ['false', () => false, 2],
    ['a promise of false', () => Promise.resolve(false), 2],
  ])('%s decides whether the call is repeated', async (_label, answer, calls) => {
    expect(await run(answer)).toEqual({ calls, warnings: [] });
  });

  it.each([
    ['text', () => 'yes'],
    ['nothing', () => undefined],
    ['a promise of a number', () => Promise.resolve(1)],
  ])('%s stops the call and is reported once per policy', async (_label, answer) => {
    const { calls, warnings } = await run(answer);
    expect(calls).toBe(2);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('retryOn');
  });

  it('is asked on the policy object that holds it', async () => {
    const seen: unknown[] = [];
    const options = {
      ...retry,
      retryOn(this: unknown) {
        seen.push(this);
        return false;
      },
    };
    const service = new ResilienceService(new FakeRuntime(), { defaultRetry: options });
    const call = service.wrap(() => Promise.reject(new Error('failed')), { retry: true });
    await expect(call()).rejects.toThrow('failed');
    expect(seen).toEqual([options]);
  });
});

it('refuses the old per-attempt timeout in wrap and policy', () => {
  const service = new ResilienceService(new FakeRuntime());
  const options = { timeoutMs: 10, timeout: undefined };
  expect(() => service.wrap(() => Promise.resolve(1), options)).toThrow(/timeout.*timeoutMs/);
  expect(() => service.policy(options)).toThrow(/timeout.*timeoutMs/);
});

it.each([
  ['delay', 'delayMs'],
  ['maxDelay', 'maxDelayMs'],
])('refuses retired retry key %s in defaults and per-call options', (oldName, newName) => {
  const options = { limit: 2, delayMs: 10, backoff: 'fixed' as const, [oldName]: undefined };
  const service = new ResilienceService(new FakeRuntime());
  const message = new RegExp(`${oldName}.*${newName}`);
  expect(() => ResiliencePlugin({ defaultRetry: options })).toThrow(message);
  expect(() => service.policy({ retry: options })).toThrow(message);
});

it.each([
  ['timeout', 'windowMs'],
  ['resetTimeout', 'resetTimeoutMs'],
])('refuses retired breaker key %s in defaults and per-call options', (oldName, newName) => {
  const options = { threshold: 2, windowMs: 100, resetTimeoutMs: 10, [oldName]: undefined };
  const service = new ResilienceService(new FakeRuntime());
  const message = new RegExp(`${oldName}.*${newName}`);
  expect(() => ResiliencePlugin({ defaultCircuitBreaker: options })).toThrow(message);
  expect(() => service.policy({ circuitBreaker: options })).toThrow(message);
});
