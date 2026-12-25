/**
 * A Service Bus subscribe that meets a `disconnect()` is refused and leaves
 * nothing behind: no receiver, and no fan-out subscription on the server.
 */
import { describe, expect, it, vi } from 'vitest';
import type { ISubscription, SubscribeOptions } from '@setu-ts/common';

import { ServiceBusBroker } from '../../src/brokers/service-bus-broker.ts';
import { SubscriptionNameExistsError } from '../../src/brokers/fan-out.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { flushCloud, serviceBusTransport } from '../fixtures/cloud-transports.ts';
import { clockRuntime } from '../fixtures/clock-runtime.ts';

const REFUSED = 'ServiceBusBroker disconnected while subscribing';

/** Both ways to subscribe, which must behave alike. */
const ENTRY_POINTS: ReadonlyArray<{
  readonly name: 'subscribe' | 'subscribeBatch';
  readonly call: (broker: ServiceBusBroker, options?: SubscribeOptions) => Promise<ISubscription>;
}> = [
  { name: 'subscribe', call: (broker, options) => broker.subscribe('orders', () => {}, options) },
  {
    name: 'subscribeBatch',
    call: (broker, options) => broker.subscribeBatch('orders', () => {}, options),
  },
];

async function connected() {
  const { runtime } = clockRuntime();
  const { transport, opens, batches } = serviceBusTransport();
  const logger = { error: vi.fn(), warn: vi.fn() };
  const broker = new ServiceBusBroker(runtime, new JsonSerializer(), { client: transport, logger });
  await broker.connect();
  /** The fan-out names created, and those deleted, on the server. */
  const names = () => ({
    created: vi.mocked(transport.createSubscription).mock.calls.map((call) => call[1]),
    deleted: vi.mocked(transport.deleteSubscription).mock.calls.map((call) => call[1]),
  });
  return { broker, transport, opens, batches, logger, names };
}

