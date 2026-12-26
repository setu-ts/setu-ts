/**
 * RabbitMQ batch consumers on an INJECTED connection, which outlives the
 * broker and so is never closed by it: the drive-mode recovery retires the
 * old batch consumer and the old shared channel instead of leaving them
 * consuming beside their replacements, and `disconnect()` closes every
 * dedicated batch channel. A per-message consumer whose subscription is
 * removed while the replay re-creates it is not left consuming either.
 */
import { describe, expect, it, vi } from 'vitest';

import { RabbitMqBroker } from '../../src/brokers/rabbitmq-broker.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import type { FakeAmqpChannel } from '../fixtures/fake-amqplib-client.ts';
import { FakeAmqpConnection } from '../fixtures/fake-amqplib-client.ts';
import { clockRuntime } from '../fixtures/clock-runtime.ts';

/** Yields enough microtasks for settle's per-message dispositions. */
async function flush(): Promise<void> {
  for (let index = 0; index < 4000; index++) await Promise.resolve();
}

function setup(): {
  clock: ReturnType<typeof clockRuntime>;
  connection: FakeAmqpConnection;
  broker: RabbitMqBroker;
} {
  const clock = clockRuntime();
  const connection = new FakeAmqpConnection({ distinctChannels: true });
  const broker = new RabbitMqBroker(clock.runtime, new JsonSerializer(), {
    client: connection,
    logger: { error: () => {} },
  });
  return { clock, connection, broker };
}

function channel(connection: FakeAmqpConnection, index: number): FakeAmqpChannel {
  const found = connection.channels[index];
  if (found === undefined) throw new Error(`channel ${index} was never opened`);
  return found;
}

function calls(target: FakeAmqpChannel, method: string): number {
  return target.calls.filter((call) => call.method === method).length;
}

/** Makes every `ack` on the channel throw, as amqplib does on a closed channel. */
function refuseAcks(target: FakeAmqpChannel): void {
  vi.spyOn(target, 'ack').mockImplementation(() => {
    throw new Error('Channel closed');
  });
}

function consumedQueue(target: FakeAmqpChannel): string {
  const consume = target.calls.find((call) => call.method === 'consume');
  if (consume === undefined) throw new Error('no consumer registered');
  return consume.args[0] as string;
}

