import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { RabbitMqBroker } from '../../src/brokers/rabbitmq-broker.ts';
import { IntegrationEventRejectedError, MessagingPlugin } from '../../src/index.ts';
import type { RabbitMqOptions } from '../../src/index.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';
import { FakeAmqpConnection } from '../fixtures/fake-amqplib-client.ts';
import { REPLY_INBOX_TRANSIENT } from '../../src/brokers/inbox.ts';
import { clockRuntime } from '../fixtures/clock-runtime.ts';
import { flushCloud } from '../fixtures/cloud-transports.ts';

describe('RabbitMQ consumer retry', () => {
  for (const [label, characters] of [
    ['CR/LF', '\r\n'],
    ['NUL', '\0'],
    ['terminal controls', '\x1b\x7f'],
    ['bidi format', '\u202e'],
    ['zero-width format', '\u200d'],
    ['line/paragraph separators', '\u2028\u2029'],
    ['printable names', '-'],
  ]) {
    it(`normalizes ${label} in dead-letter logs while preserving routing names`, async () => {
      const logs: string[] = [];
      const client = new FakeAmqpConnection();
      const broker = new RabbitMqBroker(createFakeRuntime(), new JsonSerializer(), {
        client,
        consumerRetry: { maxAttempts: 1, delaysMs: [10] },
        logger: { error: (message) => logs.push(message) },
      });
      const queue = `queue${characters}FORGED`;
      const topic = `topic${characters}FORGED`;
      await broker.connect();
      try {
        await broker.subscribe(
          topic,
          (message) => {
            if (message === 1) throw Error('failure\nFORGED');
          },
          { queue },
        );
        const channel = await client.createChannel();
        await channel.deliver('1');
        expect(logs).toHaveLength(1);
        expect(logs[0]).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
        expect(logs[0]).toContain('RabbitMQ dead-lettered to "queue');
        expect(logs[0]).toContain('FORGED.dead", topic "topic');
        expect(logs[0]).toContain('Error: failure FORGED');
        const copy = channel.calls.find((call) => call.method === 'publish')!;
        expect(copy.args[1]).toBe(`${queue}.dead`);
        expect((copy.args[3] as { headers: Record<string, unknown> }).headers['x-setu-topic']).toBe(
          topic,
        );
        await channel.deliver('2');
        expect(channel.calls.filter((call) => call.method === 'ack')).toHaveLength(2);
        expect(channel.calls.filter((call) => call.method === 'publish')).toHaveLength(1);
      } finally {
        await broker.disconnect();
      }
    });
  }

  it.each([1, 3])(
    'dead-letters a message whose headers leave no room for its own, at %i attempts',
    async (maxAttempts) => {
      const logs: string[] = [];
      const client = new FakeAmqpConnection();
      const broker = new RabbitMqBroker(createFakeRuntime(), new JsonSerializer(), {
        client,
        consumerRetry: { maxAttempts, delaysMs: [10] },
        logger: { error: (message) => logs.push(message) },
      });
      await broker.connect();
      await broker.subscribe('t', () => Promise.reject(new Error('boom')), { queue: 'q' });
      const channel = await client.createChannel();
      // amqplib writes a header table into 65,536 bytes.
      const large = { bytes: new Uint8Array(30_000), list: ['x'.repeat(30_000), 7, null, true] };
      await channel.deliver('1', { headers: { ...large, nested: { text: 'x'.repeat(5_400) } } });
      await channel.deliver('2', { headers: { trace: 'abc', 'X-Setu-Error': 'old' } });
      const published = channel.calls.filter((call) => call.method === 'publish');
      const [target, small] = published.map(({ args }) => args[1]);
      expect([target, small]).toEqual(['q.dead', maxAttempts === 1 ? 'q.dead' : 'q.retry.10ms']);
      const { headers } = published[0]!.args[3] as { headers: Record<string, unknown> };
      expect(headers).toMatchObject({ 'x-setu-attempts': 1, 'x-setu-topic': 't' });
      expect(Object.keys(headers)).not.toContain('bytes');
      if (maxAttempts === 1) {
        const copy = published[1]!.args[3] as { headers: Record<string, unknown> };
        expect(copy.headers).toMatchObject({ trace: 'abc', 'x-setu-error': 'Error: boom' });
        expect(copy.headers).not.toHaveProperty('X-Setu-Error');
      }
      expect(channel.calls.filter((call) => call.method === 'ack')).toHaveLength(2);
      expect(logs.filter((line) => line.includes('lacks headers'))).toHaveLength(1);
      await broker.disconnect();
    },
  );

  it.each<[string, Record<string, unknown>]>([
    ['a table that is left out of the copy', { headers: { table: { hasOwnProperty: 1 } } }],
    ['a number that is left out', { headers: { large: -1e300 } }],
    ['a name that is left out', { headers: { ['\ufffd'.repeat(200)]: 1 } }],
    ['a property that is left out', { headers: {}, correlationId: '\ufffd'.repeat(200) }],
  ])('dead-letters a message with %s, and keeps its channel', async (_label, properties) => {
    const client = new FakeAmqpConnection();
    const broker = new RabbitMqBroker(createFakeRuntime(), new JsonSerializer(), { client });
    await broker.connect();
    await broker.subscribe('t', () => Promise.reject(new Error('boom')), { queue: 'q' });
    const channel = await client.createChannel();
    await channel.deliver('1', properties);
    const published = channel.calls.filter((call) => call.method === 'publish');
    expect(published.map(({ args }) => args[1])).toEqual(['q.dead']);
    expect(published[0]!.args[3]).toMatchObject({ headers: { 'x-setu-attempts': 1 } });
    expect(channel.calls.filter((call) => call.method === 'ack')).toHaveLength(1);
    expect(channel.calls.filter((call) => call.method === 'close')).toHaveLength(0);
    await broker.disconnect();
  });

  it('learns the largest message the server takes from its first refusal', async () => {
    const clock = clockRuntime();
    const connection = new EventEmitter();
    const client = Object.assign(
      new FakeAmqpConnection({ withholdConfirms: true, distinctChannels: true }),
      { on: connection.on.bind(connection), off: connection.off.bind(connection) },
    );
    const broker = new RabbitMqBroker(clock.runtime, new JsonSerializer(), { client });
    await broker.connect();
    const tooLarge = {
      name: 'RangeError',
      message: "RabbitMQ cannot publish: the message exceeds the server's 100 bytes",
    };
    const first = expect(broker.publish('t', 'x'.repeat(200))).rejects.toMatchObject(tooLarge);
    const unknown = { name: 'BackendOutcomeUnknownError' };
    const small = expect(broker.publish('t', 1)).rejects.toMatchObject(unknown);
    await flushCloud();
    const channel = client.channels[1]!;
    channel.emitError(
      new Error('PRECONDITION_FAILED - message size 202 is larger than configured max size 100'),
    );
    channel.closeWithDrain();
    await Promise.all([first, small]);
    await clock.advance(1_000);
    await expect(broker.publish('t', 'x'.repeat(200))).rejects.toMatchObject(tooLarge);
    // Closing the connection to replace a channel keeps the limit; losing it does not.
    const sent = (): boolean =>
      client.channels.at(-1)!.calls.some((call) => call.method === 'publish');
    connection.emit('close');
    await clock.advance(1_000);
    await expect(broker.publish('t', 'x'.repeat(200))).rejects.toMatchObject(tooLarge);
    expect(sent()).toBe(false);
    connection.emit('error', new Error('server restarted'));
    await clock.advance(1_000);
    const again = expect(broker.publish('t', 'x'.repeat(200))).rejects.toThrow();
    await flushCloud();
    expect(sent()).toBe(true);
    client.channels
      .at(-1)!
      .emitError(
        new Error('PRECONDITION_FAILED - message size 202 is larger than configured max size 100'),
      );
    client.channels.at(-1)!.closeWithDrain();
    await again;
    await clock.advance(1_000);
    await expect(broker.publish('t', 'x'.repeat(200))).rejects.toMatchObject(tooLarge);
    // Another connect may reach a server with another limit.
    await broker.disconnect();
    await broker.connect();
    const afresh = expect(broker.publish('t', 'x'.repeat(200))).rejects.toThrow();
    await flushCloud();
    expect(sent()).toBe(true);
    client.channels.at(-1)!.closeWithDrain();
    await afresh;
    await broker.disconnect();
  });

  it('refuses to publish headers amqplib cannot write, before the channel sees them', async () => {
    const client = new FakeAmqpConnection();
    const broker = new RabbitMqBroker(createFakeRuntime(), new JsonSerializer(), { client });
    await broker.connect();
    const headers = { large: 'x'.repeat(65_600) };
    await expect(broker.publishWithHeaders('t', 1, headers)).rejects.toMatchObject({
      name: 'RangeError',
      message: 'RabbitMQ cannot publish: the headers exceed 65536 bytes',
    });
    const channel = await client.createChannel();
    expect(channel.calls.some((call) => call.method === 'publish')).toBe(false);
    await broker.disconnect();
  });

  it('refuses headers that do not fit the frame agreed with the server', async () => {
    const client = Object.assign(new FakeAmqpConnection(), { connection: { frameMax: 8_192 } });
    const broker = new RabbitMqBroker(createFakeRuntime(), new JsonSerializer(), { client });
    await broker.connect();
    await broker.publishWithHeaders('t', 1, { h: 'x'.repeat(8_000) });
    await expect(broker.publishWithHeaders('t', 1, { h: 'x'.repeat(8_100) })).rejects.toMatchObject(
      { name: 'RangeError', code: 'MESSAGE_TOO_LARGE' },
    );
    await broker.disconnect();
  });

  // The topic sits at AMQP's 255-byte limit (a longer one is refused at
  // subscribe, M106 re-audit O1), so the error text is what needs bounding.
  it('bounds the dead-letter diagnostic for a long topic and a long error', async () => {
    const logs: string[] = [];
    const client = new FakeAmqpConnection();
    const broker = new RabbitMqBroker(createFakeRuntime(), new JsonSerializer(), {
      client,
      consumerRetry: { maxAttempts: 1, delaysMs: [10] },
      logger: { error: (message) => logs.push(message) },
    });
    await broker.connect();
    try {
      await broker.subscribe(
        'topic-🙂'.repeat(25),
        () => {
          throw Error('temporary 🙂'.repeat(2000));
        },
        { queue: 'q' },
      );
      const channel = await client.createChannel();
      await channel.deliver('1');
      expect(logs).toHaveLength(1);
      expect([...logs[0]!].length).toBeLessThanOrEqual(8192);
      expect(logs[0]).toContain('topic-🙂'.repeat(25));
      // The 2000-fold error is cut to its 1 KiB bound, never logged whole.
      expect(logs[0]!.split('temporary').length - 1).toBeLessThan(2000);
      expect(channel.calls.filter((call) => call.method === 'ack')).toHaveLength(1);
    } finally {
      await broker.disconnect();
    }
  });

  it('does not publish if the deadline expires before its scheduled publish starts', async () => {
    const client = new FakeAmqpConnection();
    const runtime = createFakeRuntime();
    runtime.setTimeout = (fn, _ms) => {
      fn();
      return 0;
    };
    runtime.clearTimeout = (_handle) => {};
    const broker = new RabbitMqBroker(runtime, new JsonSerializer(), { client });
    await broker.connect();
    await broker.subscribe(
      't',
      () => {
        throw Error('temporary');
      },
      { queue: 'q' },
    );
    const channel = await client.createChannel();
    await channel.deliver('1');
    expect(channel.calls.some((c) => ['publish', 'ack', 'nack'].includes(c.method))).toBe(false);
    expect(channel.listenerCount('return')).toBe(0);
    // The broker keeps one listener of each kind per opened channel; a publish leaves none.
    expect(channel.listenerCount('close')).toBe(channel.listenerCount('error'));
    await broker.disconnect();
  });
  it('a hung retry publish reaches its deadline without acking, then a late confirm does not ack', async () => {
    const clock = clockRuntime();
    const logs: string[] = [];
    const client = new FakeAmqpConnection({ withholdConfirms: true });
    const broker = new RabbitMqBroker(clock.runtime, new JsonSerializer(), {
      client,
      publishTimeoutMs: 17,
      logger: { error: (text) => logs.push(text) },
    });
    await broker.connect();
    await broker.subscribe(
      't',
      () => {
        throw Error('temporary');
      },
      { queue: 'q' },
    );
    const channel = await client.createChannel();
    let settled = false;
    const delivery = channel.deliver('1').then(() => (settled = true));
    await flushCloud();
    expect(channel.calls.some((c) => c.method === 'publish')).toBe(true);
    expect(settled).toBe(false);
    await clock.advance(16);
    expect(settled).toBe(false);
    await clock.advance(1);
    await delivery;
    expect(channel.listenerCount('return')).toBe(0);
    expect(channel.listenerCount('close')).toBe(channel.listenerCount('error'));
    channel.releaseConfirms();
    expect(channel.calls.some((c) => c.method === 'ack' || c.method === 'nack')).toBe(false);
    expect(logs.some((l) => l.includes('original remains unacked'))).toBe(true);
    await broker.disconnect();
    expect(clock.timerCount()).toBe(0);
  });

  // The fault listeners watch the connection, so a failed disposition on a
  // live channel would otherwise leave each original unacked until prefetch
  // of them stall the consumer. Recovery closes that channel (returning the
  // originals to Q) and replays the consumer, which re-declares its queues.
  it('closes the channel and replays the consumer after a failed disposition', async () => {
    const clock = clockRuntime();
    const client = new FakeAmqpConnection({ returnMandatory: true });
    const broker = new RabbitMqBroker(clock.runtime, new JsonSerializer(), { client });
    await broker.connect();
    await broker.subscribe(
      't',
      () => {
        throw Error('temporary');
      },
      { queue: 'q' },
    );
    const channel = await client.createChannel();
    let closes = 0;
    Object.defineProperty(channel, 'close', {
      value: () => {
        closes++;
        return Promise.reject(Error('already closed'));
      },
    });
    const consumes = () => channel.calls.filter((c) => c.method === 'consume').length;
    expect(consumes()).toBe(1);
    await Promise.all([channel.deliver('1'), channel.deliver('2')]);
    expect(channel.calls.some((c) => c.method === 'ack' || c.method === 'nack')).toBe(false);
    expect(closes).toBe(1);
    expect(await broker.isHealthy()).toBe(false);
    await clock.advance(500);
    expect(consumes()).toBe(2);
    const declared = channel.calls.filter((c) => c.method === 'assertQueue').map((c) => c.args[0]);
    expect(declared.filter((name) => name === 'q.dead')).toHaveLength(2);
    await broker.disconnect();
    expect(clock.timerCount()).toBe(0);
  });

  it('correlates returned copies even with identical targets and message IDs', async () => {
    const client = new FakeAmqpConnection({ withholdConfirms: true });
    const broker = new RabbitMqBroker(createFakeRuntime(), new JsonSerializer(), { client });
    await broker.connect();
    await broker.subscribe(
      't',
      () => {
        throw Error('temporary');
      },
      { queue: 'q' },
    );
    const channel = await client.createChannel();
    const first = channel.deliver('1', { messageId: 'same' });
    const second = channel.deliver('2', { messageId: 'same' });
    await new Promise((r) => setTimeout(r, 0));
    const publications = channel.calls.filter((c) => c.method === 'publish');
    expect(publications).toHaveLength(2);
    const [one, two] = publications.map(
      (c) => c.args[3] as { mandatory: boolean; headers: Record<string, unknown> },
    );
    expect(one!.mandatory).toBe(true);
    expect(two!.mandatory).toBe(true);
    expect(one!.headers['x-setu-disposition-id']).not.toBe(two!.headers['x-setu-disposition-id']);
    for (const unrelated of [
      undefined,
      {},
      { properties: { headers: {} } },
      {
        properties: { headers: Object.create(one!.headers) },
      },
    ])
      channel.emitReturn(unrelated);
    expect(channel.listenerCount('return')).toBe(2);
    channel.emitReturn({ properties: one });
    await first;
    expect(channel.calls.some((c) => c.method === 'ack')).toBe(false);
    expect(channel.listenerCount('return')).toBe(1);
    channel.releaseConfirms();
    await second;
    // The returned copy closed the channel, which gives both messages back.
    expect(channel.closed).toBe(true);
    expect(channel.calls.some((c) => c.method === 'ack')).toBe(false);
    expect(channel.listenerCount('return')).toBe(0);
    expect(channel.listenerCount('close')).toBe(channel.listenerCount('error'));
    await broker.disconnect();
  });

  // A consumer group with retries enabled needs confirms and return listeners
  // to dispose of any failure. Without them every failure stays unacked, and
  // after `prefetch` of them the consumer silently receives nothing more, so
  // the setup is refused before anything is declared. Without close() a
  // failed disposition cannot release its channel before recovery replaces it.
  for (const missing of ['confirms', 'listeners', 'close'] as const) {
    it(`refuses a retrying consumer group on a channel without ${missing}`, async () => {
      const client = new FakeAmqpConnection({ withoutConfirmChannel: missing === 'confirms' });
      const broker = new RabbitMqBroker(createFakeRuntime(), new JsonSerializer(), { client });
      await broker.connect();
      const channel = await client.createChannel();
      if (missing === 'listeners') Object.defineProperty(channel, 'on', { value: undefined });
      if (missing === 'close') Object.defineProperty(channel, 'close', { value: undefined });
      await expect(broker.subscribe('t', () => {}, { queue: 'q' })).rejects.toThrow(
        'consumerRetry: false',
      );
      expect(channel.calls.some((c) => c.method === 'assertQueue' || c.method === 'consume')).toBe(
        false,
      );
      await broker.disconnect();
    });
  }

  it('still serves a non-retrying subscription on an unconfirmed channel', async () => {
    for (const [consumerRetry, queue] of [
      [false, 'q'],
      [undefined, undefined],
    ] as const) {
      const client = new FakeAmqpConnection({ withoutConfirmChannel: true });
      const broker = new RabbitMqBroker(
        createFakeRuntime(),
        new JsonSerializer(),
        consumerRetry === false ? { client, consumerRetry } : { client },
      );
      await broker.connect();
      const subscription = await broker.subscribe(
        't',
        () => {},
        queue === undefined
          ? {}
          : {
              queue,
            },
      );
      await subscription.unsubscribe();
      await broker.disconnect();
    }
  });

  for (const missing of ['listeners', 'hostile return'] as const) {
    it(`keeps the original unacked with ${missing}`, async () => {
      const client = new FakeAmqpConnection({
        withholdConfirms: missing === 'hostile return',
      });
      const broker = new RabbitMqBroker(createFakeRuntime(), new JsonSerializer(), { client });
      await broker.connect();
      await broker.subscribe(
        't',
        () => {
          throw Error('temporary');
        },
        { queue: 'q' },
      );
      const channel = await client.createChannel();
      if (missing === 'listeners') Object.defineProperty(channel, 'on', { value: undefined });
      const delivery = channel.deliver('1');
      if (missing === 'hostile return') {
        await new Promise((r) => setTimeout(r, 0));
        const proxy = Proxy.revocable({}, {});
        proxy.revoke();
        channel.emitReturn(proxy.proxy);
      }
      await delivery;
      channel.releaseConfirms();
      expect(channel.calls.some((c) => c.method === 'ack' || c.method === 'nack')).toBe(false);
      expect(channel.listenerCount('return')).toBe(0);
      await broker.disconnect();
    });
  }

  for (const queue of ['orders.dead', 'orders.retry.200ms', 'é'.repeat(121)]) {
    it(`refuses reserved/oversized queue ${queue.length} before declaring it`, async () => {
      const client = new FakeAmqpConnection();
      const broker = new RabbitMqBroker(createFakeRuntime(), new JsonSerializer(), { client });
      await broker.connect();
      const channel = await client.createChannel();
      await expect(broker.subscribe('t', () => {}, { queue })).rejects.toThrow(RangeError);
      expect(() =>
        MessagingPlugin({
          broker: 'rabbitmq',
          subscriptions: [
            {
              topic: 't',
              handler: () => {},
              options: { queue },
            },
          ],
        }),
      ).toThrow(RangeError);
      expect(channel.calls.some((c) => c.method === 'assertQueue')).toBe(false);
      await broker.subscribe('ok', () => {}, { queue: 'orders' });
      await channel.deliver('1', {}, 'orders');
      expect(channel.calls.filter((c) => c.method === 'ack')).toHaveLength(1);
      await broker.disconnect();
    });
  }

  for (const queues of [
    ['orders', 'orders.dead'],
    ['orders.dead', 'orders'],
  ] as const) {
    it(`preflights declarative collisions with ${queues[0]} first`, () => {
      expect(() =>
        MessagingPlugin({
          broker: 'rabbitmq',
          subscriptions: queues.map((queue) => ({
            topic: queue,
            handler: () => {},
            options: { queue },
          })),
        }),
      ).toThrow(RangeError);
    });
  }

  it('allows helper-like groups when retries are disabled and transient reply names', async () => {
    const client = new FakeAmqpConnection();
    const broker = new RabbitMqBroker(createFakeRuntime(), new JsonSerializer(), {
      client,
      consumerRetry: false,
    });
    await broker.connect();
    await broker.subscribe('t', () => {}, { queue: 'orders.dead' });
    await broker.disconnect();
    const reply = new RabbitMqBroker(createFakeRuntime(), new JsonSerializer(), {
      client: new FakeAmqpConnection(),
    });
    await reply.connect();
    const replyOptions = { queue: 'orders.dead', [REPLY_INBOX_TRANSIENT]: true };
    await reply.subscribe('t', () => {}, replyOptions);
    await reply.subscribe('t', () => {}, { queue: 'é'.repeat(117) });
    await reply.disconnect();
    expect(() =>
      MessagingPlugin({
        broker: 'rabbitmq',
        consumerRetry: false,
        subscriptions: [
          {
            topic: 't',
            handler: () => {},
            options: { queue: 'orders.dead' },
          },
        ],
      }),
    ).not.toThrow();
  });

  for (const attempt of [1, 5]) {
    it(`does not ack a returned ${attempt === 1 ? 'retry' : 'dead letter'} despite a positive confirm`, async () => {
      const client = new FakeAmqpConnection({ returnMandatory: true });
      const broker = new RabbitMqBroker(createFakeRuntime(), new JsonSerializer(), { client });
      await broker.connect();
      await broker.subscribe(
        't',
        () => {
          throw Error('temporary');
        },
        { queue: 'q' },
      );
      const channel = await client.createChannel();
      await channel.deliver('1', { headers: { 'x-setu-attempt': attempt } });
      expect(channel.calls.some((c) => c.method === 'ack' || c.method === 'nack')).toBe(false);
      expect(channel.listenerCount('return')).toBe(0);
      expect(channel.listenerCount('close')).toBe(channel.listenerCount('error'));
      await broker.disconnect();
    });
  }

  it('waits for a pending confirm before a disconnect closes the channel', async () => {
    const client = new FakeAmqpConnection({ withholdConfirms: true });
    const broker = new RabbitMqBroker(createFakeRuntime(), new JsonSerializer(), { client });
    await broker.connect();
    await broker.subscribe(
      't',
      () => {
        throw Error('temporary');
      },
      { queue: 'q' },
    );
    const channel = await client.createChannel();
    const delivery = channel.deliver('1');
    await new Promise((r) => setTimeout(r, 0));
    expect(channel.calls.some((c) => c.method === 'ack')).toBe(false);
    const disconnected = broker.disconnect();
    await new Promise((r) => setTimeout(r, 0));
    expect(channel.closed).toBe(false);
    channel.releaseConfirms();
    await delivery;
    await disconnected;
    expect(channel.calls.filter((c) => c.method === 'ack')).toHaveLength(1);
  });
  for (const [name, options] of Object.entries({
    zero: { consumerRetry: { maxAttempts: 0 } },
    nan: { consumerRetry: { maxAttempts: NaN } },
    fractional: { consumerRetry: { maxAttempts: 1.5 } },
    unsafe: { consumerRetry: { maxAttempts: Number.MAX_SAFE_INTEGER + 1 } },
    empty: { consumerRetry: { delaysMs: [] } },
    decreasing: { consumerRetry: { delaysMs: [3, 2] } },
    negative: { consumerRetry: { delaysMs: [-1] } },
    nanDelay: { consumerRetry: { delaysMs: [NaN] } },
    fractionalDelay: { consumerRetry: { delaysMs: [1.1] } },
    overflowDelay: { consumerRetry: { delaysMs: [2147483648] } },
    cap: { deadLetterMaxLength: 0 },
    nanCap: { deadLetterMaxLength: NaN },
    prefetch: { prefetch: 0 },
    qosOverflow: { prefetch: 65536 },
    fractionalQos: { prefetch: 1.5 },
    nanQos: { prefetch: NaN },
    badClassifier: { consumerRetry: { isRetryable: 7 } },
    badPolicy: { consumerRetry: true },
  })) {
    it(`refuses ${name} at broker AND plugin construction`, () => {
      const invalid = options as RabbitMqOptions;
      expect(() => new RabbitMqBroker(createFakeRuntime(), new JsonSerializer(), invalid)).toThrow(
        RangeError,
      );
      expect(() => MessagingPlugin({ broker: 'rabbitmq', ...invalid })).toThrow(RangeError);
    });
  }

  it('declares distinct tiers, preserves bytes/properties/prototype-safe headers, confirms BEFORE ack', async () => {
    const client = new FakeAmqpConnection({ withholdConfirms: true });
    const delays = [200, 800, 800];
    const broker = new RabbitMqBroker(createFakeRuntime(), new JsonSerializer(), {
      client,
      consumerRetry: { delaysMs: delays },
      persistentMessages: false,
    });
    await broker.connect();
    await broker.subscribe(
      't',
      () => {
        throw Error('temporary');
      },
      { queue: 'q' },
    );
    delays[0] = 1;
    const channel = await client.createChannel();
    const headers = { traceparent: 'trace', ['__proto__']: 'safe', binary: new Uint8Array([1]) };
    expect(Object.hasOwn(headers, '__proto__')).toBe(true);
    let settled = false;
    const delivery = channel
      .deliver('{"m":1}', {
        messageId: 'm1',
        timestamp: 42,
        headers,
        expiration: '5',
      })
      .then(() => (settled = true));
    await new Promise((r) => setTimeout(r, 0));
    expect(settled).toBe(false);
    expect(channel.calls.some((c) => c.method === 'ack')).toBe(false);
    const publication = channel.calls.find((c) => c.method === 'publish')!;
    expect(publication.args.slice(0, 2)).toEqual(['', 'q.retry.200ms']);
    const props = publication.args[3] as Record<string, unknown>;
    expect(props.messageId).toBe('m1');
    expect(props.timestamp).toBe(42);
    expect(props.persistent).toBe(true);
    expect(Object.hasOwn(props, 'expiration')).toBe(false);
    const copied = props.headers as Record<string, unknown>;
    expect(copied['x-setu-attempt']).toBe(2);
    expect(copied.traceparent).toBe('trace');
    expect(Object.hasOwn(copied, '__proto__')).toBe(true);
    expect(copied['__proto__']).toBe('safe');
    expect(Object.getPrototypeOf(copied)).toBe(Object.prototype);
    expect(Object.hasOwn(headers, 'x-setu-attempt')).toBe(false);
    channel.releaseConfirms();
    await delivery;
    const order = channel.calls.filter((c) => ['publish', 'ack', 'nack'].includes(c.method));
    expect(order.map((c) => c.method)).toEqual(['publish', 'ack']);
    expect(channel.calls.filter((c) => c.method === 'assertQueue').map((c) => c.args[0])).toEqual([
      'q',
      'q.retry.200ms',
      'q.retry.800ms',
      'q.dead',
    ]);
    expect(channel.calls.find((c) => c.method === 'prefetch')?.args).toEqual([32]);
    await broker.disconnect();
  });

  // RabbitMQ acts on both when the copy is re-published (measured on 4.x): a
  // foreign `user_id` closes the channel with 406, which redelivers the original
  // in a hot loop, and a `CC` header routes a copy to the queue it names.
  for (const target of ['retry', 'dead'] as const) {
    it(`drops broker-interpreted userId, CC and BCC from the ${target} copy`, async () => {
      const client = new FakeAmqpConnection();
      const broker = new RabbitMqBroker(createFakeRuntime(), new JsonSerializer(), {
        client,
        consumerRetry: { maxAttempts: target === 'dead' ? 1 : 3, delaysMs: [200] },
      });
      await broker.connect();
      await broker.subscribe(
        't',
        () => {
          throw Error('temporary');
        },
        { queue: 'q' },
      );
      const channel = await client.createChannel();
      await channel.deliver('{"m":1}', {
        messageId: 'm1',
        userId: 'alice',
        headers: { CC: ['bystander'], BCC: ['hidden'], traceparent: 'trace' },
      });
      const publication = channel.calls.find((c) => c.method === 'publish')!;
      expect(publication.args[1]).toBe(target === 'dead' ? 'q.dead' : 'q.retry.200ms');
      const props = publication.args[3] as Record<string, unknown>;
      expect(Object.hasOwn(props, 'userId')).toBe(false);
      expect(props.messageId).toBe('m1');
      const copied = props.headers as Record<string, unknown>;
      expect(Object.hasOwn(copied, 'CC')).toBe(false);
      expect(Object.hasOwn(copied, 'BCC')).toBe(false);
      expect(copied.traceparent).toBe('trace');
      expect(channel.calls.some((c) => c.method === 'ack')).toBe(true);
      await broker.disconnect();
    });
  }

  it('names the handler error when the dead-letter publish fails', async () => {
    const logs: string[] = [];
    const client = new FakeAmqpConnection({ rejectPublish: true });
    const broker = new RabbitMqBroker(createFakeRuntime(), new JsonSerializer(), {
      client,
      logger: { error: (text) => logs.push(text) },
      consumerRetry: { maxAttempts: 1, delaysMs: [200] },
    });
    await broker.connect();
    await broker.subscribe(
      't',
      () => {
        throw Error('poison');
      },
      { queue: 'q' },
    );
    const channel = await client.createChannel();
    await channel.deliver('1');
    expect(channel.calls.some((call) => call.method === 'ack')).toBe(false);
    expect(logs.filter((line) => line.includes('poison'))).toEqual([
      expect.stringContaining('Message handler failed: Error: poison'),
    ]);
    expect(logs.some((line) => line.startsWith('RabbitMQ disposition failed'))).toBe(true);
    await broker.disconnect();
  });

  for (const [name, body, header, error, classifier, target, attempts] of [
    ['tier two', '1', 2, Error('temporary'), undefined, 'q.retry.800ms', 3],
    ['last tier', '1', 4, Error('temporary'), undefined, 'q.retry.800ms', 5],
    ['budget', '1', 5, Error('poison'), undefined, 'q.dead', 5],
    ['over budget', '1', 8, Error('poison'), undefined, 'q.dead', 8],
    [
      'deserialize',
      '{',
      undefined,
      Error('unused'),
      () => {
        throw Error('must not run');
      },
      'q.dead',
      1,
    ],
    [
      'integration rejection',
      '1',
      undefined,
      new IntegrationEventRejectedError({
        topic: 't',
        reason: 'malformed',
        expectedType: 'event',
        expectedVersion: 1,
        detail: 'bad',
      }),
      () => {
        throw Error('must not run');
      },
      'q.dead',
      1,
    ],
    ['application refusal', '1', undefined, Error('invalid'), () => false, 'q.dead', 1],
    [
      'classifier throws',
      '1',
      undefined,
      Error('temporary'),
      () => {
        throw Error('classifier');
      },
      'q.retry.200ms',
      2,
    ],
    ['invalid attempt', '1', '2', Error('invalid'), undefined, 'q.dead', 1],
    ['nan attempt', '1', NaN, Error('invalid'), undefined, 'q.dead', 1],
    ['negative attempt', '1', -1, Error('invalid'), undefined, 'q.dead', 1],
    ['utf8 error bound', '1', 5, Error('😀'.repeat(2000)), undefined, 'q.dead', 5],
    ['throw undefined', '1', undefined, undefined, undefined, 'q.retry.200ms', 2],
  ] as const) {
    it(name, async () => {
      const logs: string[] = [];
      let classifications = 0;
      const client = new FakeAmqpConnection();
      const broker = new RabbitMqBroker(createFakeRuntime(), new JsonSerializer(), {
        client,
        logger: { error: (text) => logs.push(text) },
        consumerRetry: {
          delaysMs: [200, 800],
          ...(classifier === undefined
            ? {}
            : {
                isRetryable: () => {
                  classifications++;
                  return Promise.resolve(classifier());
                },
              }),
        },
      });
      await broker.connect();
      await broker.subscribe(
        't',
        () => {
          throw error;
        },
        { queue: 'q' },
      );
      const channel = await client.createChannel();
      await channel.deliver(body, { headers: { 'x-setu-attempt': header, traceparent: 'trace' } });
      const pub = channel.calls.find((c) => c.method === 'publish')!;
      expect(pub.args[1]).toBe(target);
      const headers = (pub.args[3] as { headers: Record<string, unknown> }).headers;
      expect(headers[target === 'q.dead' ? 'x-setu-attempts' : 'x-setu-attempt']).toBe(attempts);
      if (target === 'q.dead') {
        expect(headers['x-setu-topic']).toBe('t');
        expect(
          new TextEncoder().encode(headers['x-setu-error'] as string).length,
        ).toBeLessThanOrEqual(1024);
      }
      if (name === 'deserialize') {
        // The text of the message, which a JSON error quotes, stays out of both.
        const text = 'UnreadableMessageError: The message could not be read: SyntaxError';
        expect(headers['x-setu-error']).toBe(text);
        expect(logs.at(-1)).toContain(text);
      }
      if (name === 'deserialize' || name === 'integration rejection') {
        expect(classifications).toBe(0);
      }
      if (name === 'classifier throws') {
        expect(logs.some((l) => l.includes('classifier failed'))).toBe(true);
      }
      expect(
        channel.calls
          .filter((c) => ['publish', 'ack', 'nack'].includes(c.method))
          .map((c) => c.method),
      ).toEqual(['publish', 'ack']);
      await broker.disconnect();
    });
  }

  for (const mode of [
    'confirm refusal',
    'sync publish failure',
    'ack failure',
    'success',
  ] as const) {
    it(`disposes once on ${mode}`, async () => {
      const client = new FakeAmqpConnection({
        ...(mode === 'confirm refusal' ? { confirmError: Error('refused') } : {}),
        ...(mode === 'sync publish failure' ? { rejectPublish: true } : {}),
      });
      const broker = new RabbitMqBroker(createFakeRuntime(), new JsonSerializer(), { client });
      await broker.connect();
      await broker.subscribe(
        't',
        () => {
          if (mode !== 'success') throw Error('temporary');
        },
        { queue: 'q' },
      );
      const channel = await client.createChannel();
      if (mode === 'ack failure') {
        channel.ack = () => {
          throw Error('closed');
        };
      }
      await channel.deliver('1');
      expect(channel.calls.some((c) => c.method === 'nack')).toBe(false);
      expect(channel.calls.filter((c) => c.method === 'publish')).toHaveLength(
        mode === 'success' ? 0 : 1,
      );
      expect(channel.calls.filter((c) => c.method === 'ack')).toHaveLength(
        mode === 'success' ? 1 : 0,
      );
      await broker.disconnect();
    });
  }

  for (const kind of ['off', 'private', 'reply'] as const) {
    it(`retains nack-and-discard for ${kind}`, async () => {
      const client = new FakeAmqpConnection();
      const broker = new RabbitMqBroker(createFakeRuntime(), new JsonSerializer(), {
        client,
        ...(kind === 'off' ? { consumerRetry: false } : {}),
      });
      await broker.connect();
      await broker.subscribe(
        't',
        () => {
          throw Error('failed');
        },
        kind === 'private'
          ? undefined
          : {
              queue: 'q',
              ...(kind === 'reply' ? { [REPLY_INBOX_TRANSIENT]: true } : {}),
            },
      );
      const channel = await client.createChannel();
      await channel.deliver('1');
      expect(channel.calls.filter((c) => c.method === 'assertQueue')).toHaveLength(1);
      expect(channel.calls.filter((c) => c.method === 'nack')[0]?.args.slice(1)).toEqual([
        false,
        false,
      ]);
      expect(channel.calls.some((c) => c.method === 'publish' || c.method === 'ack')).toBe(false);
      await broker.disconnect();
    });
  }
});

