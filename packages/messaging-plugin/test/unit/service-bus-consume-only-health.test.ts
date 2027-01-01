/**
 * A service that only consumes learns that Service Bus is back by peeking at
 * its own subscription: it publishes nothing, and its management endpoint may
 * not be allowed or may not exist.
 */
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { ServiceBusBroker } from '../../src/index.ts';
import { adaptServiceBusModule } from '../../src/brokers/service-bus-broker.ts';
import type { IServiceBusReceiver, IServiceBusTransport } from '../../src/index.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { clockRuntime } from '../fixtures/clock-runtime.ts';
import { flushCloud } from '../fixtures/cloud-transports.ts';
import { serviceBusFaults } from '../fixtures/service-bus-errors.ts';
import { serviceBusSdk } from '../fixtures/service-bus-sdk.ts';

type Peek = NonNullable<IServiceBusReceiver['peekMessages']>;
type Management = NonNullable<IServiceBusTransport['isHealthy']>;

const SDK_OPTIONS = { connectionString: 'x', adminConnectionString: 'x' };
const outage = serviceBusFaults.find(({ outage }) => outage)!.error;

async function connected(options: { peek?: Peek; management?: Management | undefined }) {
  const clock = clockRuntime();
  const sdk = serviceBusSdk(options.peek);
  const adapted = adaptServiceBusModule(sdk.module, SDK_OPTIONS);
  const { isHealthy: _own, ...client } = adapted;
  const broker = new ServiceBusBroker(clock.runtime, new JsonSerializer(), {
    client: {
      ...client,
      ...(options.management === undefined ? {} : { isHealthy: options.management }),
    },
  });
  await broker.connect();
  onTestFinished(() => broker.disconnect());
  /** Reports a receive outage on the nth subscription. */
  const fail = (nth = 0) =>
    sdk.subscribe.mock.calls[nth]![0].processError({
      error: outage,
      errorSource: 'receive',
      entityPath: 'orders',
      fullyQualifiedNamespace: 'x',
      identifier: 'x',
    });
  /** One health read, then everything it started. */
  const read = async () => {
    const answer = await broker.reachability();
    await flushCloud();
    return answer;
  };
  return { clock, sdk, broker, fail, read };
}

const answers = () => vi.fn<Peek>(() => Promise.resolve([{ body: 'not for the broker' }]));
const subscribe = (broker: ServiceBusBroker, topic = 'orders') =>
  broker.subscribe(topic, () => {}, { queue: topic === 'orders' ? 'worker' : topic });

