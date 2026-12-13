/**
 * M149 D8 — `WorkersBroker.subscribeBatch`.
 *
 * A Cloudflare queue delivers one platform batch per dispatch. This broker
 * regroups that batch BY TOPIC (R6) and splits each topic's messages into
 * `maxSize` chunks before the handler runs, so a 250-message delivery reaches
 * the handler as 100 + 100 + 50. Settlement is per chunk: a resolved chunk
 * ACKs every message of the chunk, a thrown chunk RETRIES every message of the
 * chunk. A topic with batch subscribers is consumed in batch mode — a
 * per-message subscriber on the SAME topic does not receive its messages.
 */
import { describe, expect, it } from 'vitest';
import type { BatchMessage } from '@setu-ts/common';

import { encodePublishEnvelope } from '../../../src/messaging/message-envelope.ts';
import { WorkersBroker } from '../../../src/messaging/workers-broker.ts';
import { FakeQueueBatch, FakeQueueMessage, FakeQueueProducer } from '../../fakes.ts';
import { FakeBrokerRuntime } from '../../messaging-fakes.ts';

function makeBroker(): WorkersBroker {
  return new WorkersBroker(new FakeQueueProducer(), new FakeBrokerRuntime());
}

/** Builds `count` publish envelopes for `topic` as delivered messages. */
function publishMessages(topic: string, count: number): FakeQueueMessage[] {
  return Array.from(
    { length: count },
    (_, index) =>
      new FakeQueueMessage(`m${index}`, encodePublishEnvelope(topic, `i${index}`, { n: index })),
  );
}