describe('RabbitMqBroker batch consumers on an injected connection', () => {
  it('a shared-channel recovery retires the old batch consumer and its channel', async () => {
    const { clock, connection, broker } = setup();
    await broker.connect();
    await broker.subscribe('t', () => {}, { queue: 'q' });
    const handled: unknown[] = [];
    await broker.subscribeBatch(
      't',
      (messages) => {
        handled.push(...messages.map((item) => item.message));
      },
      { maxSize: 1 },
    );
    const shared = channel(connection, 0);
    const oldBatch = channel(connection, 1);
    const batchQueue = consumedQueue(oldBatch);

    // A failed disposition on the shared channel starts drive-mode recovery.
    refuseAcks(shared);
    await shared.deliver(JSON.stringify({ n: 0 }), {}, 'q');
    await clock.advance(500);
    await flush();

    // The old batch consumer is cancelled and its channel closed; a fresh
    // dedicated channel replaced it.
    expect(calls(oldBatch, 'cancel')).toBe(1);
    expect(calls(oldBatch, 'close')).toBe(1);
    expect(connection.channels.length).toBe(4);
    // A delivery the old channel would still have made reaches no handler.
    await oldBatch.deliver(JSON.stringify({ n: 1 }), {}, batchQueue);
    await flush();
    expect(handled).toEqual([]);
    // The replacement consumes.
    const newBatch = channel(connection, 3);
    await newBatch.deliver(JSON.stringify({ n: 2 }), {}, consumedQueue(newBatch));
    await flush();
    expect(handled).toEqual([{ n: 2 }]);
    await broker.disconnect();
  });

  it('a batch-channel recovery closes the old shared channel of an injected connection', async () => {
    const { clock, connection, broker } = setup();
    await broker.connect();
    await broker.subscribeBatch('t', () => {}, { maxSize: 1 });
    const shared = channel(connection, 0);
    const batch = channel(connection, 1);

    refuseAcks(batch);
    await batch.deliver(JSON.stringify({ n: 0 }), {}, consumedQueue(batch));
    await flush();
    expect(calls(shared, 'close')).toBe(0);
    await clock.advance(500);
    await flush();

    // Pre-fix the old shared channel stayed open, with every per-message
    // consumer on it still consuming beside its replayed successor.
    expect(calls(shared, 'close')).toBe(1);
    await broker.disconnect();
  });

  it('a recovery tolerates an old shared channel that refuses to close', async () => {
    const { clock, connection, broker } = setup();
    await broker.connect();
    await broker.subscribeBatch('t', () => {}, { maxSize: 1 });
    const shared = channel(connection, 0);
    const batch = channel(connection, 1);
    vi.spyOn(shared, 'close').mockRejectedValue(new Error('already closed'));
    vi.spyOn(batch, 'cancel').mockRejectedValue(new Error('already closed'));

    refuseAcks(batch);
    await batch.deliver(JSON.stringify({ n: 0 }), {}, consumedQueue(batch));
    await clock.advance(500);
    await flush();

    // The replay still re-established the batch consumer on a new channel.
    const replacement = connection.channels.at(-1);
    expect(replacement).not.toBe(batch);
    expect(replacement?.calls.some((call) => call.method === 'consume')).toBe(true);
    await broker.disconnect();
  });

  it('an unsubscribe during the replay retires the replacement batch consumer', async () => {
    const { clock, connection, broker } = setup();
    await broker.connect();
    const handled: unknown[] = [];
    const subscription = await broker.subscribeBatch(
      't',
      (messages) => {
        handled.push(...messages.map((item) => item.message));
      },
      { maxSize: 1 },
    );
    const batch = channel(connection, 1);
    // Recovery opens the shared channel, then the replacement batch channel:
    // hold the second open so `unsubscribe` lands mid-replay.
    const open = connection.createConfirmChannel.bind(connection);
    const held = Promise.withResolvers<void>();
    let opens = 0;
    vi.spyOn(connection, 'createConfirmChannel').mockImplementation(async () => {
      if (++opens === 2) await held.promise;
      return open();
    });

    refuseAcks(batch);
    await batch.deliver(JSON.stringify({ n: 0 }), {}, consumedQueue(batch));
    await clock.advance(500);
    await flush();
    await subscription.unsubscribe();
    held.resolve();
    await flush();

    // Pre-fix the replacement kept consuming after unsubscribe resolved, and
    // disconnect() could no longer reach it.
    const replacement = connection.channels.at(-1)!;
    expect(replacement).not.toBe(batch);
    expect(calls(replacement, 'cancel')).toBe(1);
    expect(calls(replacement, 'close')).toBe(1);
    await replacement.deliver(JSON.stringify({ n: 1 }), {}, consumedQueue(replacement));
    await flush();
    // Only the delivery that started the recovery was ever handled.
    expect(handled).toEqual([{ n: 0 }]);
    await broker.disconnect();
  });

  it('an unsubscribe while the old batch consumer is retired skips its replay', async () => {
    const { clock, connection, broker } = setup();
    await broker.connect();
    const subscription = await broker.subscribeBatch('t', () => {}, { maxSize: 1 });
    const batch = channel(connection, 1);
    const cancelled = Promise.withResolvers<void>();
    refuseAcks(batch);
    await batch.deliver(JSON.stringify({ n: 0 }), {}, consumedQueue(batch));
    // The replay's retire of the old consumer is held at its cancel.
    vi.spyOn(batch, 'cancel').mockImplementationOnce(() => cancelled.promise);
    await clock.advance(500);
    await flush();
    const before = connection.channels.length;
    await subscription.unsubscribe();
    cancelled.resolve();
    await flush();

    // No replacement batch channel was opened for the gone subscription.
    expect(connection.channels.length).toBe(before);
    await broker.disconnect();
  });

  /**
   * Starts a recovery whose replacement batch channel open is held, then runs
   * `stop` (an unsubscribe or a disconnect) with its retire of the old batch
   * channel held too, and releases the open first: the replay's check of the
   * subscription map runs while `stop` is still mid-retire.
   */
  async function replayDuringStop(
    stop: (broker: RabbitMqBroker, subscription: { unsubscribe(): Promise<void> }) => Promise<void>,
  ): Promise<{
    batch: FakeAmqpChannel;
    replacement: FakeAmqpChannel;
    connection: FakeAmqpConnection;
  }> {
    const { clock, connection, broker } = setup();
    await broker.connect();
    const subscription = await broker.subscribeBatch('t', () => {}, { maxSize: 1 });
    const batch = channel(connection, 1);
    const open = connection.createConfirmChannel.bind(connection);
    const opened = Promise.withResolvers<void>();
    let opens = 0;
    vi.spyOn(connection, 'createConfirmChannel').mockImplementation(async () => {
      if (++opens === 2) await opened.promise;
      return open();
    });
    refuseAcks(batch);
    await batch.deliver(JSON.stringify({ n: 0 }), {}, consumedQueue(batch));
    await clock.advance(500);
    await flush();
    // The replay has retired the old consumer and waits on the open; the
    // stop's own retire of that consumer is now held at its cancel.
    const cancelled = Promise.withResolvers<void>();
    vi.spyOn(batch, 'cancel').mockImplementationOnce(() => cancelled.promise);
    const stopping = stop(broker, subscription);
    await flush();
    opened.resolve();
    await flush();
    cancelled.resolve();
    await stopping;
    await flush();
    const replacement = connection.channels.at(-1)!;
    return { batch, replacement, connection };
  }

  it('an unsubscribe mid-retire still retires a replacement the replay opens meanwhile', async () => {
    const { batch, replacement } = await replayDuringStop((_, subscription) =>
      subscription.unsubscribe(),
    );
    expect(replacement).not.toBe(batch);
    expect(calls(replacement, 'cancel')).toBe(1);
    expect(calls(replacement, 'close')).toBe(1);
  });

  it('a disconnect mid-retire still retires a replacement the replay opens meanwhile', async () => {
    const { batch, replacement } = await replayDuringStop((broker) => broker.disconnect());
    expect(replacement).not.toBe(batch);
    expect(calls(replacement, 'cancel')).toBe(1);
    expect(calls(replacement, 'close')).toBe(1);
  });

  it('disconnect closes every dedicated batch channel, leaving the shared one to its owner', async () => {
    const { connection, broker } = setup();
    await broker.connect();
    await broker.subscribe('t', () => {}, { queue: 'q' });
    await broker.subscribeBatch('t', () => {});
    await broker.subscribeBatch('u', () => {});
    const shared = channel(connection, 0);

    await broker.disconnect();

    for (const index of [1, 2]) {
      const batch = channel(connection, index);
      expect(calls(batch, 'cancel')).toBe(1);
      expect(calls(batch, 'close')).toBe(1);
    }
    expect(calls(shared, 'cancel')).toBe(1);
  });

  it('a second unsubscribe of a batch subscription does nothing', async () => {
    const { connection, broker } = setup();
    await broker.connect();
    const subscription = await broker.subscribeBatch('t', () => {});
    await subscription.unsubscribe();
    await subscription.unsubscribe();

    expect(calls(channel(connection, 1), 'close')).toBe(1);
    await broker.disconnect();
  });
});

