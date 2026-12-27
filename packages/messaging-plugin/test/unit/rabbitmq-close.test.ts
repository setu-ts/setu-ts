/** How a RabbitMQ broker lets go of its channels and of the connection it opened. */
import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RabbitMqBroker } from '../../src/index.ts';
import type { RabbitMqOptions } from '../../src/index.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { clockRuntime } from '../fixtures/clock-runtime.ts';
import { flushCloud } from '../fixtures/cloud-transports.ts';
import { FakeAmqpConnection } from '../fixtures/fake-amqplib-client.ts';

const amqplib = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock('amqplib', () => ({ connect: amqplib.connect }));

/** The fake connection as amqplib builds it: an emitter over a socket. */
class SocketConnection extends FakeAmqpConnection {
  readonly events = new EventEmitter();
  readonly destroy = vi.fn();
  readonly connection = { stream: { destroy: this.destroy } };
  readonly on = this.events.on.bind(this.events);
  readonly off = this.events.off.bind(this.events);
  readonly closing = vi.spyOn(this as FakeAmqpConnection, 'close');
}

const never = (): Promise<never> => new Promise(() => {});

let connection: SocketConnection;
let clock: ReturnType<typeof clockRuntime>;

function create(options: Partial<RabbitMqOptions> = {}): RabbitMqBroker {
  return new RabbitMqBroker(clock.runtime, new JsonSerializer(), {
    url: 'amqp://test',
    ...options,
  } as RabbitMqOptions);
}

beforeEach(() => {
  vi.clearAllMocks();
  clock = clockRuntime();
  connection = new SocketConnection({ distinctChannels: true });
  amqplib.connect.mockImplementation(() => Promise.resolve(connection));
});