describe('RabbitMQ reports a failed delivery where it happened', () => {
  /** A connected broker whose every error line is collected, or handed to `error`. */
  async function reporting(
    options: RabbitMqOptions = {},
    error?: (message: string) => void,
  ): Promise<{ client: FakeAmqpConnection; broker: RabbitMqBroker; logs: string[] }> {
    const logs: string[] = [];
    const client = new FakeAmqpConnection();
    const broker = new RabbitMqBroker(createFakeRuntime(), new JsonSerializer(), {
      client,
      logger: { error: error ?? ((message) => logs.push(message)) },
      ...options,
    });
    await broker.connect();
    return { client, broker, logs };
  }

  it('logs a retried failure once, at error, with the attempt and the limit', async () => {
    const { client, broker, logs } = await reporting();
    await broker.subscribe(
      't',
      () => {
        throw Error('temporary');
      },
      { queue: 'q' },
    );
    const channel = await client.createChannel();
    await channel.deliver('1');
    // Before, with retries on, nothing was logged until the dead letter —
    // about 12 minutes later at the defaults.
    expect(logs).toEqual(['Message handler failed (attempt 1 of 5): Error: temporary']);
    // The copy went to the first retry tier and the original was acked.
    expect(channel.calls.find((c) => c.method === 'publish')?.args[1]).toBe('q.retry.5000ms');
    expect(channel.calls.filter((c) => c.method === 'ack')).toHaveLength(1);
    await broker.disconnect();
  });

  it('names the attempt a redelivered copy failed and the limit it is inside', async () => {
    const { client, broker, logs } = await reporting();
    await broker.subscribe(
      't',
      () => {
        throw Error('temporary');
      },
      { queue: 'q' },
    );
    const channel = await client.createChannel();
    await channel.deliver('1', { headers: { 'x-setu-attempt': 3 } });
    expect(logs).toEqual(['Message handler failed (attempt 3 of 5): Error: temporary']);
    expect(channel.calls.find((c) => c.method === 'publish')?.args[1]).toBe('q.retry.120000ms');
    await broker.disconnect();
  });

  it('reports a dead-lettered delivery once, by its dead-letter line alone', async () => {
    const { client, broker, logs } = await reporting({
      consumerRetry: { maxAttempts: 1, delaysMs: [10] },
    });
    await broker.subscribe(
      't',
      () => {
        throw Error('poison');
      },
      { queue: 'q' },
    );
    const channel = await client.createChannel();
    await channel.deliver('1');
    expect(logs).toEqual([
      'RabbitMQ dead-lettered to "q.dead", topic "t", attempts 1: Error: poison',
    ]);
    expect(channel.calls.filter((c) => c.method === 'ack')).toHaveLength(1);
    await broker.disconnect();
  });

  it('keeps the single line a failure with retries off already logged', async () => {
    const { client, broker, logs } = await reporting({ consumerRetry: false });
    await broker.subscribe(
      't',
      () => {
        throw Error('temporary');
      },
      { queue: 'q' },
    );
    const channel = await client.createChannel();
    await channel.deliver('1');
    expect(logs).toEqual(['Message handler failed: Error: temporary']);
    expect(channel.calls.filter((c) => c.method === 'nack')).toHaveLength(1);
    await broker.disconnect();
  });

  it('lets a reporter that throws cost the delivery nothing', async () => {
    const { client, broker } = await reporting({}, () => {
      throw new Error('sink closed');
    });
    await broker.subscribe(
      't',
      () => {
        throw Error('temporary');
      },
      { queue: 'q' },
    );
    const channel = await client.createChannel();
    await channel.deliver('1');
    // The retry copy and the ack both happened, and no recovery was started
    // (a replay would register a second consumer): a throwing logger is not a
    // failed disposition.
    expect(channel.calls.filter((c) => c.method === 'publish')).toHaveLength(1);
    expect(channel.calls.filter((c) => c.method === 'ack')).toHaveLength(1);
    expect(channel.calls.filter((c) => c.method === 'consume')).toHaveLength(1);
    expect(await broker.isHealthy()).toBe(true);
    await broker.disconnect();
  });
});