describe('RabbitMqBroker per-message replay racing a stop', () => {
  /**
   * Subscribes per-message consumers on queues `q0`, `q1`, … and starts a
   * recovery whose FIRST re-consume on the fresh shared channel is held, then
   * runs `stop` while it waits and releases it.
   */
  async function replayDuringStop(
    queues: number,
    stop: (
      broker: RabbitMqBroker,
      subscriptions: readonly { unsubscribe(): Promise<void> }[],
    ) => Promise<void>,
  ): Promise<{ fresh: FakeAmqpChannel; broker: RabbitMqBroker }> {
    const { clock, connection, broker } = setup();
    await broker.connect();
    const subscriptions = [];
    for (let index = 0; index < queues; index++) {
      subscriptions.push(await broker.subscribe('t', () => {}, { queue: `q${index}` }));
    }
    const shared = channel(connection, 0);
    const consumed = Promise.withResolvers<void>();
    const open = connection.createConfirmChannel.bind(connection);
    vi.spyOn(connection, 'createConfirmChannel').mockImplementationOnce(async () => {
      const fresh = await open();
      const consume = fresh.consume.bind(fresh);
      vi.spyOn(fresh, 'consume').mockImplementationOnce(async (...args) => {
        await consumed.promise;
        return consume(...args);
      });
      return fresh;
    });

    refuseAcks(shared);
    await shared.deliver(JSON.stringify({ n: 0 }), {}, 'q0');
    await clock.advance(500);
    await flush();
    const stopping = stop(broker, subscriptions);
    await flush();
    consumed.resolve();
    await stopping;
    await flush();
    return { fresh: connection.channels.at(-1)!, broker };
  }

  it('an unsubscribe while the consumer is re-created cancels the re-created consumer', async () => {
    const { fresh, broker } = await replayDuringStop(1, (_, [subscription]) =>
      subscription!.unsubscribe(),
    );
    expect(calls(fresh, 'consume')).toBe(1);
    expect(calls(fresh, 'cancel')).toBe(1);
    await broker.disconnect();
  });

  it('a disconnect while the consumer is re-created closes its channel', async () => {
    const { fresh } = await replayDuringStop(1, (broker) => broker.disconnect());
    expect(fresh.closed).toBe(true);
    expect(calls(fresh, 'consume')).toBe(0);
  });

  it('a consumer unsubscribed while an earlier one is re-created is not re-created', async () => {
    const { fresh, broker } = await replayDuringStop(2, (_, [, second]) => second!.unsubscribe());
    // Only the first consumer, which is still subscribed, consumes again.
    expect(calls(fresh, 'consume')).toBe(1);
    expect(calls(fresh, 'cancel')).toBe(0);
    await broker.disconnect();
  });
});