describe('disconnect()', () => {
  it('closes the channel first, so that the last acknowledgement counts', async () => {
    const broker = create();
    await broker.connect();
    const gate = Promise.withResolvers<void>();
    await broker.subscribe('t', () => gate.promise, { queue: 'q' });
    void connection.channels[0]!.deliver('1', {}, 'q', { exchange: 'messaging', routingKey: 't' });
    await flushCloud();
    const closing = broker.disconnect();
    await flushCloud();
    gate.resolve();
    await clock.finish(closing);
    expect(connection.channels[0]!.calls.map(({ method }) => method)).toContain('ack');
    expect(connection.closing).toHaveBeenCalledOnce();
    expect(connection.lostAcks).toBe(0);
  });

  it('refuses a subscription that opens meanwhile, and leaves no consumer of it', async () => {
    const broker = create();
    await broker.connect();
    const handler = Promise.withResolvers<void>();
    await broker.subscribe('t', () => handler.promise, { queue: 'q' });
    const channel = connection.channels[0]!;
    void channel.deliver('1', {}, 'q', { exchange: 'messaging', routingKey: 't' });
    const opening = Promise.withResolvers<void>();
    const declare = channel.assertQueue.bind(channel);
    vi.spyOn(channel, 'assertQueue').mockImplementationOnce(async (...args) => {
      await opening.promise;
      return await declare(...args);
    });
    const consume = channel.consume.bind(channel);
    vi.spyOn(channel, 'consume').mockImplementationOnce(async (...args) => {
      const started = await consume(...args);
      // The first message arrives together with the server's answer.
      void channel.deliver('2', {}, 'late', { exchange: 'messaging', routingKey: 't' });
      return started;
    });
    const late = vi.fn();
    const subscribing = broker.subscribe('t', late, { queue: 'late' });
    const refused = expect(subscribing).rejects.toThrow('disconnected while subscribing');
    await flushCloud();
    const closing = broker.disconnect();
    await flushCloud();
    opening.resolve();
    await refused;
    const [consumed, cancelled] = ['consume', 'cancel'].map((name) =>
      channel.calls.filter(({ method }) => method === name),
    );
    expect([consumed!.length, cancelled!.length]).toEqual([2, 2]);
    expect(late).not.toHaveBeenCalled();
    handler.resolve();
    await clock.finish(closing);
    expect(connection.lostAcks).toBe(0);
  });

  it('refuses a subscription made after it began, and declares nothing for it', async () => {
    const broker = create();
    await broker.connect();
    const handler = Promise.withResolvers<void>();
    await broker.subscribe('t', () => handler.promise, { queue: 'q' });
    const channel = connection.channels[0]!;
    void channel.deliver('1', {}, 'q', { exchange: 'messaging', routingKey: 't' });
    await flushCloud();
    const closing = broker.disconnect();
    await flushCloud();
    await expect(broker.subscribe('t', () => {}, { queue: 'late' })).rejects.toThrow(
      'disconnected while subscribing',
    );
    expect(JSON.stringify(channel.calls)).not.toContain('late');
    handler.resolve();
    await clock.finish(closing);
  });

  it('lets a running handler open the reply inbox it asked for just before', async () => {
    const broker = create();
    await broker.connect();
    const handler = Promise.withResolvers<void>();
    await broker.subscribe('t', () => handler.promise, { queue: 'q' });
    const channel = connection.channels[0]!;
    void channel.deliver('1', {}, 'q', { exchange: 'messaging', routingKey: 't' });
    const opening = Promise.withResolvers<void>();
    const declare = channel.assertQueue.bind(channel);
    vi.spyOn(channel, 'assertQueue').mockImplementationOnce(async (...args) => {
      await opening.promise;
      return await declare(...args);
    });
    const requesting = broker.request('ask', {}, { timeoutMs: 50 });
    const timedOut = expect(requesting).rejects.toThrow(/timed out/i);
    await flushCloud();
    const closing = broker.disconnect();
    await flushCloud();
    opening.resolve();
    await flushCloud();
    await clock.advance(60);
    await timedOut;
    handler.resolve();
    await clock.finish(closing);
  });

  it('refuses a reply inbox that was opening, also once it is connected again', async () => {
    const broker = create();
    await broker.connect();
    const channel = connection.channels[0]!;
    const opening = Promise.withResolvers<void>();
    const declare = channel.assertQueue.bind(channel);
    vi.spyOn(channel, 'assertQueue').mockImplementationOnce(async (...args) => {
      await opening.promise;
      return await declare(...args);
    });
    const requesting = broker.request('ask', {}, { timeoutMs: 60_000 });
    await flushCloud();
    const closing = broker.disconnect();
    await flushCloud();
    opening.resolve();
    await clock.finish(closing);
    // Connected again: the request stayed refused, and nothing was opened for
    // its inbox on the new connection.
    await broker.connect();
    await expect(requesting).rejects.toThrow('Broker disconnected before a reply was received');
    const next = connection.channels.at(-1)!;
    expect(next.calls.map(({ method }) => method)).not.toContain('consume');
    // The inbox was retired on the connection it opened on.
    expect(channel.calls.map(({ method }) => method)).toContain('cancel');
    await clock.finish(broker.disconnect());
  });

  it('ends when the server never answers a reply inbox that is opening', async () => {
    const broker = create();
    await broker.connect();
    vi.spyOn(connection.channels[0]!, 'assertQueue').mockImplementationOnce(() => never());
    const refused = broker.request('ask', {}).catch((error: Error) => error.message);
    await flushCloud();
    const started = clock.runtime.hrtime();
    await clock.finish(broker.disconnect());
    expect(clock.runtime.hrtime() - started).toBeLessThanOrEqual(1_000);
    expect(await refused).toBe('Broker disconnected before a reply was received');
    expect(clock.timerCount()).toBe(0);
  });

  it('closes its channel on a connection of the application, which stays open', async () => {
    const broker = create({ client: connection });
    await broker.connect();
    await broker.disconnect();
    expect(connection.channels[0]!.closed).toBe(true);
    expect(connection.closing).not.toHaveBeenCalled();
  });

  it.each([
    ['answers', (): Promise<void> => Promise.resolve(), 0],
    ['refuses', (): Promise<void> => Promise.reject(new Error('Connection closed')), 0],
    ['does not answer', never, 1],
  ])('the server %s: destroyed sockets', async (_name, close, destroyed) => {
    connection.closing.mockImplementation(close);
    const broker = create();
    await broker.connect();
    await clock.finish(broker.disconnect());
    // amqplib gives up its timers only when the socket fails.
    expect(connection.destroy.mock.calls).toEqual(
      destroyed === 0 ? [] : [[expect.any(Error) as Error]],
    );
    // An `error` event without a listener throws, which ends a process.
    expect(connection.events.listenerCount('error')).toBe(1);
  });
});

