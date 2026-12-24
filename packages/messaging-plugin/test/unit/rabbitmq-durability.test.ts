import {
  DEFAULT_PUBLISH_TIMEOUT_MS,
  resolvePublishTimeoutMs,
} from '../../src/brokers/publish-timeout.ts';
/**
 * RabbitMQ message durability: persistent publishes and publisher confirms.
 *
 * Before 0.9.0 the broker declared durable consumer-group queues and then
 * published TRANSIENT messages on a plain channel, so a RabbitMQ restart
 * emptied every queue of unconsumed messages while `publish()` had already
 * resolved. Measured against RabbitMQ 4.3.5: 5 messages → 0 after a restart.
 * These tests pin the wire properties and the confirm semantics; the restart
 * itself is proven against a real broker in `durability-real.test.ts`.
 */
import { EventEmitter } from 'node:events';
import process from 'node:process';
import { describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import {
  BackendOutcomeUnknownError,
  BackendUnavailableError,
  CAPABILITIES,
  httpStatusHintOf,
} from '@setu-ts/common';
import type { IMessageBroker, IPlugin } from '@setu-ts/common';
import { RabbitMqBroker } from '../../src/brokers/rabbitmq-broker.ts';
import { MessagingPlugin } from '../../src/plugin/messaging-plugin.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import type { IAmqpConnection, RabbitMqOptions } from '../../src/interfaces/index.ts';
import { PublishTimeoutError, RequestTimeoutError } from '../../src/errors.ts';
import {
  type FakeAmqpChannel,
  FakeAmqpConnection,
  type FakeAmqpOptions,
} from '../fixtures/fake-amqplib-client.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

/** A logger whose state lives in a private field, like `logger-plugin`'s. */
class PrivateFieldLogger {
  #lines: string[] = [];
  error(message: string): void {
    this.#lines.push(`error:${message}`);
  }
  warn(message: string): void {
    this.#lines.push(`warn:${message}`);
  }
  get lines(): readonly string[] {
    return this.#lines;
  }
}

async function connected(
  fake: FakeAmqpOptions = {},
  options: Omit<RabbitMqOptions, 'client'> = {},
): Promise<{ broker: RabbitMqBroker; channel: FakeAmqpChannel; connection: FakeAmqpConnection }> {
  const connection = new FakeAmqpConnection(fake);
  const broker = new RabbitMqBroker(createFakeRuntime(), new JsonSerializer(), {
    ...options,
    client: connection as unknown as IAmqpConnection,
  });
  await broker.connect();
  const channel = await connection.createChannel();
  return { broker, channel, connection };
}

function publishedProperties(channel: FakeAmqpChannel): Record<string, unknown>[] {
  return channel.calls
    .filter((call) => call.method === 'publish')
    .map((call) => call.args[3] as Record<string, unknown>);
}

/** Resolves after `ms` of real time (the fake runtime's timers are real). */
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('RabbitMqBroker durability', () => {
  it('publishes persistent messages by default', async () => {
    const { broker, channel } = await connected();
    await broker.publish('orders.created', { id: 1 });
    const [properties] = publishedProperties(channel);
    expect(properties?.persistent).toBe(true);
    await broker.disconnect();
  });

  it('persistentMessages: false publishes exactly the pre-0.9.0 properties', async () => {
    const { broker, channel } = await connected({}, { persistentMessages: false });
    await broker.publish('orders.created', { id: 1 });
    const [properties] = publishedProperties(channel);
    // ABSENT, not `false`: the opt-out must put the same bytes on the wire as
    // every earlier release did.
    expect(properties !== undefined && 'persistent' in properties).toBe(false);
    expect(Object.keys(properties ?? {}).sort()).toEqual(['headers', 'messageId']);
    await broker.disconnect();
  });

  it('publishes on a confirm channel and resolves only once the broker accepts', async () => {
    const { broker, channel } = await connected({ withholdConfirms: true });
    expect(channel.confirmMode).toBe(true);
    let settled = false;
    const publishing = broker.publish('orders.created', { id: 1 }).then(() => {
      settled = true;
    });
    await sleep(10);
    expect(settled).toBe(false);
    channel.releaseConfirms();
    await publishing;
    expect(settled).toBe(true);
    await broker.disconnect();
  });

  it('answers 503 when the broker refuses the message; the cause names the destination and the refusal', async () => {
    // A confirm callback handed an error that no close follows is the broker's
    // explicit refusal: nothing was applied, so a retry is safe.
    const refusal = new Error('refused by the broker');
    const { broker } = await connected({ confirmError: refusal });
    const error = await broker.publish('orders.created', { id: 1 }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(BackendUnavailableError);
    expect(httpStatusHintOf(error)?.status).toBe(503);
    expect((error as BackendUnavailableError).source).toBe('messaging-plugin: rabbitmq publish');
    // The fixed, caller-safe detail is served; the driver text stays on the cause for the log.
    expect(httpStatusHintOf(error)?.detail).toBe('The request was not applied.');
    const cause = (error as { cause: Error }).cause;
    expect(cause.message).toContain('exchange "messaging"');
    expect(cause.message).toContain('routing key "orders.created"');
    expect(cause.message).toContain('refused by the broker');
    expect((cause as { cause: unknown }).cause).toBe(refusal);
    await broker.disconnect();
  });

  it('rejects (never throws) when the channel is already closed', async () => {
    // amqplib throws SYNCHRONOUSLY from publish() on a closed channel.
    const { broker } = await connected({ rejectPublish: true });
    const outcome = broker.publish('orders.created', { id: 1 });
    expect(outcome).toBeInstanceOf(Promise);
    await expect(outcome).rejects.toThrow('Publish failed');
    await broker.disconnect();
  });

  it('bounds a confirm that never arrives', async () => {
    const { broker, channel } = await connected(
      { withholdConfirms: true },
      { publishTimeoutMs: 20 },
    );
    await expect(broker.publish('orders.created', { id: 1 })).rejects.toThrow(
      'within 20 ms (publishTimeoutMs); it may still be accepted',
    );
    channel.releaseConfirms();
    await broker.disconnect();
  });

  it('bounds the exchange assert as well — a paused broker never answers it', async () => {
    // Measured on a paused RabbitMQ: the per-publish exchange assert is the
    // call that hangs, before any confirm exists, so a bound around the confirm
    // alone never armed. connect() must succeed first, so the assert is made to
    // hang only afterwards.
    const { broker, channel } = await connected({}, { publishTimeoutMs: 20 });
    (channel as unknown as { assertExchange: () => Promise<void> }).assertExchange = () =>
      new Promise<void>(() => {});
    await expect(broker.publish('orders.created', { id: 1 })).rejects.toThrow(
      'within 20 ms (publishTimeoutMs)',
    );
    expect(publishedProperties(channel).length).toBe(0);
    await broker.disconnect();
  });

  it('publishTimeoutMs: 0 waits without a bound', async () => {
    const { broker, channel } = await connected(
      { withholdConfirms: true },
      { publishTimeoutMs: 0 },
    );
    let settled = false;
    const publishing = broker.publish('orders.created', { id: 1 }).finally(() => {
      settled = true;
    });
    await sleep(30);
    expect(settled).toBe(false);
    channel.releaseConfirms();
    await publishing;
    await broker.disconnect();
  });

  it('rejects a pending publish when the channel closes, even with publishTimeoutMs: 0', async () => {
    // amqplib 0.10.x can leave a publish callback uncalled on close (its drain
    // stops at a slot an out-of-order confirm already settled); emitClose()
    // models exactly that, so only the confirm's close listener settles it.
    const { broker, channel } = await connected(
      { withholdConfirms: true },
      { publishTimeoutMs: 0 },
    );
    const baseline = channel.listenerCount('close');
    const publishing = broker.publish('orders.created', { id: 1 });
    await sleep(0);
    // One listener per publish: a second would reach Node's leak warning at
    // half as many concurrent publishes.
    expect(channel.listenerCount('close')).toBe(baseline + 1);
    channel.emitClose();
    // The outcome is unknown: the message was written before the close. Only
    // the publish's own close listener settles it (the fake drains nothing),
    // and the cause keeps that diagnostic for the log.
    const error = await publishing.then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(BackendOutcomeUnknownError);
    expect((error as { cause: Error }).cause.message).toBe(
      'channel closed before the confirm arrived',
    );
    expect(channel.listenerCount('close')).toBe(baseline);
    // A confirm arriving after the close cannot settle the publish a second time.
    channel.releaseConfirms();
    await broker.disconnect();
  });

  it('removes its close listener once each publish is confirmed', async () => {
    const { broker, channel } = await connected();
    const baseline = channel.listenerCount('close');
    for (let id = 0; id < 3; id += 1) {
      await broker.publish('orders.created', { id });
    }
    expect(channel.listenerCount('close')).toBe(baseline);
    await broker.disconnect();
  });

  it('adds one close listener per concurrent publish', async () => {
    const { broker, channel } = await connected({ withholdConfirms: true });
    const baseline = channel.listenerCount('close');
    const publishing = Array.from({ length: 6 }, (_, id) =>
      broker.publish('orders.created', { id }),
    );
    await sleep(0);
    expect(channel.listenerCount('close')).toBe(baseline + 6);
    channel.releaseConfirms();
    await Promise.all(publishing);
    expect(channel.listenerCount('close')).toBe(baseline);
    await broker.disconnect();
  });

  it('raises no listener-leak warning for many publishes waiting on a real emitter', async () => {
    const warnings: Error[] = [];
    const warned = (warning: Error): void => void warnings.push(warning);
    process.on('warning', warned);
    try {
      const channel = new EventEmitter();
      const confirms: ((error: unknown) => void)[] = [];
      const client = {
        createConfirmChannel: () =>
          Promise.resolve(
            Object.assign(channel, {
              assertExchange: () => Promise.resolve({}),
              prefetch: () => Promise.resolve({}),
              publish: (...args: unknown[]) => {
                confirms.push(args[4] as (error: unknown) => void);
                return true;
              },
              close: () => Promise.resolve(),
            }),
          ),
        createChannel: () => Promise.reject(new Error('unused')),
        close: () => Promise.resolve(),
        on: () => undefined,
        off: () => undefined,
      };
      const broker = new RabbitMqBroker(createFakeRuntime(), new JsonSerializer(), { client });
      await broker.connect();
      const publishing = Array.from({ length: 40 }, (_, id) => broker.publish('orders', { id }));
      await sleep(0);
      expect(confirms).toHaveLength(40);
      for (const confirm of confirms) confirm(null);
      await Promise.all(publishing);
      expect(warnings).toEqual([]);
      await broker.disconnect();
    } finally {
      process.off('warning', warned);
    }
  });

  it('leaves no close listener behind when publish throws synchronously', async () => {
    const { broker, channel } = await connected({ rejectPublish: true });
    const baseline = channel.listenerCount('close');
    await expect(broker.publish('orders.created', { id: 1 })).rejects.toThrow('Publish failed');
    expect(channel.listenerCount('close')).toBe(baseline);
    await broker.disconnect();
  });

  describe('an application publish on a stopped broker is an outage, not a masked 500', () => {
    /** The error a publish rejected with, or `null` when it resolved. */
    const failureOf = (publishing: Promise<void>): Promise<unknown> =>
      publishing.then(
        () => null,
        (error: unknown) => error,
      );

    it('answers 503 when the channel had already closed: nothing was sent', async () => {
      const { broker, channel } = await connected();
      channel.emitClose();
      const error = await failureOf(broker.publish('orders.created', { id: 1 }));
      expect(error).toBeInstanceOf(BackendUnavailableError);
      expect(httpStatusHintOf(error)?.status).toBe(503);
      expect(httpStatusHintOf(error)?.detail).toBe('The request was not applied.');
      expect((error as BackendUnavailableError).source).toBe('messaging-plugin: rabbitmq publish');
      // amqplib's own refusal of a call on a closed channel, kept for the log.
      expect((error as { cause: { name: string } }).cause.name).toBe('IllegalOperationError');
      expect(publishedProperties(channel)).toHaveLength(0);
      await broker.disconnect();
    });

    it('answers 503 when the connection is lost while the exchange declaration is pending', async () => {
      const { broker, channel } = await connected();
      channel.holdDeclarations();
      const publishing = broker.publish('orders.created', { id: 1 });
      await sleep(0);
      // amqplib refuses the pending call, then closes the channel.
      const refusal = new Error('Channel ended, no reply will be forthcoming');
      channel.settleDeclarations(refusal);
      channel.emitClose();
      const error = await failureOf(publishing);
      expect(error).toBeInstanceOf(BackendUnavailableError);
      expect(httpStatusHintOf(error)?.status).toBe(503);
      expect((error as { cause: unknown }).cause).toBe(refusal);
      expect(publishedProperties(channel)).toHaveLength(0);
      await broker.disconnect();
    });

    it('answers 503 when the channel closes between the declaration and the publish', async () => {
      // The declaration succeeded, so the close lands on `channel.publish`
      // itself, which throws synchronously.
      const { broker, channel } = await connected();
      const declare = channel.assertExchange.bind(channel);
      channel.assertExchange = (exchange: string, type: string, options?: unknown) => {
        const declared = declare(exchange, type, options);
        channel.emitClose();
        return declared;
      };
      const error = await failureOf(broker.publish('orders.created', { id: 1 }));
      expect(error).toBeInstanceOf(BackendUnavailableError);
      expect(httpStatusHintOf(error)?.status).toBe(503);
      expect((error as { cause: { name: string } }).cause.name).toBe('IllegalOperationError');
      expect(publishedProperties(channel)).toHaveLength(0);
      await broker.disconnect();
    });

    it('answers 504 when the message was written and the channel closed before its confirm', async () => {
      // amqplib's own close listener drains the confirm callback with its bare
      // `Error('channel closed')` BEFORE the publish's close listener runs; the
      // publish must still read as closed, not as a refusal.
      const { broker, channel } = await connected({ withholdConfirms: true });
      const publishing = broker.publish('orders.created', { id: 1 });
      await sleep(0);
      expect(publishedProperties(channel)).toHaveLength(1);
      channel.closeWithDrain();
      const error = await failureOf(publishing);
      expect(error).toBeInstanceOf(BackendOutcomeUnknownError);
      expect(httpStatusHintOf(error)?.status).toBe(504);
      expect(httpStatusHintOf(error)?.detail).toBe(
        'The backend did not answer; the request may have been applied.',
      );
      expect((error as { cause: { reason: string } }).cause.reason).toBe('closed');
      await broker.disconnect();
    });

    it('answers 504 with the publish bound off, when only the close listener settles the publish', async () => {
      const { broker, channel } = await connected(
        { withholdConfirms: true },
        { publishTimeoutMs: 0 },
      );
      const publishing = broker.publish('orders.created', { id: 1 });
      await sleep(0);
      channel.emitClose();
      const error = await failureOf(publishing);
      expect(error).toBeInstanceOf(BackendOutcomeUnknownError);
      expect(httpStatusHintOf(error)?.status).toBe(504);
      await broker.disconnect();
    });

    for (const code of [406, 403, 404]) {
      it(`keeps the server's own close frame (reply code ${code}) verbatim`, async () => {
        const { broker, channel } = await connected();
        channel.holdDeclarations();
        const publishing = broker.publish('orders.created', { id: 1 });
        await sleep(0);
        // amqplib hands the pending call the close frame as an Error carrying
        // the numeric reply code, then closes the channel. A refused exchange
        // declaration is the caller's or the topology's fault, not an outage.
        const frame = Object.assign(
          new Error(`Operation failed: exchange.declare; PRECONDITION_FAILED - ${code}`),
          { code, classId: 40, methodId: 10 },
        );
        channel.settleDeclarations(frame);
        channel.emitClose();
        expect(await failureOf(publishing)).toBe(frame);
        await broker.disconnect();
      });
    }

    it("answers 503 when the close frame refuses another publisher's message", async () => {
      const { broker, channel } = await connected();
      channel.holdDeclarations();
      const publishing = broker.publish('orders.created', { id: 1 });
      await sleep(0);
      // amqplib gives the frame to the waiting declaration, though it names
      // basic.publish (60, 40): this message was never sent.
      const frame = Object.assign(new Error('Channel closed by server: 406'), {
        code: 406,
        classId: 60,
        methodId: 40,
      });
      channel.settleDeclarations(frame);
      channel.emitClose();
      const error = await failureOf(publishing);
      expect(error).toBeInstanceOf(BackendUnavailableError);
      expect(httpStatusHintOf(error)?.status).toBe(503);
      expect((error as Error).cause).toBe(frame);
      await broker.disconnect();
    });

    it('keeps a timeout, an unencodable name and an unconnected broker exactly as they were', async () => {
      const bounded = await connected({ withholdConfirms: true }, { publishTimeoutMs: 20 });
      expect(await failureOf(bounded.broker.publish('orders.created', { id: 1 }))).toBeInstanceOf(
        PublishTimeoutError,
      );
      bounded.channel.releaseConfirms();
      await bounded.broker.disconnect();

      const { broker } = await connected();
      expect(await failureOf(broker.publish('x'.repeat(256), { id: 1 }))).toBeInstanceOf(
        RangeError,
      );
      await broker.disconnect();

      const offline = new RabbitMqBroker(createFakeRuntime(), new JsonSerializer(), {
        client: new FakeAmqpConnection(),
      });
      await expect(offline.publish('orders.created', { id: 1 })).rejects.toThrow(
        'RabbitMqBroker is not connected',
      );
      await offline.connect();
      await offline.disconnect();
      await expect(offline.publish('orders.created', { id: 1 })).rejects.toThrow(
        'RabbitMqBroker is not connected',
      );
    });

    it('classifies the publish a request makes the same way', async () => {
      const { broker, channel } = await connected();
      // Opens the reply inbox while the channel is alive; the request itself
      // waits out its bound, since the fake delivers no reply.
      await expect(broker.request('compute', { n: 1 }, { timeoutMs: 10 })).rejects.toBeInstanceOf(
        RequestTimeoutError,
      );
      channel.emitClose();
      await expect(broker.request('compute', { n: 2 }, { timeoutMs: 10 })).rejects.toBeInstanceOf(
        BackendUnavailableError,
      );
      await broker.disconnect();
    });
  });

  it('defaults the bound to 15 s and refuses an out-of-range value', () => {
    expect(DEFAULT_PUBLISH_TIMEOUT_MS).toBe(15_000);
    expect(resolvePublishTimeoutMs(undefined)).toBe(15_000);
    expect(resolvePublishTimeoutMs(0)).toBe(0);
    for (const bad of [Number.NaN, -1, Number.POSITIVE_INFINITY, 2_147_483_648]) {
      expect(() => resolvePublishTimeoutMs(bad)).toThrow(RangeError);
      expect(
        () =>
          new RabbitMqBroker(createFakeRuntime(), new JsonSerializer(), { publishTimeoutMs: bad }),
      ).toThrow('publishTimeoutMs');
    }
  });

  describe('a facade without createConfirmChannel()', () => {
    it('keeps a plain channel and warns once through the logger as a METHOD', async () => {
      const logger = new PrivateFieldLogger();
      const { broker, channel } = await connected({ withoutConfirmChannel: true }, { logger });
      expect(channel.confirmMode).toBe(false);
      await broker.publish('orders.created', { id: 1 });
      await broker.publish('orders.created', { id: 2 });
      // Still persistent: durability of the message does not depend on confirms.
      expect(publishedProperties(channel).every((p) => p.persistent === true)).toBe(true);
      expect(logger.lines.length).toBe(1);
      expect(logger.lines[0]).toMatch(/^warn:.*NOT confirmed/);
      await broker.disconnect();
    });

    it('falls back to error() when the logger has no warn()', async () => {
      const lines: string[] = [];
      const { broker } = await connected(
        { withoutConfirmChannel: true },
        { logger: { error: (message) => lines.push(message) } },
      );
      expect(lines.length).toBe(1);
      expect(lines[0]).toContain('createConfirmChannel()');
      await broker.disconnect();
    });

    it('stays silent with no logger at all', async () => {
      const { broker } = await connected({ withoutConfirmChannel: true });
      await broker.publish('orders.created', { id: 1 });
      expect(broker.isReady()).toBe(true);
      await broker.disconnect();
    });
  });
});

describe('MessagingPlugin RabbitMQ durability options', () => {
  function fakeRuntimePlugin(): IPlugin {
    const runtime = createFakeRuntime();
    return {
      name: 'fake-runtime',
      version: '1.0.0',
      provides: [CAPABILITIES.RUNTIME],
      register(ctx) {
        ctx.services.register(CAPABILITIES.RUNTIME, runtime);
      },
    };
  }

  it('refuses a bad publishTimeoutMs when MessagingPlugin(...) is called', () => {
    expect(() => MessagingPlugin({ broker: 'rabbitmq', publishTimeoutMs: Number.NaN })).toThrow(
      RangeError,
    );
  });

  it('refuses a non-boolean persistentMessages when MessagingPlugin(...) is called', () => {
    expect(() =>
      MessagingPlugin({
        broker: 'rabbitmq',
        persistentMessages: 'yes' as unknown as boolean,
      }),
    ).toThrow(TypeError);
  });

  it('does not validate RabbitMQ options for another broker', () => {
    expect(() =>
      MessagingPlugin({ broker: 'memory', publishTimeoutMs: Number.NaN } as never),
    ).not.toThrow();
  });

  it('threads both options into the broker through a real kernel app', async () => {
    const connection = new FakeAmqpConnection({ withholdConfirms: true });
    const app = createApplication({
      plugins: [
        fakeRuntimePlugin(),
        MessagingPlugin({
          broker: 'rabbitmq',
          client: connection as unknown as IAmqpConnection,
          tracing: false,
          persistentMessages: false,
          publishTimeoutMs: 25,
        }),
      ],
    });
    await app.start();
    const broker = app.services.get<IMessageBroker>(CAPABILITIES.MESSAGING);
    // publishTimeoutMs reached the broker: a withheld confirm times out at 25 ms.
    await expect(broker.publish('orders.created', { id: 1 })).rejects.toThrow(
      'within 25 ms (publishTimeoutMs)',
    );
    // persistentMessages reached the broker: no `persistent` property.
    const channel = await connection.createChannel();
    const properties = publishedProperties(channel);
    expect(properties.length).toBe(1);
    expect('persistent' in (properties[0] ?? {})).toBe(false);
    channel.releaseConfirms();
    await app.stop();
  });

  it('routes the unconfirmed-channel warning to the registered logger', async () => {
    const logger = new PrivateFieldLogger();
    const loggerPlugin: IPlugin = {
      name: 'test-logger',
      version: '1.0.0',
      provides: ['logger'],
      register(ctx) {
        ctx.services.register('logger', logger);
      },
    };
    const app = createApplication({
      plugins: [
        fakeRuntimePlugin(),
        loggerPlugin,
        MessagingPlugin({
          broker: 'rabbitmq',
          client: new FakeAmqpConnection({
            withoutConfirmChannel: true,
          }) as unknown as IAmqpConnection,
          tracing: false,
        }),
      ],
    });
    await app.start();
    expect(
      logger.lines.some((line) => line.startsWith('warn:') && line.includes('NOT confirmed')),
    ).toBe(true);
    await app.stop();
  });
});
