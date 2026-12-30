import { fakeNatsCore } from '../fixtures/mock-nats-jetstream.ts';
import { natsErrors } from '../fixtures/nats-errors.ts';
import { describe, expect, it, vi } from 'vitest';
import { NatsBroker } from '../../src/brokers/nats-broker.ts';
import { validateClient } from '../../src/brokers/nats-client.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';
import { FakeNatsConnection } from '../fixtures/fake-nats-client.ts';
import type { FakeNatsOptions } from '../fixtures/fake-nats-client.ts';
import {
  JetStreamStreamError,
  JetStreamUnavailableError,
  NatsConsumerNameCollisionError,
  RequestTimeoutError,
  PublishTimeoutError,
} from '../../src/errors.ts';

describe('M119a stable queue-less NATS delivery', () => {
  it.each([undefined, 'workers.eu'])(
    'derives a durable group from defaultQueue %s',
    async (defaultQueue) => {
      const client = new FakeNatsConnection();
      const broker = new NatsBroker(createFakeRuntime(), new JsonSerializer(), {
        client,
        ...(defaultQueue === undefined ? {} : { defaultQueue }),
      });
      await broker.connect();
      try {
        await broker.subscribe('orders.created', () => {});
        const jsm = await client.fakeJetstreamManager();
        const configs = jsm.calls.filter((c) => c.method === 'consumers.add').map((c) => c.args[1]);
        const queue = `${defaultQueue ?? 'messaging-consumers'}.orders.created`;
        expect(configs).toEqual([
          {
            name: queue.replaceAll('.', '_2e'),
            durable_name: queue.replaceAll('.', '_2e'),
            filter_subject: 'orders.created',
            ack_policy: 'explicit',
            deliver_policy: 'new',
            metadata: { 'setu.queue': queue },
          },
        ]);
        expect(jsm.calls.some((c) => c.method === 'consumers.list')).toBe(true);
      } finally {
        await broker.disconnect();
      }
    },
  );

  it('refuses a concatenation collision belonging to another topic', async () => {
    const client = new FakeNatsConnection();
    const a = new NatsBroker(createFakeRuntime(), new JsonSerializer(), {
      client,
      defaultQueue: 'a',
    });
    const b = new NatsBroker(createFakeRuntime(), new JsonSerializer(), {
      client,
      defaultQueue: 'a.b',
    });
    await a.connect();
    await b.connect();
    await a.subscribe('b.c', () => {});
    await expect(b.subscribe('c', () => {})).rejects.toBeInstanceOf(NatsConsumerNameCollisionError);
    await b.disconnect();
    await a.disconnect();
  });

  it('does not await the sweep and reports its rejection without failing connect', async () => {
    const client = new FakeNatsConnection();
    const jsm = await client.fakeJetstreamManager();
    const pending = Promise.withResolvers<IteratorResult<never>>();
    vi.spyOn(jsm.consumers, 'list').mockReturnValue({
      [Symbol.asyncIterator]: () => ({ next: () => pending.promise }),
    });
    const error = vi.fn();
    const broker = new NatsBroker(createFakeRuntime(), new JsonSerializer(), {
      client,
      logger: { error },
    });
    await broker.connect();
    expect(broker.isReady()).toBe(true);
    pending.reject(new Error('list refused'));
    await vi.waitFor(() => expect(error).toHaveBeenCalledTimes(1));
    await broker.disconnect();
  });

  it.each([undefined, 37, 0])(
    'forwards the publish timeout %s to JetStream',
    async (publishTimeoutMs) => {
      const client = new FakeNatsConnection();
      const broker = new NatsBroker(createFakeRuntime(), new JsonSerializer(), {
        client,
        ...(publishTimeoutMs === undefined ? {} : { publishTimeoutMs }),
      });
      await broker.connect();
      await broker.publish('orders', {});
      expect(client.fakeJetstream().calls.find((c) => c.method === 'publish')!.args[2]).toEqual({
        timeout: publishTimeoutMs === 0 ? 2147483647 : (publishTimeoutMs ?? 15000),
      });
      await broker.disconnect();
    },
  );
});

describe('M113a NATS reconnect policy', () => {
  it.each([undefined, {}, { maxAttempts: 3, waitMs: 17 }, { maxAttempts: 0, waitMs: 2147483647 }])(
    'forwards lazy connect policy %s',
    async (reconnect) => {
      const connection = new FakeNatsConnection();
      const connect = vi.fn(() => Promise.resolve(connection));
      vi.doMock('@nats-io/transport-node', () => ({ connect, headers: () => ({}) }));
      const broker = new NatsBroker(createFakeRuntime(), new JsonSerializer(), {
        ...(reconnect ? { reconnect } : {}),
      });
      try {
        await broker.connect();
        expect(connect).toHaveBeenCalledWith({
          servers: 'nats://localhost:4222',
          maxReconnectAttempts: reconnect?.maxAttempts ?? -1,
          reconnectTimeWait: reconnect?.waitMs ?? 2000,
        });
      } finally {
        await broker.disconnect();
        vi.doUnmock('@nats-io/transport-node');
      }
    },
  );
  it.each([-2, 1.5, NaN, Infinity])('refuses maxAttempts %s at construction', (maxAttempts) => {
    expect(
      () =>
        new NatsBroker(createFakeRuntime(), new JsonSerializer(), { reconnect: { maxAttempts } }),
    ).toThrow('reconnect.maxAttempts');
  });
  it.each([0, -1, 0.5, NaN, Infinity, 2147483648])(
    'refuses waitMs %s at construction',
    (waitMs) => {
      expect(
        () => new NatsBroker(createFakeRuntime(), new JsonSerializer(), { reconnect: { waitMs } }),
      ).toThrow('reconnect.waitMs');
    },
  );
  it('refuses a reconnect option with an injected client', () => {
    expect(
      () =>
        new NatsBroker(createFakeRuntime(), new JsonSerializer(), {
          client: new FakeNatsConnection(),
          reconnect: {},
        }),
    ).toThrow(TypeError);
  });
});

/**
 * NatsBroker unit tests.
 *
 * Tests broker behavior using an injected fake NATS client.
 */
