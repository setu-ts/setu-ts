/** Closes RabbitMQ never answers: shutdown and the reconnect go on without them. */
import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IAmqpQueueConnection } from '../../src/interfaces/index.ts';
import { RabbitMqQueue } from '../../src/adapters/rabbitmq-queue.ts';
import { FakeAmqpBroker, FakeAmqpQueueChannel } from '../fixtures/fake-amqplib-client.ts';
import { FakeRuntimeServices } from '../fixtures/fake-runtime.ts';

const factory = vi.hoisted(() => ({ connect: vi.fn<() => Promise<IAmqpQueueConnection>>() }));
vi.mock('amqplib', () => ({ connect: factory.connect }));

const never = (): Promise<never> => new Promise(() => {});

/** An amqplib connection; `silent` ones never answer a close, theirs or a channel's. */
class Connection extends EventEmitter {
  readonly channels: FakeAmqpQueueChannel[] = [];
  readonly broker = new FakeAmqpBroker();
  readonly destroyed: unknown[] = [];
  readonly connection = {
    stream: { destroy: (error: unknown): void => void this.destroyed.push(error) },
  };
  closes = 0;
  constructor(public silent = false) {
    super();
  }
  createChannel(): Promise<FakeAmqpQueueChannel> {
    const channel = new FakeAmqpQueueChannel({}, this.broker);
    const close = channel.close.bind(channel);
    channel.close = () => (this.silent ? never() : close());
    this.channels.push(channel);
    return Promise.resolve(channel);
  }
  close(): Promise<void> {
    this.closes++;
    return this.silent ? never() : Promise.resolve();
  }
}

/** Whether a promise has settled, after pending work has run. */
async function settled(promise: Promise<unknown>): Promise<boolean> {
  let done = false;
  void promise.then(() => (done = true));
  await new Promise((resolve) => setTimeout(resolve, 0));
  return done;
}

const job = { id: 'a', name: 'email', data: {}, attempts: 1, maxAttempts: 3, availableAtMs: 0 };

