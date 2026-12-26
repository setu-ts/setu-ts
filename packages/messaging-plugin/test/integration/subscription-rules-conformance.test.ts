/** The subscription and stop rules every first-party broker shares, over one table. */
import { describe, expect, it, vi } from 'vitest';
import {
  NatsConsumerNameCollisionError,
  QueueTopicConflictError,
  SharedDefaultQueueError,
} from '../../src/index.ts';
import { flushCloud } from '../fixtures/cloud-transports.ts';
import { FAN_OUT_ARMS, fanOutPair } from '../fixtures/fan-out-backends.ts';

const handler = (): void => {};

describe.each(FAN_OUT_ARMS)('%s', (arm) => {
  it('refuses a queue that already serves another topic, whichever call asks', async () => {
    const h = await fanOutPair(arm);
    const [broker] = h.brokers;
    const options = { queue: 'work' };
    try {
      const first = await broker.subscribe('orders', handler, options);
      const attempts = {
        subscribe: () => broker.subscribe('invoices', handler, options),
        subscribeBatch: () => broker.subscribeBatch!('invoices', handler, options),
        // A responder listens on a topic of its own, even for the same name.
        respond: () => broker.respond('orders', handler, options),
      };
      for (const [name, attempt] of Object.entries(attempts)) {
        await expect(attempt(), name).rejects.toThrow(QueueTopicConflictError);
      }
      const second = await broker.subscribe('orders', handler, options);
      await first.unsubscribe();
      await expect(attempts.subscribe()).rejects.toThrow(QueueTopicConflictError);
      await second.unsubscribe();
      await second.unsubscribe();
      // On NATS the server's consumer keeps its topic after its last subscriber.
      if (arm === 'nats') {
        await expect(attempts.subscribe()).rejects.toThrow(NatsConsumerNameCollisionError);
      } else await attempts.subscribe();
    } finally {
      await h.close();
    }
  });

  it('refuses an empty queue name', async () => {
    const h = await fanOutPair(arm);
    const [broker] = h.brokers;
    try {
      for (const queue of ['', null as unknown as string]) {
        const options = { queue };
        await expect(broker.subscribe('orders', handler, options)).rejects.toThrow(TypeError);
        await expect(broker.subscribeBatch!('orders', handler, options)).rejects.toThrow(TypeError);
        await expect(broker.respond('orders', handler, options)).rejects.toThrow(TypeError);
      }
    } finally {
      await h.close();
    }
  });

  it('refuses a second subscriber that names neither a queue nor fanOut', async () => {
    const h = await fanOutPair(arm);
    const [broker] = h.brokers;
    try {
      const first = await broker.subscribe('orders', handler);
      await expect(broker.subscribe('orders', handler)).rejects.toThrow(SharedDefaultQueueError);
      await expect(broker.subscribeBatch!('orders', handler)).rejects.toThrow(
        SharedDefaultQueueError,
      );
      await broker.subscribe('orders', handler, { fanOut: true });
      await broker.subscribe('orders', handler, { queue: 'other' });
      await broker.subscribe('invoices', handler);
      await first.unsubscribe();
      await broker.subscribe('orders', handler);
    } finally {
      await h.close();
    }
  });

  it('waits for a running handler when it stops, and hands it no further message', async () => {
    const h = await fanOutPair(arm);
    const [broker] = h.brokers;
    const gate = Promise.withResolvers<void>();
    const started = vi.fn();
    try {
      await broker.subscribe(
        'frames',
        async () => {
          started();
          await gate.promise;
        },
        // The memory broker has no other process to take a queue over.
        { queue: 'work' },
      );
      const phase = arm === 'memory' ? 'rest' : 'shared';
      // Not awaited: a fake backend delivers inside the publish.
      const published = broker.publish('frames', 1);
      await h.tick();
      expect(started).toHaveBeenCalledTimes(1);
      let left: number | undefined;
      const draining = broker.drainHandlers(phase, 5_000).then((count) => (left = count));
      await flushCloud();
      expect(left).toBeUndefined();
      gate.resolve();
      await h.tick();
      await draining;
      await published;
      expect(left).toBe(0);
      if (arm !== 'memory') {
        await broker.publish('frames', 2);
        await h.tick();
        expect(started).toHaveBeenCalledTimes(1);
      }
    } finally {
      await h.close();
    }
  });

  it.each([0, 150])('gives up on a hung handler after %i ms, and once', async (boundMs) => {
    const h = await fanOutPair(arm);
    const [broker] = h.brokers;
    await broker.subscribe('frames', () => new Promise(() => {}), { queue: 'work' });
    void broker.publish('frames', 1);
    await h.tick();
    const phase = arm === 'memory' ? 'rest' : 'shared';
    let left: number | undefined;
    void broker.drainHandlers(phase, boundMs).then((count) => (left = count));
    await h.tick();
    if (boundMs > 0) expect(left).toBeUndefined();
    await h.tick();
    expect(left).toBe(1);
    let closed = false;
    const closing = h.close().then(() => (closed = true));
    // Well under the five seconds a first wait may take.
    for (let ticks = 0; ticks < 15; ticks++) await h.tick();
    expect(closed).toBe(true);
    await closing;
  });
});