describe('connect()', () => {
  it('survives a connection that breaks while it is used for the first time', async () => {
    vi.spyOn(connection, 'createConfirmChannel').mockImplementation(() => {
      connection.events.emit('error', new Error('ECONNRESET'));
      return Promise.reject(new Error('Connection closed'));
    });
    await expect(create().connect()).rejects.toThrow('Connection closed');
  });

  it.each(['the connection', 'the channel'])(
    'keeps nothing when the broker is disconnected while %s opens',
    async (opening) => {
      const gate = Promise.withResolvers<void>();
      const open = connection.createConfirmChannel.bind(connection);
      if (opening === 'the connection') {
        amqplib.connect.mockImplementation(() => gate.promise.then(() => connection));
      } else {
        vi.spyOn(connection, 'createConfirmChannel').mockImplementation(() =>
          gate.promise.then(open),
        );
      }
      const broker = create();
      const connecting = broker.connect();
      connecting.catch(() => {});
      await flushCloud();
      await clock.finish(broker.disconnect());
      gate.resolve();
      await expect(connecting).rejects.toThrow('disconnected while it was connecting');
      expect(connection.closing).toHaveBeenCalledOnce();
      expect(broker.isReady()).toBe(false);
    },
  );

  it('leaves a later connect alone when its own channel opens too late', async () => {
    const gate = Promise.withResolvers<void>();
    const open = connection.createConfirmChannel.bind(connection);
    vi.spyOn(connection, 'createConfirmChannel').mockImplementationOnce(() =>
      gate.promise.then(open),
    );
    const broker = create({ client: connection });
    const first = broker.connect();
    first.catch(() => {});
    await flushCloud();
    await clock.finish(broker.disconnect());
    await broker.connect();
    gate.resolve();
    await expect(first).rejects.toThrow('disconnected while it was connecting');
    expect(connection.channels.map(({ closed }) => closed)).toEqual([false, true]);
    await broker.publish('t', { n: 1 });
    await clock.finish(broker.disconnect());
  });

  const refuse = (server: FakeAmqpConnection): void => {
    const open = server.createConfirmChannel.bind(server);
    vi.spyOn(server, 'createConfirmChannel').mockImplementation(async () => {
      const channel = await open();
      vi.spyOn(channel, 'assertExchange').mockRejectedValue(new Error('PRECONDITION-FAILED'));
      return channel;
    });
  };

  it('closes the connection it opened when its exchange is refused', async () => {
    refuse(connection);
    const broker = create();
    await expect(broker.connect()).rejects.toThrow('PRECONDITION-FAILED');
    expect(connection.closing).toHaveBeenCalledOnce();
    expect(broker.isReady()).toBe(false);
    connection = new SocketConnection();
    await broker.connect();
    expect(broker.isReady()).toBe(true);
    await broker.disconnect();
  });

  it('leaves a later connect alone when it failed and the server does not answer', async () => {
    refuse(connection);
    connection.closing.mockImplementation(never);
    const broker = create();
    const first = broker.connect();
    first.catch(() => {});
    await flushCloud();
    expect(connection.closing).toHaveBeenCalledOnce();
    await clock.finish(broker.disconnect());
    connection = new SocketConnection();
    await broker.connect();
    await clock.advance(1_000);
    await expect(first).rejects.toThrow('PRECONDITION-FAILED');
    await broker.publish('t', { n: 1 });
    await broker.disconnect();
    expect(connection.closing).toHaveBeenCalledOnce();
  });

  it('sends nothing before the exchange is declared', async () => {
    const declared = Promise.withResolvers<void>();
    const open = connection.createConfirmChannel.bind(connection);
    vi.spyOn(connection, 'createConfirmChannel').mockImplementationOnce(async () => {
      const channel = await open();
      vi.spyOn(channel, 'assertExchange').mockReturnValue(declared.promise);
      return channel;
    });
    const broker = create();
    const connecting = broker.connect();
    await flushCloud();
    await expect(broker.publish('t', 1)).rejects.toThrow('is not connected');
    declared.resolve();
    await connecting;
    await broker.publish('t', 2);
    await broker.disconnect();
  });

  it('leaves no listener behind when it was called twice at once', async () => {
    const broker = create({ client: connection });
    await Promise.all([broker.connect(), broker.connect()]);
    await broker.disconnect();
    expect(connection.events.listenerCount('close')).toBe(0);
  });

  it('closes only its channel on a connection of the application', async () => {
    refuse(connection);
    await expect(create({ client: connection }).connect()).rejects.toThrow('PRECONDITION-FAILED');
    expect(connection.channels[0]!.closed).toBe(true);
    expect(connection.closing).not.toHaveBeenCalled();
  });
});

