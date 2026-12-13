/**
 * M149 D8 — in-memory broker `subscribeBatch`.
 *
 * The memory double has no native batch primitive, so published items
 * ACCUMULATE under `maxWaitMs` and the shared accumulator flushes at `maxSize`
 * or the wait bound — a 250-message stream reaches the handler as 100 + 100 +
 * 50 (R6). Settlement is per batch: a resolved handler acknowledges the batch
 * (a no-op here — the double has no ack model); a throw fails EVERY message
 * through the broker's existing failure path, one `onDispatchError` report per
 * message. Batch subscribers keep their OWN queue cursors, so a per-message
 * and a batch subscriber in one queue group are independent consumption modes.
 */
import { describe, expect, it } from 'vitest';
import type { BatchMessage, MessageMetadata } from '@setu-ts/common';

import { InMemoryBroker } from '../../src/brokers/in-memory-broker.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { clockRuntime } from '../fixtures/clock-runtime.ts';

/** Yields enough microtasks for the accumulator's drain to settle. */
async function flush(): Promise<void> {
  for (let index = 0; index < 4000; index++) await Promise.resolve();
}

function setup(onDispatchError?: (error: unknown, metadata: MessageMetadata) => void) {
  const clock = clockRuntime();
  const broker = new InMemoryBroker(clock.runtime, new JsonSerializer(), {
    ...(onDispatchError === undefined ? {} : { onDispatchError }),
  });
  return { clock, broker };
}

