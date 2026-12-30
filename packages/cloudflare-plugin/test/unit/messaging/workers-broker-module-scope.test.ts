import { WorkersResponse } from '../../../../../test/node-helpers.ts';
import { afterAll, beforeAll } from 'vitest';
const nativeResponse = globalThis.Response;
beforeAll(() => {
  globalThis.Response = WorkersResponse;
});
afterAll(() => {
  globalThis.Response = nativeResponse;
});
/**
 * Registering a subscription needs no randomness: a Worker can call
 * `subscribe()` or `respond()` in module scope — its wiring, evaluated before
 * any request — where the Worker runtimes refuse random generation. The id a
 * registration makes is an identity in the table alone, so it is a counter,
 * and every registration still unsubscribes exactly its own entry.
 */

import { describe, expect, it } from 'vitest';
import type { BrokerRuntime } from '../../../src/index.ts';
import { WorkersBroker } from '../../../src/messaging/workers-broker.ts';
import { FakeQueueBatch, FakeQueueMessage, FakeQueueProducer } from '../../fakes.ts';

/**
 * A runtime whose id generation refuses, exactly as a Worker isolate refuses
 * it in module scope. Everything else a registration needs is inert.
 */
const noRandomRuntime: BrokerRuntime = {
  uuid: (): string => {
    throw new Error('random generation is not allowed here');
  },
  now: () => 0,
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

describe('WorkersBroker subscriptions in module scope', () => {
  it('subscribe succeeds without random values', async () => {
    const broker = new WorkersBroker(new FakeQueueProducer(), noRandomRuntime);
    const subscription = await broker.subscribe('user.created', async () => {});
    expect(subscription.unsubscribe).toBeInstanceOf(Function);
    await broker.disconnect();
  });

  it('respond succeeds without random values', async () => {
    const broker = new WorkersBroker(new FakeQueueProducer(), noRandomRuntime, {
      replyInbox: {
        namespace: { idFromName: () => 0, get: () => ({}) } as never,
        binding: 'INBOX',
      },
    });
    const subscription = await broker.respond('sum', () => Promise.resolve(1));
    expect(subscription.unsubscribe).toBeInstanceOf(Function);
    await broker.disconnect();
  });

  it('each registration keeps its own identity in the table', async () => {
    const producer = new FakeQueueProducer();
    const broker = new WorkersBroker(producer, { ...noRandomRuntime, uuid: () => 'message' });
    const seen: string[] = [];
    const first = await broker.subscribe('t', () => {
      seen.push('first');
    });
    await broker.subscribe('t', () => {
      seen.push('second');
    });
    await first.unsubscribe();
    // Removing one entry must not remove the other's.
    await broker.publish('t', {});
    await broker.dispatch(
      new FakeQueueBatch('q', [new FakeQueueMessage('m', producer.sends[0]?.body)]),
    );
    expect(seen).toEqual(['second']);
    await broker.disconnect();
  });

  it('subscribeBatch succeeds without random values', async () => {
    const broker = new WorkersBroker(new FakeQueueProducer(), noRandomRuntime);
    const subscription = await broker.subscribeBatch('t', async () => {});
    expect(subscription.unsubscribe).toBeInstanceOf(Function);
    await broker.disconnect();
  });
});
