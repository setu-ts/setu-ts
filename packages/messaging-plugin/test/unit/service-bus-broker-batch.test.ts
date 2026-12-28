/**
 * M149 D8 — Service Bus `subscribeBatch` through the receiver's
 * `receiveMessages`.
 *
 * Each pass receives up to `maxSize` deliveries with a server-bounded wait of
 * `maxWaitMs`; anything larger is split by the shared splitter (R6: a
 * 250-message page reaches the handler as 100 + 100 + 50). Settlement is per
 * batch: a resolved handler completes every delivery; a throw fails every
 * delivery through the SAME terminal path a single message already fails
 * through (classify, dead-letter when terminal or the budget is spent,
 * otherwise abandon for redelivery).
 */
import { describe, expect, it, vi } from 'vitest';
import type { BatchMessage } from '@setu-ts/common';

import {
  ServiceBusBroker,
  type IServiceBusBatchMessage,
} from '../../src/brokers/service-bus-broker.ts';
import type { IServiceBusTransport } from '../../src/brokers/service-bus-broker.ts';
import { SubscriptionNameExistsError } from '../../src/brokers/fan-out.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { serviceBusTransport } from '../fixtures/cloud-transports.ts';
import { clockRuntime } from '../fixtures/clock-runtime.ts';

/**
 * One SDK-shaped batch delivery: the message the broker consumes plus the
 * three settlement mocks the test asserts on. The mocks are built locally so
 * their `vi.fn` types are inferred (and `deadLetter` records its reason).
 */
function batchMsg(payload: unknown, overrides: { deliveryCount?: number } = {}) {
  const complete = vi.fn(() => Promise.resolve());
  const abandon = vi.fn(() => Promise.resolve());
  const deadLetter = vi.fn((_reason: string) => Promise.resolve());
  const message: IServiceBusBatchMessage = {
    payload: JSON.stringify(payload),
    complete,
    abandon,
    deadLetter,
    ...(overrides.deliveryCount === undefined ? {} : { deliveryCount: overrides.deliveryCount }),
  };
  return { message, complete, abandon, deadLetter };
}

/** A delivery whose payload is not JSON, so deserialization fails. */
function undecodableMsg() {
  const complete = vi.fn(() => Promise.resolve());
  const abandon = vi.fn(() => Promise.resolve());
  const deadLetter = vi.fn((_reason: string) => Promise.resolve());
  const message: IServiceBusBatchMessage = { payload: 'not-json', complete, abandon, deadLetter };
  return { message, complete, abandon, deadLetter };
}

/**
 * Yields enough microtasks for the consume loop's awaits to settle: one page
 * settles through up to `maxSize` terminal calls, so a counted few ticks is
 * not enough and wall time must not enter the test.
 */
async function flush(): Promise<void> {
  for (let index = 0; index < 4000; index++) await Promise.resolve();
}