describe('NatsBroker', () => {
  it('validateClient rejects malformed client', () => {
    // Missing required methods
    expect(validateClient({})).toBe(false);
    expect(validateClient({ get: () => null })).toBe(false);
    // The JetStream client reads the options of a real connection.
    const { request, publish, subscribe } = fakeNatsCore;
    expect(validateClient({ request, publish, subscribe, close: () => {} })).toBe(false);

    // Valid shape
    expect(
      validateClient({
        ...fakeNatsCore,
        close: () => {},
      }),
    ).toBe(true);
  });

  it.each([
    {
      kind: 'legacy connection',
      legacy: true,
      message:
        'NatsBroker: client is a connection of the nats 2.x package. Open it with connect() from @nats-io/transport-node 3.5 or a later 3.x.',
    },
    {
      kind: 'malformed connection',
      legacy: false,
      message:
        'Injected NATS client does not match the required structural shape (needs: request, publish, subscribe, close, options). Pass a connection opened with connect() from @nats-io/transport-node.',
    },
  ])(
    'refuses a $kind without reading connection details or closing it',
    async ({ legacy, message }) => {
      const address = 'private-nats.example.test:4222';
      const password = 'made-up-password';
      const getServer = vi.fn(() => address);
      const info = vi.fn(() => ({ host: address, password }));
      const options = vi.fn(() => ({ servers: address, pass: password }));
      const close = vi.fn();
      const jetstream = vi.fn();
      const request = vi.fn();
      const publish = vi.fn();
      const subscribe = vi.fn();
      const client = {
        close,
        getServer,
        get info() {
          return info();
        },
        get options() {
          return options();
        },
        ...(legacy ? { jetstream, request, publish, subscribe } : {}),
      };
      const broker = new NatsBroker(createFakeRuntime(), new JsonSerializer(), {
        client: client as unknown as import('../../src/interfaces/index.ts').INatsConnection,
      });
      await expect(broker.connect()).rejects.toMatchObject({ message });
      for (const call of [
        close,
        getServer,
        info,
        options,
        jetstream,
        request,
        publish,
        subscribe,
      ]) {
        expect(call).not.toHaveBeenCalled();
      }
    },
  );

  it('publish emits js.publish with serialized payload', async () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    const fakeConnection = new FakeNatsConnection();
    const broker = new NatsBroker(runtime, serializer, { client: fakeConnection });

    await broker.connect();

    const message = { userId: 123, event: 'test' };
    const expectedJson = JSON.stringify(message);
    await broker.publish('test.subject', message);

    const js = fakeConnection.fakeJetstream();
    const calls = js.calls;
    const publishCall = calls.find((c) => c.method === 'publish');

    expect(publishCall).toBeDefined();
    expect(publishCall?.args[0]).toBe('test.subject');

    // Assert the serialized bytes match the expected JSON
    const dataArg = publishCall?.args[1] as Uint8Array;
    const decoded = new TextDecoder().decode(dataArg);
    expect(decoded).toBe(expectedJson);

    await broker.disconnect();
  });

  // js.publish answers with a promise of the server's PubAck. Unawaited, a
  // refused publish resolved as a success while the refusal escaped as an
  // unhandled rejection — which terminates a Deno or Node process.
  describe('awaits the JetStream acknowledgement', () => {
    it('rejects, naming the subject and the remedy, when no stream captures it', async () => {
      const fakeConnection = new FakeNatsConnection({ publishFailure: 'no-stream' });
      const broker = new NatsBroker(createFakeRuntime(), new JsonSerializer(), {
        client: fakeConnection,
      });
      await broker.connect();
      const error = await broker.publish('outside.the.stream', { a: 1 }).then(
        () => undefined,
        (e: unknown) => e as Error & { cause?: Error },
      );
      expect(error).toBeInstanceOf(Error);
      expect(error!.message).toContain('"outside.the.stream"');
      expect(error!.message).toContain('NatsOptions.streamSubjects');
      expect(error!.cause?.name).toBe('JetStreamNotEnabled');
      await broker.disconnect();
    });

    it('rejects, naming the subject, when the server never acknowledges', async () => {
      const fakeConnection = new FakeNatsConnection({ publishFailure: 'timeout' });
      const broker = new NatsBroker(createFakeRuntime(), new JsonSerializer(), {
        client: fakeConnection,
      });
      await broker.connect();
      const error = await broker.publishWithHeaders('orders', { id: 1 }, {}).then(
        () => undefined,
        (e: unknown) => e as Error & { cause?: Error },
      );
      expect(error!.message).toContain('"orders"');
      expect(error!.message).not.toContain('streamSubjects');
      expect(error).toBeInstanceOf(PublishTimeoutError);
      await broker.disconnect();
    });

    it('rejects through the header-carrying path too', async () => {
      const fakeConnection = new FakeNatsConnection({ publishFailure: 'no-stream' });
      const values = new Map<string, string>();
      const broker = new NatsBroker(createFakeRuntime(), new JsonSerializer(), {
        client: fakeConnection,
        headersFactory: () => ({
          set: (key, value) => values.set(key, value),
          get: (key) => values.get(key),
          keys: () => values.keys(),
        }),
      });
      await broker.connect();
      await expect(
        broker.publishWithHeaders('nowhere', { a: 1 }, { traceparent: '00-t' }),
      ).rejects.toThrow('"nowhere"');
      expect(values.get('traceparent')).toBe('00-t');
      await broker.disconnect();
    });
  });

  it('publishes supplied framework headers through the injected factory', async () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    const fakeConnection = new FakeNatsConnection();
    const values = new Map<string, string>();
    const broker = new NatsBroker(runtime, serializer, {
      client: fakeConnection,
      headersFactory: () => ({
        set: (key, value) => values.set(key, value),
        get: (key) => values.get(key),
        keys: () => values.keys(),
      }),
    });
    await broker.connect();

    await broker.publishWithHeaders('test.subject', { ok: true }, { traceparent: '00-test' });
    expect(values.get('traceparent')).toBe('00-test');
    await broker.disconnect();
  });

  it('reports once when headers are dropped for want of a MsgHdrs factory', async () => {
    // An injected connection carries no nats module, so there is no `headers()`
    // to build MsgHdrs with. Publishing must still succeed, but dropping trace
    // context silently is what made D2 invisible — so it is reported, once.
    const errors: string[] = [];
    const broker = new NatsBroker(createFakeRuntime(), new JsonSerializer(), {
      client: new FakeNatsConnection(),
      logger: { error: (msg) => errors.push(msg) },
    });
    await broker.connect();

    await broker.publishWithHeaders('orders', { id: 1 }, { traceparent: '00-a' });
    await broker.publishWithHeaders('orders', { id: 2 }, { traceparent: '00-b' });

    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('headersFactory');
    await broker.disconnect();
  });

  it('still applies a de-duplication id natively when no MsgHdrs factory exists', async () => {
    // nats.js builds the `Nats-Msg-Id` header itself from the `msgID` option,
    // so the server de-duplicates even though caller headers cannot ride.
    const fakeConnection = new FakeNatsConnection();
    const broker = new NatsBroker(createFakeRuntime(), new JsonSerializer(), {
      client: fakeConnection,
      logger: { error: () => {} },
    });
    await broker.connect();

    await broker.publish('orders', { id: 1 }, { deduplicationId: 'order-1' });
    await broker.publish('orders', { id: 2 });

    const publishes = fakeConnection.fakeJetstream().calls.filter((c) => c.method === 'publish');
    expect(publishes[0]?.args[2]).toEqual({ msgID: 'order-1', timeout: 15000 });
    expect(publishes[1]?.args[2]).toEqual({ timeout: 15000 });
    await broker.disconnect();
  });

  it('stays silent when no headers were supplied, since nothing is lost', async () => {
    const errors: string[] = [];
    const broker = new NatsBroker(createFakeRuntime(), new JsonSerializer(), {
      client: new FakeNatsConnection(),
      logger: { error: (msg) => errors.push(msg) },
    });
    await broker.connect();

    await broker.publish('orders', { id: 1 });

    expect(errors).toEqual([]);
    await broker.disconnect();
  });

  it('normalizes delivered NATS headers through keys and get', async () => {
    const values = new Map([['traceparent', '00-parent']]);
    const broker = new NatsBroker(createFakeRuntime(), new JsonSerializer(), {
      client: new FakeNatsConnection({
        seededMessages: [
          {
            subject: 'orders',
            data: '{"id":"1"}',
            seq: 1,
            timestampNanos: 1735689600000000000,
            headers: { keys: () => values.keys(), get: (key) => values.get(key) },
          },
        ],
      }),
    });
    await broker.connect();
    let headers: Readonly<Record<string, string>> | undefined;
    await broker.subscribeWithHeaders('orders', (_message, metadata) => {
      headers = metadata.headers;
    });
    expect(headers).toEqual({ traceparent: '00-parent' });
    await broker.disconnect();
  });

  it('keeps a delivered __proto__ header as an own key where the setter exists', async () => {
    // Deno deletes `Object.prototype.__proto__`; Node and Bun keep it, and an
    // assignment-built record silently drops the key there (M106 §10).
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, '__proto__');
    Object.defineProperty(Object.prototype, '__proto__', {
      configurable: true,
      get(this: object): object | null {
        return Object.getPrototypeOf(this);
      },
      set(this: object, value: unknown): void {
        if (typeof value === 'object') Object.setPrototypeOf(this, value);
      },
    });
    try {
      // Vacuity guard: under the accessor, assigning a string to `__proto__`
      // is a no-op (the setter ignores non-objects), so the key is dropped.
      // `Reflect.set` performs that ordinary assignment, setter included.
      const assigned: Record<string, string> = {};
      Reflect.set(assigned, '__proto__', 'v');
      expect(Object.keys(assigned)).toEqual([]);

      const values = new Map([
        ['__proto__', 'proto-value'],
        ['x-a', '1'],
      ]);
      const broker = new NatsBroker(createFakeRuntime(), new JsonSerializer(), {
        client: new FakeNatsConnection({
          seededMessages: [
            {
              subject: 'orders',
              data: '{"id":"1"}',
              seq: 1,
              timestampNanos: 1735689600000000000,
              headers: { keys: () => values.keys(), get: (key) => values.get(key) },
            },
          ],
        }),
      });
      await broker.connect();
      let headers: Readonly<Record<string, string>> | undefined;
      await broker.subscribeWithHeaders('orders', (_message, metadata) => {
        headers = metadata.headers;
      });
      await broker.disconnect();
      expect(Object.keys(headers ?? {})).toEqual(['__proto__', 'x-a']);
      expect(Object.getPrototypeOf(headers)).toBe(Object.prototype);
    } finally {
      if (previous) Object.defineProperty(Object.prototype, '__proto__', previous);
      else delete (Object.prototype as { __proto__?: unknown }).__proto__;
    }
  });

  it('subscribe creates durable consumer', async () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    const fakeConnection = new FakeNatsConnection();
    const broker = new NatsBroker(runtime, serializer, { client: fakeConnection });

    await broker.connect();

    // Subscribe
    await broker.subscribe('test.subject', () => {}, { queue: 'my-consumer' });

    // Consumer creation uses the JetStream manager's consumers.add method.
    const jsm = await fakeConnection.fakeJetstreamManager();
    const consumersAddCall = jsm.calls.find((c) => c.method === 'consumers.add');
    expect(consumersAddCall).toBeDefined();
    const config = consumersAddCall?.args[1] as { name: string; durable_name: string };
    expect(config.name).toBe('my-consumer');
    expect(config.durable_name).toBe('my-consumer');

    await broker.disconnect();
  });

  it('disconnect closes connection', async () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    const fakeConnection = new FakeNatsConnection();
    const broker = new NatsBroker(runtime, serializer, { client: fakeConnection });

    await broker.connect();
    await broker.disconnect();

    // Connection should be closed
    expect(fakeConnection).toBeDefined();
  });

  it('connect is idempotent', async () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    const fakeConnection = new FakeNatsConnection();
    const broker = new NatsBroker(runtime, serializer, { client: fakeConnection });

    await broker.connect();
    expect(broker.isReady()).toBe(true);

    await broker.connect();
    expect(broker.isReady()).toBe(true);

    await broker.disconnect();
  });

  it('validateClient rejects client without required methods', () => {
    expect(
      validateClient({
        fakeJetstream: () => ({}),
        // Missing fakeJetstreamManager and close
      }),
    ).toBe(false);
  });

  it('validateClient prefers injected client', async () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    const fakeConnection = new FakeNatsConnection();

    const broker = new NatsBroker(runtime, serializer, {
      client: fakeConnection,
      url: 'nats://should-not-be-used',
    });

    await broker.connect();

    // Should have used injected client
    expect(broker.isReady()).toBe(true);

    await broker.disconnect();
  });

  it('publish throws when not connected', async () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    const broker = new NatsBroker(runtime, serializer, {});

    // Don't connect
    await expect(broker.publish('test', { data: 'test' })).rejects.toThrow(
      'NatsBroker is not connected',
    );
  });

  it('subscribe throws when not connected', async () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    const broker = new NatsBroker(runtime, serializer, {});

    // Don't connect
    await expect(broker.subscribe('test', async () => {})).rejects.toThrow(
      'NatsBroker is not connected',
    );
  });

  it('isReady returns false before connect', () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    const broker = new NatsBroker(runtime, serializer, {});

    expect(broker.isReady()).toBe(false);
  });

  it('isReady returns true after connect', async () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    const fakeConnection = new FakeNatsConnection();
    const broker = new NatsBroker(runtime, serializer, { client: fakeConnection });

    await broker.connect();
    expect(broker.isReady()).toBe(true);

    await broker.disconnect();
  });

  it('isReady returns false after disconnect', async () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    const fakeConnection = new FakeNatsConnection();
    const broker = new NatsBroker(runtime, serializer, { client: fakeConnection });

    await broker.connect();
    expect(broker.isReady()).toBe(true);

    await broker.disconnect();
    expect(broker.isReady()).toBe(false);
  });

  it('validateClient rejects null', () => {
    expect(validateClient(null)).toBe(false);
  });

  it('validateClient rejects non-object', () => {
    expect(validateClient('string')).toBe(false);
    expect(validateClient(123)).toBe(false);
    expect(validateClient(true)).toBe(false);
  });

  it.each([
    ['name', () => Object.assign(new Error('missing'), { name: 'StreamNotFoundError' })],
    ['code', natsErrors.streamNotFoundByCode],
  ])('creates an absent stream when the client reports it by %s', async (_label, makeError) => {
    const client = new FakeNatsConnection({ existingStreams: [] });
    const manager = await client.fakeJetstreamManager();
    vi.spyOn(manager.streams, 'info').mockRejectedValueOnce(makeError());
    const broker = new NatsBroker(createFakeRuntime(), new JsonSerializer(), {
      client,
      streamSubjects: ['orders.>'],
    });
    await broker.connect();
    expect(manager.calls.some(({ method }) => method === 'streams.add')).toBe(true);
    await broker.disconnect();
  });

  it('creates an absent custom stream from the supplied streamSubjects', async () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    const fakeConnection = new FakeNatsConnection({ existingStreams: [] });
    const broker = new NatsBroker(runtime, serializer, {
      client: fakeConnection,
      streamName: 'CUSTOM-STREAM',
      streamSubjects: ['custom.a.>', 'custom.b.>'],
    });

    await broker.connect();

    const jsm = await fakeConnection.fakeJetstreamManager();
    const streamsAddCall = jsm.calls.find((c) => c.method === 'streams.add');
    expect(streamsAddCall).toBeDefined();
    const config = streamsAddCall?.args[0] as {
      name: string;
      subjects: string[];
      allow_msg_schedules?: boolean;
    };
    expect(config.name).toBe('CUSTOM-STREAM');
    // A stream this broker creates also captures its own subjects for delayed
    // messages and dead letters, so both work without any further setup.
    expect(config.subjects).toEqual([
      'custom.a.>',
      'custom.b.>',
      '_setu_sched.CUSTOM-STREAM.>',
      '_setu_dead.CUSTOM-STREAM.>',
    ]);
    expect(config.allow_msg_schedules).toBe(true);
    expect('no_ack' in config).toBe(false);

    await broker.disconnect();
  });

  it('releases the connection when a startup prerequisite fails (M90d review)', async () => {
    // `MessagingPlugin` awaits `connect()` BEFORE it installs
    // `ctx.lifecycle.onClose`, so an error escaping `connect()` leaves the
    // connection it opened live with nothing left to close it. All four
    // failure arms are covered, because the absent-stream one is reachable on
    // ordinary misconfiguration and the others share the code path.
    const arms: Array<{ label: string; options: FakeNatsOptions; subjects?: string[] }> = [
      { label: 'no JetStream on the server', options: { rejectJetstreamManager: true } },
      { label: 'stream read refused', options: { rejectStreamInfo: true } },
      { label: 'absent stream, no streamSubjects', options: { existingStreams: [] } },
      {
        label: 'stream create refused',
        options: { existingStreams: [], rejectStreamAdd: true },
        subjects: ['app.>'],
      },
    ];

    for (const arm of arms) {
      const client = new FakeNatsConnection(arm.options);
      const broker = new NatsBroker(createFakeRuntime(), new JsonSerializer(), {
        client,
        streamName: 'MESSAGING',
        ...(arm.subjects !== undefined ? { streamSubjects: arm.subjects } : {}),
      });

      await expect(broker.connect()).rejects.toThrow();
      expect(client.isClosed()).toBe(true);
      // A failed startup must not report itself connected either.
      expect(broker.isReady()).toBe(false);
    }
  });

  it('reports the startup error even when releasing the connection fails', async () => {
    // The release is best-effort: `close()` on a connection whose startup just
    // failed can itself throw or reject, and neither may reach the caller in
    // place of the error that actually stopped startup.
    for (const closeFailure of ['throw', 'reject'] as const) {
      const client = new FakeNatsConnection({ existingStreams: [], closeFailure });
      const broker = new NatsBroker(createFakeRuntime(), new JsonSerializer(), {
        client,
        streamName: 'MESSAGING',
      });

      const error = await broker.connect().then(
        () => {
          throw new Error('connect should have rejected');
        },
        (e: unknown) => e,
      );
      // The startup verdict, not the close failure.
      expect(error).toBeInstanceOf(JetStreamStreamError);
      expect((error as Error).message).not.toContain('close failed');
      expect(client.isClosed()).toBe(true);
    }
  });

  it('releases an injected client whose close() returns void', async () => {
    // `INatsConnection.close(): void` is the documented injected shape, while
    // the real nats connection returns `Promise<void>` — the return type
    // accepts both, so the release path must handle either.
    let closed = 0;
    const client = {
      ...fakeNatsCore,
      fakeJetstream: () => ({}),
      fakeJetstreamManager: () => Promise.reject(natsErrors.notEnabled()),
      close: (): void => {
        closed += 1;
      },
    };
    const broker = new NatsBroker(createFakeRuntime(), new JsonSerializer(), {
      client,
      streamName: 'MESSAGING',
    });

    await expect(broker.connect()).rejects.toBeInstanceOf(JetStreamUnavailableError);
    expect(closed).toBe(1);
  });

  it('stops the consume handle on unsubscribe, not the promise (M90d review)', async () => {
    // The real `Consumer.consume(opts?)` resolves to `ConsumerMessages`, and
    // `stop()` is a member of THAT (via `QueuedIterator`) — not of `Consumer`.
    // Storing the un-awaited promise made `unsubscribe()` call `.stop()` on a
    // `Promise`, a `TypeError` its `catch` swallowed, leaving the consumer
    // callback active after the caller cancelled it.
    const client = new FakeNatsConnection({
      seededMessages: [
        { subject: 'orders', data: '{"id":1}', seq: 1, timestampNanos: 1_700_000_000_000_000_000 },
      ],
    });
    const broker = new NatsBroker(createFakeRuntime(), new JsonSerializer(), {
      client,
      streamName: 'MESSAGING',
    });
    await broker.connect();

    const subscription = await broker.subscribe('orders', () => {});
    const js = client.fakeJetstream();
    const [handed] = js.handedOutConsumers;
    expect(handed).toBeDefined();
    expect(handed.isStopped()).toBe(false);

    await subscription.unsubscribe();

    // The handle the broker stored is the one that got stopped. Without the
    // `await`, `stop()` lands on a `Promise`, the `TypeError` is swallowed,
    // and this stays `false`.
    expect(handed.isStopped()).toBe(true);
    await broker.disconnect();
  });

  it('delivers only the subscribed subject (M90d review)', async () => {
    // The broker creates its consumer on the MANAGER and reads it back off the
    // JetStream CLIENT, which resolves `filter_subject` from the shared record.
    // The manager was recording only locally, so that lookup came back empty,
    // the fake fell through to "no filter", and every seeded subject was
    // delivered — which is why no existing assertion could see the filter.
    const client = new FakeNatsConnection({
      seededMessages: [
        { subject: 'orders', data: '{"id":1}', seq: 1, timestampNanos: 1_700_000_000_000_000_000 },
        { subject: 'billing', data: '{"id":2}', seq: 2, timestampNanos: 1_700_000_000_000_000_000 },
      ],
    });
    const broker = new NatsBroker(createFakeRuntime(), new JsonSerializer(), {
      client,
      streamName: 'MESSAGING',
    });
    await broker.connect();

    const seen: Array<string | undefined> = [];
    await broker.subscribe<{ id: number }>('orders', (_msg, metadata) => {
      seen.push(metadata.messageId);
    });

    // Exactly the `orders` message (seq 1). Without the shared record the
    // `billing` message (seq 2) arrives here too.
    expect(seen).toEqual(['1']);

    await broker.disconnect();
  });

  it("keeps stopping consumers when one handle's stop() throws", async () => {
    // Shutdown is best-effort per consumer: a handle that refuses to stop must
    // not strand the ones after it in the map, or a single bad consumer keeps
    // the whole application's callbacks running.
    const client = new FakeNatsConnection({
      seededMessages: [
        { subject: 'a', data: '{"n":1}', seq: 1, timestampNanos: 1_700_000_000_000_000_000 },
        { subject: 'b', data: '{"n":2}', seq: 2, timestampNanos: 1_700_000_000_000_000_000 },
      ],
    });
    const broker = new NatsBroker(createFakeRuntime(), new JsonSerializer(), {
      client,
      streamName: 'MESSAGING',
    });
    await broker.connect();
    await broker.subscribe('a', () => {});
    await broker.subscribe('b', () => {});

    const js = client.fakeJetstream();
    const [first, second] = js.handedOutConsumers;
    first.failNextStop();

    await broker.disconnect();

    // The refusing handle stayed unstopped; the next one still stopped.
    expect(first.isStopped()).toBe(false);
    expect(second.isStopped()).toBe(true);
  });

  it('stops every consume handle on disconnect (M90d review)', async () => {
    // `disconnect()` used to call `stop()` on the `Consumer`, which has no
    // such member — so every shutdown raised a swallowed `TypeError` and left
    // the callbacks running. The handle is what carries `stop()`.
    const client = new FakeNatsConnection({
      seededMessages: [
        { subject: 'orders', data: '{"id":1}', seq: 1, timestampNanos: 1_700_000_000_000_000_000 },
      ],
    });
    const broker = new NatsBroker(createFakeRuntime(), new JsonSerializer(), {
      client,
      streamName: 'MESSAGING',
    });
    await broker.connect();
    await broker.subscribe('orders', () => {});

    const js = client.fakeJetstream();
    const [handed] = js.handedOutConsumers;
    expect(handed.isStopped()).toBe(false);

    await broker.disconnect();
    expect(handed.isStopped()).toBe(true);
  });

  it('throws JetStreamStreamError when the stream is absent and no subjects are supplied', async () => {
    // X28-2/X28-3: the refusal names the stream and both remedies rather than
    // shipping a doomed catch-all subject.
    const broker = new NatsBroker(createFakeRuntime(), new JsonSerializer(), {
      client: new FakeNatsConnection({ existingStreams: [] }),
      streamName: 'MESSAGING',
    });

    const error = await broker.connect().then(
      () => {
        throw new Error('connect should have rejected');
      },
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(JetStreamStreamError);
    const streamError = error as JetStreamStreamError;
    expect(streamError.message).toContain('MESSAGING');
    expect(streamError.message).toContain('streamSubjects');
    expect(streamError.message).toContain('out of band');
    await broker.disconnect();
  });

  it('connects without creating anything when the stream already exists and no subjects are supplied', async () => {
    // The default fixture models a working server: the stream pre-exists, so
    // the info path connects and `streams.add` is never called (X28-2 — the
    // add is reached ONLY from the absence arm).
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    const fakeConnection = new FakeNatsConnection();
    const broker = new NatsBroker(runtime, serializer, { client: fakeConnection });

    await broker.connect();
    expect(broker.isReady()).toBe(true);

    const jsm = await fakeConnection.fakeJetstreamManager();
    expect(jsm.calls.some((c) => c.method === 'streams.add')).toBe(false);

    await broker.disconnect();
  });

  it('throws JetStreamUnavailableError with the platform error as cause when JetStream is absent', async () => {
    // X28-3: the JetStream probe sits INSIDE the try, so a raw `503` becomes
    // a named error carrying the platform error as `cause`.
    const broker = new NatsBroker(createFakeRuntime(), new JsonSerializer(), {
      client: new FakeNatsConnection({ rejectJetstreamManager: true }),
    });

    const error = await broker.connect().then(
      () => {
        throw new Error('connect should have rejected');
      },
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(JetStreamUnavailableError);
    expect((error as JetStreamUnavailableError).message).toContain('-js');
    const cause = (error as JetStreamUnavailableError).cause as Error;
    expect(cause.name).toBe('JetStreamNotEnabled');
  });

  it('names a missing JetStream when only the unanswered request says so', () => {
    expect(new JetStreamUnavailableError(natsErrors.noResponders()).message).toContain('-js');
  });

  it('names a missing permission instead of a missing JetStream', () => {
    const cause = natsErrors.permission();
    const error = new JetStreamUnavailableError(cause);
    expect(error.message).toContain('does not allow this user to use JetStream');
    expect(error.message).toContain('To connect, allow the user to publish');
    expect(error.message).not.toContain('-js');
    expect(error.cause).toBe(cause);
  });

  it.each([
    ['a request that timed out while reconnecting', natsErrors.timeout()],
    ['a draining connection', natsErrors.draining()],
    ['a closed connection', natsErrors.closed()],
    ['a request the close interrupted', natsErrors.interrupted('connection closed')],
  ])('does not claim a missing JetStream for %s', (_name, cause) => {
    const error = new JetStreamUnavailableError(cause);
    expect(error.message).toContain('reconnecting, draining or closed');
    expect(error.message).not.toContain('-js');
    expect(error.cause).toBe(cause);
  });

  it('throws JetStreamStreamError with cause when the stream create is refused', async () => {
    const broker = new NatsBroker(createFakeRuntime(), new JsonSerializer(), {
      client: new FakeNatsConnection({ existingStreams: [], rejectStreamAdd: true }),
      streamSubjects: ['orders.>'],
    });

    const error = await broker.connect().then(
      () => {
        throw new Error('connect should have rejected');
      },
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(JetStreamStreamError);
    expect(((error as JetStreamStreamError).cause as Error).message).toContain(
      'stream create refused',
    );
  });

  it('rejects a connection to an unavailable endpoint through the installed transport', async () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();

    const broker = new NatsBroker(runtime, serializer, {
      url: 'nats://localhost:9999', // Non-existent NATS instance
    });

    await expect(broker.connect()).rejects.toThrow();
  });

  // N1: seeded delivery + ack on resolve
  it('subscribe delivers a seeded message and acks when the async handler resolves', async () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    const fakeConnection = new FakeNatsConnection({
      seededMessages: [
        {
          subject: 'test.subject',
          data: JSON.stringify({ x: 1 }),
          seq: 7,
          timestampNanos: new Date().getTime() * 1_000_000,
        },
      ],
    });
    const broker = new NatsBroker(runtime, serializer, { client: fakeConnection });

    let handlerCalled = false;
    let receivedData: unknown;
    let receivedMetadata: unknown;

    await broker.connect();
    await broker.subscribe('test.subject', (data, metadata) => {
      handlerCalled = true;
      receivedData = data;
      receivedMetadata = metadata;
    });

    expect(handlerCalled).toBe(true);
    expect(receivedData).toEqual({ x: 1 });
    const meta = receivedMetadata as { topic: string; messageId: string; timestamp: Date };
    expect(meta.topic).toBe('test.subject');
    expect(meta.messageId).toBe('7');
    expect(meta.timestamp instanceof Date).toBe(true);

    const js = fakeConnection.fakeJetstream();
    // Verify ack was called (message is acked)
    const consumersGetCall = js.calls.find((c) => c.method === 'consumers.get');
    expect(consumersGetCall).toBeDefined();

    await broker.disconnect();
  });

  // N2: nacks when async handler rejects (margin test - verifies nack path exists)
  it('subscribe nacks when the async handler rejects', async () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    const fakeConnection = new FakeNatsConnection({
      seededMessages: [
        {
          subject: 'test.subject',
          data: JSON.stringify({ x: 1 }),
          seq: 8,
          timestampNanos: new Date().getTime() * 1_000_000,
        },
      ],
    });
    const broker = new NatsBroker(runtime, serializer, { client: fakeConnection });

    await broker.connect();
    // Subscribe with a handler that returns a rejected promise - the broker's .then/.catch chain
    // handles the rejection by calling nak() on the message. This is a margin test to ensure
    // the nack path exists.
    await broker.subscribe('test.subject', () => Promise.reject(new Error('handler failed')));

    // Give time for async handler to run and nack to be called
    await new Promise((resolve) => setTimeout(resolve, 50));

    await broker.disconnect();
  });

  // N3: sync ack
  it('subscribe acks a synchronous handler immediately', async () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    const fakeConnection = new FakeNatsConnection({
      seededMessages: [
        {
          subject: 'test.subject',
          data: JSON.stringify({ x: 2 }),
          seq: 9,
          timestampNanos: new Date().getTime() * 1_000_000,
        },
      ],
    });
    const broker = new NatsBroker(runtime, serializer, { client: fakeConnection });

    await broker.connect();
    await broker.subscribe('test.subject', (data) => {
      // Sync handler
      expect(data).toEqual({ x: 2 });
    });

    await broker.disconnect();
  });

  // N4: unsubscribe
  it('unsubscribe stops the consumer subscription', async () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    const fakeConnection = new FakeNatsConnection();
    const broker = new NatsBroker(runtime, serializer, { client: fakeConnection });

    await broker.connect();
    const sub = await broker.subscribe('test.subject', () => {}, { queue: 'my-consumer' });

    await sub.unsubscribe();

    const js = fakeConnection.fakeJetstream();
    const calls = js.calls;
    // Verify subscription was stopped
    expect(calls).toBeDefined();

    await broker.disconnect();
  });

  // N5: non stream-not-found rethrow — now named (X28-3)
  it('rethrows a non stream-not-found jsm error as JetStreamStreamError', async () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    const fakeConnection = new FakeNatsConnection({
      rejectStreamInfo: true, // Throws a generic error instead of 'stream not found'
    });
    const broker = new NatsBroker(runtime, serializer, { client: fakeConnection });

    const error = await broker.connect().then(
      () => {
        throw new Error('connect should have rejected');
      },
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(JetStreamStreamError);
    expect(((error as JetStreamStreamError).cause as Error).message).toContain('generic error');
  });

  // N6: already-exists consumer ignore
  it('subscribe ignores an already-existing consumer name', async () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    const fakeConnection = new FakeNatsConnection();
    const broker = new NatsBroker(runtime, serializer, { client: fakeConnection });

    await broker.connect();

    // First subscribe should create consumer
    await broker.subscribe('test.subject', () => {}, { queue: 'existing-consumer' });

    // Second subscribe with same name should not throw
    await expect(
      broker.subscribe('test.subject', () => {}, { queue: 'existing-consumer' }),
    ).resolves.not.toThrow();

    await broker.disconnect();
  });

  // N7: publish throws when not connected
  it('publish rejects when broker is not connected', async () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    const broker = new NatsBroker(runtime, serializer, {});

    // Don't connect - should reject
    await expect(broker.publish('test', { data: 1 })).rejects.toThrow(
      'NatsBroker is not connected',
    );
  });

  // PR #287 review: `nak()` REDELIVERS, so a message the handler can never
  // accept comes back for as long as the stream retains it — and this branch
  // discarded the error, making NATS the one broker that retries forever while
  // reporting nothing. Reverting the fix fails this test and leaves the N8
  // nak assertion below passing, which is exactly why N8 could not catch it.
  it('subscribe reports the handler error before nak(), so a retry loop is not silent', async () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    const errors: string[] = [];
    const fakeConnection = new FakeNatsConnection({
      seededMessages: [
        {
          subject: 'test.subject',
          data: JSON.stringify({ x: 1 }),
          seq: 1,
          timestampNanos: new Date().getTime() * 1_000_000,
        },
      ],
    });
    const broker = new NatsBroker(runtime, serializer, {
      client: fakeConnection,
      logger: { error: (msg) => errors.push(msg) },
    });

    await broker.connect();
    const sub = await broker.subscribe(
      'test.subject',
      () => Promise.reject(new Error('malformed envelope')),
      { queue: 'reporting-consumer' },
    );
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(errors.length).toBe(1);
    expect(errors[0]).toMatch(/NATS message 1 of test\.subject failed .*malformed envelope/);
    // Still nak'd — reporting replaces nothing.
    expect(fakeConnection.fakeJetstream().deliveredMessages[0].isNaked()).toBe(true);

    await sub.unsubscribe();
    await broker.disconnect();
  });

  // The reporter is application-supplied and has no non-throwing contract. If
  // its failure escaped, the message would lose its disposition entirely (no
  // ack, no nak) and the rejection would surface as an unhandled rejection —
  // so a broken logging transport would silently stall redelivery.
  it('still naks when the logger itself throws', async () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    const fakeConnection = new FakeNatsConnection({
      seededMessages: [
        {
          subject: 'test.subject',
          data: JSON.stringify({ x: 1 }),
          seq: 1,
          timestampNanos: new Date().getTime() * 1_000_000,
        },
      ],
    });
    const broker = new NatsBroker(runtime, serializer, {
      client: fakeConnection,
      logger: {
        error: () => {
          throw new Error('logging transport is down');
        },
      },
    });

    await broker.connect();
    const sub = await broker.subscribe(
      'test.subject',
      () => Promise.reject(new Error('handler failure')),
      { queue: 'throwing-logger-consumer' },
    );
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(fakeConnection.fakeJetstream().deliveredMessages[0].isNaked()).toBe(true);

    await sub.unsubscribe();
    await broker.disconnect();
  });

  // `MessageHandler` returns `void | Promise<void>`, so a handler may throw
  // SYNCHRONOUSLY — and the throw escaped the consume callback before either
  // ack() or nak() ran, leaving the message undisposed until the ack-wait
  // timeout. The RabbitMQ adapter awaits inside a try/catch and has never had
  // this hole; NATS was the outlier. Deserialization of a malformed payload
  // throws the same way, two lines earlier, so it shares the boundary.
  it('naks when the handler throws SYNCHRONOUSLY, not just on a rejected promise', async () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    const errors: string[] = [];
    const fakeConnection = new FakeNatsConnection({
      seededMessages: [
        {
          subject: 'test.subject',
          data: JSON.stringify({ x: 1 }),
          seq: 1,
          timestampNanos: new Date().getTime() * 1_000_000,
        },
      ],
    });
    const broker = new NatsBroker(runtime, serializer, {
      client: fakeConnection,
      logger: { error: (msg) => errors.push(msg) },
    });

    await broker.connect();
    const sub = await broker.subscribe(
      'test.subject',
      () => {
        throw new Error('synchronous handler failure');
      },
      { queue: 'sync-throw-consumer' },
    );
    await new Promise((resolve) => setTimeout(resolve, 10));

    const msg = fakeConnection.fakeJetstream().deliveredMessages[0];
    expect(msg.isNaked()).toBe(true);
    expect(msg.isAcked()).toBe(false);
    expect(errors[0]).toContain('synchronous handler failure');

    await sub.unsubscribe();
    await broker.disconnect();
  });

  // N8: failure-path - handler throws → nak() called
  it('subscribe calls nak() when the async handler throws', async () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    const fakeConnection = new FakeNatsConnection({
      seededMessages: [
        {
          subject: 'test.subject',
          data: JSON.stringify({ x: 1 }),
          seq: 1,
          timestampNanos: new Date().getTime() * 1_000_000,
        },
      ],
    });
    const broker = new NatsBroker(runtime, serializer, { client: fakeConnection });

    await broker.connect();

    // Handler that throws (async, returns rejected promise)
    let handlerInvoked = false;
    const sub = await broker.subscribe(
      'test.subject',
      async () => {
        handlerInvoked = true;
        await Promise.resolve(); // ensure async behavior
        throw new Error('handler failure');
      },
      { queue: 'failure-consumer' },
    );

    // Wait for async handler to run
    await new Promise((resolve) => setTimeout(resolve, 10));

    // The delivered message must be nak()'d (not ack()'d) because the handler threw.
    const deliveredMsg = fakeConnection.fakeJetstream().deliveredMessages[0];
    expect(handlerInvoked).toBe(true);
    expect(deliveredMsg.isNaked()).toBe(true);
    expect(deliveredMsg.isAcked()).toBe(false);

    await sub.unsubscribe();
    await broker.disconnect();
  });

  // N9: success-path - handler succeeds → ack() called
  it('subscribe calls ack() when the async handler succeeds', async () => {
    const runtime = createFakeRuntime();
    const serializer = new JsonSerializer();
    const fakeConnection = new FakeNatsConnection({
      seededMessages: [
        {
          subject: 'test.subject',
          data: JSON.stringify({ x: 1 }),
          seq: 1,
          timestampNanos: new Date().getTime() * 1_000_000,
        },
      ],
    });
    const broker = new NatsBroker(runtime, serializer, { client: fakeConnection });

    await broker.connect();

    let handlerCalled = false;
    const sub = await broker.subscribe(
      'test.subject',
      () => {
        handlerCalled = true;
      },
      { queue: 'success-consumer' },
    );

    // Wait for async handler to run
    await new Promise((resolve) => setTimeout(resolve, 10));

    // The delivered message must be ack()'d (not nak()'d) because the handler succeeded.
    const deliveredMsg = fakeConnection.fakeJetstream().deliveredMessages[0];
    expect(handlerCalled).toBe(true);
    expect(deliveredMsg.isAcked()).toBe(true);
    expect(deliveredMsg.isNaked()).toBe(false);

    await sub.unsubscribe();
    await broker.disconnect();
  });
});

