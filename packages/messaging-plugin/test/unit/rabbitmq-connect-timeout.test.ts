/** The bound on one whole RabbitMQ connection attempt, and what becomes of a connection that opens after it. */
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

describe('connect()', () => {
  it('gives up on a connection that never completes, after the whole limit', async () => {
    amqplib.connect.mockImplementation(() => never());
    const broker = create();
    const refused = broker.connect();
    let settled = false;
    void refused.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await clock.advance(9_999);
    await flushCloud();
    expect(settled).toBe(false);
    expect(amqplib.connect).toHaveBeenCalledExactlyOnceWith('amqp://test', {
      timeout: 10000,
      noDelay: true,
      signal: expect.any(AbortSignal),
    });
    const { signal } = amqplib.connect.mock.calls[0]![1] as { signal: AbortSignal };
    expect(signal.aborted).toBe(false);
    await clock.advance(1);
    expect(signal.aborted).toBe(true); // which ends the socket
    await expect(refused).rejects.toThrow(
      'RabbitMQ did not complete the connection within 10000 ms',
    );
    expect(broker.isReady()).toBe(false);
    expect(clock.timerCount()).toBe(0);
  });

  it.each([
    ['answers', (): Promise<void> => Promise.resolve(), false],
    ['refuses', (): Promise<void> => Promise.reject(new Error('Connection closed')), false],
    ['does not answer', never, true],
  ] as const)(
    'closes a connection that opens after the limit: the server %s the close',
    async (_name, close, hangs) => {
      const gate = Promise.withResolvers<SocketConnection>();
      amqplib.connect.mockImplementation(() => gate.promise);
      const broker = create();
      const refused = broker.connect();
      await clock.advance(10_000);
      await expect(refused).rejects.toThrow('within 10000 ms');
      const late = new SocketConnection({ distinctChannels: true });
      late.closing.mockImplementation(() => close());
      gate.resolve(late);
      await flushCloud();
      expect(late.closing).toHaveBeenCalledOnce();
      if (hangs) {
        await clock.advance(1_000);
        // The socket is ended, and its error can still be received.
        expect(late.destroy).toHaveBeenCalledOnce();
        expect(late.events.listenerCount('error')).toBe(1);
      } else {
        expect(late.destroy).not.toHaveBeenCalled();
        expect(late.events.listenerCount('error')).toBe(0);
      }
      expect(clock.timerCount()).toBe(0);
    },
  );

  it('gives up on a reconnect that never completes, and makes the next attempt', async () => {
    const broker = create();
    await broker.connect();
    const second = new SocketConnection({ distinctChannels: true });
    const attempts: Array<Promise<SocketConnection>> = [never(), Promise.resolve(second)];
    amqplib.connect.mockImplementation(
      () => attempts.shift() ?? Promise.resolve(new SocketConnection({ distinctChannels: true })),
    );
    connection.events.emit('close');
    await clock.advance(10_000); // the first reconnect attempt reaches its limit
    await clock.advance(60_000); // the next attempt is made and completes
    expect(amqplib.connect).toHaveBeenCalledTimes(3);
    expect(broker.isReady()).toBe(true);
    await broker.publish('t', { n: 1 });
    expect(second.channels.at(-1)!.calls.map(({ method }) => method)).toContain('publish');
    await clock.finish(broker.disconnect());
    expect(clock.timerCount()).toBe(0);
  });

  it('leaves an injected client alone', async () => {
    const broker = create({ client: connection });
    await broker.connect();
    expect(amqplib.connect).not.toHaveBeenCalled();
    await clock.finish(broker.disconnect());
    expect(clock.timerCount()).toBe(0);
  });
});
