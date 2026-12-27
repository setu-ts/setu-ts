/**
 * Service Bus `subscribeBatch`: a failed page's retries held concurrently, a
 * receive failure or a refused settlement that the loop recovers from, a
 * class-based delivery's `deadLetter` called through its delivery on both
 * consume paths, and the scheduled-delivery instant's `Date` range.
 */
import { describe, expect, it, vi } from 'vitest';

import {
  ServiceBusBroker,
  type IServiceBusBatchMessage,
} from '../../src/brokers/service-bus-broker.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { flushCloud, serviceBusTransport } from '../fixtures/cloud-transports.ts';
import { clockRuntime } from '../fixtures/clock-runtime.ts';

/** One SDK-shaped batch delivery with its settlement mocks. */
function batchMsg(payload: unknown, deliveryCount = 0) {
  const complete = vi.fn(() => Promise.resolve());
  const abandon = vi.fn(() => Promise.resolve());
  const deadLetter = vi.fn((_reason: string) => Promise.resolve());
  const message: IServiceBusBatchMessage = {
    payload: JSON.stringify(payload),
    complete,
    abandon,
    deadLetter,
    deliveryCount,
  };
  return { message, complete, abandon, deadLetter };
}

/** Yields enough microtasks for the consume loop's awaits to settle. */
async function flush(): Promise<void> {
  for (let index = 0; index < 4000; index++) await Promise.resolve();
}

function harness(options: ConstructorParameters<typeof ServiceBusBroker>[2] = {}) {
  const fake = serviceBusTransport();
  const clock = clockRuntime();
  const errors: string[] = [];
  const broker = new ServiceBusBroker(clock.runtime, new JsonSerializer(), {
    client: fake.transport,
    logger: { error: (message: string) => errors.push(message), warn: () => {} },
    ...options,
  });
  return { ...fake, ...clock, errors, broker };
}

/**
 * A class-based delivery whose `deadLetter` reads `this`, as an injected
 * transport may hand over: calling the detached method throws a `TypeError`.
 */
class ClassDelivery {
  readonly payload = '{"n":1}';
  readonly deliveryCount = 4;
  readonly reasons: string[] = [];
  readonly abandoned: number[] = [];
  complete(): Promise<void> {
    return Promise.resolve();
  }
  abandon(): Promise<void> {
    this.abandoned.push(1);
    return Promise.resolve();
  }
  nack(): void {
    this.abandoned.push(1);
  }
  ack(): void {}
  deadLetter(reason: string): Promise<void> {
    this.reasons.push(reason);
    return Promise.resolve();
  }
}

describe('ServiceBusBroker.subscribeBatch held retries', () => {
  it('holds every delivery of a failed page concurrently, so each waits only its own backoff', async () => {
    const h = harness();
    await h.broker.connect();
    const first = batchMsg({ n: 1 });
    const second = batchMsg({ n: 2 });
    const third = batchMsg({ n: 3 });
    await h.broker.subscribeBatch('orders', () => {
      throw new Error('batch failed');
    });
    h.batches[0]!.push([first.message, second.message, third.message]);
    await flush();
    expect(first.abandon).not.toHaveBeenCalled();

    // One 1000 ms backoff releases all three; held one after another, the
    // third would wait about 3000 ms.
    await h.advance(1000);
    await flush();
    expect(first.abandon).toHaveBeenCalledOnce();
    expect(second.abandon).toHaveBeenCalledOnce();
    expect(third.abandon).toHaveBeenCalledOnce();
    await h.broker.disconnect();
  });
});