describe('WorkersBroker.subscribeBatch', () => {
  it('splits a 250-message platform batch as 100 + 100 + 50 (R6)', async () => {
    const broker = makeBroker();
    const batches: number[] = [];
    await broker.subscribeBatch('orders', (messages) => {
      batches.push(messages.length);
    });
    const messages = publishMessages('orders', 250);

    await broker.dispatch(new FakeQueueBatch('q', messages));

    expect(batches).toEqual([100, 100, 50]);
    expect(messages.every((message) => message.disposition === 'acked')).toBe(true);
  });

  it('splits by the subscription maxSize', async () => {
    const broker = makeBroker();
    const batches: number[] = [];
    await broker.subscribeBatch(
      'orders',
      (messages) => {
        batches.push(messages.length);
      },
      { maxSize: 50 },
    );

    await broker.dispatch(new FakeQueueBatch('q', publishMessages('orders', 250)));

    expect(batches).toEqual([50, 50, 50, 50, 50]);
  });

  it('settlement is per chunk: a thrown chunk retries its messages, the rest ack', async () => {
    const broker = makeBroker();
    let calls = 0;
    await broker.subscribeBatch('orders', () => {
      calls += 1;
      if (calls === 2) throw new Error('chunk two failed');
    });
    const messages = publishMessages('orders', 250);

    await broker.dispatch(new FakeQueueBatch('q', messages));

    expect(calls).toBe(3);
    // Chunk 1 (m0..m99) acked, chunk 2 (m100..m199) retried, chunk 3 acked.
    expect(messages.slice(0, 100).every((message) => message.disposition === 'acked')).toBe(true);
    expect(messages.slice(100, 200).every((message) => message.disposition === 'retried')).toBe(
      true,
    );
    expect(messages.slice(200, 250).every((message) => message.disposition === 'acked')).toBe(true);
  });

  it('a batch topic is consumed in batch mode: per-message subscribers do not receive it', async () => {
    const broker = makeBroker();
    const perMessage: unknown[] = [];
    const batched: number[] = [];
    await broker.subscribe('orders', (message) => {
      perMessage.push(message);
    });
    await broker.subscribeBatch('orders', (messages) => {
      batched.push(messages.length);
    });

    await broker.dispatch(new FakeQueueBatch('q', publishMessages('orders', 3)));

    // The batch phase owns the messages' single disposition.
    expect(batched).toEqual([3]);
    expect(perMessage).toEqual([]);
  });

  it('a topic without batch subscribers keeps the per-message path', async () => {
    const broker = makeBroker();
    const seen: unknown[] = [];
    await broker.subscribe('other', (message) => {
      seen.push(message);
    });
    await broker.subscribeBatch('orders', () => {});

    await broker.dispatch(new FakeQueueBatch('q', publishMessages('other', 2)));

    expect(seen).toEqual([{ n: 0 }, { n: 1 }]);
  });

  it('regroups a mixed batch by topic', async () => {
    const broker = makeBroker();
    const byTopic = new Map<string, number>();
    await broker.subscribeBatch('a', (messages) => {
      byTopic.set('a', (byTopic.get('a') ?? 0) + messages.length);
    });
    await broker.subscribeBatch('b', (messages) => {
      byTopic.set('b', (byTopic.get('b') ?? 0) + messages.length);
    });
    const messages = [
      new FakeQueueMessage('m0', encodePublishEnvelope('a', 'i0', { n: 0 })),
      new FakeQueueMessage('m1', encodePublishEnvelope('b', 'i1', { n: 1 })),
      new FakeQueueMessage('m2', encodePublishEnvelope('a', 'i2', { n: 2 })),
    ];

    await broker.dispatch(new FakeQueueBatch('q', messages));

    expect(byTopic.get('a')).toBe(2);
    expect(byTopic.get('b')).toBe(1);
    expect(messages.every((message) => message.disposition === 'acked')).toBe(true);
  });

  it('hands each message its envelope identity and metadata', async () => {
    const broker = makeBroker();
    const received: BatchMessage<{ n: number }>[] = [];
    await broker.subscribeBatch<{ n: number }>('orders', (messages) => {
      received.push(...messages);
    });

    await broker.dispatch(
      new FakeQueueBatch('q', [
        new FakeQueueMessage('m0', encodePublishEnvelope('orders', 'i42', { n: 7 })),
      ]),
    );

    expect(received.map((item) => item.message)).toEqual([{ n: 7 }]);
    expect(received[0]?.metadata.topic).toBe('orders');
    expect(received[0]?.metadata.messageId).toBe('i42');
  });

  it('a queue group shares single-message platform batches between its members', async () => {
    const broker = makeBroker();
    const received: string[] = [];
    await broker.subscribeBatch(
      'orders',
      () => {
        received.push('a');
      },
      { queue: 'workers' },
    );
    await broker.subscribeBatch(
      'orders',
      () => {
        received.push('b');
      },
      { queue: 'workers' },
    );

    for (let index = 0; index < 6; index += 1) {
      await broker.dispatch(
        new FakeQueueBatch('q', [
          new FakeQueueMessage(
            `m${index}`,
            encodePublishEnvelope('orders', `i${index}`, { n: index }),
          ),
        ]),
      );
    }

    // Routing a message to the batch phase must not consume a turn of the
    // group's round robin, or one member would receive every delivery.
    expect(received).toEqual(['a', 'b', 'a', 'b', 'a', 'b']);
  });

  it('refuses out-of-range batch bounds before anything registers', async () => {
    const broker = makeBroker();

    await expect(broker.subscribeBatch('orders', () => {}, { maxSize: 0 })).rejects.toThrow(
      RangeError,
    );
    await expect(broker.subscribeBatch('orders', () => {}, { maxWaitMs: 60_001 })).rejects.toThrow(
      RangeError,
    );
  });

  it('disconnect clears the batch subscriptions', async () => {
    const broker = makeBroker();
    const batched: number[] = [];
    await broker.subscribeBatch('orders', (messages) => {
      batched.push(messages.length);
    });
    await broker.disconnect();

    // After disconnect the topic has no batch subscriber: the publish falls
    // through to the (empty) per-message path and is acked, never batched.
    const message = new FakeQueueMessage('m0', encodePublishEnvelope('orders', 'i0', { n: 0 }));
    await broker.dispatch(new FakeQueueBatch('q', [message]));

    expect(batched).toEqual([]);
    expect(message.disposition).toBe('acked');
  });
});
