/** Publishes go through a channel of their own: RabbitMQ closes the channel of a message it refuses. */
import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RabbitMqBroker } from '../../src/index.ts';
import { isBrokerOutage } from '../../src/outbox/publish-failure.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { clockRuntime } from '../fixtures/clock-runtime.ts';
import { flushCloud } from '../fixtures/cloud-transports.ts';
import { FakeAmqpConnection } from '../fixtures/fake-amqplib-client.ts';
import type { FakeAmqpChannel } from '../fixtures/fake-amqplib-client.ts';

const REFUSED = new Error('ACCESS_REFUSED - write access refused');
const TOO_LARGE = new Error(
  'PRECONDITION_FAILED - message size 202 is larger than configured max size 100',
);
const NOT_FOUND = Object.assign(new Error("NOT_FOUND - no exchange 'messaging'"), { code: 404 });
const UNAVAILABLE = { name: 'BackendUnavailableError' };
const methods = (channel: FakeAmqpChannel): string[] => channel.calls.map(({ method }) => method);

/** What RabbitMQ does with a message it refuses. */
function refuse(channel: FakeAmqpChannel, error = REFUSED): void {
  channel.emitError(error);
  channel.closeWithDrain();
}

let clock: ReturnType<typeof clockRuntime>;
let client: FakeAmqpConnection;
let broker: RabbitMqBroker;

beforeEach(async () => {
  clock = clockRuntime();
  client = new FakeAmqpConnection({ distinctChannels: true });
  broker = new RabbitMqBroker(clock.runtime, new JsonSerializer(), {
    client,
    consumerRetry: { maxAttempts: 2, delaysMs: [20] },
  });
  await broker.connect();
});

describe('the channel of publishes', () => {
  it('is shared by them, and closed at disconnect', async () => {
    await Promise.all([broker.publish('t', 1), broker.publish('t', 2)]);
    await broker.publish('t', 3);
    const [subscriptions, publishes, ...others] = client.channels;
    expect(others).toEqual([]);
    expect(methods(subscriptions!)).not.toContain('publish');
    expect(methods(publishes!).filter((method) => method === 'publish')).toHaveLength(3);
    await broker.disconnect();
    expect(client.channels.map(({ closed }) => closed)).toEqual([true, true]);
  });

  it('takes no subscription with it when RabbitMQ refuses a message', async () => {
    const failures: unknown[] = [];
    await broker.subscribe(
      't',
      async () => {
        const publish = broker.publish('forbidden', 1);
        await flushCloud();
        refuse(client.channels.at(-1)!);
        client.withholdConfirms = false;
        await publish.catch((error: unknown) => {
          failures.push(error);
          throw error;
        });
      },
      { queue: 'q' },
    );
    client.withholdConfirms = true;
    const subscriptions = client.channels[0]!;
    void subscriptions.deliver('1', {}, 'q', { exchange: 'messaging', routingKey: 't' });
    await clock.advance(1_000);
    expect(failures).toMatchObject([{ name: 'BackendOutcomeUnknownError' }]);
    // The attempt is counted, on the channel the message arrived on.
    const copy = subscriptions.calls.find(({ method }) => method === 'publish')!;
    expect(copy.args[1]).toBe('q.retry.20ms');
    expect(methods(subscriptions)).toContain('ack');
    expect(subscriptions.closed).toBe(false);
    expect(client.channels).toHaveLength(2);
    await broker.publish('t', 2);
    expect(client.channels).toHaveLength(3);
    expect(methods(client.channels[2]!)).toContain('publish');
    await broker.disconnect();
  });

  it('is opened again by the next publish when that failed', async () => {
    const open = vi
      .spyOn(client, 'createConfirmChannel')
      .mockRejectedValueOnce(new Error('no channel'));
    await expect(broker.publish('t', 1)).rejects.toMatchObject(UNAVAILABLE);
    await broker.publish('t', 2);
    expect(open).toHaveBeenCalledTimes(2);
    await broker.disconnect();
  });

  it('is closed when it opens after a disconnect', async () => {
    const opened = Promise.withResolvers<FakeAmqpChannel>();
    const channel = await client.createConfirmChannel();
    vi.spyOn(client, 'createConfirmChannel').mockReturnValueOnce(opened.promise);
    const publish = expect(broker.publish('t', 1)).rejects.toMatchObject({
      name: 'BackendUnavailableError',
    });
    await flushCloud();
    await clock.finish(broker.disconnect());
    opened.resolve(channel);
    await publish;
    expect(channel.closed).toBe(true);
    expect(methods(channel)).not.toContain('publish');
  });

  it('forgets a size limit learned while a stop waits for a handler', async () => {
    let second: unknown;
    await broker.subscribe(
      't',
      async () => {
        const publish = broker.publish('t', 'x'.repeat(200));
        await flushCloud();
        refuse(client.channels.at(-1)!, TOO_LARGE);
        await publish.catch(() => {});
        second = await broker.publish('t', 'x'.repeat(200)).then(
          () => 'sent',
          (error: unknown) => error,
        );
      },
      { queue: 'q' },
    );
    client.withholdConfirms = true;
    const channel = client.channels[0]!;
    void channel.deliver('1', {}, 'q', { exchange: 'messaging', routingKey: 't' });
    const closing = broker.disconnect();
    await clock.finish(closing);
    // Recorded in the handler, so its outcome cannot be swallowed with it.
    expect(second).toBeInstanceOf(RangeError);
    client.withholdConfirms = false;
    await broker.connect();
    await broker.publish('t', 'x'.repeat(200));
    await broker.disconnect();
  });

  it('takes the publishes in the order they were asked, also when it is replaced', async () => {
    await broker.publish('t', 0);
    refuse(client.channels.at(-1)!);
    const all = [1, 2, 3].map((n) => broker.publish('t', n));
    await Promise.resolve();
    all.push(broker.publish('t', 4));
    await Promise.all(all);
    const sent = client.channels.at(-1)!.calls.filter(({ method }) => method === 'publish');
    expect(sent.map(({ args }) => String(args[2]))).toEqual(['1', '2', '3', '4']);
    await broker.disconnect();
  });

  it('serves a handler that a stop waits for, and nobody after it', async () => {
    const outcomes: string[] = [];
    const opened = Promise.withResolvers<void>();
    await broker.subscribe(
      't',
      async () => {
        await broker.publish('t', 1).then(
          () => outcomes.push('sent'),
          (error: Error) => outcomes.push(error.name),
        );
      },
      { queue: 'q' },
    );
    const open = client.createConfirmChannel.bind(client);
    const late = vi.fn(async () => {
      // The channel of publishes is closing, and the connection still open.
      await expect(broker.publish('t', 2)).rejects.toThrow('is not connected');
    });
    vi.spyOn(client, 'createConfirmChannel').mockImplementationOnce(async () => {
      await opened.promise;
      const channel = await open();
      vi.spyOn(channel, 'close').mockImplementationOnce(late);
      return channel;
    });
    void client.channels[0]!.deliver('1', {}, 'q', { exchange: 'messaging', routingKey: 't' });
    await flushCloud();
    const closing = broker.disconnect();
    await flushCloud();
    opened.resolve();
    await clock.finish(closing);
    expect(outcomes).toEqual(['sent']);
    expect(late).toHaveBeenCalled();
    expect(client.channels).toHaveLength(2);
  });

  it('opens after the last frame of the one RabbitMQ closed, as a health check does', async () => {
    await broker.publish('t', 1);
    const publishes = client.channels.at(-1)!;
    const buffer = new EventEmitter();
    const open = client.createConfirmChannel.bind(client);
    vi.spyOn(client, 'createConfirmChannel').mockImplementation(async () =>
      Object.assign(await open(), { ch: 1, connection: { channels: [null, { buffer }] } }),
    );
    refuse(publishes);
    await broker.publish('t', 2);
    refuse(client.channels.at(-1)!);
    const publish = broker.publish('t', 3);
    const healthy = broker.isHealthy();
    await flushCloud();
    expect(client.channels).toHaveLength(3);
    buffer.emit('end');
    await publish;
    expect(await healthy).toBe(true);
    expect(client.channels).toHaveLength(5);
    await broker.disconnect();
  });
});

