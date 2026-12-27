import { describe, expect, it } from 'vitest';
import type { BatchMessage, MessageMetadata } from '@setu-ts/common';
import { InMemoryBroker } from '../../src/brokers/in-memory-broker.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { QueueTopicConflictError, SharedDefaultQueueError } from '../../src/index.ts';
import { clockRuntime } from '../fixtures/clock-runtime.ts';

async function connected(options = {}) {
  const clock = clockRuntime();
  let ids = 0;
  const runtime = { ...clock.runtime, uuid: () => `id-${++ids}` };
  const broker = new InMemoryBroker(runtime, new JsonSerializer(), options);
  await broker.connect();
  return { ...clock, broker };
}

describe('memory broker delivery', () => {
  it('gives every subscriber its own message and metadata', async () => {
    const { broker, advance } = await connected();
    const seen: { message: { tags: string[] }; metadata: MessageMetadata }[] = [];
    const spoil = (message: { tags: string[] }, metadata: MessageMetadata): void => {
      seen.push(structuredClone({ message, metadata }));
      message.tags.push('changed');
      (metadata.headers as Record<string, string>)['x-note'] = 'changed';
      metadata.timestamp?.setTime(0);
    };
    await broker.subscribe('t', spoil, { fanOut: true });
    await broker.subscribe('t', spoil, { queue: 'q' });
    for (const queue of ['b1', 'b2']) {
      await broker.subscribeBatch(
        't',
        (batch: readonly BatchMessage<{ tags: string[] }>[]) => {
          for (const item of batch) spoil(item.message, item.metadata);
        },
        { queue, maxSize: 1 },
      );
    }
    await advance(40);
    await broker.publish('t', { tags: ['a'] }, { headers: { 'x-note': 'original' } });
    await advance(1);
    expect(seen).toHaveLength(4);
    for (const { message, metadata } of seen) {
      expect(message).toEqual({ tags: ['a'] });
      expect(metadata.headers).toEqual({ 'x-note': 'original' });
      expect(metadata.timestamp).toEqual(new Date(40));
      expect(metadata.messageId).toBe(seen[0]!.metadata.messageId);
    }
  });

  it('uses the de-duplication id as the message id, and the publish time for a delayed one', async () => {
    const { broker, advance } = await connected();
    const seen: MessageMetadata[] = [];
    await broker.subscribe('t', (_message, metadata) => void seen.push(metadata));
    await advance(100);
    await broker.publish('t', 1, { deduplicationId: 'order-1', delayMs: 500 });
    await broker.publish('t', 2);
    await broker.publish('t', 3);
    await advance(500);
    expect(seen).toHaveLength(3);
    expect(seen[2]).toMatchObject({ messageId: 'order-1', timestamp: new Date(100) });
    expect(seen[0]!.messageId).not.toBe(seen[1]!.messageId);
  });

  it('sends a text no subscriber can read to the failure report', async () => {
    const { runtime } = clockRuntime();
    const failures: string[] = [];
    const broker = new InMemoryBroker(
      runtime,
      {
        serialize: () => 'not json',
        deserialize: <T>(text: string) => JSON.parse(text) as T,
      },
      { onDispatchError: (error) => void failures.push(String(error)) },
    );
    await broker.connect();
    await broker.subscribe('t', () => {});
    await expect(broker.publish('t', 1)).resolves.toBeUndefined();
    // The parser's own error quotes the text.
    expect(failures).toEqual([
      'UnreadableMessageError: The message could not be read: SyntaxError',
    ]);
  });

  it('refuses every use after disconnect, and works again after connect', async () => {
    const { broker } = await connected();
    await broker.disconnect();
    const uses: (() => Promise<unknown>)[] = [
      () => broker.publish('t', 1),
      () => broker.publishWithHeaders('t', 1, {}),
      () => broker.subscribe('t', () => {}),
      () => broker.subscribeWithHeaders('t', () => {}),
      () => broker.subscribeBatch('t', () => {}),
      () => broker.request('t', 1),
      () => broker.requestWithHeaders('t', 1, {}),
      () => broker.respond('t', () => 1),
    ];
    for (const use of uses) {
      await expect(use()).rejects.toThrow('InMemoryBroker is not connected');
    }
    await broker.connect();
    await broker.respond('sum', () => 3);
    await expect(broker.request('sum', 1)).resolves.toBe(3);
  });

  it('refuses a subscription while it closes, instead of forgetting it', async () => {
    const { broker } = await connected();
    await broker.respond('sum', () => 3);
    await broker.request('sum', 1);
    const closing = broker.disconnect();
    await expect(broker.subscribe('t', () => {})).rejects.toThrow('is not connected');
    await closing;
  });

  it('can be used before the first connect', async () => {
    const broker = new InMemoryBroker(clockRuntime().runtime, new JsonSerializer());
    const seen: unknown[] = [];
    await broker.subscribe('t', (message) => void seen.push(message));
    await broker.publish('t', 1);
    expect(seen).toEqual([1]);
  });

  it('applies the queue and default-queue rules across the three subscribe calls', async () => {
    const { broker } = await connected();
    const first = await broker.subscribe('a', () => {}, { queue: 'q' });
    await broker.subscribeBatch('a', () => {}, { queue: 'q' });
    await expect(broker.subscribe('b', () => {}, { queue: 'q' })).rejects.toBeInstanceOf(
      QueueTopicConflictError,
    );
    await expect(broker.subscribeBatch('b', () => {}, { queue: 'q' })).rejects.toBeInstanceOf(
      QueueTopicConflictError,
    );
    await expect(broker.respond('a', () => 1, { queue: 'q' })).rejects.toBeInstanceOf(
      QueueTopicConflictError,
    );
    await first.unsubscribe();
    await broker.subscribe('d', () => {});
    await expect(broker.subscribeBatch('d', () => {})).rejects.toBeInstanceOf(
      SharedDefaultQueueError,
    );
    await broker.respond('d', () => 1);
    await broker.respond('d', () => 1);
    await expect(broker.request('d', 1)).resolves.toBe(1);
    await broker.disconnect();
    await broker.connect();
    await expect(broker.subscribe('b', () => {}, { queue: 'q' })).resolves.toBeDefined();
  });
});

