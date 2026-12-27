import { loggerDouble } from '../../../../test/fixtures/capability-doubles.ts';
/**
 * RabbitMQ job durability: persistent publishes and publisher confirms.
 *
 * Before 0.9.0 every job was published TRANSIENT into durable queues on a plain
 * channel, so a RabbitMQ restart silently discarded every job not yet processed
 * — measured against RabbitMQ 4.3.5: 5 jobs → 0 after a restart — while
 * `add()` had already resolved. These tests pin the wire properties at all
 * four publish sites, the confirm semantics, and the ack-after-accept order of
 * a retry and a dead-letter; the restart itself is proven against a real broker
 * in `durability-real.test.ts`.
 */
import { describe, expect, it, vi } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { CAPABILITIES } from '@setu-ts/common';
import type { IPlugin, IQueue } from '@setu-ts/common';
import {
  DEFAULT_PUBLISH_TIMEOUT_MS,
  RabbitMqQueue,
  resolvePublishTimeoutMs,
} from '../../src/adapters/rabbitmq-queue.ts';
import { QueuePlugin } from '../../src/plugin/queue-plugin.ts';
import type { RabbitMqQueueOptions, StoredJob } from '../../src/interfaces/index.ts';
import {
  type FakeAmqpQueueChannel,
  FakeAmqpQueueConnection,
  type FakeAmqpQueueOptions,
} from '../fixtures/fake-amqplib-client.ts';
import { FakeRuntimeServices } from '../fixtures/fake-runtime.ts';

async function connected(
  fake: FakeAmqpQueueOptions = {},
  options: Omit<RabbitMqQueueOptions, 'client'> = {},
): Promise<{
  queue: RabbitMqQueue;
  channel: FakeAmqpQueueChannel;
  consumer: FakeAmqpQueueChannel;
  connection: FakeAmqpQueueConnection;
  runtime: FakeRuntimeServices;
}> {
  const runtime = new FakeRuntimeServices();
  const connection = new FakeAmqpQueueConnection(fake);
  const queue = new RabbitMqQueue(runtime, { ...options, client: connection });
  await queue.connect();
  return {
    queue,
    channel: connection.publisher,
    consumer: connection.consumer,
    connection,
    runtime,
  };
}

function job(runtime: FakeRuntimeServices, id: string, delayMs = 0): StoredJob<unknown> {
  return {
    id,
    name: 'emails',
    data: { id },
    attempts: 0,
    maxAttempts: 3,
    availableAtMs: runtime.now() + delayMs,
  };
}

function publishes(channel: FakeAmqpQueueChannel): { queue: string; options: unknown }[] {
  return channel.calls
    .filter((call) => call.method === 'publish')
    .map((call) => ({ queue: (call.args[0] || call.args[1]) as string, options: call.args[3] }));
}

function acks(channel: FakeAmqpQueueChannel): number {
  return channel.calls.filter((call) => call.method === 'ack').length;
}

/** Lets queued microtasks (a delivered confirm) settle. */
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/**
 * Settles `call` as a string after first proving it is STILL PENDING once all
 * immediate work has run, then advances the fake clock past the bound.
 *
 * The pending check is load-bearing: `advanceMs` jumps the clock before queued
 * microtasks run, so without it the deadline wins the race even for a publish
 * that never waits on the broker — a version of this test that skipped it
 * passed with confirms disabled entirely.
 */
async function outcomeAfterBound(
  runtime: FakeRuntimeServices,
  call: Promise<unknown>,
  advanceMs: number,
): Promise<string> {
  let done = false;
  const outcome = call
    .then(
      () => 'resolved',
      (e: Error) => (e.cause instanceof Error ? e.cause.message : e.message),
    )
    .finally(() => {
      done = true;
    });
  await settle();
  expect(done).toBe(false);
  await runtime.advanceMs(advanceMs);
  return await outcome;
}