describe('RabbitMqBroker channel errors', () => {
  function setupLogged(): ReturnType<typeof setup> & { logs: string[] } {
    const clock = clockRuntime();
    const connection = new FakeAmqpConnection({ distinctChannels: true });
    const logs: string[] = [];
    const broker = new RabbitMqBroker(clock.runtime, new JsonSerializer(), {
      client: connection,
      logger: { error: (message) => logs.push(message) },
    });
    return { clock, connection, broker, logs };
  }

  const refused = Object.assign(new Error('Channel closed by server: 406 (PRECONDITION-FAILED)'), {
    code: 406,
  });

  it('a server-closed shared channel is replaced: publishes and consumers resume, health is faulted meanwhile', async () => {
    const { clock, connection, broker, logs } = setupLogged();
    await broker.connect();
    const received: unknown[] = [];
    await broker.subscribe(
      't',
      (message) => {
        received.push(message);
      },
      { queue: 'q' },
    );
    const shared = channel(connection, 0);

    expect(() => shared.emitError(refused)).not.toThrow();
    // A second error on the same channel is neither logged nor a second fault.
    expect(() => shared.emitError(refused)).not.toThrow();
    expect(await broker.isHealthy()).toBe(false);
    await clock.advance(500);
    await flush();

    // A fresh shared channel carries the replayed consumer; publishes have their own.
    const fresh = channel(connection, 1);
    expect(connection.channels.length).toBe(2);
    expect(calls(shared, 'close')).toBe(1);
    await broker.publish('t', { n: 1 });
    expect(calls(channel(connection, 2), 'publish')).toBe(1);
    await fresh.deliver(JSON.stringify({ n: 2 }), {}, consumedQueue(fresh));
    await flush();
    expect(received).toEqual([{ n: 2 }]);
    expect(logs.filter((line) => line.startsWith('RabbitMQ channel error:'))).toEqual([
      'RabbitMQ channel error: Error: Channel closed by server: 406 (PRECONDITION-FAILED) (code=406)',
    ]);
    await broker.disconnect();
  });

  it('a server-closed batch channel re-establishes its subscription on a fresh dedicated channel', async () => {
    const { clock, connection, broker, logs } = setupLogged();
    await broker.connect();
    const handled: unknown[] = [];
    await broker.subscribeBatch(
      't',
      (messages) => {
        handled.push(...messages.map((item) => item.message));
      },
      { maxSize: 1 },
    );
    const batch = channel(connection, 1);

    expect(() => batch.emitError(refused)).not.toThrow();
    expect(() => batch.emitError(refused)).not.toThrow();
    await clock.advance(500);
    await flush();

    // The replay opened a fresh shared channel and a fresh batch channel.
    const replacement = connection.channels.at(-1);
    expect(replacement).toBeDefined();
    expect(replacement).not.toBe(batch);
    if (replacement === undefined) return;
    await replacement.deliver(JSON.stringify({ n: 1 }), {}, consumedQueue(replacement));
    await flush();
    expect(handled).toEqual([{ n: 1 }]);
    expect(logs.filter((line) => line.startsWith('RabbitMQ channel error:'))).toHaveLength(1);
    await broker.disconnect();
  });

  it('a refused batch declaration rejects alone: no fault, no replay, its channel closed', async () => {
    const { clock, connection, broker } = setupLogged();
    await broker.connect();
    await broker.subscribe('t', () => {}, { queue: 'q' });
    const shared = channel(connection, 0);
    // The next channel opened is the batch subscription's: the server refuses
    // its queue declaration, emitting 'error' before the call rejects, as
    // amqplib does.
    const open = connection.createConfirmChannel.bind(connection);
    vi.spyOn(connection, 'createConfirmChannel').mockImplementationOnce(async () => {
      const opened = await open();
      vi.spyOn(opened, 'assertQueue').mockImplementationOnce(() => {
        opened.emitError(refused);
        return Promise.reject(refused);
      });
      return opened;
    });

    await expect(broker.subscribeBatch('t', () => {}, { maxSize: 1 })).rejects.toBe(refused);
    const rejected = channel(connection, 1);
    await clock.advance(500);
    await flush();

    // The refused channel is closed, nothing else was opened, and the other
    // consumer was neither cancelled nor replayed.
    expect(calls(rejected, 'close')).toBe(1);
    expect(calls(rejected, 'consume')).toBe(0);
    expect(connection.channels.length).toBe(2);
    expect(calls(shared, 'close')).toBe(0);
    expect(calls(shared, 'cancel')).toBe(0);
    expect(calls(shared, 'consume')).toBe(1);
    // Reachability is unchanged (the probe opens its own throwaway channel).
    expect(await broker.isHealthy()).toBe(true);
    await broker.disconnect();
  });

  it('an error on a shared channel a recovery already replaced starts no second recovery', async () => {
    const { clock, connection, broker } = setupLogged();
    await broker.connect();
    await broker.subscribeBatch('t', () => {}, { maxSize: 1 });
    const shared = channel(connection, 0);
    channel(connection, 1).emitError(refused);
    await clock.advance(500);
    await flush();
    const opened = connection.channels.length;
    // The batch channel's error replaced both channels.
    expect(opened).toBe(4);

    // The replaced shared channel's error is logged, and faults nothing.
    shared.emitError(refused);
    expect(await broker.reachability()).not.toBe(false);
    await clock.advance(500);
    await flush();
    // Only the reachability probe's throwaway channel was opened.
    expect(connection.channels.length).toBe(opened + 1);
    await broker.disconnect();
  });
});