describe('RabbitMQ queue closes that are never answered', () => {
  let runtime: FakeRuntimeServices;
  beforeEach(() => {
    factory.connect.mockReset();
    runtime = new FakeRuntimeServices(0);
  });

  it('disconnects within five seconds for each close and ends the socket', async () => {
    const connection = new Connection(true);
    factory.connect.mockResolvedValueOnce(connection);
    const queue = new RabbitMqQueue(runtime);
    await queue.connect();
    const disconnecting = queue.disconnect();
    // The connection is lost while the channel's close is waited for.
    connection.emit('error', new Error('read ECONNRESET'));
    await runtime.advanceMs(4_900);
    expect(connection.closes).toBe(0);
    await runtime.advanceMs(200);
    expect(connection.closes).toBe(1);
    expect(await settled(disconnecting)).toBe(false);
    await runtime.advanceMs(5_000);
    expect(await settled(disconnecting)).toBe(true);
    expect(queue.isReady()).toBe(false);
    expect(connection.destroyed).toEqual([expect.any(Error)]);
    // What the abandoned pair reports later still has a listener.
    connection.emit('error', new Error('Heartbeat timeout'));
    expect(connection.channels[0].listenerCount('error')).toBe(2);
  });

  it('disconnects within ten seconds while it holds a job it cannot give back', async () => {
    const connection = new Connection();
    const confirmChannel = async () =>
      Object.assign(await connection.createChannel(), { confirmMode: true });
    Object.assign(connection, { createConfirmChannel: confirmChannel });
    factory.connect.mockResolvedValueOnce(connection);
    const queue = new RabbitMqQueue(runtime);
    await queue.connect();
    await queue.enqueue(job);
    expect(await queue.reserve(job.name, 1, 0)).toHaveLength(1);
    connection.silent = true;
    const publishes = connection.channels.map((channel) =>
      vi.spyOn(channel, 'publish').mockImplementation(() => true),
    );
    const disconnecting = queue.disconnect();
    await runtime.advanceMs(4_900);
    expect(publishes.reduce((sum, publish) => sum + publish.mock.calls.length, 0)).toBe(1);
    expect(await settled(disconnecting)).toBe(false);
    for (let i = 0; i < 6; i++) await runtime.advanceMs(900);
    expect(await settled(disconnecting)).toBe(true);
    expect(connection.destroyed).toHaveLength(1);
  });

  it('leaves no listener or timer behind when the closes are answered', async () => {
    const connection = new Connection();
    factory.connect.mockResolvedValueOnce(connection);
    const queue = new RabbitMqQueue(runtime);
    await queue.connect();
    const cleared = vi.spyOn(runtime, 'clearTimeout');
    const set = vi.spyOn(runtime, 'setTimeout');
    await queue.disconnect();
    expect(set).toHaveBeenCalledTimes(3);
    expect(cleared).toHaveBeenCalledTimes(3);
    expect(connection.destroyed).toEqual([]);
    expect(connection.listenerCount('error')).toBe(0);
    expect(connection.channels[0].listenerCount('error')).toBe(0);
  });

  it('closes a facade that has no events and no socket', async () => {
    const close = never;
    const client = {
      createChannel: () => Promise.resolve(new FakeAmqpQueueChannel()),
      close,
    } as unknown as IAmqpQueueConnection;
    factory.connect.mockResolvedValueOnce(client);
    const queue = new RabbitMqQueue(runtime);
    await queue.connect();
    const disconnecting = queue.disconnect();
    await runtime.advanceMs(5_100);
    expect(await settled(disconnecting)).toBe(true);
  });

  it('does not let a socket that cannot be ended fail the shutdown', async () => {
    const connection = new Connection(true);
    connection.connection.stream.destroy = () => {
      throw new Error('already gone');
    };
    factory.connect.mockResolvedValueOnce(connection);
    const queue = new RabbitMqQueue(runtime);
    await queue.connect();
    const disconnecting = queue.disconnect();
    await runtime.advanceMs(10_200);
    expect(await settled(disconnecting)).toBe(true);
  });

  it('reconnects after an old connection that never answers', async () => {
    const lost = new Connection(true);
    const next = new Connection();
    factory.connect.mockResolvedValueOnce(lost).mockResolvedValueOnce(next);
    const queue = new RabbitMqQueue(runtime);
    await queue.connect();
    lost.emit('error', new Error('read ECONNRESET'));
    await runtime.advanceMs(1_000);
    expect(factory.connect).toHaveBeenCalledTimes(1);
    await runtime.advanceMs(10_100);
    expect(factory.connect).toHaveBeenCalledTimes(2);
    expect(await queue.isHealthy!()).toBe(true);
    await queue.enqueue(job);
    expect(next.channels[1].calls.map((call) => call.method)).toContain('publish');
    await queue.disconnect();
  });

  it('drops a reconnect that a shutdown and a new connect() overtook', async () => {
    const lost = new Connection(true);
    const current = new Connection();
    factory.connect.mockResolvedValueOnce(lost).mockResolvedValueOnce(current);
    const queue = new RabbitMqQueue(runtime);
    await queue.connect();
    lost.emit('close');
    await runtime.advanceMs(1_000);
    // The attempt waits for the old channel. Now it can be answered again.
    lost.silent = false;
    await queue.disconnect();
    await queue.connect();
    await runtime.advanceMs(20_000);
    expect(factory.connect).toHaveBeenCalledTimes(2);
    expect(current.closes).toBe(0);
    expect(await queue.isHealthy!()).toBe(true);
    await queue.enqueue(job);
    await queue.disconnect();
    expect(current.closes).toBe(1);
  });

  it('closes once for overlapping disconnects, and keeps the connection opened after them', async () => {
    const first = new Connection(true);
    const current = new Connection();
    factory.connect.mockResolvedValueOnce(first).mockResolvedValueOnce(current);
    const queue = new RabbitMqQueue(runtime);
    await queue.connect();
    const one = queue.disconnect();
    const two = queue.disconnect().then(() => queue.connect());
    await runtime.advanceMs(10_200);
    await Promise.all([one, two]);
    await runtime.advanceMs(20_000);
    expect(first.closes).toBe(1);
    expect(queue.isReady()).toBe(true);
    await queue.disconnect();
    expect(current.closes).toBe(1);
  });

  it('shares one consumer, one publisher and one probe across overlapping connects', async () => {
    const connection = new Connection();
    // Injected: through the mocked import this passed without the shared attempt.
    const queue = new RabbitMqQueue(runtime, {
      client: connection as unknown as IAmqpQueueConnection,
    });
    await Promise.all([queue.connect(), queue.connect()]);
    expect(connection.channels).toHaveLength(3);
    await queue.disconnect();
  });

  it('waits for a slow disconnect before it connects again', async () => {
    const first = new Connection(true);
    const current = new Connection();
    factory.connect.mockResolvedValueOnce(first).mockResolvedValueOnce(current);
    const queue = new RabbitMqQueue(runtime);
    await queue.connect();
    const closing = queue.disconnect();
    const again = queue.connect();
    await settled(Promise.resolve());
    expect(factory.connect).toHaveBeenCalledTimes(1);
    await runtime.advanceMs(10_200);
    await Promise.all([closing, again]);
    expect(queue.isReady()).toBe(true);
    await queue.disconnect();
    expect(current.closes).toBe(1);
  });

  it('opens nothing for a connect() that a second disconnect() cancelled', async () => {
    const first = new Connection(true);
    factory.connect.mockResolvedValueOnce(first);
    const queue = new RabbitMqQueue(runtime);
    await queue.connect();
    const closing = queue.disconnect();
    const refused = expect(queue.connect()).rejects.toThrow('disconnected while it was connecting');
    const closingAgain = queue.disconnect();
    await runtime.advanceMs(10_200);
    await Promise.all([closing, refused, closingAgain]);
    expect(factory.connect).toHaveBeenCalledTimes(1);
    expect(queue.isReady()).toBe(false);
  });

  it('keeps a newer connection when an abandoned one opens after it', async () => {
    const opening = Promise.withResolvers<IAmqpQueueConnection>();
    const late = new Connection();
    const current = new Connection();
    factory.connect.mockImplementationOnce(() => opening.promise).mockResolvedValueOnce(current);
    const queue = new RabbitMqQueue(runtime);
    const refused = expect(queue.connect()).rejects.toThrow('disconnected while it was connecting');
    await settled(Promise.resolve());
    await queue.disconnect();
    await queue.connect();
    opening.resolve(late);
    await refused;
    expect([late.closes, late.channels.length]).toEqual([1, 0]);
    expect(await queue.isHealthy!()).toBe(true);
    await queue.disconnect();
    expect(current.closes).toBe(1);
  });

  it('stays disconnected when disconnect() is called while the connection opens', async () => {
    const opening = Promise.withResolvers<IAmqpQueueConnection>();
    const late = new Connection();
    factory.connect.mockImplementationOnce(() => opening.promise);
    const queue = new RabbitMqQueue(runtime);
    const connecting = queue.connect();
    const refused = expect(connecting).rejects.toThrow('disconnected while it was connecting');
    await queue.disconnect();
    opening.resolve(late);
    await refused;
    expect(queue.isReady()).toBe(false);
    expect(late.closes).toBe(1);
  });

  it('stays disconnected when disconnect() is called while the channel opens', async () => {
    const connection = new Connection();
    const next = new Connection();
    const opening = Promise.withResolvers<FakeAmqpQueueChannel>();
    connection.createChannel = () => opening.promise;
    factory.connect.mockResolvedValueOnce(connection).mockResolvedValueOnce(next);
    const queue = new RabbitMqQueue(runtime);
    const refused = expect(queue.connect()).rejects.toThrow('disconnected while it was connecting');
    await settled(Promise.resolve());
    // The connect() after the shutdown is a new attempt, not the abandoned one.
    const closing = queue.disconnect();
    const again = queue.connect();
    const channel = new FakeAmqpQueueChannel();
    opening.resolve(channel);
    await Promise.all([refused, closing, again]);
    expect(channel.calls.map((call) => call.method)).toContain('close');
    expect(queue.isReady()).toBe(true);
    await queue.enqueue(job);
    expect(next.channels[1].calls.map((call) => call.method)).toContain('publish');
    expect(next.closes).toBe(0);
    await queue.disconnect();
  });

  it('leaves nothing behind when the channel cannot be opened', async () => {
    const failed = new Connection();
    failed.createChannel = () => {
      failed.emit('error', new Error('read ECONNRESET'));
      return Promise.reject(new Error('Channel closed'));
    };
    const current = new Connection();
    factory.connect.mockResolvedValueOnce(failed).mockResolvedValueOnce(current);
    const queue = new RabbitMqQueue(runtime);
    await expect(queue.connect()).rejects.toThrow('Channel closed');
    expect(failed.closes).toBe(1);
    await queue.connect();
    // The first attempt's retry would replace this connection.
    await runtime.advanceMs(20_000);
    expect(factory.connect).toHaveBeenCalledTimes(2);
    expect(current.closes).toBe(0);
    await queue.disconnect();
    expect(current.closes).toBe(1);
  });

  it('closes only its own connection when a new connect() overtook the opening', async () => {
    const lost = new Connection();
    const late = new Connection();
    const current = new Connection();
    const opening = Promise.withResolvers<IAmqpQueueConnection>();
    factory.connect
      .mockResolvedValueOnce(lost)
      .mockImplementationOnce(() => opening.promise)
      .mockResolvedValueOnce(current);
    const queue = new RabbitMqQueue(runtime);
    await queue.connect();
    lost.emit('close');
    await runtime.advanceMs(1_000);
    expect(factory.connect).toHaveBeenCalledTimes(2);
    await queue.disconnect();
    await queue.connect();
    const declared = (): number =>
      current.channels
        .flatMap((channel) => channel.calls)
        .filter((call) => call.method === 'assertQueue').length;
    await queue.enqueue(job);
    const before = declared();
    expect(before).toBeGreaterThan(0);
    opening.resolve(late);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect([late.closes, current.closes]).toEqual([1, 0]);
    // The queues the new connection declared are still known.
    await queue.enqueue(job);
    expect(declared()).toBe(before);
    // The new connection still reports its own loss.
    expect(current.listenerCount('error')).toBe(1);
    expect(await queue.isHealthy!()).toBe(true);
    await queue.disconnect();
  });
});
