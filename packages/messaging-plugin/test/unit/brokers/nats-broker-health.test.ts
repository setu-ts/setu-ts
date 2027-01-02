import { fakeNatsCore } from '../../fixtures/mock-nats-jetstream.ts';
import { natsErrors } from '../../fixtures/nats-errors.ts';
import { describe, expect, it } from 'vitest';
import type { INatsConnection } from '../../../src/interfaces/index.ts';
import { NatsBroker } from '../../../src/brokers/nats-broker.ts';
import { JsonSerializer } from '../../../src/serializers/json-serializer.ts';
import { createFakeRuntime } from '../../fixtures/fake-runtime.ts';

interface FakeNats {
  client: INatsConnection;
  /** Reports a status event, and waits until the broker has read it. */
  fire: (event: string) => Promise<void>;
  /** Whether the broker stopped reading `status()`. */
  stopped: () => boolean;
}

/**
 * Minimal NATS facade with configurable liveness and the client's `status()`, its
 * only report of connection changes.
 */
function makeNats(
  opts: {
    isClosed?: () => boolean;
    rtt?: () => Promise<number>;
    events?: boolean;
    streamInfo?: () => Promise<unknown>;
  } = {},
): FakeNats {
  const events: string[] = [];
  let wake: (() => void) | undefined;
  let stopped = false;
  const client: Record<string, unknown> = {
    ...fakeNatsCore,
    fakeJetstream: () => ({}),
    fakeJetstreamManager: () =>
      Promise.resolve({
        streams: {
          info: opts.streamInfo ?? (() => Promise.resolve({})),
          add: () => Promise.resolve({}),
        },
      }),
    close: () => {},
  };
  if (opts.isClosed !== undefined) {
    client.isClosed = opts.isClosed;
  }
  if (opts.rtt !== undefined) {
    client.rtt = opts.rtt;
  }
  if (opts.events !== false) {
    client.status = () => ({
      stop: () => {
        stopped = true;
        wake?.();
      },
      async *[Symbol.asyncIterator]() {
        while (!stopped) {
          if (events.length === 0) await new Promise<void>((resolve) => (wake = resolve));
          while (events.length > 0) yield { type: events.shift()! };
        }
      },
    });
  }
  return {
    client: client as unknown as INatsConnection,
    stopped: () => stopped,
    fire: async (event: string) => {
      events.push(event);
      wake?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
  };
}

function makeBroker(client: INatsConnection) {
  const runtime = createFakeRuntime();
  return new NatsBroker(runtime, new JsonSerializer(), {
    client,
    url: 'nats://localhost:4222',
  });
}

describe('NatsBroker health (M70c)', () => {
  it('reports down when the configured stream disappears despite a working connection', async () => {
    let streamPresent = true;
    let monotonicTime = 0;
    const { client } = makeNats({
      isClosed: () => false,
      rtt: () => Promise.resolve(5),
      streamInfo: () =>
        streamPresent ? Promise.resolve({}) : Promise.reject(natsErrors.streamNotFound()),
    });
    const broker = new NatsBroker(
      { ...createFakeRuntime(), hrtime: () => monotonicTime },
      new JsonSerializer(),
      { client, streamSubjects: ['apps.>'] },
    );
    await broker.connect();
    try {
      expect(await broker.reachability()).toBe(true);
      streamPresent = false;
      monotonicTime += 5000;
      expect(await broker.reachability()).toBe(false);
      streamPresent = true;
      monotonicTime += 5000;
      expect(await broker.reachability()).toBe(true);
    } finally {
      await broker.disconnect();
    }
  });

  it('reports down before connect', async () => {
    const { client } = makeNats();
    const broker = makeBroker(client);
    expect(broker.isReady()).toBe(false);
    expect(await broker.reachability()).toBeUndefined();
    expect(await broker.isHealthy()).toBe(true); // not known down
  });

  it('reports up when not closed and rtt resolves', async () => {
    const { client } = makeNats({
      isClosed: () => false,
      rtt: () => Promise.resolve(5),
    });
    const broker = makeBroker(client);
    await broker.connect();
    expect(broker.isReady()).toBe(true);
    expect(await broker.reachability()).toBe(true);
    expect(await broker.isHealthy()).toBe(true);
  });

  it('reports down when the connection reports closed', async () => {
    let closed = false;
    const { client } = makeNats({
      isClosed: () => closed,
      rtt: () => Promise.resolve(5),
    });
    const broker = makeBroker(client);
    await broker.connect();
    closed = true;
    expect(broker.isReady()).toBe(true);
    expect(await broker.reachability()).toBe(false);
    expect(await broker.isHealthy()).toBe(false);
  });

  it('reports down between a disconnect and a reconnect status', async () => {
    const { client, fire } = makeNats({
      isClosed: () => false,
      rtt: () => Promise.resolve(5),
    });
    const broker = makeBroker(client);
    await broker.connect();
    // Baseline: healthy.
    expect(await broker.reachability()).toBe(true);
    // A Disconnect event opens the fault window: isHealthy false, isReady true.
    await fire('disconnect');
    expect(broker.isReady()).toBe(true);
    expect(await broker.reachability()).toBe(false);
    expect(await broker.isHealthy()).toBe(false);
    // Reconnect closes the window.
    await fire('reconnect');
    expect(await broker.reachability()).toBe(true);
    expect(await broker.isHealthy()).toBe(true);
  });

  it('refuses an injected client that fails the structural shape check', async () => {
    // M70c review: the validation throw was reachable and untested, so a
    // malformed injected client would have surfaced later as a bare TypeError
    // rather than at connect() with a message naming the missing members.
    const broker = makeBroker({ close: () => {} } as unknown as INatsConnection);
    await expect(broker.connect()).rejects.toThrow(
      'Injected NATS client does not match the required structural shape',
    );
  });

  it('stops reading the status on disconnect', async () => {
    const { client, stopped } = makeNats({ isClosed: () => false, rtt: () => Promise.resolve(1) });
    const broker = makeBroker(client);
    await broker.connect();
    expect(stopped()).toBe(false);
    await broker.disconnect();
    expect(stopped()).toBe(true);
  });

  it('works with a client that reports no status', async () => {
    const { client } = makeNats({ events: false, rtt: () => Promise.resolve(1) });
    const broker = makeBroker(client);
    await broker.connect();
    await broker.disconnect();
    expect(broker.isReady()).toBe(false);
  });

  it('reports unknown when the client lacks liveness members', async () => {
    const { client } = makeNats();
    const broker = makeBroker(client);
    await broker.connect();
    expect(broker.isReady()).toBe(true);
    expect(await broker.reachability()).toBeUndefined();
    expect(await broker.isHealthy()).toBe(true); // not known down
  });
});
