/** The rarer turns of one Kafka subscription: stops, lost memberships and moved partitions. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BatchMessage } from '@setu-ts/common';
import { deadLetterHeaders } from '../../src/brokers/failure-policy.ts';
import { deadRecord, isMissingForGood } from '../../src/brokers/kafka-dead-topic.ts';
import { KafkaDelivery } from '../../src/brokers/kafka-delivery.ts';
import type {
  KafkaBatchRecord,
  KafkaDeliveryOptions,
  KafkaEachBatchPage,
} from '../../src/brokers/kafka-delivery.ts';
import { clockRuntime } from '../fixtures/clock-runtime.ts';

const record = (offset: number, value = `${offset}`): KafkaBatchRecord => ({
  key: null,
  value: new TextEncoder().encode(value),
  timestamp: '0',
  offset: `${offset}`,
});

let clock: ReturnType<typeof clockRuntime>;
let wanted: boolean;
const handle = vi.fn<(items: readonly BatchMessage<unknown>[]) => Promise<void>>();
const publishCopy = vi.fn<KafkaDeliveryOptions['publishCopy']>();
const [pause, resume, warn, error] = [vi.fn(), vi.fn(), vi.fn(), vi.fn()];

const create = (
  policy: Partial<NonNullable<KafkaDeliveryOptions['policy']>> = {},
  maxSize = 1,
): KafkaDelivery =>
  new KafkaDelivery({
    topic: 'orders',
    groupId: 'workers',
    maxSize,
    kind: 'message',
    policy: { retry: true, maxAttempts: 5, delaysMs: [100], isRetryable: undefined, ...policy },
    deadTopic: 'orders.dead.workers',
    clock: clock.runtime,
    logger: { warn, error, info: vi.fn() } as unknown as KafkaDeliveryOptions['logger'],
    read: ({ value }) => ({
      message: JSON.parse(new TextDecoder().decode(value!)) as unknown,
      metadata: {} as BatchMessage<unknown>['metadata'],
    }),
    handle,
    publishCopy,
    pause,
    resume,
    isWanted: () => wanted,
    track: (work) => work,
  });

const page = (...messages: KafkaBatchRecord[]) => ({
  batch: { topic: 'orders', partition: 0, messages },
  resolveOffset: vi.fn<KafkaEachBatchPage['resolveOffset']>(),
  heartbeat: vi.fn<KafkaEachBatchPage['heartbeat']>(() => Promise.resolve()),
  commitOffsetsIfNecessary: vi.fn<KafkaEachBatchPage['commitOffsetsIfNecessary']>(() =>
    Promise.resolve(),
  ),
  isStale: () => false,
  isRunning: () => true,
});

beforeEach(() => {
  vi.resetAllMocks();
  clock = clockRuntime();
  wanted = true;
  handle.mockResolvedValue();
  publishCopy.mockResolvedValue(undefined);
});

describe('one Kafka subscription', () => {
  it('counts from one again for a message after one that another member settled', async () => {
    const delivery = create();
    handle.mockRejectedValue(new Error('boom'));
    await delivery.page(page(record(5)));
    await clock.advance(100);
    await delivery.page(page(record(5)));
    await clock.advance(100);
    await delivery.page(page(record(6)));
    const attempts = warn.mock.calls.map(([line]) => /attempt (\d)/.exec(String(line))![1]);
    expect(attempts).toEqual(['1', '2', '1']);
  });

  it('without a dead-letter topic hands over no message beside an unreadable one', async () => {
    const delivery = create({ retry: false }, 2);
    const fetched = page(record(1), record(2, 'not json'));
    await delivery.page(fetched);
    expect(handle).not.toHaveBeenCalled();
    expect(fetched.resolveOffset).not.toHaveBeenCalled();
    expect(pause).toHaveBeenCalledExactlyOnceWith(0);
    expect(warn.mock.calls.join()).toContain('UnreadableMessageError');
  });

  it('that lost its membership leaves the copy to the next fetch, without the handler', async () => {
    const delivery = create({ maxAttempts: 1 });
    const running = Promise.withResolvers<void>();
    handle.mockReturnValueOnce(running.promise);
    const lost = page(record(1));
    lost.heartbeat.mockRejectedValue(new Error('rebalancing'));
    const ended = expect(delivery.page(lost)).rejects.toThrow('rebalancing');
    await clock.advance(1_000);
    running.reject(new Error('boom'));
    await ended;
    expect(publishCopy).not.toHaveBeenCalled();
    await delivery.page(page(record(1)));
    expect(publishCopy).toHaveBeenCalledOnce();
    expect(handle).toHaveBeenCalledOnce();
  });

  it.each([1, 5])('no longer wanted keeps nothing of a failure: %d attempts', async (max) => {
    const delivery = create({ maxAttempts: max });
    handle.mockImplementation(() => {
      wanted = false;
      return Promise.reject(new Error('boom'));
    });
    const fetched = page(record(1), record(2));
    await delivery.page(fetched);
    expect(fetched.resolveOffset).not.toHaveBeenCalled();
    expect(publishCopy).not.toHaveBeenCalled();
    expect(clock.timerCount()).toBe(0);
    await expect(delivery.page(page(record(1)))).rejects.toThrow('released this consumer');
  });

  it('sends no heartbeat after its handler, also when one was still on its way', async () => {
    const delivery = create();
    const beat = Promise.withResolvers<void>();
    const running = Promise.withResolvers<void>();
    handle.mockReturnValueOnce(running.promise);
    const fetched = page(record(1));
    fetched.heartbeat.mockReturnValueOnce(beat.promise);
    const done = delivery.page(fetched);
    await clock.advance(1_000);
    running.resolve();
    await done;
    beat.resolve();
    await clock.advance(5_000);
    // The one of the timer, and the one after the message.
    expect(fetched.heartbeat).toHaveBeenCalledTimes(2);
    expect(clock.timerCount()).toBe(0);
  });
});

it('writes a header without a value as an empty one, which kafkajs can send', () => {
  const original = {
    ...record(1),
    headers: { none: null, list: ['a', null], gone: undefined, 'X-Setu-Error': 'old' },
  };
  expect(deadRecord(original, {}).headers).toEqual({ none: '', list: ['a', ''] });
});

it('keeps only the header values kafkajs can send', () => {
  const original = { ...record(1), headers: { list: [() => {}, 'a'] } };
  expect(deadRecord(original as never, {}).headers['list']).toEqual(['a']);
});

describe('a message near the size limit', () => {
  // kafkajs wraps the broker's answer in its retry error.
  const tooLarge = (): Error =>
    new Error('retries exceeded', {
      cause: Object.assign(new Error('too large'), { type: 'MESSAGE_TOO_LARGE' }),
    });

  it('is dead-lettered without the headers about its failure, and the partition goes on', async () => {
    const delivery = create({ maxAttempts: 1 });
    handle.mockRejectedValueOnce(new Error('boom'));
    publishCopy.mockRejectedValueOnce(tooLarge());
    const original = { ...record(1), headers: { trace: 'abc', 'x-setu-topic': 'old' } };
    const fetched = page(original, record(2));
    await delivery.page(fetched);
    expect(publishCopy.mock.calls.map(([, copy]) => Object.keys(copy.headers))).toEqual([
      ['trace', 'x-setu-attempts', 'x-setu-topic', 'x-setu-error'],
      ['trace'],
    ]);
    expect(fetched.resolveOffset.mock.calls).toEqual([['1'], ['2']]);
    expect(error.mock.calls).toEqual([
      [expect.stringMatching(/dead-lettered.*attempts 1.*lacks headers.*boom/)],
    ]);
    expect(delivery.blocked).toBe(false);
  });

  it('holds its partition while the dead-letter topic takes less than its own', async () => {
    const delivery = create({ maxAttempts: 1 });
    handle.mockRejectedValue(new Error('boom'));
    publishCopy.mockRejectedValue(tooLarge());
    await delivery.page(page(record(1)));
    expect(publishCopy.mock.calls.map(([, , isCompressed]) => isCompressed)).toEqual([
      ...[false, false, true, false, true],
    ]);
    expect(delivery.blocked).toBe(true);
  });

  it('is copied without any header when nothing else fits', async () => {
    const delivery = create({ maxAttempts: 1 });
    handle.mockRejectedValueOnce(new Error('boom'));
    for (let refused = 0; refused < 3; refused++) publishCopy.mockRejectedValueOnce(tooLarge());
    await delivery.page(page({ ...record(1), headers: { trace: 'abc' } }));
    expect(publishCopy.mock.calls.map(([, copy]) => Object.keys(copy.headers).length)).toEqual([
      ...[4, 1, 1, 0],
    ]);
    expect(delivery.blocked).toBe(false);
  });

  it('is sent compressed from the start when its body is over 1 MiB', async () => {
    const delivery = create({ maxAttempts: 1 });
    handle.mockRejectedValueOnce(new Error('boom'));
    const value = new Uint8Array(1_048_577).fill(32);
    await delivery.page(page({ ...record(1), value }));
    expect(publishCopy.mock.calls.map(([, , isCompressed]) => isCompressed)).toEqual([true]);
  });

  it('is sent compressed from the start when its key is over 1 MiB', async () => {
    const delivery = create({ maxAttempts: 1 });
    handle.mockRejectedValueOnce(new Error('boom'));
    await delivery.page(page({ ...record(1), key: new Uint8Array(1_048_577).fill(32) }));
    expect(publishCopy.mock.calls.map(([, , isCompressed]) => isCompressed)).toEqual([true]);
  });

  it('is sent compressed from the start when a header is over 1 MiB', async () => {
    const delivery = create({ maxAttempts: 1 });
    handle.mockRejectedValueOnce(new Error('boom'));
    await delivery.page(page({ ...record(1), headers: { trace: 'x'.repeat(1_048_577) } }));
    expect(publishCopy.mock.calls.map(([, , isCompressed]) => isCompressed)).toEqual([true]);
  });

  it('counts a header of several values', async () => {
    const delivery = create({ maxAttempts: 1 });
    handle.mockRejectedValueOnce(new Error('boom'));
    await delivery.page(
      page({ ...record(1), headers: { list: ['x'.repeat(1_048_577)], raw: new Uint8Array(4) } }),
    );
    expect(publishCopy.mock.calls.map(([, , isCompressed]) => isCompressed)).toEqual([true]);
  });

  it('counts nothing for a header without a value', async () => {
    const delivery = create({ maxAttempts: 1 });
    handle.mockRejectedValueOnce(new Error('boom'));
    await delivery.page(page({ ...record(1), headers: { gone: undefined, empty: null } }));
    expect(publishCopy.mock.calls.map(([, , isCompressed]) => isCompressed)).toEqual([false]);
  });

  it('is sent plain only after every compressed try when its body is over 1 MiB', async () => {
    const delivery = create({ maxAttempts: 1 });
    handle.mockRejectedValueOnce(new Error('boom'));
    publishCopy.mockRejectedValue(tooLarge());
    const value = new Uint8Array(1_048_577).fill(32);
    await delivery.page(page({ ...record(1), value, headers: { trace: 'abc' } }));
    expect(
      publishCopy.mock.calls.map(([, copy, isCompressed]) => [
        Object.keys(copy.headers).length,
        isCompressed,
      ]),
    ).toEqual([
      [4, true],
      [1, true],
      [0, true],
      [1, false],
      [0, false],
    ]);
  });

  it('is copied compressed when its plain text is too large, as its producer sent it', async () => {
    const delivery = create({ maxAttempts: 1 });
    handle.mockRejectedValueOnce(new Error('boom'));
    publishCopy.mockRejectedValueOnce(tooLarge()).mockRejectedValueOnce(tooLarge());
    const fetched = page(record(1), record(2));
    await delivery.page(fetched);
    expect(publishCopy).toHaveBeenCalledTimes(3);
    expect(publishCopy).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ value: record(1).value, headers: {} }),
      true,
    );
    expect(fetched.resolveOffset.mock.calls).toEqual([['1'], ['2']]);
    expect(delivery.blocked).toBe(false);
  });

  it('is copied once when the copy fails for another reason', async () => {
    const delivery = create({ maxAttempts: 1 });
    handle.mockRejectedValue(new Error('boom'));
    publishCopy.mockRejectedValue('disconnected');
    await delivery.page(page(record(1)));
    expect(publishCopy).toHaveBeenCalledOnce();
  });
});

describe('the dead-letter topic', () => {
  it('takes a message without headers', () => {
    const copy = deadRecord(record(1), deadLetterHeaders('orders', 3, new Error('boom')));
    expect(Object.keys(copy.headers).toSorted()).toEqual([
      'x-setu-attempts',
      'x-setu-error',
      'x-setu-topic',
    ]);
  });

  it.each([[{ brokers: [] }], [{}]])(
    'is not called missing on a cluster of %j',
    async (cluster) => {
      const admin = {
        listTopics: () => Promise.resolve([]),
        describeCluster: () => Promise.resolve(cluster),
        describeConfigs: vi.fn(),
      };
      await expect(isMissingForGood(admin, 'orders.dead.workers')).resolves.toBe(false);
      expect(admin.describeConfigs).not.toHaveBeenCalled();
    },
  );
});