it.each(['its own', 'an injected'])(
  'keeps nothing that %s connection opens for a reconnect after the stop',
  async (kind) => {
    const broker = create(kind === 'its own' ? {} : { client: connection });
    await broker.connect();
    const old = connection;
    const gate = Promise.withResolvers<void>();
    if (kind === 'its own') {
      connection = new SocketConnection({ distinctChannels: true });
      amqplib.connect.mockImplementation(() => gate.promise.then(() => connection));
    } else {
      const open = old.createConfirmChannel.bind(old);
      vi.spyOn(old, 'createConfirmChannel').mockImplementation(() => gate.promise.then(open));
    }
    old.events.emit('close');
    await clock.advance(60_000);
    await clock.finish(broker.disconnect());
    gate.resolve();
    await flushCloud();
    // Each attempt gave the same connection, and each closes what it got.
    if (kind === 'its own') {
      expect(amqplib.connect.mock.calls.length).toBeGreaterThan(1);
      expect(connection.closing).toHaveBeenCalledTimes(amqplib.connect.mock.calls.length - 1);
    } else expect(old.channels.map(({ closed }) => closed)).toEqual([true, true]);
  },
);

it('opens no connection when the stop comes while a reconnect closes the old one', async () => {
  const broker = create();
  await broker.connect();
  const [closing, gate] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  connection.closing.mockImplementation(() => {
    closing.resolve();
    return gate.promise;
  });
  connection.events.emit('close');
  await clock.finish(closing.promise);
  const stopped = broker.disconnect();
  await flushCloud();
  gate.resolve();
  await clock.finish(stopped);
  await clock.advance(60_000);
  expect(amqplib.connect).toHaveBeenCalledOnce();
});

it('reconnects once although handlers end meanwhile', async () => {
  const broker = create();
  await broker.connect();
  const old = connection;
  const [handled, reopened] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  await broker.subscribe('t', () => handled.promise, { queue: 'q' });
  const one = { maxSize: 1, maxWaitMs: 10 };
  await broker.subscribeBatch('t', () => handled.promise, { queue: 'b', ...one });
  const ended = await broker.subscribeBatch('t', () => handled.promise, { queue: 'c', ...one });
  const [shared, batch, other] = old.channels;
  void shared!.deliver('1', {}, 'q', { exchange: 'messaging', routingKey: 't' });
  void batch!.deliver('2', {}, 'b', { exchange: 'messaging', routingKey: 't' });
  void other!.deliver('3', {}, 'c', { exchange: 'messaging', routingKey: 't' });
  await flushCloud();
  void ended.unsubscribe();
  connection = new SocketConnection({ distinctChannels: true });
  amqplib.connect.mockImplementation(() => reopened.promise.then(() => connection));
  shared!.endConsumers('q');
  await clock.advance(1_000);
  expect(amqplib.connect).toHaveBeenCalledTimes(2);
  for (const channel of old.channels) channel.emitClose();
  handled.resolve();
  await flushCloud();
  reopened.resolve();
  await clock.advance(60_000);
  expect(amqplib.connect).toHaveBeenCalledTimes(2);
  expect(await broker.isHealthy()).toBe(true);
  await clock.finish(broker.disconnect());
});

it('reconnects although the old connection does not answer its close', async () => {
  const broker = create();
  await broker.connect();
  const old = connection;
  old.closing.mockImplementation(never);
  connection = new SocketConnection({ distinctChannels: true });
  old.events.emit('close');
  await clock.advance(60_000);
  await broker.publish('t', { n: 1 });
  expect(connection.channels.at(-1)!.calls.map(({ method }) => method)).toContain('publish');
  expect(old.destroy).toHaveBeenCalled();
  await clock.finish(broker.disconnect());
});