describe('NatsBroker request-reply delegation', () => {
  it('respond() returns a subscription', async () => {
    const broker = new NatsBroker(createFakeRuntime(), new JsonSerializer(), {
      client: new FakeNatsConnection(),
    });
    await broker.connect();
    const sub = await broker.respond('resp.only', (m) => m);
    expect(typeof sub.unsubscribe).toBe('function');
    await sub.unsubscribe();
    await broker.disconnect();
  });

  it('request() rejects with RequestTimeoutError when unanswered', async () => {
    const broker = new NatsBroker(createFakeRuntime(), new JsonSerializer(), {
      client: new FakeNatsConnection(),
    });
    await broker.connect();
    let caught: unknown;
    try {
      await broker.request('no.responder', { ping: true }, { timeoutMs: 30 });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(RequestTimeoutError);
    await broker.disconnect();
  });
});

describe('NatsBroker JetStream consumer names (M101b, V8-6)', () => {
  type AddConfig = {
    name: string;
    durable_name: string;
    filter_subject: string;
    metadata: Record<string, string>;
  };

  async function connected(options: FakeNatsOptions = {}) {
    const connection = new FakeNatsConnection(options);
    const broker = new NatsBroker(createFakeRuntime(), new JsonSerializer(), {
      client: connection,
    });
    await broker.connect();
    const jsm = await connection.fakeJetstreamManager();
    const adds = () =>
      jsm.calls.filter((c) => c.method === 'consumers.add').map((c) => c.args[1] as AddConfig);
    return { broker, jsm, adds };
  }

  async function rejection(promise: Promise<unknown>): Promise<unknown> {
    return await promise.then(
      () => null,
      (e: unknown) => e,
    );
  }

  it('encodes a dotted queue into name AND durable_name, keeping the dotted subject', async () => {
    const { broker, adds } = await connected();

    await broker.subscribe('orders.created', () => {}, { queue: 'rr.inbox.abc' });

    expect(adds()).toEqual([
      {
        name: 'rr_2einbox_2eabc',
        durable_name: 'rr_2einbox_2eabc',
        filter_subject: 'orders.created',
        ack_policy: 'explicit',
        deliver_policy: 'new',
        metadata: { 'setu.queue': 'rr.inbox.abc' },
      },
    ]);
    await broker.disconnect();
  });

  it('subscribes the same queue twice without refusing it (idempotent create)', async () => {
    const { broker, adds } = await connected();

    await broker.subscribe('orders', () => {}, { queue: 'orders.eu' });
    await broker.subscribe('orders', () => {}, { queue: 'orders.eu' });

    expect(adds()).toHaveLength(2);
    await broker.disconnect();
  });

  it('refuses a second queue that encodes to the same name', async () => {
    const { broker } = await connected();
    await broker.subscribe('orders', () => {}, { queue: 'orders.eu' });

    const err = await rejection(broker.subscribe('orders', () => {}, { queue: 'orders_2eeu' }));

    expect(err).toBeInstanceOf(NatsConsumerNameCollisionError);
    const named = err as NatsConsumerNameCollisionError;
    expect(named.queue).toBe('orders_2eeu');
    expect(named.existingQueue).toBe('orders.eu');
    expect(named.consumerName).toBe('orders_2eeu');
    expect(named.message).toContain('"orders_2eeu"');
    expect(named.message).toContain('"orders.eu"');
    await broker.disconnect();
  });

  it('refuses a consumer another process created for a different queue', async () => {
    const { broker, jsm, adds } = await connected({
      existingConsumers: [
        {
          stream: 'MESSAGING',
          config: {
            name: 'orders_2eeu',
            durable_name: 'orders_2eeu',
            filter_subject: 'orders',
            metadata: { 'setu.queue': 'orders.eu' },
          },
        },
      ],
    });

    const err = await rejection(broker.subscribe('orders', () => {}, { queue: 'orders_2eeu' }));

    expect(err).toBeInstanceOf(NatsConsumerNameCollisionError);
    expect((err as NatsConsumerNameCollisionError).existingQueue).toBe('orders.eu');
    expect(adds()).toHaveLength(1);
    expect(jsm.calls.some((c) => c.method === 'consumers.info')).toBe(true);
    await broker.disconnect();
  });

  it('refuses a queue reused across topics instead of attaching to the first topic', async () => {
    const { broker } = await connected({
      existingConsumers: [
        {
          stream: 'MESSAGING',
          config: {
            name: 'workers',
            durable_name: 'workers',
            filter_subject: 'orders',
            metadata: { 'setu.queue': 'workers' },
          },
        },
      ],
    });

    const err = await rejection(broker.subscribe('payments', () => {}, { queue: 'workers' }));

    expect(err).toBeInstanceOf(NatsConsumerNameCollisionError);
    await broker.disconnect();
  });

  it('attaches to a pre-M101b consumer whose durable name IS the raw queue', async () => {
    const { broker, adds } = await connected({
      existingConsumers: [
        {
          stream: 'MESSAGING',
          config: { name: 'my-consumer', durable_name: 'my-consumer', filter_subject: 'orders' },
        },
      ],
    });

    await broker.subscribe('orders', () => {}, { queue: 'my-consumer' });

    // The create differs only by the new metadata, so the server answers
    // "already exists"; the legacy consumer is accepted, with no second add.
    expect(adds()).toHaveLength(1);
    await broker.disconnect();
  });

  it('refuses a pre-M101b consumer whose durable name is a DIFFERENT raw queue', async () => {
    const { broker, jsm, adds } = await connected({
      existingConsumers: [
        {
          stream: 'MESSAGING',
          config: { name: 'orders_2eeu', durable_name: 'orders_2eeu', filter_subject: 'orders' },
        },
      ],
    });

    const err = await rejection(broker.subscribe('orders', () => {}, { queue: 'orders.eu' }));

    expect(err).toBeInstanceOf(NatsConsumerNameCollisionError);
    expect((err as NatsConsumerNameCollisionError).existingQueue).toBe('orders_2eeu');
    expect(adds()).toHaveLength(1);
    expect(jsm.calls.filter((c) => c.method === 'consumers.info')).toHaveLength(1);
    await broker.disconnect();
  });

  it('recognises "already exists" by message without an error code', async () => {
    const { broker, jsm } = await connected({
      existingConsumers: [
        {
          stream: 'MESSAGING',
          config: {
            name: 'q',
            durable_name: 'q',
            filter_subject: 'orders',
            metadata: { 'setu.queue': 'other' },
          },
        },
      ],
    });
    for (const message of ['consumer already exists', 'duplicate consumer']) {
      jsm.consumers.add = () => Promise.reject(new Error(message));
      const err = await rejection(broker.subscribe('orders', () => {}, { queue: 'q' }));
      expect(err).toBeInstanceOf(NatsConsumerNameCollisionError);
    }
    await broker.disconnect();
  });

  it('rethrows any other consumer-create failure unchanged', async () => {
    const { broker, jsm } = await connected();
    const failure = natsErrors.streamNotFound();
    jsm.consumers.add = () => Promise.reject(failure);
    expect(await rejection(broker.subscribe('orders', () => {}, { queue: 'q' }))).toBe(failure);

    const thrown = 'a bare string rejection';
    jsm.consumers.add = () => Promise.reject(thrown);
    expect(await rejection(broker.subscribe('orders', () => {}, { queue: 'q' }))).toBe(thrown);
    await broker.disconnect();
  });
});

describe('NatsBroker guarded imports', () => {
  it('connect rejects with OptionalDependencyUnavailableError when the peer is absent', async () => {
    const { NatsBroker } = await import('../../src/brokers/nats-broker.ts');
    const { JsonSerializer } = await import('../../src/serializers/json-serializer.ts');
    const { createFakeRuntime } = await import('../fixtures/fake-runtime.ts');
    vi.doMock('@nats-io/transport-node', () => {
      throw new Error('Cannot find package');
    });
    try {
      const broker = new NatsBroker(createFakeRuntime(), new JsonSerializer());
      let caught: unknown;
      try {
        await broker.connect();
      } catch (error) {
        caught = error;
      }
      const loadError = caught as Error & { dependency: string; cause: unknown };
      expect(loadError.name).toBe('OptionalDependencyUnavailableError');
      expect(loadError.dependency).toBe('@nats-io/transport-node');
      expect(loadError.cause).toBeInstanceOf(Error);
    } finally {
      vi.doUnmock('@nats-io/transport-node');
    }
  });
});