describe('Service Bus subscribe while disconnecting', () => {
  for (const { name, call } of ENTRY_POINTS) {
    for (const options of [{}, { fanOut: true }] satisfies SubscribeOptions[]) {
      it(`${name}(${JSON.stringify(options)}) is refused once disconnect has begun`, async () => {
        const { broker, transport, opens, batches } = await connected();
        const closing = Promise.withResolvers<void>();
        vi.mocked(transport.close).mockReturnValueOnce(closing.promise);
        const disconnecting = broker.disconnect();
        await flushCloud();
        // The transport is still set: disconnect waits for its close.
        expect(transport.close).toHaveBeenCalledOnce();

        await expect(call(broker, options)).rejects.toThrow(REFUSED);
        expect(transport.createSubscription).not.toHaveBeenCalled();
        expect([...opens, ...batches]).toHaveLength(0);

        closing.resolve();
        await disconnecting;
        await expect(call(broker, options)).rejects.toThrow('not connected');

        // The refusal ends with the next connect.
        await broker.connect();
        await call(broker, options);
        expect([...opens, ...batches]).toHaveLength(1);
        await broker.disconnect();
      });
    }

    it(`${name} works again after a disconnect whose close failed`, async () => {
      const { broker, transport, opens, batches } = await connected();
      vi.mocked(transport.close).mockRejectedValueOnce(new Error('close refused'));
      await expect(broker.disconnect()).rejects.toThrow('close refused');
      // The broker still holds its transport, so it is as usable as before.
      expect(broker.isReady()).toBe(true);
      await call(broker);
      expect([...opens, ...batches]).toHaveLength(1);
      await broker.disconnect();
      await expect(call(broker)).rejects.toThrow('not connected');
    });

    it(`${name} is refused when a connect overlaps a running disconnect`, async () => {
      const { runtime } = clockRuntime();
      const { transport, opens, batches } = serviceBusTransport();
      const broker = new ServiceBusBroker(runtime, new JsonSerializer(), { client: transport });
      const closing = Promise.withResolvers<void>();
      vi.mocked(transport.close).mockReturnValueOnce(closing.promise);
      // The disconnect began first, and closes the transport the connect set.
      const disconnecting = broker.disconnect();
      await broker.connect();
      await flushCloud();
      expect(transport.close).toHaveBeenCalledOnce();
      await expect(call(broker)).rejects.toThrow(REFUSED);
      closing.resolve();
      await disconnecting;
      expect([...opens, ...batches]).toHaveLength(0);
    });

    it(`${name} is refused until the last of two overlapping disconnects ends`, async () => {
      const { broker, transport, opens, batches } = await connected();
      const first = Promise.withResolvers<void>();
      const second = Promise.withResolvers<void>();
      vi.mocked(transport.close)
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise);
      const failing = expect(broker.disconnect()).rejects.toThrow('close refused');
      const disconnecting = broker.disconnect();
      await flushCloud();
      expect(transport.close).toHaveBeenCalledTimes(2);
      first.reject(new Error('close refused'));
      await failing;
      await expect(call(broker)).rejects.toThrow(REFUSED);
      expect([...opens, ...batches]).toHaveLength(0);
      second.resolve();
      await disconnecting;
      await expect(call(broker)).rejects.toThrow('not connected');
    });

    it(`${name} deletes a fan-out subscription created after disconnect`, async () => {
      const { broker, transport, opens, batches, logger, names } = await connected();
      const creating = Promise.withResolvers<void>();
      vi.mocked(transport.createSubscription).mockReturnValueOnce(creating.promise);
      const refusal = expect(call(broker, { fanOut: true })).rejects.toThrow(REFUSED);
      await flushCloud();
      await broker.disconnect();
      expect(names().deleted).toEqual([]);

      creating.resolve();
      await refusal;
      expect(names().created).toHaveLength(1);
      expect(names().deleted).toEqual(names().created);
      expect([...opens, ...batches]).toHaveLength(0);
      // Creation succeeded, so nothing says that it failed.
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it(`${name} deletes a fan-out subscription when disconnect ends the delivery-count read`, async () => {
      const { broker, transport, opens, batches, names } = await connected();
      vi.mocked(transport.getSubscription!).mockReturnValue(new Promise(() => {}));
      const refusal = expect(call(broker, { fanOut: true })).rejects.toThrow(REFUSED);
      await flushCloud();
      await broker.disconnect();
      await refusal;
      expect(names().created).toHaveLength(1);
      expect(names().deleted).toEqual(names().created);
      expect([...opens, ...batches]).toHaveLength(0);
    });

    it(`${name} closes a receiver that opens after disconnect`, async () => {
      const { broker, transport, names } = await connected();
      const opening = Promise.withResolvers<void>();
      const close = vi.fn(() => Promise.resolve());
      vi.mocked(transport.open).mockImplementationOnce(async () => {
        await opening.promise;
        return { close };
      });
      vi.mocked(transport.openBatch!).mockImplementationOnce(async () => {
        await opening.promise;
        return { close, receive: () => Promise.resolve([]) };
      });
      const refusal = expect(call(broker, { fanOut: true })).rejects.toThrow(REFUSED);
      await flushCloud();
      const disconnecting = broker.disconnect();
      opening.resolve();
      await refusal;
      await disconnecting;
      expect(close).toHaveBeenCalledOnce();
      expect(names().deleted).toEqual(names().created);
    });

    it(`${name} creates no second name when disconnect meets a taken one`, async () => {
      const { broker, transport, names } = await connected();
      const creating = Promise.withResolvers<void>();
      vi.mocked(transport.createSubscription).mockReturnValueOnce(creating.promise);
      const refusal = expect(call(broker, { fanOut: true })).rejects.toThrow(REFUSED);
      await flushCloud();
      await broker.disconnect();
      creating.reject(new SubscriptionNameExistsError({ code: 'MessageEntityAlreadyExistsError' }));
      await refusal;
      // The taken name is another subscriber's, so it is not deleted either.
      expect(names().created).toHaveLength(1);
      expect(names().deleted).toEqual([]);
    });

    it(`${name} deletes its fan-out subscription when the receiver cannot open`, async () => {
      const { broker, transport, logger, names } = await connected();
      const refused = new Error('receiver refused');
      vi.mocked(transport.open).mockRejectedValueOnce(refused);
      vi.mocked(transport.openBatch!).mockRejectedValueOnce(refused);
      vi.mocked(transport.deleteSubscription).mockRejectedValueOnce(new Error('delete refused'));
      // A failed delete is logged and never replaces the cause.
      await expect(call(broker, { fanOut: true })).rejects.toBe(refused);
      expect(names().deleted).toEqual(names().created);
      expect(logger.warn.mock.calls.map(([line]) => String(line))).toEqual([
        expect.stringContaining('was not deleted'),
      ]);
      await broker.disconnect();
    });
  }
});