describe('InMemoryBroker.subscribeBatch', () => {
  it('delivers a 250-message stream as 100 + 100 + 50 (R6)', async () => {
    const { clock, broker } = setup();
    const batches: number[] = [];
    await broker.subscribeBatch('t', (messages) => {
      batches.push(messages.length);
    });

    for (let index = 0; index < 250; index++) {
      await broker.publish('t', { n: index });
    }
    // The two maxSize-sized chunks flush on arrival; the trailing partial
    // batch waits out maxWaitMs, exactly as the bound documents.
    await clock.advance(1000);
    await flush();

    expect(batches).toEqual([100, 100, 50]);
    await broker.disconnect();
  });

  it('flushes a partial batch after maxWaitMs', async () => {
    const { clock, broker } = setup();
    const received: BatchMessage<{ n: number }>[] = [];
    await broker.subscribeBatch<{ n: number }>('t', (messages) => {
      received.push(...messages);
    });

    await broker.publish('t', { n: 0 });
    await broker.publish('t', { n: 1 });
    expect(received).toHaveLength(0);

    await clock.advance(1000);
    await flush();

    expect(received.map((item) => item.message)).toEqual([{ n: 0 }, { n: 1 }]);
    expect(received[0]?.metadata.topic).toBe('t');
    await broker.disconnect();
  });

  it('a thrown batch fails every message through onDispatchError, one report each', async () => {
    const reports: Array<{ error: unknown; metadata: MessageMetadata }> = [];
    const { clock, broker } = setup((error, metadata) => {
      reports.push({ error, metadata });
    });
    await broker.subscribeBatch('t', () => {
      throw new Error('batch failed');
    });

    await broker.publish('t', { n: 0 });
    await broker.publish('t', { n: 1 });
    await broker.publish('t', { n: 2 });
    await clock.advance(1000);
    await flush();

    // One report PER MESSAGE, mirroring the per-message failure path.
    expect(reports).toHaveLength(3);
    expect(reports.every(({ error }) => (error as Error).message === 'batch failed')).toBe(true);
    expect(reports.every(({ metadata }) => metadata.topic === 't')).toBe(true);
    await broker.disconnect();
  });

  it('a rejected batch promise fails every message too', async () => {
    const reports: unknown[] = [];
    const { clock, broker } = setup((error) => {
      reports.push(error);
    });
    await broker.subscribeBatch('t', () => Promise.reject(new Error('async batch failure')));

    await broker.publish('t', { n: 0 });
    await broker.publish('t', { n: 1 });
    await clock.advance(1000);
    await flush();

    expect(reports).toHaveLength(2);
    expect((reports[0] as Error).message).toBe('async batch failure');
    await broker.disconnect();
  });

  it('a delayed publish reaches the batch subscriber when due', async () => {
    const { clock, broker } = setup();
    const received: BatchMessage<{ n: number }>[] = [];
    await broker.subscribeBatch<{ n: number }>('t', (messages) => {
      received.push(...messages);
    });

    // The delay arms its own timer; when it fires the item joins the batch
    // buffer, which then waits out maxWaitMs.
    await broker.publish('t', { n: 1 }, { delayMs: 5000 });
    await clock.advance(4999);
    expect(received).toHaveLength(0);
    await clock.advance(1001);
    await flush();

    expect(received.map((item) => item.message)).toEqual([{ n: 1 }]);
    await broker.disconnect();
  });

  it('per-message and batch subscribers in one queue group are independent modes', async () => {
    const { clock, broker } = setup();
    const perMessage: unknown[] = [];
    const batched: BatchMessage<{ n: number }>[] = [];
    await broker.subscribe(
      't',
      (message: unknown) => {
        perMessage.push(message);
      },
      { queue: 'g' },
    );
    await broker.subscribeBatch<{ n: number }>(
      't',
      (messages) => {
        batched.push(...messages);
      },
      { queue: 'g' },
    );

    await broker.publish('t', { n: 0 });
    await broker.publish('t', { n: 1 });
    await clock.advance(1000);
    await flush();

    // BOTH modes see every message: the batch path keeps its own cursors and
    // never advances the per-message rotation, nor the reverse.
    expect(perMessage).toEqual([{ n: 0 }, { n: 1 }]);
    expect(batched.map((item) => item.message)).toEqual([{ n: 0 }, { n: 1 }]);
    await broker.disconnect();
  });

  it('refuses out-of-range batch bounds before anything subscribes', async () => {
    const { broker } = setup();

    await expect(broker.subscribeBatch('t', () => {}, { maxSize: 0 })).rejects.toThrow(RangeError);
    await expect(broker.subscribeBatch('t', () => {}, { maxWaitMs: 60001 })).rejects.toThrow(
      RangeError,
    );
    // Nothing subscribed: a publish reaches no handler.
    const seen: unknown[] = [];
    await broker.subscribe('t', (message: unknown) => {
      seen.push(message);
    });
    await broker.publish('t', { n: 1 });
    await flush();
    expect(seen).toEqual([{ n: 1 }]);
    await broker.disconnect();
  });

  it('unsubscribing drops the subscription: later messages never accumulate', async () => {
    const { clock, broker } = setup();
    const received: BatchMessage<{ n: number }>[] = [];
    const subscription = await broker.subscribeBatch<{ n: number }>('t', (messages) => {
      received.push(...messages);
    });

    await broker.publish('t', { n: 0 });
    await subscription.unsubscribe();
    await broker.publish('t', { n: 1 });
    await clock.advance(1000);
    await flush();

    // The buffer's unflushed item was dropped with the subscription; the
    // message published after it never entered a buffer.
    expect(received).toHaveLength(0);
    await broker.disconnect();
  });
  it('never overlaps two handler invocations on one subscription', async () => {
    const { broker } = setup();
    const gate = Promise.withResolvers<void>();
    let running = 0;
    let peak = 0;
    const seen: number[] = [];
    await broker.subscribeBatch<{ n: number }>(
      't',
      async (messages) => {
        running++;
        peak = Math.max(peak, running);
        seen.push(...messages.map((item) => item.message.n));
        if (seen.length === 1) await gate.promise;
        running--;
      },
      { maxSize: 1 },
    );

    await broker.publish('t', { n: 1 });
    await broker.publish('t', { n: 2 });
    await flush();
    // The second batch waits for the first handler to settle.
    expect(seen).toEqual([1]);
    gate.resolve();
    await flush();
    expect(seen).toEqual([1, 2]);
    expect(peak).toBe(1);
    await broker.disconnect();
  });

  it('a handler rejection after an await is still reported per message', async () => {
    const reports: unknown[] = [];
    const { broker } = setup((error) => reports.push(error));
    await broker.subscribeBatch(
      't',
      async () => {
        await Promise.resolve();
        throw new Error('late failure');
      },
      { maxSize: 2 },
    );
    await broker.publish('t', { n: 1 });
    await broker.publish('t', { n: 2 });
    await flush();
    expect(reports.map((error) => (error as Error).message)).toEqual([
      'late failure',
      'late failure',
    ]);
    await broker.disconnect();
  });
});
