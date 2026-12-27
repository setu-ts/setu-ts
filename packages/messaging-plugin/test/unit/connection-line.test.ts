import { describe, expect, it } from 'vitest';
import { connectionLine } from '../../src/plugin/connection-line.ts';
import { resolveDrainTimeoutMs } from '../../src/plugin/drain.ts';
import { resolveKafkaRetry, resolveNatsRetry } from '../../src/brokers/consumer-retry.ts';
import { CustomBrokerMissingError, MessagingPlugin } from '../../src/index.ts';

describe('the line logged after connecting', () => {
  it.each([
    [{ url: 'amqp://broker:5672' }, ' at amqp://broker:5672'],
    [{ url: 'amqp://app:s3cret@broker:5672/orders?key=s3cret' }, ' at amqp://broker:5672'],
    [{ url: 'redis://:s3cret@cache' }, ' at redis://cache'],
    [{ url: 'nats:4222' }, ' at nats:4222'],
    [{ url: 'app:s3cret@nats:4222' }, ' at nats:4222'],
    [{ brokers: ['k1:9092', 'k2:9092'] }, ' at k1:9092, k2:9092'],
    [{ url: 'redis://:s3/cret@cache:6379' }, ' at (address not shown)'],
    [{ url: 'redis://user:12/s3cret@cache:6379' }, ' at (address not shown)'],
    [{ url: 'redis://user:12?s3cret@cache:6379' }, ' at (address not shown)'],
    [{ url: '://s3cret' }, ' at (address not shown)'],
    [{ client: {}, url: 'amqp://app:s3cret@broker' }, ' through the given client'],
    [{}, ''],
    [{ url: '' }, ''],
  ])('for %o', (options, expected) => {
    const line = connectionLine('messaging-plugin', 'kind', options);
    expect(line).toBe(`messaging-plugin: connected to kind${expected}`);
    expect(line).not.toContain('cret');
  });
});

describe('options checked when the plugin is created', () => {
  it('refuses a custom broker without an instance', () => {
    for (const options of [{ broker: 'custom' }, { broker: 'custom', instance: null }]) {
      expect(() => MessagingPlugin(options as never)).toThrow(CustomBrokerMissingError);
    }
    expect(new CustomBrokerMissingError()).toMatchObject({
      name: 'CustomBrokerMissingError',
      message: expect.stringContaining('`instance`'),
    });
  });

  it.each([-1, 1.5, NaN, Infinity, 2_147_483_648, '5'])('refuses drainTimeoutMs %o', (value) => {
    expect(() => MessagingPlugin({ drainTimeoutMs: value as number })).toThrow(RangeError);
    expect(() => MessagingPlugin({ drainTimeoutMs: value as number })).toThrow(/drainTimeoutMs/);
  });

  it('resolves drainTimeoutMs', () => {
    expect(resolveDrainTimeoutMs(undefined)).toBe(5_000);
    expect(resolveDrainTimeoutMs(0)).toBe(0);
    expect(resolveDrainTimeoutMs(2_147_483_647)).toBe(2_147_483_647);
  });

  it.each([
    ['KafkaBroker', resolveKafkaRetry],
    ['NatsBroker', resolveNatsRetry],
  ])('gives %s the shared retry defaults and bounds', (name, resolve) => {
    expect(resolve()).toEqual({
      retry: true,
      maxAttempts: 5,
      delaysMs: [1_000, 5_000, 30_000, 120_000],
      isRetryable: undefined,
    });
    expect(resolve(false).retry).toBe(false);
    expect(resolve({ delaysMs: [2_147_483_647] }).delaysMs).toEqual([2_147_483_647]);
    expect(() => resolve({ delaysMs: [2_147_483_648] })).toThrow(new RegExp(`^${name}`));
  });
});