describe('ServiceBusBroker.subscribeBatch', () => {
  it('splits a 250-message page as 100 + 100 + 50 (R6)', async () => {
    const { runtime } = clockRuntime();
    const { transport, batches } = serviceBusTransport();
    const broker = new ServiceBusBroker(runtime, new JsonSerializer(), { client: transport });
    await broker.connect();
    const sizes: number[] = [];
    const subscribed = broker.subscribeBatch('orders', (batch) => {
      sizes.push(batch.length);
    });
    await subscribed;
    const receiver = batches[0];
    if (receiver === undefined) throw new Error('the batch receiver was never opened');
    receiver.push(Array.from({ length: 250 }, (_, index) => batchMsg({ n: index }).message));
    await flush();

    expect(sizes).toEqual([100, 100, 50]);
    await broker.disconnect();
  });

  it('a resolved batch completes every delivery', async () => {
    const { runtime } = clockRuntime();
    const { transport, batches } = serviceBusTransport();
    const broker = new ServiceBusBroker(runtime, new JsonSerializer(), { client: transport });
    await broker.connect();
    const first = batchMsg({ n: 1 });
    const second = batchMsg({ n: 2 });
    const received: BatchMessage<{ n: number }>[] = [];
    const subscribed = broker.subscribeBatch<{ n: number }>('orders', (batch) => {
      received.push(...batch);
    });
    await subscribed;
    const receiver = batches[0];
    if (receiver === undefined) throw new Error('the batch receiver was never opened');
    receiver.push([first.message, second.message]);
    await flush();

    expect(received.map((item) => item.message)).toEqual([{ n: 1 }, { n: 2 }]);
    expect(first.complete.mock.calls.length).toBe(1);
    expect(second.complete.mock.calls.length).toBe(1);
    await broker.disconnect();
  });

  it('a thrown batch holds retryable deliveries with backoff, not abandoning at once (defect 3)', async () => {
    const { runtime, advance } = clockRuntime();
    const { transport, batches } = serviceBusTransport();
    const broker = new ServiceBusBroker(runtime, new JsonSerializer(), { client: transport });
    await broker.connect();
    const first = batchMsg({ n: 1 }, { deliveryCount: 0 });
    const second = batchMsg({ n: 2 }, { deliveryCount: 0 });
    const subscribed = broker.subscribeBatch('orders', () => {
      throw new Error('batch failed');
    });
    await subscribed;
    const receiver = batches[0];
    if (receiver === undefined) throw new Error('the batch receiver was never opened');
    receiver.push([first.message, second.message]);
    await flush();

    // Budget left (attempt 1 of 5) and the failure is retryable by default:
    // each delivery is HELD for the 1000ms backoff (the default delaysMs[0]),
    // NOT abandoned at once, and none dead-lettered. Pre-fix the batch arm
    // skipped the held retry and abandoned every delivery immediately.
    expect(first.abandon.mock.calls.length).toBe(0);
    expect(second.abandon.mock.calls.length).toBe(0);
    expect(first.deadLetter.mock.calls.length).toBe(0);
    expect(second.deadLetter.mock.calls.length).toBe(0);
    // The page's deliveries are held concurrently: advancing past the one
    // 1000ms backoff abandons each for redelivery, exactly as the per-message
    // path does.
    await advance(1000);
    expect(first.abandon.mock.calls.length).toBe(1);
    expect(second.abandon.mock.calls.length).toBe(1);
    expect(first.deadLetter.mock.calls.length).toBe(0);
    expect(second.deadLetter.mock.calls.length).toBe(0);
    await broker.disconnect();
  });

  it('a thrown batch abandons at once when consumerRetry is false', async () => {
    const { runtime } = clockRuntime();
    const { transport, batches } = serviceBusTransport();
    const broker = new ServiceBusBroker(runtime, new JsonSerializer(), {
      client: transport,
      consumerRetry: false,
    });
    await broker.connect();
    const only = batchMsg({ n: 1 }, { deliveryCount: 0 });
    const subscribed = broker.subscribeBatch('orders', () => {
      throw new Error('batch failed');
    });
    await subscribed;
    const receiver = batches[0];
    if (receiver === undefined) throw new Error('the batch receiver was never opened');
    receiver.push([only.message]);
    await flush();

    // Consumer retry is off: the delivery abandons immediately — no hold, no
    // dead-letter — the same first decision the per-message path makes.
    expect(only.abandon.mock.calls.length).toBe(1);
    expect(only.deadLetter.mock.calls.length).toBe(0);
    await broker.disconnect();
  });

  it('a thrown batch dead-letters when the attempt budget is spent', async () => {
    const { runtime } = clockRuntime();
    const { transport, batches } = serviceBusTransport();
    const broker = new ServiceBusBroker(runtime, new JsonSerializer(), { client: transport });
    await broker.connect();
    // Default budget is 5 attempts: deliveryCount 4 makes attempt 5 terminal.
    const only = batchMsg({ n: 1 }, { deliveryCount: 4 });
    const subscribed = broker.subscribeBatch('orders', () => {
      throw new Error('batch failed');
    });
    await subscribed;
    const receiver = batches[0];
    if (receiver === undefined) throw new Error('the batch receiver was never opened');
    receiver.push([only.message]);
    await flush();

    expect(only.deadLetter.mock.calls[0]?.[0]).toBe('setu-attempts-exhausted');
    await broker.disconnect();
  });

  it('a thrown batch dead-letters a non-retryable failure at once', async () => {
    const { runtime } = clockRuntime();
    const { transport, batches } = serviceBusTransport();
    const broker = new ServiceBusBroker(runtime, new JsonSerializer(), {
      client: transport,
      consumerRetry: { maxAttempts: 10, isRetryable: () => Promise.resolve(false) },
    });
    await broker.connect();
    const only = batchMsg({ n: 1 }, { deliveryCount: 0 });
    const subscribed = broker.subscribeBatch('orders', () => {
      throw new Error('not retryable');
    });
    await subscribed;
    const receiver = batches[0];
    if (receiver === undefined) throw new Error('the batch receiver was never opened');
    receiver.push([only.message]);
    await flush();

    expect(only.deadLetter.mock.calls[0]?.[0]).toBe('setu-not-retryable');
    await broker.disconnect();
  });

  it('an undecodable payload fails that one delivery while the rest run', async () => {
    const { runtime } = clockRuntime();
    const { transport, batches } = serviceBusTransport();
    const broker = new ServiceBusBroker(runtime, new JsonSerializer(), { client: transport });
    await broker.connect();
    const bad = undecodableMsg();
    const good = batchMsg({ n: 1 });
    const received: BatchMessage<{ n: number }>[] = [];
    const subscribed = broker.subscribeBatch<{ n: number }>('orders', (batch) => {
      received.push(...batch);
    });
    await subscribed;
    const receiver = batches[0];
    if (receiver === undefined) throw new Error('the batch receiver was never opened');
    receiver.push([bad.message, good.message]);
    await flush();

    // The handler ran for the decodable one; the undecodable failed alone.
    expect(received.map((item) => item.message)).toEqual([{ n: 1 }]);
    expect(bad.abandon.mock.calls.length).toBe(1);
    expect(good.complete.mock.calls.length).toBe(1);
    await broker.disconnect();
  });

  it('dead-letters an undecodable payload at once, beside a batch that succeeds', async () => {
    const { runtime } = clockRuntime();
    const { transport, batches } = serviceBusTransport();
    const isRetryable = vi.fn(() => true);
    const broker = new ServiceBusBroker(runtime, new JsonSerializer(), {
      client: transport,
      consumerRetry: { maxAttempts: 10, isRetryable },
    });
    await broker.connect();
    const bad = undecodableMsg();
    const good = batchMsg({ n: 1 }, { deliveryCount: 0 });
    await broker.subscribeBatch('orders', () => {});
    batches[0]!.push([{ ...bad.message, deliveryCount: 0 }, good.message]);
    await flush();

    expect(bad.deadLetter.mock.calls).toEqual([['setu-not-retryable']]);
    expect(bad.abandon).not.toHaveBeenCalled();
    expect(good.complete).toHaveBeenCalledTimes(1);
    expect(isRetryable).not.toHaveBeenCalled();
    await broker.disconnect();
  });

  it('refuses out-of-range batch bounds before anything subscribes', async () => {
    const { runtime } = clockRuntime();
    const { transport, batches } = serviceBusTransport();
    const broker = new ServiceBusBroker(runtime, new JsonSerializer(), { client: transport });
    await broker.connect();

    await expect(broker.subscribeBatch('orders', () => {}, { maxSize: 0 })).rejects.toThrow(
      RangeError,
    );
    // Nothing subscribed: the batch receiver was never opened.
    expect(batches).toHaveLength(0);
    await broker.disconnect();
  });

  it('refuses a transport without the batch receiver, by name', async () => {
    const { runtime } = clockRuntime();
    const { transport } = serviceBusTransport();
    const { openBatch: _openBatch, ...withoutBatch } = transport as IServiceBusTransport & {
      openBatch?: unknown;
    };
    void _openBatch;
    const broker = new ServiceBusBroker(runtime, new JsonSerializer(), {
      client: withoutBatch as IServiceBusTransport,
    });
    await broker.connect();

    await expect(broker.subscribeBatch('orders', () => {})).rejects.toThrow(/openBatch/u);
    await broker.disconnect();
  });

  it('unsubscribing closes the batch receiver', async () => {
    const { runtime } = clockRuntime();
    const { transport, batches } = serviceBusTransport();
    const broker = new ServiceBusBroker(runtime, new JsonSerializer(), { client: transport });
    await broker.connect();
    const subscription = await broker.subscribeBatch('orders', () => {});
    const receiver = batches[0];
    if (receiver === undefined) throw new Error('the batch receiver was never opened');

    await subscription.unsubscribe();

    expect(receiver.close.mock.calls.length).toBe(1);
    await broker.disconnect();
  });

  it('a fan-out batch subscription creates its own queue and deletes it on close (gate 6)', async () => {
    const { runtime } = clockRuntime();
    const { transport, batches } = serviceBusTransport();
    const broker = new ServiceBusBroker(runtime, new JsonSerializer(), { client: transport });
    await broker.connect();
    const received: BatchMessage<{ n: number }>[] = [];
    const subscription = await broker.subscribeBatch<{ n: number }>(
      'orders',
      (batch) => {
        received.push(...batch);
      },
      { fanOut: true },
    );

    // Fan-out names a generated queue for THIS subscription and creates the
    // subscription for it, instead of sharing the default queue.
    const createSubscription = vi.mocked(transport.createSubscription);
    expect(createSubscription).toHaveBeenCalledTimes(1);
    const createdQueue = createSubscription.mock.calls[0]?.[1];
    expect(createdQueue).toBeDefined();
    expect(createdQueue).not.toBe('orders');

    // The batch receiver opens on that generated queue and consumes normally.
    const receiver = batches[0];
    if (receiver === undefined) throw new Error('the batch receiver was never opened');
    expect(receiver.subscription).toBe(createdQueue);
    receiver.push([batchMsg({ n: 1 }).message]);
    await flush();
    expect(received.map((item) => item.message)).toEqual([{ n: 1 }]);

    // Closing deletes the subscription this fan-out created.
    await subscription.unsubscribe();
    expect(vi.mocked(transport.deleteSubscription)).toHaveBeenCalledTimes(1);
    await broker.disconnect();
  });

  it('a fan-out batch subscription retries a classified name collision once (gate 6)', async () => {
    const { runtime } = clockRuntime();
    const { transport, batches } = serviceBusTransport();
    // subscriptionId, first generated name, retry name — all distinct.
    const uuid = vi
      .fn()
      .mockReturnValueOnce('11111111-1111-4111-8111-111111111111')
      .mockReturnValueOnce('22222222-2222-4222-8222-222222222222')
      .mockReturnValue('33333333-3333-4333-8333-444444444444');
    const broker = new ServiceBusBroker({ ...runtime, uuid }, new JsonSerializer(), {
      client: transport,
      consumerRetry: false,
    });
    vi.mocked(transport.createSubscription).mockRejectedValueOnce(
      new SubscriptionNameExistsError({ code: 'MessageEntityAlreadyExistsError' }),
    );
    await broker.connect();
    const subscription = await broker.subscribeBatch('orders', () => {}, { fanOut: true });

    // The collision was retried exactly once with a fresh generated name.
    const names = vi.mocked(transport.createSubscription).mock.calls.map((call) => call[1]);
    expect(names).toHaveLength(2);
    expect(names[0]).not.toBe(names[1]);
    // The batch receiver opened on the SECOND (retry) name.
    const receiver = batches[0];
    if (receiver === undefined) throw new Error('the batch receiver was never opened');
    expect(receiver.subscription).toBe(names[1]);
    await subscription.unsubscribe();
    await broker.disconnect();
  });

  it('a disconnect during a fan-out batch subscribe aborts with the named error (gate 6)', async () => {
    const { runtime } = clockRuntime();
    const { transport } = serviceBusTransport();
    const broker = new ServiceBusBroker(runtime, new JsonSerializer(), { client: transport });
    await broker.connect();
    let releaseCreate: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    vi.mocked(transport.createSubscription).mockImplementationOnce(() => gate);
    const subscribing = broker.subscribeBatch('orders', () => {}, { fanOut: true });
    // Let subscribeBatch suspend on the in-flight subscription creation.
    await flush();
    // Disconnect while that creation is still pending: the generation guard
    // ends the subscribe with the named error instead of opening a receiver.
    await broker.disconnect();
    releaseCreate?.();
    await expect(subscribing).rejects.toThrow(/disconnected while subscribing/u);
  });

  it('a batch subscribe on a disconnected broker refuses with the named error (gate 6)', async () => {
    const { runtime } = clockRuntime();
    const { transport } = serviceBusTransport();
    const broker = new ServiceBusBroker(runtime, new JsonSerializer(), { client: transport });
    // Never connected: the transport is null, so subscribeBatch refuses at once.
    await expect(broker.subscribeBatch('orders', () => {})).rejects.toThrow(/not connected/u);
  });

  it('a second unsubscribe returns the same closing promise (gate 6)', async () => {
    const { runtime } = clockRuntime();
    const { transport, batches } = serviceBusTransport();
    const broker = new ServiceBusBroker(runtime, new JsonSerializer(), { client: transport });
    await broker.connect();
    const subscription = await broker.subscribeBatch('orders', () => {});
    const first = subscription.unsubscribe();
    const second = subscription.unsubscribe();
    await first;
    await second;
    // The receiver closed exactly once despite two unsubscribes.
    const receiver = batches[0];
    if (receiver === undefined) throw new Error('the batch receiver was never opened');
    expect(receiver.close.mock.calls.length).toBe(1);
    await broker.disconnect();
  });

  it('clamps the retry budget to the subscription maxDeliveryCount (gate 6)', async () => {
    const { runtime } = clockRuntime();
    const { transport, batches } = serviceBusTransport();
    vi.mocked(transport.getSubscription!).mockResolvedValue({ maxDeliveryCount: 2 });
    const broker = new ServiceBusBroker(runtime, new JsonSerializer(), { client: transport });
    await broker.connect();
    // deliveryCount 1 → attempt 2, which MEETS the clamped budget (2) and so
    // dead-letters at once instead of holding for the retry backoff. Without
    // the clamp the budget would be 5 and the delivery would hold.
    const msg = batchMsg({ n: 1 }, { deliveryCount: 1 });
    const subscription = await broker.subscribeBatch('orders', () => {
      throw new Error('batch failed');
    });
    const receiver = batches[0];
    if (receiver === undefined) throw new Error('the batch receiver was never opened');
    receiver.push([msg.message]);
    await flush();
    expect(msg.deadLetter.mock.calls.length).toBe(1);
    expect(msg.deadLetter.mock.calls[0]?.[0]).toBe('setu-attempts-exhausted');
    await subscription.unsubscribe();
    await broker.disconnect();
  });

  it('opens the receiver after 5 s when the maxDeliveryCount read never answers', async () => {
    const { runtime, advance, timerCount } = clockRuntime();
    const { transport, batches } = serviceBusTransport();
    vi.mocked(transport.getSubscription!).mockReturnValue(new Promise(() => {}));
    const logger = { error: vi.fn(), warn: vi.fn() };
    const broker = new ServiceBusBroker(runtime, new JsonSerializer(), {
      client: transport,
      logger,
    });
    await broker.connect();
    const pending = broker.subscribeBatch('orders', () => {
      throw new Error('batch failed');
    });
    await flush();
    await advance(4999);
    expect(batches).toHaveLength(0);
    await advance(1);
    await pending;
    expect(logger.warn.mock.calls).toEqual([
      [
        'Service Bus could not inspect subscription maxDeliveryCount; configured retry budget retained',
      ],
    ]);
    expect(timerCount()).toBe(0);

    // The configured budget (5) applies: attempt 2 is held, attempt 5 is not.
    const held = batchMsg({ n: 1 }, { deliveryCount: 1 });
    const spent = batchMsg({ n: 2 }, { deliveryCount: 4 });
    const receiver = batches[0];
    if (receiver === undefined) throw new Error('the batch receiver was never opened');
    receiver.push([held.message, spent.message]);
    await flush();
    expect(held.deadLetter).not.toHaveBeenCalled();
    expect(spent.deadLetter).toHaveBeenCalledOnce();
    await broker.disconnect();
  });

  it('ends a stalled maxDeliveryCount read at disconnect, opening no receiver', async () => {
    const { runtime, timerCount } = clockRuntime();
    const { transport, batches } = serviceBusTransport();
    vi.mocked(transport.getSubscription!).mockReturnValue(new Promise(() => {}));
    const broker = new ServiceBusBroker(runtime, new JsonSerializer(), { client: transport });
    await broker.connect();
    const refusal = expect(broker.subscribeBatch('orders', () => {})).rejects.toThrow(
      'disconnected while subscribing',
    );
    await flush();
    expect(timerCount()).toBe(1);
    await broker.disconnect();
    await refusal;
    expect(batches).toHaveLength(0);
    expect(timerCount()).toBe(0);
  });
});
