import { natsErrors } from '../fixtures/nats-errors.ts';
/** A consumer group whose consumer is deleted on the server while it is subscribed. */
import { describe, expect, it, vi } from 'vitest';
import { NatsBroker } from '../../src/brokers/nats-broker.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { clockRuntime } from '../fixtures/clock-runtime.ts';
import { FakeNatsConnection } from '../fixtures/fake-nats-client.ts';

const LOST = ['consumer_deleted', 'consumer_not_found'] as const;

async function setup(method: 'subscribe' | 'respond' = 'subscribe') {
  const clock = clockRuntime();
  const client = new FakeNatsConnection();
  const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn() };
  const broker = new NatsBroker(clock.runtime, new JsonSerializer(), { client, logger });
  await broker.connect();
  const options = { queue: 'workers' };
  const subscription =
    method === 'subscribe'
      ? await broker.subscribe('orders', () => {}, options)
      : await broker.respond('orders', () => 1, options);
  const jsm = await client.fakeJetstreamManager();
  const js = client.fakeJetstream();
  const added = (): unknown[] =>
    jsm.calls.filter((call) => call.method === 'consumers.add').map((call) => call.args[1]);
  return {
    broker,
    clock,
    jsm,
    logger,
    subscription,
    added,
    readers: () => js.handedOutConsumers,
  };
}

/** Readers that would still receive. */
function open(readers: readonly { isStopped(): boolean }[]): number {
  return readers.filter((reader) => !reader.isStopped()).length;
}

describe('a NATS group whose consumer is deleted', () => {
  it.each(
    (['subscribe', 'respond'] as const).flatMap((method) =>
      LOST.map((type) => [method, type] as const),
    ),
  )('%s: is created again after %s, with one reader', async (method, type) => {
    const { broker, clock, logger, added, readers } = await setup(method);
    readers()[0]!.emitStatus(type);
    await vi.waitFor(() => expect(readers()).toHaveLength(2));
    expect(open(readers())).toBe(1);
    expect(readers()[0]!.isStopped()).toBe(true);
    expect(added()).toHaveLength(2);
    expect(added()[1]).toEqual(added()[0]);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.error).not.toHaveBeenCalled();

    // The one that replaced it is watched as well.
    readers()[1]!.emitStatus(type);
    await vi.waitFor(() => expect(readers()).toHaveLength(3));
    expect(open(readers())).toBe(1);

    await clock.finish(broker.disconnect());
    expect(open(readers())).toBe(0);
    expect(clock.timerCount()).toBe(0);
  });

  it('leaves missed heartbeats to the client', async () => {
    const { broker, clock, logger, added, readers } = await setup();
    readers()[0]!.emitStatus('heartbeats_missed');
    await clock.advance(5_000);
    expect(readers()).toHaveLength(1);
    expect(added()).toHaveLength(1);
    expect(logger.warn).not.toHaveBeenCalled();
    await clock.finish(broker.disconnect());
  });

  it.each(['unsubscribe', 'disconnect', 'drainHandlers'] as const)(
    '%s while it is created again leaves no reader and logs no failure',
    async (stop) => {
      const { broker, clock, jsm, logger, subscription, readers } = await setup();
      const gate = Promise.withResolvers<never>();
      const add = vi.spyOn(jsm.consumers, 'add').mockReturnValueOnce(gate.promise);
      readers()[0]!.emitStatus('consumer_deleted');
      await vi.waitFor(() => expect(add).toHaveBeenCalledTimes(1));
      await clock.finish<unknown>(
        stop === 'unsubscribe'
          ? subscription.unsubscribe()
          : stop === 'disconnect'
            ? broker.disconnect()
            : broker.drainHandlers('shared', 5_000),
      );
      gate.reject(natsErrors.closed());
      await clock.advance(10_000);
      expect(open(readers())).toBe(0);
      expect(add).toHaveBeenCalledTimes(1);
      expect(logger.error).not.toHaveBeenCalled();
      await clock.finish(broker.disconnect());
      expect(clock.timerCount()).toBe(0);
    },
  );

  it('does not delete the consumer of a group that stops meanwhile', async () => {
    const { broker, clock, jsm, subscription, readers } = await setup();
    const gate = Promise.withResolvers<{ name: string }>();
    const add = vi.spyOn(jsm.consumers, 'add').mockReturnValueOnce(gate.promise);
    readers()[0]!.emitStatus('consumer_deleted');
    await vi.waitFor(() => expect(add).toHaveBeenCalledTimes(1));
    await clock.finish(subscription.unsubscribe());
    gate.resolve({ name: 'workers' });
    await vi.waitFor(() => expect(readers()).toHaveLength(2));
    await clock.advance(1);
    expect(open(readers())).toBe(0);
    expect(jsm.calls.filter((call) => call.method === 'consumers.delete')).toEqual([]);
    await clock.finish(broker.disconnect());
  });
});