describe('RabbitMqQueue durability', () => {
  it('publishes every job persistent at all four publish sites', async () => {
    const { queue, channel, runtime } = await connected();
    await queue.enqueue(job(runtime, 'ready'));
    await queue.enqueue(job(runtime, 'delayed', 5_000));
    const [first] = await queue.reserve('emails', 1, runtime.now());
    await queue.requeue('emails', first!.id, runtime.now() + 1_000, 1, first!.claimToken);
    await queue.enqueue(job(runtime, 'doomed'));
    const [doomed] = await queue.reserve('emails', 1, runtime.now());
    await queue.deadLetter('emails', doomed!.id, runtime.now(), doomed!.claimToken);

    const sent = publishes(channel);
    expect(sent.map((p) => p.queue)).toEqual([
      'he.queue.emails.ready',
      'he.queue.delay.5',
      'he.queue.delay.3',
      'he.queue.emails.ready',
      'he.queue.emails.dead',
    ]);
    for (const publish of sent) {
      expect((publish.options as { persistent?: unknown }).persistent).toBe(true);
    }
    // The site-specific options survive beside `persistent`.
    expect(sent[1]!.options).not.toHaveProperty('expiration');
    expect((sent[4]!.options as { timestamp?: number }).timestamp).toBe(runtime.now());
    await queue.disconnect();
  });

  it('persistentMessages false omits persistence for immediate and delayed publishes', async () => {
    const { queue, channel, runtime } = await connected({}, { persistentMessages: false });
    await queue.enqueue(job(runtime, 'ready'));
    await queue.enqueue(job(runtime, 'delayed', 5_000));
    const sent = publishes(channel);
    expect(sent[0]!.options).toEqual({ mandatory: true, messageId: expect.any(String) });
    expect(sent[1]!.options).toEqual({ mandatory: true, messageId: expect.any(String) });
    await queue.disconnect();
  });

  it('enqueue resolves only once the broker accepts the job', async () => {
    const { queue, channel, runtime } = await connected({ withholdConfirms: true });
    expect(channel.confirmMode).toBe(true);
    let settled = false;
    const enqueueing = queue.enqueue(job(runtime, 'a')).then(() => {
      settled = true;
    });
    await settle();
    expect(settled).toBe(false);
    channel.releaseConfirms();
    await enqueueing;
    expect(settled).toBe(true);
    await queue.disconnect();
  });

  it('enqueue rejects when the broker refuses the job, carrying the cause', async () => {
    const refusal = new Error('message nacked');
    const { queue, runtime } = await connected({ confirmError: refusal });
    const error = await queue.enqueue(job(runtime, 'a')).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toMatchObject({
      name: 'BackendUnavailableError',
      source: 'queue-plugin: rabbitmq enqueue',
    });
    expect((error as Error).cause).toMatchObject({
      message: expect.stringContaining('he.queue.emails.ready'),
      cause: refusal,
    });
    await queue.disconnect();
  });

  it('a non-Error refusal is described rather than dropped', async () => {
    const { queue, runtime } = await connected({
      confirmError: 'nacked' as unknown as Error,
    });
    await expect(queue.enqueue(job(runtime, 'a'))).rejects.toMatchObject({
      name: 'BackendUnavailableError',
      cause: { message: expect.stringContaining('he.queue.emails.ready'), cause: 'nacked' },
    });
    await queue.disconnect();
  });

  it('a refused retry gives back only its delivery when a replacement can be published', async () => {
    const { queue, channel, consumer, runtime } = await connected();
    await queue.enqueue(job(runtime, 'a'));
    await queue.enqueue(job(runtime, 'b'));
    const [first, second] = await queue.reserve('emails', 2, runtime.now());
    const publish = channel.publish.bind(channel);
    vi.spyOn(channel, 'publish').mockImplementationOnce(
      (_exchange, _key, _body, _options, confirm) => {
        queueMicrotask(() => confirm?.(new Error('refused')));
        return true;
      },
    );
    await expect(
      queue.requeue('emails', first!.id, runtime.now() + 10, 1, first!.claimToken),
    ).rejects.toMatchObject({
      name: 'BackendUnavailableError',
      cause: {
        message: expect.stringContaining('he.queue.delay.0'),
        cause: { message: 'refused' },
      },
    });
    expect(acks(consumer)).toBe(1);
    const [again] = await queue.reserve('emails', 1, runtime.now());
    expect(again).toMatchObject({ id: first!.id, attempts: 1 });
    await queue.ack('emails', again!.id, again!.claimToken);
    await queue.ack('emails', second!.id, second!.claimToken);
    expect(acks(consumer)).toBe(3);
    expect(channel.publish).toHaveBeenCalledTimes(2);
    channel.publish = publish;
    await queue.disconnect();
  });

  it('acks a retry and a dead-letter only AFTER the replacement is accepted', async () => {
    const { queue, channel, consumer, runtime } = await connected({ withholdConfirms: true });
    const enqueueing = queue.enqueue(job(runtime, 'a'));
    await settle();
    channel.releaseConfirms();
    await enqueueing;
    const [reserved] = await queue.reserve('emails', 1, runtime.now());

    const retrying = queue.requeue(
      'emails',
      reserved!.id,
      runtime.now() + 10,
      1,
      reserved!.claimToken,
    );
    await settle();
    expect(acks(consumer)).toBe(0);
    channel.releaseConfirms();
    await retrying;
    expect(acks(consumer)).toBe(1);
    await queue.disconnect();
  });

  it('shutdown lets a pending confirmation settle on the reserving channel', async () => {
    const { queue, channel, consumer, runtime } = await connected({ withholdConfirms: true });
    const enqueueing = queue.enqueue(job(runtime, 'a'));
    await settle();
    channel.releaseConfirms();
    await enqueueing;
    const [reserved] = await queue.reserve('emails', 1, runtime.now());
    const dying = queue.deadLetter('emails', reserved!.id, runtime.now(), reserved!.claimToken);
    await settle();
    const closing = queue.disconnect();
    channel.releaseConfirms();
    await dying;
    await closing;
    expect(acks(consumer)).toBe(1);
  });

  it('rejects a pending enqueue when the channel closes, even with publishTimeoutMs: 0', async () => {
    // amqplib 0.10.x can leave a publish callback uncalled on close (its drain
    // stops at a slot an out-of-order confirm already settled); emitClose()
    // models exactly that, so only the per-publish close listener settles it.
    const { queue, channel, runtime } = await connected(
      { withholdConfirms: true },
      { publishTimeoutMs: 0 },
    );
    const baseline = channel.listenerCount('close');
    const enqueueing = queue.enqueue(job(runtime, 'a'));
    await settle();
    expect(channel.listenerCount('close')).toBe(baseline + 1);
    channel.emitClose();
    await expect(enqueueing).rejects.toMatchObject({
      name: 'BackendOutcomeUnknownError',
      cause: { message: expect.stringContaining('channel closed before the confirm') },
    });
    expect(channel.listenerCount('close')).toBe(0);
    // A confirm arriving after the close cannot settle the publish a second time.
    channel.releaseConfirms();
    await queue.disconnect();
  });

  it('a publisher close rejects a retry and requeues its original without publishing again', async () => {
    const { queue, channel, consumer, connection, runtime } = await connected(
      { withholdConfirms: true },
      { publishTimeoutMs: 0 },
    );
    const enqueueing = queue.enqueue(job(runtime, 'a'));
    await settle();
    channel.releaseConfirms();
    await enqueueing;
    const [reserved] = await queue.reserve('emails', 1, runtime.now());
    const retrying = queue.requeue(
      'emails',
      reserved!.id,
      runtime.now() + 10,
      1,
      reserved!.claimToken,
    );
    await settle();
    const rejected = expect(retrying).rejects.toMatchObject({ name: 'BackendOutcomeUnknownError' });
    channel.emitClose();
    await rejected;
    await expect(retrying).rejects.toMatchObject({ name: 'BackendOutcomeUnknownError' });
    expect(acks(consumer)).toBe(0);
    expect(consumer.calls.filter(({ method }) => method === 'nack')).toHaveLength(1);
    expect(connection.calls.filter(({ method }) => method === 'publish')).toHaveLength(2);
    channel.releaseConfirms();
    await queue.disconnect();
  });

  it('removes its close listener once each publish is confirmed or throws', async () => {
    const { queue, channel, runtime } = await connected();
    const baseline = channel.listenerCount('close');
    for (const id of ['a', 'b', 'c']) {
      await queue.enqueue(job(runtime, id));
    }
    expect(channel.listenerCount('close')).toBe(baseline);
    await queue.disconnect();

    const failing = await connected({ rejectPublish: true });
    const failingBaseline = failing.channel.listenerCount('close');
    await expect(failing.queue.enqueue(job(failing.runtime, 'x'))).rejects.toMatchObject({
      name: 'BackendUnavailableError',
      cause: {
        message: expect.stringContaining('he.queue.emails.'),
        cause: { message: 'Publish failed' },
      },
    });
    expect(failing.channel.listenerCount('close')).toBe(failingBaseline);
    await failing.queue.disconnect();
  });

  it('bounds a confirm that never arrives', async () => {
    const { queue, channel, runtime } = await connected(
      { withholdConfirms: true },
      { publishTimeoutMs: 20 },
    );
    const outcome = await outcomeAfterBound(runtime, queue.enqueue(job(runtime, 'a')), 25);
    expect(outcome).toContain('within 20 ms (publishTimeoutMs); it may still be accepted');
    channel.releaseConfirms();
    await queue.disconnect();
  });

  it('bounds the queue declarations as well — a paused broker never answers them', async () => {
    const { queue, channel, connection, runtime } = await connected({}, { publishTimeoutMs: 20 });
    const open = connection.createChannel.bind(connection);
    connection.createChannel = async () => {
      const declaration = await open();
      declaration.assertQueue = () => new Promise<{ queue: string }>(() => {});
      return declaration;
    };
    const outcome = await outcomeAfterBound(runtime, queue.enqueue(job(runtime, 'a')), 25);
    expect(outcome).toContain('within 20 ms (publishTimeoutMs)');
    expect(publishes(channel).length).toBe(0);
    await queue.disconnect();
  });

  it('defaults the bound to 15 s and refuses an out-of-range value', () => {
    expect(DEFAULT_PUBLISH_TIMEOUT_MS).toBe(15_000);
    expect(resolvePublishTimeoutMs(undefined)).toBe(15_000);
    expect(resolvePublishTimeoutMs(0)).toBe(0);
    for (const bad of [Number.NaN, -1, Number.POSITIVE_INFINITY, 2_147_483_648]) {
      expect(() => resolvePublishTimeoutMs(bad)).toThrow(RangeError);
      expect(() => new RabbitMqQueue(new FakeRuntimeServices(), { publishTimeoutMs: bad })).toThrow(
        'publishTimeoutMs',
      );
    }
  });

  it('a facade without createConfirmChannel() keeps a plain channel and warns once', async () => {
    const warnings: string[] = [];
    const runtime = new FakeRuntimeServices();
    const connection = new FakeAmqpQueueConnection({ withoutConfirmChannel: true });
    const queue = new RabbitMqQueue(runtime, {
      client: connection,
      reportWarning: (message) => warnings.push(message),
    });
    await queue.connect();
    await queue.disconnect();
    await queue.connect();
    const channel = connection.channels.at(-2)!;
    expect(channel.confirmMode).toBe(false);
    await queue.enqueue(job(runtime, 'a'));
    expect((publishes(channel)[0]!.options as { persistent?: boolean }).persistent).toBe(true);
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain('NOT confirmed');
    await queue.disconnect();
  });

  it('a facade without createConfirmChannel() and no reporter stays silent', async () => {
    const runtime = new FakeRuntimeServices();
    const queue = new RabbitMqQueue(runtime, {
      client: new FakeAmqpQueueConnection({ withoutConfirmChannel: true }),
    });
    await queue.connect();
    await queue.enqueue(job(runtime, 'a'));
    expect(queue.isReady()).toBe(true);
    await queue.disconnect();
  });
});