describe('ServiceBusBroker.subscribeBatch recovery', () => {
  it('retries a refused receive after one second instead of ending the loop', async () => {
    const h = harness();
    const base = h.transport.openBatch!;
    const refusal = Object.assign(new Error('link detached'), { code: 'ServiceUnavailable' });
    h.transport.openBatch = vi.fn(async (topic: string, subscription: string) => {
      const receiver = await base(topic, subscription);
      let refused = false;
      return {
        receive: (max: number, wait: number) => {
          if (!refused) {
            refused = true;
            return Promise.reject(refusal);
          }
          return receiver.receive(max, wait);
        },
        close: () => receiver.close(),
      };
    });
    await h.broker.connect();
    const received: unknown[] = [];
    await h.broker.subscribeBatch('orders', (batch) => {
      received.push(...batch.map((item) => item.message));
    });
    await flush();
    expect(h.errors).toContain(
      'Service Bus batch receive failed (ServiceUnavailable); retrying in 1000ms',
    );

    await h.advance(1000);
    const only = batchMsg({ n: 7 });
    h.batches[0]!.push([only.message]);
    await flush();
    expect(received).toEqual([{ n: 7 }]);
    expect(only.complete).toHaveBeenCalledOnce();
    await h.broker.disconnect();
    expect(h.timerCount()).toBe(0);
  });

  it('a delivered page after a refused receive clears the outage evidence', async () => {
    const h = harness();
    const base = h.transport.openBatch!;
    h.transport.openBatch = vi.fn(async (topic: string, subscription: string) => {
      const receiver = await base(topic, subscription);
      let refused = false;
      return {
        receive: (max: number, wait: number) => {
          if (!refused) {
            refused = true;
            return Promise.reject(new Error('link detached'));
          }
          return receiver.receive(max, wait);
        },
        close: () => receiver.close(),
      };
    });
    await h.broker.connect();
    await h.broker.subscribeBatch('orders', () => {});
    await flush();
    expect(await h.broker.reachability()).toBe(false);

    await h.advance(1000);
    // The client also answers with no messages when Service Bus never replied.
    h.batches[0]!.push([]);
    await flush();
    expect(await h.broker.reachability()).toBe(false);
    h.batches[0]!.push([batchMsg({ n: 1 }).message]);
    await flush();
    // Pre-fix the batch path never recorded its own recovery, so with no
    // management probe the broker read as unreachable for good.
    expect(await h.broker.reachability()).toBe(true);
    await h.broker.disconnect();
  });

  it('a subscription that ends takes its outage with it', async () => {
    const h = harness();
    h.transport.openBatch = vi.fn(() =>
      Promise.resolve({
        receive: () => Promise.reject(new Error('link detached')),
        close: () => Promise.resolve(),
      }),
    );
    await h.broker.connect();
    const subscription = await h.broker.subscribeBatch('orders', () => {});
    await flush();
    expect(await h.broker.reachability()).toBe(false);
    await subscription.unsubscribe();
    await h.broker.publish('orders', 1);
    expect(await h.broker.reachability()).toBe(true);
    await h.broker.disconnect();
  });

  it('a disconnect during the retry wait ends the loop and leaves no timer', async () => {
    const h = harness();
    const base = h.transport.openBatch!;
    const receive = vi.fn(() => Promise.reject(new Error('link detached')));
    h.transport.openBatch = vi.fn(async (topic: string, subscription: string) => {
      const receiver = await base(topic, subscription);
      return { receive, close: () => receiver.close() };
    });
    await h.broker.connect();
    await h.broker.subscribeBatch('orders', () => {});
    await flush();
    expect(receive).toHaveBeenCalledOnce();

    await h.broker.disconnect();
    expect(h.timerCount()).toBe(0);
    await h.advance(5000);
    expect(receive).toHaveBeenCalledOnce();
  });

  it('a receive refused after unsubscribe is not reported or retried', async () => {
    const h = harness();
    const base = h.transport.openBatch!;
    const pending = Promise.withResolvers<IServiceBusBatchMessage[]>();
    const receive = vi.fn(() => pending.promise);
    h.transport.openBatch = vi.fn(async (topic: string, subscription: string) => {
      const receiver = await base(topic, subscription);
      return { receive, close: () => receiver.close() };
    });
    await h.broker.connect();
    const subscription = await h.broker.subscribeBatch('orders', () => {});
    await flush();
    await subscription.unsubscribe();
    pending.reject(new Error('receiver closed'));
    await flush();

    expect(h.errors.some((m) => m.startsWith('Service Bus batch receive failed'))).toBe(false);
    expect(receive).toHaveBeenCalledOnce();
    await h.broker.disconnect();
  });

  it('a refused completion is reported for that delivery and the loop keeps consuming', async () => {
    const h = harness();
    await h.broker.connect();
    const lost = batchMsg({ n: 1 });
    lost.complete.mockRejectedValueOnce(
      Object.assign(new Error('lock lost'), { code: 'MessageLockLost' }),
    );
    const kept = batchMsg({ n: 2 });
    const received: unknown[] = [];
    await h.broker.subscribeBatch('orders', (batch) => {
      received.push(...batch.map((item) => item.message));
    });
    h.batches[0]!.push([lost.message, kept.message]);
    await flush();
    expect(kept.complete).toHaveBeenCalledOnce();
    expect(h.errors).toContain(
      'Service Bus batch settlement failed (MessageLockLost); the delivery is redelivered once its lock expires',
    );

    const next = batchMsg({ n: 3 });
    h.batches[0]!.push([next.message]);
    await flush();
    expect(received).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
    expect(next.complete).toHaveBeenCalledOnce();
    await h.broker.disconnect();
  });

  it('a refused dead-letter or abandon is reported and the loop keeps consuming', async () => {
    const h = harness({ consumerRetry: false });
    await h.broker.connect();
    const failing = batchMsg({ n: 1 });
    failing.abandon.mockRejectedValueOnce(new Error('link detached'));
    const bad: IServiceBusBatchMessage = {
      payload: 'not-json',
      complete: vi.fn(() => Promise.resolve()),
      abandon: vi.fn(() => Promise.reject(new Error('link detached'))),
    };
    let calls = 0;
    await h.broker.subscribeBatch('orders', () => {
      calls++;
      if (calls === 1) throw new Error('batch failed');
    });
    h.batches[0]!.push([failing.message, bad]);
    await flush();
    expect(
      h.errors.filter((m) => m.startsWith('Service Bus batch settlement failed')),
    ).toHaveLength(2);

    const next = batchMsg({ n: 2 });
    h.batches[0]!.push([next.message]);
    await flush();
    expect(next.complete).toHaveBeenCalledOnce();
    await h.broker.disconnect();
  });

  it('a page of only undecodable deliveries settles each and invokes no handler', async () => {
    const h = harness();
    await h.broker.connect();
    const abandon = vi.fn(() => Promise.resolve());
    const handler = vi.fn();
    await h.broker.subscribeBatch('orders', handler);
    h.batches[0]!.push([
      { payload: 'not-json', complete: vi.fn(), abandon },
      { payload: 'also-not-json', complete: vi.fn(), abandon },
    ]);
    await flush();
    expect(handler).not.toHaveBeenCalled();
    expect(abandon).toHaveBeenCalledTimes(2);
    await h.broker.disconnect();
  });
});