describe('a subscription that cannot be opened', () => {
  const LOST = new Error('Channel ended, no reply will be forthcoming');

  it.each([
    ['the channel is lost', LOST, { ...UNAVAILABLE, cause: LOST }],
    [
      'RabbitMQ refuses it',
      Object.assign(new Error('RESOURCE_LOCKED'), { code: 405 }),
      { code: 405 },
    ],
  ])('says so when %s', async (_name, error, expected) => {
    vi.spyOn(client.channels[0]!, 'assertQueue').mockRejectedValue(error);
    await expect(broker.subscribe('t', () => {}, { queue: 'q' })).rejects.toMatchObject(expected);
    await expect(broker.request('t', 1)).rejects.toMatchObject(expected);
    await broker.disconnect();
  });

  it('says so when a batch subscription gets no channel', async () => {
    vi.spyOn(client, 'createConfirmChannel').mockRejectedValueOnce(LOST);
    await expect(broker.subscribeBatch('t', () => {}, { queue: 'q' })).rejects.toMatchObject({
      ...UNAVAILABLE,
      cause: LOST,
    });
    await broker.disconnect();
  });
});

describe('a message sent beside one RabbitMQ refuses', () => {
  it('is reported as an outage, unless it may be the refused one', async () => {
    const outage = (error: unknown): Promise<boolean> =>
      isBrokerOutage(error, false, () => Promise.resolve(true), clock.runtime, 1_000);
    const lost = async (error: Error): Promise<unknown> => {
      const publish = broker.publish('t', 1).then(
        () => null,
        (reason: unknown) => reason,
      );
      await flushCloud();
      refuse(client.channels.at(-1)!, error);
      return await publish;
    };
    client.withholdConfirms = true;
    const beside = await lost(TOO_LARGE);
    expect(beside).toMatchObject({ name: 'BackendOutcomeUnknownError' });
    expect(await outage(beside)).toBe(true);
    const unknown = await lost(REFUSED);
    expect(unknown).toMatchObject({ name: 'BackendOutcomeUnknownError' });
    expect(await outage(unknown)).toBe(false);
    client.withholdConfirms = false;
    await broker.disconnect();
  });
});