describe('QueuePlugin RabbitMQ durability options', () => {
  function runtimePlugin(runtime: FakeRuntimeServices): IPlugin {
    return {
      name: 'fake-runtime',
      version: '1.0.0',
      provides: [CAPABILITIES.RUNTIME],
      register(ctx) {
        ctx.services.register(CAPABILITIES.RUNTIME, runtime);
      },
    };
  }

  it('refuses a bad publishTimeoutMs when QueuePlugin(...) is called', () => {
    expect(() => QueuePlugin({ adapter: 'rabbitmq', publishTimeoutMs: Number.NaN })).toThrow(
      RangeError,
    );
  });

  it('refuses a non-boolean persistentMessages when QueuePlugin(...) is called', () => {
    expect(() =>
      QueuePlugin({ adapter: 'rabbitmq', persistentMessages: 1 as unknown as boolean }),
    ).toThrow(TypeError);
  });

  it('does not validate RabbitMQ options for another adapter', () => {
    expect(() => QueuePlugin({ adapter: 'memory', publishTimeoutMs: Number.NaN })).not.toThrow();
  });

  it('threads both options into the adapter through a real kernel app', async () => {
    const runtime = new FakeRuntimeServices();
    const connection = new FakeAmqpQueueConnection({ confirmError: new Error('nacked') });
    const app = createApplication({
      plugins: [
        runtimePlugin(runtime),
        QueuePlugin({
          adapter: 'rabbitmq',
          client: connection,
          persistentMessages: false,
        }),
      ],
    });
    await app.start();
    const queue = app.services.get<IQueue>(CAPABILITIES.QUEUE);
    // The confirm channel reached `add()`: the broker's refusal rejects it.
    await expect(queue.add('emails', { to: 'a@example.com' })).rejects.toMatchObject({
      name: 'BackendUnavailableError',
      cause: { message: expect.stringContaining('he.queue.emails.'), cause: { message: 'nacked' } },
    });
    const channel = connection.publisher;
    const [sent] = publishes(channel);
    expect(sent!.options).toEqual({ mandatory: true, messageId: expect.any(String) });
    await app.stop();
  });

  it('threads publishTimeoutMs into the adapter through a real kernel app', async () => {
    const runtime = new FakeRuntimeServices();
    const connection = new FakeAmqpQueueConnection({ withholdConfirms: true });
    const app = createApplication({
      plugins: [
        runtimePlugin(runtime),
        QueuePlugin({
          adapter: 'rabbitmq',
          client: connection,
          publishTimeoutMs: 30,
        }),
      ],
    });
    await app.start();
    const queue = app.services.get<IQueue>(CAPABILITIES.QUEUE);
    const outcome = await outcomeAfterBound(runtime, queue.add('emails', {}), 35);
    expect(outcome).toContain('within 30 ms (publishTimeoutMs)');
    connection.publisher.releaseConfirms();
    await app.stop();
  });

  it("routes the unconfirmed-channel warning to the app's logger, read at call time", async () => {
    const runtime = new FakeRuntimeServices();
    const warnings: string[] = [];
    const app = createApplication({
      plugins: [
        runtimePlugin(runtime),
        {
          name: 'test-logger',
          version: '1.0.0',
          provides: [CAPABILITIES.LOGGER],
          register(ctx) {
            ctx.services.register(
              CAPABILITIES.LOGGER,
              loggerDouble({
                debug: () => {},
                info: () => {},
                warn: (message: string) => warnings.push(message),
                error: () => {},
              }),
            );
          },
        },
        QueuePlugin({
          adapter: 'rabbitmq',
          client: new FakeAmqpQueueConnection({ withoutConfirmChannel: true }),
        }),
      ],
    });
    await app.start();
    expect(warnings.some((w) => w.includes('NOT confirmed'))).toBe(true);
    await app.stop();
  });
});

describe('RabbitMqQueue — the guarded import (M113d §3.1)', () => {
  it('connect rejects with OptionalDependencyUnavailableError when amqplib is absent', async () => {
    const { RabbitMqQueue } = await import('../../src/adapters/rabbitmq-queue.ts');
    const { FakeRuntimeServices } = await import('../fixtures/fake-runtime.ts');
    vi.doMock('amqplib', () => {
      throw new Error('Cannot find package');
    });
    try {
      const queue = new RabbitMqQueue(new FakeRuntimeServices(), { url: 'amqp://localhost' });
      let caught: unknown;
      try {
        await queue.connect();
      } catch (error) {
        caught = error;
      }
      const loadError = caught as Error & { dependency: string; cause: unknown };
      expect(loadError.name).toBe('OptionalDependencyUnavailableError');
      expect(loadError.dependency).toBe('amqplib');
      expect(loadError.cause).toBeInstanceOf(Error);
    } finally {
      vi.doUnmock('amqplib');
    }
  });
});