describe('an outage seen by a service that only consumes', () => {
  it.each([
    ['no management probe', undefined],
    ['a management probe that cannot tell', () => Promise.resolve(undefined)],
    ['a management probe that is refused', () => Promise.reject(new Error('401'))],
  ])('ends when its subscription can be peeked, with %s', async (_title, management) => {
    const peek = answers();
    const { sdk, broker, fail, read } = await connected({ peek, management });
    await subscribe(broker);
    await fail();
    // This read starts the check; the next one has its answer.
    expect(await read()).toBe(false);
    expect(await read()).toBeUndefined();
    expect(peek).toHaveBeenCalledExactlyOnceWith(1, { abortSignal: expect.any(AbortSignal) });
    expect(sdk.completeMessage).not.toHaveBeenCalled();
    expect(sdk.abandonMessage).not.toHaveBeenCalled();
  });

  it('waits for a management probe that hangs, then peeks', async () => {
    const peek = answers();
    const { clock, broker, fail, read } = await connected({
      peek,
      management: () => new Promise(() => {}),
    });
    await subscribe(broker);
    await fail();
    expect(await read()).toBe(false);
    expect(peek).not.toHaveBeenCalled();
    await clock.advance(2000);
    expect(peek).toHaveBeenCalledOnce();
    const next = read();
    await clock.advance(2000);
    expect(await next).toBeUndefined();
  });

  it('does not peek when the management probe answers', async () => {
    const peek = answers();
    const { broker, fail, read } = await connected({
      peek,
      management: () => Promise.resolve(true),
    });
    await subscribe(broker);
    await fail();
    expect(await read()).toBe(false);
    expect(await read()).toBe(true);
    expect(peek).not.toHaveBeenCalled();
  });

  it('peeks through a batch subscription too', async () => {
    const peek = answers();
    const { sdk, broker, read } = await connected({ peek });
    const parked = Promise.withResolvers<unknown[]>();
    onTestFinished(() => parked.resolve([]));
    sdk.receiveMessages.mockRejectedValueOnce(outage).mockReturnValue(parked.promise);
    await broker.subscribeBatch('orders', () => {}, { queue: 'worker' });
    await flushCloud();
    expect(await read()).toBe(false);
    expect(peek).toHaveBeenCalledOnce();
    expect(await read()).toBeUndefined();
  });

  it('peeks another subscription when the one that failed is gone', async () => {
    const peek = answers();
    const { broker, fail, read } = await connected({ peek });
    const first = await subscribe(broker);
    await subscribe(broker, 'invoices');
    await fail();
    await first.unsubscribe();
    expect(await read()).toBe(false);
    expect(await read()).toBeUndefined();
  });

  it.each([
    ['nothing can be peeked', undefined],
    ['the peek fails', () => Promise.reject(new Error('still down'))],
  ])('stays when %s', async (_title, peek?: Peek) => {
    const { clock, broker, fail, read } = await connected(peek === undefined ? {} : { peek });
    await subscribe(broker);
    await fail();
    for (let n = 0; n < 3; n++) {
      expect(await read()).toBe(false);
      await clock.advance(6000);
    }
  });

  it('stays when no subscription is open, also with a reply inbox', async () => {
    const peek = answers();
    const { sdk, broker, read } = await connected({ peek });
    sdk.sendMessages.mockRejectedValue(new Error('socket'));
    const request = broker.request('orders', {}).catch(() => {});
    await flushCloud();
    expect(await read()).toBe(false);
    expect(await read()).toBe(false);
    expect(peek).not.toHaveBeenCalled();
    await request;
  });

  it('aborts a peek that hangs after two seconds, and stays', async () => {
    let signal: AbortSignal | undefined;
    const { clock, broker, fail, read } = await connected({
      peek: (_count, options) => {
        signal = options?.abortSignal;
        return new Promise(() => {});
      },
    });
    await subscribe(broker);
    await fail();
    expect(await read()).toBe(false);
    await clock.advance(1999);
    expect(signal?.aborted).toBe(false);
    await clock.advance(1);
    expect(signal?.aborted).toBe(true);
    expect(await read()).toBe(false);
  });

  it('is not ended by a peek that began before a newer failure', async () => {
    const old = Promise.withResolvers<unknown[]>();
    const peek = vi.fn<Peek>(() => Promise.reject(new Error('down')));
    peek.mockReturnValueOnce(old.promise);
    const { broker, fail, read } = await connected({ peek });
    await subscribe(broker);
    await fail();
    expect(await read()).toBe(false);
    await fail();
    old.resolve([]);
    await flushCloud();
    expect(await read()).toBe(false);
  });

  it('is forgotten by a disconnect, whatever a running peek then says', async () => {
    const running = Promise.withResolvers<unknown[]>();
    const { broker, fail, read } = await connected({ peek: () => running.promise });
    await subscribe(broker);
    await fail();
    expect(await read()).toBe(false);
    await broker.disconnect();
    expect(await broker.reachability()).toBeUndefined();
    running.resolve([]);
    await flushCloud();
    expect(await broker.reachability()).toBeUndefined();
  });
});

describe('the peek of an adapted receiver', () => {
  it('keeps the message to itself, and is absent when the SDK has none', async () => {
    const withPeek = adaptServiceBusModule(serviceBusSdk(answers()).module, SDK_OPTIONS);
    const [single, batch] = [
      await withPeek.open('orders', 'worker', () => {}),
      await withPeek.openBatch!('orders', 'worker'),
    ];
    expect(await single.peek!()).toBeUndefined();
    expect(await batch.peek!()).toBeUndefined();
    const without = adaptServiceBusModule(serviceBusSdk().module, SDK_OPTIONS);
    expect(await without.open('orders', 'worker', () => {})).not.toHaveProperty('peek');
  });
});