describe('memory broker stopping', () => {
  it('handles what is running, what that publishes, and waiting batches', async () => {
    const { broker, advance } = await connected();
    const gate = Promise.withResolvers<void>();
    const seen: string[] = [];
    await broker.subscribe('first', async () => {
      await gate.promise;
      await broker.publish('second', 1);
      seen.push('first');
    });
    await broker.subscribe('second', async () => {
      await Promise.resolve();
      seen.push('second');
    });
    await broker.subscribeBatch('batch', (batch) => void seen.push(`batch of ${batch.length}`), {
      maxSize: 10,
      maxWaitMs: 60_000,
    });
    await broker.publish('first', 1);
    await broker.publish('batch', 1);
    await broker.publish('batch', 2);
    await expect(broker.drainHandlers('shared', 1_000)).resolves.toBe(0);
    let left: number | undefined;
    const waiting = broker.drainHandlers('rest', 1_000).then((count) => (left = count));
    await advance(10);
    expect(left).toBeUndefined();
    gate.resolve();
    await waiting;
    expect(left).toBe(0);
    expect(seen.toSorted()).toEqual(['batch of 2', 'first', 'second']);
    // A hook that runs later may still publish: only `disconnect()` ends delivery.
    await broker.publish('second', 2);
    await advance(1);
    expect(seen).toHaveLength(4);
  });

  it('waits for a batch that begins when the one before it ends', async () => {
    const { broker, advance } = await connected();
    const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    let handled = 0;
    let begun = 0;
    await broker.subscribeBatch(
      't',
      async () => {
        await gates[begun++]!.promise;
        handled++;
      },
      { maxSize: 1 },
    );
    await broker.publish('t', 1);
    await broker.publish('t', 2);
    let left: number | undefined;
    const waiting = broker.drainHandlers('rest', 1_000).then((count) => (left = count));
    gates[0]!.resolve();
    await advance(10);
    expect([begun, left]).toEqual([2, undefined]);
    gates[1]!.resolve();
    await waiting;
    expect([handled, left]).toEqual([2, 0]);
  });

  it('gives up at the bound, and with 0 at once', async () => {
    for (const bound of [300, 0]) {
      const { broker, advance } = await connected();
      await broker.subscribe('t', () => new Promise(() => {}));
      await broker.publish('t', 1);
      const waiting = broker.drainHandlers('rest', bound);
      await advance(bound);
      await expect(waiting).resolves.toBe(1);
    }
  });
});
