/** What the Service Bus broker does with its messages when it stops, and after an outage. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ServiceBusBroker } from '../../src/index.ts';
import type { ServiceBusOptions } from '../../src/index.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { clockRuntime } from '../fixtures/clock-runtime.ts';
import { flushCloud, serviceBusTransport } from '../fixtures/cloud-transports.ts';

let fake: ReturnType<typeof serviceBusTransport>;
let clock: ReturnType<typeof clockRuntime>;
let broker: ServiceBusBroker;
let settled: string[];
let stops: string[];
const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn() };

async function start(options: Partial<ServiceBusOptions> = {}): Promise<void> {
  const open = fake.transport.open;
  fake.transport.open = vi.fn(async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    const close = vi.fn(async () => {
      stops.push('close');
      await handle.close();
    });
    return {
      ...handle,
      close,
      stop: () => {
        stops.push('stop');
        return Promise.resolve();
      },
    };
  });
  broker = new ServiceBusBroker(clock.runtime, new JsonSerializer(), {
    client: fake.transport,
    logger: log,
    ...options,
  });
  await broker.connect();
}
function message(n: number) {
  return {
    payload: String(n),
    messageId: String(n),
    deliveryCount: 0,
    ack: () => void settled.push(`ack ${n}`),
    nack: () => void settled.push(`nack ${n}`),
    deadLetter: () => {
      settled.push(`dead ${n}`);
      return Promise.resolve();
    },
  };
}
async function deliver(...numbers: number[]): Promise<void> {
  for (const n of numbers) void fake.opens[0]!.deliver(message(n));
  await flushCloud();
}

beforeEach(() => {
  vi.resetAllMocks();
  fake = serviceBusTransport();
  clock = clockRuntime();
  settled = [];
  stops = [];
});
afterEach(async () => {
  await clock.finish(broker.disconnect());
  expect(clock.timerCount()).toBe(0);
});

it('stops receiving first, waits for running handlers, and closes the receiver last', async () => {
  await start();
  const gate = Promise.withResolvers<void>();
  const seen: unknown[] = [];
  await broker.subscribe('t', async (n) => {
    seen.push(n);
    await gate.promise;
  });
  await deliver(1);
  let left: number | undefined;
  const drained = broker.drainHandlers('shared', 5_000).then((count) => (left = count));
  await deliver(2);
  expect(stops).toEqual(['stop']);
  expect(settled).toEqual(['nack 2']);
  expect(left).toBeUndefined();
  gate.resolve();
  await clock.finish(drained);
  expect(left).toBe(0);
  expect(settled).toEqual(['nack 2', 'ack 1']);
  await clock.finish(broker.disconnect());
  expect(seen).toEqual([1]);
  expect(stops.at(-1)).toBe('close');
});

it('refuses a subscription whose receiver opens after the stop, and closes the receiver', async () => {
  await start();
  const gate = Promise.withResolvers<void>();
  const open = fake.transport.open;
  fake.transport.open = async (...args: Parameters<typeof open>) => {
    await gate.promise;
    return await open(...args);
  };
  const subscribing = broker.subscribe('t', () => {});
  const refused = expect(subscribing).rejects.toThrow('disconnected while subscribing');
  await flushCloud();
  await clock.finish(broker.drainHandlers('shared', 5_000));
  gate.resolve();
  await clock.finish(refused);
  expect(stops.at(-1)).toBe('close');
});

it('gives back a message that waits for its next attempt', async () => {
  await start({ consumerRetry: { delaysMs: [60_000] } });
  await broker.subscribe('t', () => Promise.reject(new Error('later')));
  await deliver(1);
  expect(settled).toEqual([]);
  await clock.finish(broker.drainHandlers('shared', 5_000));
  expect(settled).toEqual(['nack 1']);
});

it('dead-letters a message that cannot be read at once, and does not hand it over', async () => {
  await start({ consumerRetry: { maxAttempts: 10, delaysMs: [60_000] } });
  const handler = vi.fn();
  await broker.subscribe('t', handler);
  void fake.opens[0]!.deliver({ ...message(1), payload: '{not json' });
  await flushCloud();
  expect(settled).toEqual(['dead 1']);
  expect(handler).not.toHaveBeenCalled();
});

it('gives a failure during the stop back instead of holding it for a delay', async () => {
  await start({ consumerRetry: { delaysMs: [60_000] } });
  const gate = Promise.withResolvers<void>();
  await broker.subscribe('t', async () => {
    await gate.promise;
    throw new Error('stopping');
  });
  await deliver(1);
  const drained = broker.drainHandlers('shared', 5_000);
  gate.resolve();
  expect(await clock.finish(drained)).toBe(0);
  expect(settled).toEqual(['nack 1']);
});

it('gives back a page that arrives after the stop', async () => {
  await start();
  const handler = vi.fn();
  await broker.subscribeBatch('t', handler, { maxSize: 2 });
  await flushCloud();
  const drained = broker.drainHandlers('shared', 5_000);
  const page = [1, 2].map((n) => ({
    ...message(n),
    complete: () => Promise.resolve(void settled.push(`ack ${n}`)),
    abandon: () => Promise.resolve(void settled.push(`nack ${n}`)),
  }));
  fake.batches[0]!.push(page as never);
  await clock.finish(drained);
  await flushCloud();
  expect(handler).not.toHaveBeenCalled();
  expect(settled).toEqual(['nack 1', 'nack 2']);
});

it('waits at most five seconds for a hung handler, and says what happens to its message', async () => {
  await start();
  await broker.subscribe('t', () => new Promise(() => {}));
  await deliver(1);
  const started = clock.runtime.now();
  await clock.finish(broker.disconnect());
  expect(clock.runtime.now() - started).toBeLessThanOrEqual(5_200);
  expect(log.warn).toHaveBeenCalledExactlyOnceWith(
    'Service Bus stopped waiting for a message handler that is still running; ' +
      'its message is delivered again once its lock expires',
  );
});

it('says once that a subscription receives again after a receive error', async () => {
  await start();
  await broker.subscribe('t', () => {}, { queue: 'workers' });
  const options = vi.mocked(fake.transport.open).mock.calls[0]![3]!;
  options.onReceiveError!(new Error('link detached'), 'receive');
  await deliver(1, 2);
  expect(log.info.mock.calls).toEqual([['Service Bus subscription "workers" receives again']]);
});