describe('ServiceBusBroker dead-letter call shape', () => {
  it('a batch delivery dead-letters through a class-based delivery that reads `this`', async () => {
    const h = harness();
    await h.broker.connect();
    const delivery = new ClassDelivery();
    await h.broker.subscribeBatch('orders', () => {
      throw new Error('batch failed');
    });
    h.batches[0]!.push([delivery]);
    await flush();
    expect(delivery.reasons).toEqual(['setu-attempts-exhausted']);
    expect(h.errors.some((m) => m.startsWith('Service Bus batch settlement failed'))).toBe(false);
    await h.broker.disconnect();
  });

  it('a per-message delivery dead-letters through a class-based delivery that reads `this`', async () => {
    const h = harness();
    await h.broker.connect();
    await h.broker.subscribe('orders', () => {
      throw new Error('handler failed');
    });
    const delivery = new ClassDelivery();
    await h.opens[0]!.deliver(delivery);
    await flushCloud();
    expect(delivery.reasons).toEqual(['setu-attempts-exhausted']);
    await h.broker.disconnect();
  });
});

describe('ServiceBusBroker scheduled-delivery instant', () => {
  it('refuses, by name, a delay past the latest instant a Date can hold, sending nothing', async () => {
    const h = harness();
    await h.broker.connect();

    const error = await h.broker
      .publish('orders', 1, { delayMs: Number.MAX_SAFE_INTEGER })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RangeError);
    expect((error as Error).message).toContain(
      'ServiceBusBroker: publish options delayMs 9007199254740991 puts the delivery past the latest instant a Date can hold',
    );
    expect(h.transport.send).not.toHaveBeenCalled();

    await h.broker.publish('orders', 1, { delayMs: 5000 });
    const options = vi.mocked(h.transport.send).mock.calls[0]?.[4];
    expect(options?.scheduledEnqueueTimeUtc).toEqual(new Date(5000));
    await h.broker.disconnect();
  });
});