/** The server closes the current shared channel at its next `method`. */
function failNext(method: 'bindQueue' | 'assertExchange', error: Error): Promise<void> {
  const open = client.createConfirmChannel.bind(client);
  const failed = Promise.withResolvers<void>();
  vi.spyOn(client, 'createConfirmChannel').mockImplementationOnce(async () => {
    const channel = await open();
    vi.spyOn(channel, method).mockImplementationOnce(() => {
      refuse(channel, error);
      failed.resolve();
      return Promise.reject(error);
    });
    return channel;
  });
  return failed.promise;
}

/** Publishes when the exchange is gone. */
async function publishToNothing(): Promise<void> {
  client.withholdConfirms = true;
  const publish = broker.publish('t', 'lost');
  publish.catch(() => {});
  await flushCloud();
  refuse(client.channels.at(-1)!, NOT_FOUND);
  await expect(publish).rejects.toMatchObject({ name: 'BackendOutcomeUnknownError' });
  client.withholdConfirms = false;
}

describe('an exchange that was deleted', () => {
  it('is declared again with every subscription before the next publish goes out', async () => {
    await broker.subscribe('t', () => {}, { queue: 'q' });
    client.withholdConfirms = true;
    const publish = broker.publish('t', 1);
    publish.catch(() => {});
    await flushCloud();
    refuse(client.channels[1]!, NOT_FOUND);
    await expect(publish).rejects.toMatchObject({ name: 'BackendOutcomeUnknownError' });
    client.withholdConfirms = false;
    expect(await broker.isHealthy()).toBe(false);
    await expect(broker.publish('t', 2)).rejects.toMatchObject(UNAVAILABLE);
    await clock.advance(5_000);
    expect(await broker.isHealthy()).toBe(true);
    const again = client.channels.findLast((channel) => methods(channel).includes('consume'))!;
    expect(again).not.toBe(client.channels[0]);
    expect(methods(again).slice(0, 2)).toEqual(['prefetch', 'assertExchange']);
    expect(methods(again)).toContain('bindQueue');
    await broker.publish('t', 3);
    const sent = client.channels
      .flatMap(({ calls }) => calls)
      .filter((c) => c.method === 'publish');
    expect(sent.map(({ args }) => String(args[2]))).toEqual(['1', '3']);
    await broker.disconnect();
  });

  it('changes nothing when a stop has begun to close the channels', async () => {
    await broker.publish('t', 1);
    const publishes = client.channels[1]!;
    vi.spyOn(publishes, 'close').mockImplementationOnce(() => {
      refuse(publishes, NOT_FOUND);
      return Promise.resolve();
    });
    await broker.disconnect();
    await broker.connect();
    await broker.publish('t', 2);
    await broker.disconnect();
  });

  it('is declared again when a subscription finds it gone', async () => {
    // Publishes have their channel already.
    await broker.publish('t', 0);
    await broker.subscribe('t', () => {}, { queue: 'q' });
    const shared = client.channels[0]!;
    vi.spyOn(shared, 'bindQueue').mockImplementationOnce(() => {
      refuse(shared, NOT_FOUND);
      return Promise.reject(NOT_FOUND);
    });
    await expect(broker.subscribe('u', () => {}, { queue: 'r' })).rejects.toMatchObject({
      ...UNAVAILABLE,
      cause: NOT_FOUND,
    });
    await expect(broker.request('u', 1)).rejects.toMatchObject(UNAVAILABLE);
    await expect(broker.publish('t', 1)).rejects.toMatchObject(UNAVAILABLE);
    await clock.advance(5_000);
    expect(client.channels.filter(({ closed }) => !closed).flatMap(methods)).toContain('consume');
    await broker.publish('t', 2);
    await broker.disconnect();
  });

  it('is declared again after the broker was closed and connected again', async () => {
    await broker.disconnect();
    await broker.connect();
    await publishToNothing();
    expect(await broker.isHealthy()).toBe(false);
    await clock.advance(5_000);
    expect(await broker.isHealthy()).toBe(true);
    await broker.publish('t', 1);
    await broker.disconnect();
  });

  it.each([
    ['is deleted again while the subscriptions open', 'bindQueue', NOT_FOUND],
    ['was declared on a channel that closed', 'assertExchange', NOT_FOUND],
    ['is back but the channel is not', 'bindQueue', REFUSED],
  ] as const)('is declared once more when it %s', async (_, method, error) => {
    await broker.subscribe('t', () => {}, { queue: 'q' });
    await publishToNothing();
    const failed = failNext(method, error);
    await clock.finish(failed);
    await clock.advance(30_000);
    const shared = client.channels.at(-1)!;
    expect(shared.closed).toBe(false);
    expect(methods(shared)).toContain('consume');
    expect(await broker.isHealthy()).toBe(true);
    await publishToNothing();
    await clock.advance(5_000);
    await broker.publish('t', 1);
    await broker.disconnect();
  });
});
