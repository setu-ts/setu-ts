/**
 * After a lost consumer is created again, the subscription keeps the messages
 * it holds from being delivered again at the acknowledgement wait of the
 * consumer that exists NOW, not of the one it started with — on both recovery
 * paths, the per-message one of a `fanOut` subscription and the fetch loop's.
 */
import { describe, expect, it, vi } from 'vitest';
import { NatsBroker } from '../../src/brokers/nats-broker.ts';
import { NatsDeliveries, type NatsDelivery } from '../../src/brokers/nats-delivery.ts';
import type { BatchMessage } from '@setu-ts/common';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { clockRuntime } from '../fixtures/clock-runtime.ts';
import { FakeNatsConnection, FakeNatsMessage } from '../fixtures/fake-nats-client.ts';

const NANOS = 1_700_000_000_000_000_000;
/** The shorter acknowledgement wait the consumer is created again with, in ns. */
const SHORT_ACK_WAIT_NS = 3_000_000_000;
/** A third of it: the interval the messages held are confirmed at. */
const SHORT_INTERVAL_MS = 1_000;

/** Yields enough microtasks for the recovery's awaits to settle. */
async function flush(): Promise<void> {
  for (let index = 0; index < 2000; index++) await Promise.resolve();
}

/** One page that delivers `messages`, then never ends, so they stay held. */
function hangingPage(messages: FakeNatsMessage[]): unknown {
  let yielded = false;
  return {
    [Symbol.asyncIterator]: () => ({
      next: async (): Promise<IteratorResult<FakeNatsMessage>> => {
        const value = messages[yielded ? 1 : 0];
        yielded = true;
        if (value === undefined) await new Promise<never>(() => {});
        return { done: false, value };
      },
    }),
    close: () => Promise.resolve(),
  };
}

/** Replaces the next consumer the broker reads with one whose `fetch` the test scripts. */
function scriptConsumer(
  connection: FakeNatsConnection,
  fetch: (options: { max_messages: number; expires: number }) => Promise<unknown>,
): void {
  vi.spyOn(connection.jetstream().consumers, 'get').mockResolvedValueOnce({
    fetch: vi.fn(fetch),
  } as never);
}

describe('NatsDeliveries.setAckWait', () => {
  it('confirms a held message at the new interval while one is held', async () => {
    const clock = clockRuntime();
    const delivery: NatsDelivery = {
      subject: 'orders.created',
      data: new TextEncoder().encode('{}'),
      seq: 1,
      info: { timestampNanos: NANOS, deliveryCount: 1 },
      headers: undefined,
      ack: () => {},
      nak: () => {},
      working: vi.fn(),
      term: () => {},
    };
    const deliveries = new NatsDeliveries({
      topic: 'orders.created',
      policy: null,
      keepsCopy: () => true,
      concurrency: 1,
      ackWaitMs: 30_000,
      clock: clock.runtime,
      logger: undefined,
      read: (message): BatchMessage<unknown> => ({
        message: new TextDecoder().decode(message.data),
        metadata: { topic: message.subject, messageId: String(message.seq) },
      }),
      handle: () => new Promise<void>(() => {}),
      copiesOf: () => [],
      track: (work) => work,
    });
    deliveries.hold(delivery);
    deliveries.setAckWait(SHORT_ACK_WAIT_NS / 1_000_000);

    // The message is confirmed a third into the new wait, not into the old one.
    await clock.advance(SHORT_INTERVAL_MS - 1);
    expect(delivery.working).not.toHaveBeenCalled();
    await clock.advance(1);
    expect(delivery.working).toHaveBeenCalledOnce();
  });
});

describe('a lost consumer created again with a shorter acknowledgement wait', () => {
  it('a long handler on the per-message path is confirmed before the new wait', async () => {
    const clock = clockRuntime();
    const client = new FakeNatsConnection({
      seededMessages: [
        { subject: 'orders.created', data: '{"n":1}', seq: 1, timestampNanos: NANOS },
      ],
    });
    const errors: string[] = [];
    const broker = new NatsBroker(clock.runtime, new JsonSerializer(), {
      client,
      logger: { error: (message: string) => errors.push(message) },
    });
    await broker.connect();
    const jsm = await client.jetstreamManager();
    const js = client.jetstream();
    const handler = vi.fn(() => new Promise<void>(() => {}));
    // A fan-out consumer is transient, so its loss is watched for.
    await broker.subscribe('orders.created', handler, { fanOut: true });
    const working = vi.spyOn(js.deliveredMessages[0]!, 'working');
    // The consumer that exists after the recovery has the shorter wait.
    vi.spyOn(jsm.consumers, 'add').mockResolvedValue({
      config: { ack_wait: SHORT_ACK_WAIT_NS },
    } as never);

    const [first] = js.handedOutConsumers;
    first!.emitStatus('heartbeat');
    await vi.waitFor(() => expect(js.handedOutConsumers).toHaveLength(1));
    first!.emitStatus('consumer_deleted');
    await vi.waitFor(() => expect(js.handedOutConsumers).toHaveLength(2));
    expect(errors).toEqual([]);

    await clock.advance(SHORT_INTERVAL_MS - 1);
    expect(working).not.toHaveBeenCalled();
    await clock.advance(1);
    expect(working).toHaveBeenCalled();

    await clock.finish(broker.disconnect());
  });

  it('a message held by the fetch loop is confirmed before the new wait', async () => {
    const clock = clockRuntime();
    const client = new FakeNatsConnection();
    const errors: string[] = [];
    const broker = new NatsBroker(clock.runtime, new JsonSerializer(), {
      client,
      logger: { error: (message: string) => errors.push(message) },
    });
    await broker.connect();
    const jsm = await client.jetstreamManager();
    // The first fetch fails, so the loop re-creates the consumer.
    scriptConsumer(client, () => Promise.reject(new Error('503 no responders')));
    const message = new FakeNatsMessage('{"n":1}', 1, NANOS, 'orders.created');
    const working = vi.spyOn(message, 'working');
    scriptConsumer(client, () => Promise.resolve(hangingPage([message])));
    const handler = vi.fn();
    const subscription = await broker.subscribeBatch('orders.created', handler, {
      maxWaitMs: 1000,
    });
    await flush();
    expect(errors.some((line) => line.startsWith('NatsBroker batch consume failed'))).toBe(true);
    vi.spyOn(jsm.consumers, 'add').mockResolvedValue({
      config: { ack_wait: SHORT_ACK_WAIT_NS },
    } as never);

    await clock.advance(2000);
    await flush();

    await clock.advance(SHORT_INTERVAL_MS - 1);
    expect(working).not.toHaveBeenCalled();
    await clock.advance(1);
    expect(working).toHaveBeenCalled();

    await subscription.unsubscribe();
    await clock.finish(broker.disconnect());
  });
});
