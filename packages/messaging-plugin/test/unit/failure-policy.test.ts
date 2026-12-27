import { describe, expect, it, vi } from 'vitest';
import {
  deadLetterHeaders,
  deadLetterReason,
  isFinalFailure,
  isFailureHeader,
  retryDelay,
  UnreadableMessageError,
} from '../../src/brokers/failure-policy.ts';
import type { ResolvedConsumerRetry } from '../../src/brokers/consumer-retry.ts';
import { IntegrationEventRejectedError } from '../../src/index.ts';

const policy = (isRetryable?: (error: unknown) => boolean): ResolvedConsumerRetry => ({
  retry: true,
  maxAttempts: 3,
  delaysMs: [10, 20],
  isRetryable,
});

describe('isFinalFailure', () => {
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  const rejected = new IntegrationEventRejectedError({
    reason: 'parse',
    topic: 't',
    expectedType: 'e',
    expectedVersion: 1,
    detail: 'invalid',
  });

  it.each<[string, unknown, ((error: unknown) => boolean) | undefined, boolean]>([
    ['a body that cannot be read', new UnreadableMessageError(new Error('x')), () => true, true],
    ['an event its contract refuses', rejected, () => true, true],
    ['an error nobody classifies', new Error('x'), undefined, false],
    ['one the application calls final', new Error('x'), () => false, true],
    ['one it calls retryable', new Error('x'), () => true, false],
    ['a classifier that answers nothing', new Error('x'), (() => undefined) as never, false],
    ['a value that cannot be inspected', revoked.proxy, () => false, true],
  ])('%s', (_label, error, isRetryable, final) => {
    const report = vi.fn();
    expect(isFinalFailure(error, policy(isRetryable), report)).toBe(final);
    expect(report).not.toHaveBeenCalled();
  });

  it('counts the failure as retryable when the classifier throws, and reports that', () => {
    const report = vi.fn();
    const broken = policy(() => {
      throw new Error('classifier');
    });
    expect(isFinalFailure(new Error('x'), broken, report)).toBe(false);
    expect(report).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('classifier'));
  });
});

it('repeats the last delay', () => {
  expect([1, 2, 3, 9].map((attempt) => retryDelay(policy(), attempt))).toEqual([10, 20, 20, 20]);
});

describe('the headers of a dead-lettered copy', () => {
  it('name the topic, the attempts and the error', () => {
    expect(deadLetterHeaders('orders', 3, new TypeError('boom'))).toEqual({
      'x-setu-attempts': '3',
      'x-setu-topic': 'orders',
      'x-setu-error': 'TypeError: boom',
    });
  });

  it('hold at most 1 KiB of the error, cut between characters', () => {
    const reason = deadLetterReason(new Error('é'.repeat(2_000)));
    expect(new TextEncoder().encode(reason).length).toBeLessThanOrEqual(1024);
    expect(reason).toMatch(/^Error: é+$/u);
  });

  it('are recognised whatever their case', () => {
    expect(
      ['x-setu-topic', 'X-Setu-Error', 'trace', 'x-setu-ordering-key'].map(isFailureHeader),
    ).toEqual([true, true, false, false]);
  });
});
