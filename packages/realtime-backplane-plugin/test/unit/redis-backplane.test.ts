import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
/**
 * Tests for the Redis pub/sub backplane transport.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest';
import { setImmediate } from 'node:timers/promises';
import type { ConnectionErrorReporter, RealtimeFrame } from '@setu-ts/common';
import { BackendOutcomeUnknownError, BackendUnavailableError } from '@setu-ts/common';
import { RedisBackplane } from '../../src/transports/redis-backplane.ts';
import type { IRedisBackplaneClient, IRedisModule } from '../../src/interfaces/index.ts';
import { DEFAULT_REDIS_COMMAND_TIMEOUT_MS } from '../../src/interfaces/index.ts';

/**
 * A client fake honoring the real Redis behavior that matters here: a
 * connection is either a publisher or a subscriber, never both. `publish` on a
 * client that has subscribed throws, exactly as a real Redis connection in
 * subscriber mode rejects the command — a fake without this would let the
 * two-connection bug pass.
 */
class FakeRedisClient implements IRedisBackplaneClient {
  readonly published: Array<{ channel: string; message: string }> = [];
  readonly subscribed: string[] = [];
  quitCount = 0;
  /** When set, `subscribe` rejects with this and does not enter subscriber mode. */
  failSubscribe: Error | undefined;
  /** When set, `quit` rejects with this — a connection that will not close cleanly. */
  failQuit: Error | undefined;
  /** When set, `unsubscribe` rejects with this. */
  failUnsubscribe: Error | undefined;
  #listeners: Array<(channel: string, message: string) => void> = [];
  #inSubscriberMode = false;
  #gate: Promise<void> | undefined;
  #release: (() => void) | undefined;

  /**
   * Holds every subsequent `subscribe` until the returned function runs, so a
   * test can observe an open that is genuinely still in flight.
   *
   * @returns Releases the held subscribe
   */
  holdSubscribe(): () => void {
    this.#gate = new Promise<void>((resolve) => {
      this.#release = resolve;
    });
    return () => this.#release?.();
  }

  /** Whether SUBSCRIBE has succeeded on this connection. */
  get inSubscriberMode(): boolean {
    return this.#inSubscriberMode;
  }

  /** How many listeners are currently attached to `message`. */
  get listenerCount(): number {
    return this.#listeners.length;
  }

  publish(channel: string, message: string): Promise<number> {
    if (this.#inSubscriberMode) {
      return Promise.reject(
        new Error("ERR Can't execute 'publish': only (P|S)SUBSCRIBE / ... are allowed"),
      );
    }
    this.published.push({ channel, message });
    return Promise.resolve(1);
  }

  /** How many times SUBSCRIBE was sent. */
  subscribeCalls = 0;

  async subscribe(channel: string): Promise<unknown> {
    this.subscribeCalls++;
    if (this.#gate !== undefined) {
      await this.#gate;
    }
    if (this.failSubscribe !== undefined) {
      // A rejected SUBSCRIBE leaves the connection in normal mode, as on a real
      // server: nothing was subscribed.
      throw this.failSubscribe;
    }
    this.#inSubscriberMode = true;
    this.subscribed.push(channel);
    return 1;
  }

  unsubscribe(channel: string): Promise<unknown> {
    if (this.failUnsubscribe !== undefined) {
      return Promise.reject(this.failUnsubscribe);
    }
    this.subscribed.splice(this.subscribed.indexOf(channel), 1);
    return Promise.resolve(0);
  }

  /** Listeners for every event other than `message`, by event name. */
  readonly eventListeners = new Map<string, Array<(value: unknown) => void>>();

  on(event: string, listener: (channel: string, message: string) => void): void {
    if (event === 'message') {
      this.#listeners.push(listener);
      return;
    }
    const list = this.eventListeners.get(event) ?? [];
    list.push(listener as unknown as (value: unknown) => void);
    this.eventListeners.set(event, list);
  }

  /** Simulates the client emitting a lifecycle event (`'error'`, `'ready'`). */
  emitEvent(event: string, value?: unknown): void {
    for (const listener of this.eventListeners.get(event) ?? []) {
      listener(value);
    }
  }

  off(event: string, listener: (channel: string, message: string) => void): void {
    if (event === 'message') {
      this.#listeners = this.#listeners.filter((l) => l !== listener);
      return;
    }
    const list = this.eventListeners.get(event);
    if (list !== undefined) {
      this.eventListeners.set(
        event,
        list.filter((l) => l !== (listener as unknown as (value: unknown) => void)),
      );
    }
  }

  quit(): Promise<unknown> {
    this.quitCount++;
    if (this.failQuit !== undefined) {
      return Promise.reject(this.failQuit);
    }
    return Promise.resolve('OK');
  }

  disconnectCount = 0;
  /** When set, `disconnect` throws this. */
  failDisconnect: Error | undefined;

  /** ioredis's synchronous forced close: it stops reconnecting. */
  disconnect(): void {
    this.disconnectCount++;
    if (this.failDisconnect !== undefined) {
      throw this.failDisconnect;
    }
  }

  /** Simulates a pub/sub message arriving on this connection. */
  emit(channel: string, message: string): void {
    for (const listener of this.#listeners) {
      listener(channel, message);
    }
  }
}

const FRAME: RealtimeFrame = { kind: 'ws-room', origin: 'node-b', name: 'lobby', data: 'hi' };

describe('V12-54 injected connect cancellation', () => {
  it('keeps a newer attempt in charge of the injected connect wait', async () => {
    const releases: Array<() => void> = [];
    let underlyingFinished = 0;
    const client = Object.assign(new FakeRedisClient(), {
      status: 'wait',
      connect: () =>
        new Promise<void>((resolve) => {
          releases.push(resolve);
        }).then(() => {
          underlyingFinished++;
        }),
    });
    const backplane = new RedisBackplane(
      { transport: 'redis', client, subscriber: new FakeRedisClient() },
      'a',
      'topic',
    );
    let firstDone = false;
    let secondDone = false;
    const first = backplane.connect().then(() => {
      firstDone = true;
    });
    const closing = backplane.close();
    const second = backplane.connect().then(() => {
      secondDone = true;
    });
    await closing;
    await setImmediate();
    expect(firstDone).toBe(true);
    expect(secondDone).toBe(false);
    await backplane.close();
    await setImmediate();
    expect(secondDone).toBe(true);
    await Promise.all([first, second]);
    expect(underlyingFinished).toBe(0);
    expect(releases).toHaveLength(2);
    for (const release of releases) release();
    await setImmediate();
    expect(underlyingFinished).toBe(2);
    expect(client.eventListeners.get('error')).toHaveLength(0);
    expect(client.eventListeners.get('ready')).toHaveLength(0);
  });
  it('V12-55 documents injected reporting watches and both close ownership paths', async () => {
    const readme = (await readFile(new URL('../../README.md', import.meta.url), 'utf8')).replace(
      /\s+/g,
      ' ',
    );
    expect(readme).toContain('Both pairs get reporting watches');
    expect(readme).toContain('QUITs a pair the plugin built');
    expect(readme).toContain('An injected pair stays open for your application on every path');
    expect(readme).toContain('stops waiting, removes its own listeners and watches');
    expect(readme).not.toContain('Ignored for an injected pair');
    expect(readme).not.toContain('gets no listener');
  });
  it('V12-54 close releases a never-settling connect and absorbs a late rejection', async () => {
    let rejectConnect: (error: Error) => void = () => {};
    const client = Object.assign(new FakeRedisClient(), {
      status: 'wait',
      connect: () =>
        new Promise<void>((_resolve, reject) => {
          rejectConnect = reject;
        }),
    });
    const subscriber = Object.assign(new FakeRedisClient(), {
      status: 'wait',
      connect: vi.fn(() => Promise.resolve()),
    });
    const backplane = new RedisBackplane(
      { transport: 'redis', client, subscriber },
      'node-a',
      'realtime',
    );
    let finished = false;
    const connecting = backplane.connect().then(() => {
      finished = true;
    });
    await setImmediate();
    expect(finished).toBe(false);
    await backplane.close();
    await setImmediate();
    expect(finished).toBe(true);
    await connecting;
    rejectConnect(new Error('late connect failure'));
    await setImmediate();
    for (const fake of [client, subscriber]) {
      expect(fake.eventListeners.get('error')).toHaveLength(0);
      expect(fake.eventListeners.get('ready')).toHaveLength(0);
      expect(fake.quitCount).toBe(0);
    }
    expect(subscriber.connect).not.toHaveBeenCalled();
  });
  it('V12-54 close before the connect wait starts leaves no listeners', async () => {
    const client = new FakeRedisClient();
    const subscriber = new FakeRedisClient();
    const connect = vi.fn(() => Promise.resolve());
    Object.assign(client, { status: 'wait', connect });
    const backplane = new RedisBackplane(
      { transport: 'redis', client, subscriber },
      'node-a',
      'realtime',
    );
    const on = client.on.bind(client);
    client.on = (event, listener) => {
      on(event, listener);
      if (event === 'ready') void backplane.close();
    };
    await backplane.connect();
    expect(connect).not.toHaveBeenCalled();
    for (const fake of [client, subscriber]) {
      expect(fake.eventListeners.get('error')).toHaveLength(0);
      expect(fake.eventListeners.get('ready')).toHaveLength(0);
    }
  });
  it('leaves a successfully opened injected pair open on close and reports connection events', async () => {
    const client = new FakeRedisClient();
    const subscriber = new FakeRedisClient();
    const report = vi.fn();
    const backplane = new RedisBackplane(
      {
        transport: 'redis',
        client,
        subscriber,
        connectionErrorReporter: { report, recovered: () => {} },
      },
      'node-a',
      'realtime',
    );
    await backplane.connect();
    const error = new Error('outage');
    client.emitEvent('error', error);
    expect(report).toHaveBeenCalledWith(error);
    await backplane.close();
    // The pair belongs to the application: close leaves it open, unsubscribed,
    // with only this transport's listeners removed.
    expect([client.quitCount, subscriber.quitCount]).toEqual([0, 0]);
    expect([client.disconnectCount, subscriber.disconnectCount]).toEqual([0, 0]);
    expect(subscriber.subscribed).toEqual([]);
    for (const fake of [client, subscriber])
      expect(fake.eventListeners.get('error')).toHaveLength(0);
  });
});

class RetiringClient extends EventEmitter implements IRedisBackplaneClient {
  status = 'ready';
  publish(): Promise<number> {
    return Promise.resolve(0);
  }
  subscribe(): Promise<unknown> {
    return Promise.resolve(1);
  }
  unsubscribe(): Promise<unknown> {
    return Promise.resolve(0);
  }
  quit(): Promise<unknown> {
    return Promise.reject(new Error('QUIT failed'));
  }
  disconnect(): void {}
}

describe('V12-56 owned client retirement', () => {
  it('tolerates a retired client with no listener removal method', async () => {
    const clients: RetiringClient[] = [];
    const module: IRedisModule = {
      create: () => {
        const client = new RetiringClient();
        clients.push(client);
        return client;
      },
    };
    const backplane = new RedisBackplane(
      { transport: 'redis', url: 'redis://localhost', module },
      'a',
      'topic',
    );
    await backplane.connect();
    await expect(backplane.close()).rejects.toThrow('QUIT failed');
    for (const client of clients) {
      const off = client.off;
      const removeListener = client.removeListener;
      Object.defineProperty(client, 'off', { value: undefined, configurable: true });
      Object.defineProperty(client, 'removeListener', { value: undefined, configurable: true });
      expect(() => client.emit('end')).not.toThrow();
      expect(() => client.emit('error', new Error('late'))).not.toThrow();
      Object.defineProperty(client, 'off', { value: off, configurable: true });
      Object.defineProperty(client, 'removeListener', {
        value: removeListener,
        configurable: true,
      });
      client.removeAllListeners();
    }
  });
  it.each(['successful-open', 'rejected-open', 'already-ended', 'removeListener'] as const)(
    'V12-56 retains an error sink until end after %s',
    async (mode) => {
      const clients: RetiringClient[] = [];
      const module: IRedisModule = {
        create: () => {
          const client = new RetiringClient();
          if (mode === 'rejected-open' && clients.length === 1)
            client.subscribe = () => Promise.reject(new Error('subscribe failed'));
          if (mode === 'already-ended')
            client.quit = () => {
              client.status = 'end';
              return Promise.resolve();
            };
          clients.push(client);
          return client;
        },
      };
      const backplane = new RedisBackplane(
        { transport: 'redis', url: 'redis://localhost:6379', module, commandTimeoutMs: 500 },
        'node-a',
        'realtime',
      );
      if (mode === 'rejected-open')
        await expect(backplane.connect()).rejects.toThrow('subscribe failed');
      else await backplane.connect();
      if (mode === 'successful-open' || mode === 'removeListener')
        await expect(backplane.close()).rejects.toThrow('QUIT failed');
      else await backplane.close();
      for (const client of clients) {
        if (mode === 'already-ended') {
          expect(client.listenerCount('error')).toBe(0);
          continue;
        }
        expect(() => client.emit('error', new Error('late EPIPE'))).not.toThrow();
        expect(client.listenerCount('ready')).toBe(0);
        expect(client.listenerCount('error')).toBe(1);
        if (mode === 'removeListener') Object.defineProperty(client, 'off', { value: undefined });
        client.status = 'end';
        client.emit('end');
        expect(client.listenerCount('error')).toBe(0);
        expect(client.listenerCount('end')).toBe(0);
      }
    },
  );
});

/**
 * A publisher whose `publish` rejects with a caller-supplied error, standing in
 * for a transport that loses its backend mid-publish.
 */
function failingPublisher(
  failure: unknown,
  status?: string,
  onWrite?: (client: { status?: string; emit(event: string): boolean }) => void,
): IRedisBackplaneClient & EventEmitter {
  const ok = (): Promise<unknown> => Promise.resolve();
  const client = Object.assign(new EventEmitter(), {
    publish: (): Promise<never> => {
      onWrite?.(client);
      return Promise.reject(failure);
    },
    subscribe: ok,
    unsubscribe: ok,
    quit: ok,
    disconnect: () => {},
    ...(status === undefined ? {} : { status }),
  });
  return client as unknown as IRedisBackplaneClient & EventEmitter;
}
/**
 * A lost connection (ioredis \`MaxRetriesPerRequestError\`) answers 504 in
 * every client state: ioredis rejects commands already sent with the same
 * error, and a driver writes a queued command as soon as a socket opens, so no
 * state the framework can observe proves the command was never written (M131a
 * security audits).
 */
const LOST_CONNECTION_CASES = [
  ['reconnecting', false, 'reconnecting'],
  ['reconnecting', true, 'reconnecting'],
  ['reconnecting', false, 'ready'],
  ['ready', false, 'ready'],
] as const;

/** Between dispatch and failure: an optional reconnect, then the final state. */
function during(reconnect: boolean, after: string) {
  return (client: { status?: string; emit(event: string): boolean }): void => {
    if (reconnect) client.emit('connect');
    client.status = after;
  };
}

function maxRetries(): Error {
  const e = new Error(
    'Reached the max retries per request limit (which is 1). Refer to "maxRetriesPerRequest" option for details.',
  );
  e.name = 'MaxRetriesPerRequestError';
  return e;
}

describe('RedisBackplane.publish backend-fault wrapping (M131a X88-5)', () => {
  it.each(LOST_CONNECTION_CASES)(
    'dispatch %s, reconnect %s, failure %s → 504',
    async (before, reconnect, after) => {
      const lost = maxRetries();
      const backplane = new RedisBackplane(
        {
          transport: 'redis',
          client: failingPublisher(lost, before, during(reconnect, after)),
          subscriber: new FakeRedisClient(),
        },
        'a',
        'topic',
      );
      await backplane.connect();
      try {
        await expect(backplane.publish(FRAME)).rejects.toSatisfy((thrown: unknown) => {
          const e = thrown as Error;
          return e instanceof BackendOutcomeUnknownError && e.cause === lost;
        });
      } finally {
        await backplane.close();
      }
    },
  );

  it('keeps its error listeners through QUIT, then detaches (N-4)', async () => {
    const client = failingPublisher(new Error('unused'), 'ready');
    client.quit = (): Promise<unknown> => {
      client.emit('error', new Error('write EPIPE'));
      return Promise.resolve();
    };
    const errors: unknown[] = [];
    const backplane = new RedisBackplane(
      {
        transport: 'redis',
        url: 'redis://test',
        module: {
          create: (() => {
            let next = 0;
            return () => (next++ === 0 ? client : new FakeRedisClient());
          })(),
        },
        connectionErrorReporter: { report: (e) => errors.push(e), recovered: () => {} },
      },
      'a',
      'topic',
    );
    await backplane.connect();
    await backplane.close();
    expect(errors).toHaveLength(1);
    expect(client.listenerCount('error')).toBe(1);
    client.emit('end');
    expect(client.listenerCount('error')).toBe(0);
  });

  it('a failed injected connect detaches its listeners (N-3)', async () => {
    const client = failingPublisher(new Error('unused'), 'wait');
    (client as unknown as { connect: () => Promise<void> }).connect = () =>
      Promise.reject(new Error('refused'));
    const backplane = new RedisBackplane(
      { transport: 'redis', client, subscriber: new FakeRedisClient() },
      'a',
      'topic',
    );
    await expect(backplane.connect()).rejects.toThrow('refused');
    expect(client.listenerCount('error')).toBe(0);
  });

  it('wraps a refusal before any send as BackendUnavailableError (503)', async () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:6379'), {
      code: 'ECONNREFUSED',
    });
    const backplane = new RedisBackplane(
      { transport: 'redis', client: failingPublisher(refused), subscriber: new FakeRedisClient() },
      'a',
      'topic',
    );
    await backplane.connect();
    try {
      await expect(backplane.publish(FRAME)).rejects.toSatisfy(
        (thrown: unknown) => thrown instanceof BackendUnavailableError && thrown.cause === refused,
      );
    } finally {
      await backplane.close();
    }
  });

  it('wraps a sent-with-no-answer fault as BackendOutcomeUnknownError (504)', async () => {
    const timedOut = new Error('Command timed out');
    const backplane = new RedisBackplane(
      { transport: 'redis', client: failingPublisher(timedOut), subscriber: new FakeRedisClient() },
      'a',
      'topic',
    );
    await backplane.connect();
    try {
      await expect(backplane.publish(FRAME)).rejects.toSatisfy((thrown: unknown) => {
        const e = thrown as Error;
        return e instanceof BackendOutcomeUnknownError && e.cause === timedOut;
      });
    } finally {
      await backplane.close();
    }
  });
});

describe('RedisBackplane injected lazy startup', () => {
  function lazyClient(status = 'wait') {
    const client = Object.assign(new FakeRedisClient(), {
      status,
      connect: vi.fn<() => Promise<unknown>>(),
    });
    client.connect.mockImplementation(() => {
      client.status = 'ready';
      return Promise.resolve('OK');
    });
    return client;
  }

  it('connects each injected wait client exactly once before subscribing', async () => {
    const client = lazyClient();
    const subscriber = lazyClient();
    const backplane = new RedisBackplane({ transport: 'redis', client, subscriber }, 'a', 'topic');
    const subscribe = vi.spyOn(subscriber, 'subscribe').mockImplementation((channel) => {
      expect(client.connect).toHaveBeenCalledTimes(1);
      expect(subscriber.connect).toHaveBeenCalledTimes(1);
      expect([client.status, subscriber.status]).toEqual(['ready', 'ready']);
      subscriber.subscribed.push(channel);
      return Promise.resolve(1);
    });
    await Promise.all([backplane.connect(), backplane.connect()]);
    await backplane.connect();
    expect(client.connect).toHaveBeenCalledTimes(1);
    expect(subscriber.connect).toHaveBeenCalledTimes(1);
    expect(subscribe).toHaveBeenCalledExactlyOnceWith('topic');
    await backplane.close();
  });

  it.each(['ready', 'connecting', 'reconnecting', 'end'])(
    'does not connect injected clients with status %s',
    async (status) => {
      const client = lazyClient(status);
      const subscriber = lazyClient(status);
      const backplane = new RedisBackplane(
        { transport: 'redis', client, subscriber },
        'a',
        'topic',
      );
      await backplane.connect();
      expect(client.connect).not.toHaveBeenCalled();
      expect(subscriber.connect).not.toHaveBeenCalled();
      await backplane.close();
    },
  );

  it('keeps wait clients without connect compatible', async () => {
    const client = Object.assign(new FakeRedisClient(), { status: 'wait' });
    const subscriber = Object.assign(new FakeRedisClient(), { status: 'wait' });
    const backplane = new RedisBackplane({ transport: 'redis', client, subscriber }, 'a', 'topic');
    await backplane.connect();
    expect('connect' in client).toBe(false);
    expect('connect' in subscriber).toBe(false);
    expect(subscriber.subscribed).toEqual(['topic']);
    await backplane.close();
  });

  it('opens clients without a status that have connect', async () => {
    const client = Object.assign(new FakeRedisClient(), {
      connect: vi.fn<() => Promise<unknown>>(),
    });
    const subscriber = Object.assign(new FakeRedisClient(), {
      connect: vi.fn<() => Promise<unknown>>(),
    });
    const backplane = new RedisBackplane({ transport: 'redis', client, subscriber }, 'a', 'topic');
    await backplane.connect();
    expect(client.connect).toHaveBeenCalledTimes(1);
    expect(subscriber.connect).toHaveBeenCalledTimes(1);
    await backplane.close();
  });

  it('detaches only after discarding owned connections on a failed subscribe (CodeRabbit #543)', async () => {
    const built = () =>
      Object.assign(new EventEmitter(), {
        status: 'ready',
        publish: () => Promise.resolve(1),
        subscribe: () => Promise.reject(new Error('subscribe refused')),
        unsubscribe: () => Promise.resolve(),
        disconnect: () => {},
        quit(this: EventEmitter): Promise<string> {
          // QUIT on an unreachable server: the EPIPE must still reach a listener.
          this.emit('error', new Error('write EPIPE'));
          return Promise.resolve('OK');
        },
      });
    const clients = [built(), built()];
    let next = 0;
    const module = { create: () => clients[next++] } as unknown as IRedisModule;
    const reported: unknown[] = [];
    const backplane = new RedisBackplane(
      {
        transport: 'redis',
        url: 'redis://test',
        module,
        connectionErrorReporter: { report: (e) => reported.push(e), recovered: () => {} },
      },
      'a',
      'topic',
    );
    await expect(backplane.connect()).rejects.toThrow('subscribe refused');
    expect(reported.some((e) => (e as Error).message === 'write EPIPE')).toBe(true);
    for (const client of clients) {
      expect(client.listenerCount('error')).toBe(1);
      client.emit('end');
      expect(client.listenerCount('error')).toBe(0);
    }
  });

  it('does not connect clients the backplane builds even if they report wait', async () => {
    const clients = [lazyClient(), lazyClient()];
    let next = 0;
    const module: IRedisModule = { create: () => clients[next++] };
    const backplane = new RedisBackplane(
      { transport: 'redis', url: 'redis://test', module },
      'a',
      'topic',
    );
    await backplane.connect();
    for (const client of clients) expect(client.connect).not.toHaveBeenCalled();
    await backplane.close();
  });

  it.each(['publisher', 'subscriber'] as const)(
    'propagates a rejected %s connect without subscribing or closing injected clients',
    async (half) => {
      const client = lazyClient();
      const subscriber = lazyClient();
      const error = new Error('connect refused');
      (half === 'publisher' ? client : subscriber).connect.mockRejectedValueOnce(error);
      const backplane = new RedisBackplane(
        { transport: 'redis', client, subscriber },
        'a',
        'topic',
      );
      await expect(backplane.connect()).rejects.toBe(error);
      expect(subscriber.subscribed).toEqual([]);
      expect(subscriber.listenerCount).toBe(0);
      for (const connection of [client, subscriber]) {
        expect(connection.quitCount).toBe(0);
        expect(connection.disconnectCount).toBe(0);
      }
      await expect(backplane.publish(FRAME)).rejects.toThrow(
        'the redis transport is not connected',
      );
      await backplane.connect();
      expect(subscriber.subscribed).toEqual(['topic']);
      await backplane.close();
    },
  );
});

it('captures asynchronous redis subscriber errors in history and reporter', async () => {
  const client = new FakeRedisClient();
  const subscriber = new FakeRedisClient();
  const failed = vi.fn();
  const succeeded = vi.fn();
  const backplane = new RedisBackplane(
    { transport: 'redis', client, subscriber },
    'node-a',
    'realtime',
    { failed, succeeded },
  );
  const error = new Error('async redis');
  const bad = async (): Promise<void> => {
    await Promise.resolve();
    throw error;
  };
  await backplane.connect();
  try {
    await backplane.subscribe(bad);
    subscriber.emit('realtime', JSON.stringify(FRAME));
    await setImmediate();
    expect(backplane.handlerErrors).toEqual([error]);
    expect(failed).toHaveBeenCalledExactlyOnceWith(bad, error, FRAME);
  } finally {
    await backplane.close();
  }
});

it('D3 retains only the latest 100 of 1,000 Redis handler errors in delivery order', async () => {
  const client = new FakeRedisClient();
  const subscriber = new FakeRedisClient();
  const backplane = new RedisBackplane(
    { transport: 'redis', client, subscriber },
    'node-a',
    'realtime',
  );
  await backplane.connect();
  const thrown = Array.from({ length: 1_000 }, (_, i) => new Error(`failure-${i}`));
  let calls = 0;
  await backplane.subscribe(() => {
    throw thrown[calls++];
  });
  try {
    for (let i = 0; i < 1_000; i++) subscriber.emit('realtime', JSON.stringify(FRAME));
    expect(calls).toBe(1_000);
    expect(backplane.handlerErrors).toHaveLength(100);
    expect(backplane.handlerErrors).toEqual(thrown.slice(-100));
  } finally {
    await backplane.close();
  }
});

describe('RedisBackplane construction', () => {
  it('rejects a client injected without a subscriber', () => {
    expect(
      () =>
        new RedisBackplane(
          { transport: 'redis', client: new FakeRedisClient() },
          'node-a',
          'realtime',
        ),
    ).toThrow(/BOTH options.client and options.subscriber/);
  });

  it('rejects a subscriber injected without a client', () => {
    expect(
      () =>
        new RedisBackplane(
          { transport: 'redis', subscriber: new FakeRedisClient() },
          'node-a',
          'realtime',
        ),
    ).toThrow(/BOTH options.client and options.subscriber/);
  });

  it('rejects a configuration with neither clients nor a url', () => {
    expect(() => new RedisBackplane({ transport: 'redis' }, 'node-a', 'realtime')).toThrow(
      /requires options.url/,
    );
  });

  it('rejects an empty url', () => {
    expect(() => new RedisBackplane({ transport: 'redis', url: '' }, 'node-a', 'realtime')).toThrow(
      /requires options.url/,
    );
  });
});

describe('RedisBackplane', () => {
  it('subscribes on the subscriber connection and publishes on the publisher', async () => {
    const client = new FakeRedisClient();
    const subscriber = new FakeRedisClient();
    const backplane = new RedisBackplane(
      { transport: 'redis', client, subscriber },
      'node-a',
      'realtime',
    );

    await backplane.connect();
    await backplane.publish(FRAME);

    // The publish must land on the publisher; routing it to the subscriber
    // would have rejected, since that connection is in subscriber mode.
    expect(subscriber.subscribed).toEqual(['realtime']);
    expect(client.published).toEqual([{ channel: 'realtime', message: JSON.stringify(FRAME) }]);
    expect(subscriber.published).toEqual([]);
    await backplane.close();
  });

  it('delivers an arriving frame to its handlers', async () => {
    const client = new FakeRedisClient();
    const subscriber = new FakeRedisClient();
    const backplane = new RedisBackplane(
      { transport: 'redis', client, subscriber },
      'node-a',
      'realtime',
    );
    await backplane.connect();

    const received: RealtimeFrame[] = [];
    await backplane.subscribe((f) => received.push(f));
    subscriber.emit('realtime', JSON.stringify(FRAME));

    expect(received).toEqual([FRAME]);
    await backplane.close();
  });

  it('ignores traffic on another channel', async () => {
    const client = new FakeRedisClient();
    const subscriber = new FakeRedisClient();
    const backplane = new RedisBackplane(
      { transport: 'redis', client, subscriber },
      'node-a',
      'realtime',
    );
    await backplane.connect();

    const received: RealtimeFrame[] = [];
    await backplane.subscribe((f) => received.push(f));
    subscriber.emit('some-other-channel', JSON.stringify(FRAME));

    expect(received).toEqual([]);
    await backplane.close();
  });

  it('drops own-origin, unparseable, and malformed messages', async () => {
    const client = new FakeRedisClient();
    const subscriber = new FakeRedisClient();
    const backplane = new RedisBackplane(
      { transport: 'redis', client, subscriber },
      'node-a',
      'realtime',
    );
    await backplane.connect();

    const received: RealtimeFrame[] = [];
    await backplane.subscribe((f) => received.push(f));

    // A Redis channel is shared infrastructure; none of these may throw inside
    // the driver's listener, where nothing would catch it.
    subscriber.emit('realtime', 'not json{');
    subscriber.emit('realtime', JSON.stringify({ kind: 'nope' }));
    subscriber.emit('realtime', JSON.stringify({ ...FRAME, origin: 'node-a' }));
    subscriber.emit('realtime', JSON.stringify(FRAME));

    expect(received).toEqual([FRAME]);
    await backplane.close();
  });

  it('bounds both built clients with the default command timeout', async () => {
    const options: Array<Parameters<IRedisModule['create']>[1]> = [];
    const module: IRedisModule = {
      create: (_url, clientOptions): IRedisBackplaneClient => {
        options.push(clientOptions);
        return new FakeRedisClient();
      },
    };
    const backplane = new RedisBackplane(
      { transport: 'redis', url: 'redis://localhost:6379', module },
      'node-a',
      'realtime',
    );

    await backplane.connect();

    // Publisher first, without an offline queue (M139f X3-3); the subscriber
    // keeps the default.
    expect(options).toEqual([
      { commandTimeout: DEFAULT_REDIS_COMMAND_TIMEOUT_MS, enableOfflineQueue: false },
      { commandTimeout: DEFAULT_REDIS_COMMAND_TIMEOUT_MS },
    ]);
    await backplane.close();
  });

  it('forwards a configured command timeout, and 0 leaves the clients unbounded', async () => {
    for (const [commandTimeoutMs, expected] of [
      [250, { commandTimeout: 250 }],
      [0, {}],
    ] as const) {
      const options: Array<Parameters<IRedisModule['create']>[1]> = [];
      const module: IRedisModule = {
        create: (_url, clientOptions): IRedisBackplaneClient => {
          options.push(clientOptions);
          return new FakeRedisClient();
        },
      };
      const backplane = new RedisBackplane(
        { transport: 'redis', url: 'redis://localhost:6379', module, commandTimeoutMs },
        'node-a',
        'realtime',
      );
      await backplane.connect();
      expect(options).toEqual([{ ...expected, enableOfflineQueue: false }, expected]);
      await backplane.close();
    }
  });

  it('accepts the largest timer delay as a command timeout', () => {
    expect(
      () =>
        new RedisBackplane(
          { transport: 'redis', url: 'redis://localhost:6379', commandTimeoutMs: 2_147_483_647 },
          'node-a',
          'realtime',
        ),
    ).not.toThrow();
  });

  it('refuses a command timeout outside 0 to 2147483647', () => {
    // 2^31 overflows the runtime timer, which then fires after 1 ms: measured
    // against a real Redis, every publish failed with `Command timed out`.
    for (const commandTimeoutMs of [
      Number.NaN,
      -1,
      Number.POSITIVE_INFINITY,
      2_147_483_648,
      3_000_000_000,
      '5' as never,
    ]) {
      expect(
        () =>
          new RedisBackplane(
            { transport: 'redis', url: 'redis://localhost:6379', commandTimeoutMs },
            'node-a',
            'realtime',
          ),
      ).toThrow(RangeError);
    }
  });

  it('refuses a bad command timeout without echoing or converting it', () => {
    // A mis-assigned secret must not reach the log through the refusal, and a
    // hostile value's own code must not run inside validation.
    let converted = 0;
    const hostile = {
      toString: () => {
        converted++;
        throw new Error('toString ran');
      },
    };
    for (const commandTimeoutMs of ['secret-canary\r\nforged', hostile] as never[]) {
      let caught: unknown;
      try {
        new RedisBackplane(
          { transport: 'redis', url: 'redis://localhost:6379', commandTimeoutMs },
          'node-a',
          'realtime',
        );
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(RangeError);
      expect((caught as Error).message).not.toContain('secret-canary');
      expect((caught as Error).message).not.toContain('forged');
    }
    expect(converted).toBe(0);
  });

  it('builds both clients from the module when none are injected', async () => {
    const built: string[] = [];
    const clients: FakeRedisClient[] = [];
    const module: IRedisModule = {
      create: (url: string): IRedisBackplaneClient => {
        built.push(url);
        const client = new FakeRedisClient();
        clients.push(client);
        return client;
      },
    };
    const backplane = new RedisBackplane(
      { transport: 'redis', url: 'redis://localhost:6379', module },
      'node-a',
      'realtime',
    );

    await backplane.connect();

    // Two connections, not one — the protocol constraint made structural.
    expect(built).toEqual(['redis://localhost:6379', 'redis://localhost:6379']);
    expect(clients.length).toBe(2);
    await backplane.publish(FRAME);
    expect(clients[0]?.published.length).toBe(1);
    await backplane.close();
  });

  it('is idempotent on connect', async () => {
    const client = new FakeRedisClient();
    const subscriber = new FakeRedisClient();
    const backplane = new RedisBackplane(
      { transport: 'redis', client, subscriber },
      'node-a',
      'realtime',
    );
    await backplane.connect();
    await backplane.connect();
    expect(subscriber.subscribed).toEqual(['realtime']);
    await backplane.close();
  });

  it('unsubscribes, detaches its listener and leaves both injected connections open', async () => {
    const client = new FakeRedisClient();
    const subscriber = new FakeRedisClient();
    const backplane = new RedisBackplane(
      { transport: 'redis', client, subscriber },
      'node-a',
      'realtime',
    );
    await backplane.connect();

    const received: RealtimeFrame[] = [];
    await backplane.subscribe((f) => received.push(f));
    await backplane.close();

    expect(subscriber.subscribed).toEqual([]);
    // The pair belongs to the application: close does not quit it.
    expect(subscriber.quitCount).toBe(0);
    expect(client.quitCount).toBe(0);
    expect([client.disconnectCount, subscriber.disconnectCount]).toEqual([0, 0]);

    // The listener is detached, so late traffic reaches nothing.
    subscriber.emit('realtime', JSON.stringify(FRAME));
    expect(received).toEqual([]);
  });

  it('tolerates a close before connect', async () => {
    const backplane = new RedisBackplane(
      { transport: 'redis', client: new FakeRedisClient(), subscriber: new FakeRedisClient() },
      'node-a',
      'realtime',
    );
    await backplane.close();
  });

  it('rejects a publish before connect rather than reporting it sent', async () => {
    const client = new FakeRedisClient();
    const backplane = new RedisBackplane(
      { transport: 'redis', client, subscriber: new FakeRedisClient() },
      'node-a',
      'realtime',
    );
    // Resolving here would tell the WebSocket and SSE consumers — and an
    // observed publish — that a frame reached Redis when nothing was sent.
    await expect(backplane.publish(FRAME)).rejects.toThrow('the redis transport is not connected');
    expect(client.published).toEqual([]);
  });

  it('rejects a publish after close', async () => {
    const client = new FakeRedisClient();
    const backplane = new RedisBackplane(
      { transport: 'redis', client, subscriber: new FakeRedisClient() },
      'node-a',
      'realtime',
    );
    await backplane.connect();
    await backplane.publish(FRAME);
    await backplane.close();

    await expect(backplane.publish(FRAME)).rejects.toThrow('the redis transport is not connected');
    expect(client.published.length).toBe(1);
  });
});

describe('RedisBackplane connect', () => {
  it('makes a second connect await the in-flight open rather than returning early', async () => {
    const client = new FakeRedisClient();
    const subscriber = new FakeRedisClient();
    const release = subscriber.holdSubscribe();
    const backplane = new RedisBackplane(
      { transport: 'redis', client, subscriber },
      'node-a',
      'realtime',
    );

    let secondSettled = false;
    const first = backplane.connect();
    const second = backplane.connect().then(() => {
      secondSettled = true;
    });
    // Drain the microtask queue: the early-return path resolves within it.
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Neither call may resolve while SUBSCRIBE is still outstanding — a caller
    // that returns here would publish into a channel nobody is listening on.
    expect(subscriber.inSubscriberMode).toBe(false);
    expect(secondSettled).toBe(false);

    release();
    await Promise.all([first, second]);

    expect(subscriber.inSubscriberMode).toBe(true);
    expect(subscriber.subscribed).toEqual(['realtime']);
    expect(subscriber.listenerCount).toBe(1);
    await backplane.close();
  });

  it('quits the publisher when building the subscriber throws', async () => {
    const clients: FakeRedisClient[] = [];
    const module: IRedisModule = {
      create: (): IRedisBackplaneClient => {
        if (clients.length === 1) {
          throw new Error('ECONNREFUSED');
        }
        const client = new FakeRedisClient();
        clients.push(client);
        return client;
      },
    };
    const backplane = new RedisBackplane(
      { transport: 'redis', url: 'redis://localhost:6379', module },
      'node-a',
      'realtime',
    );

    await expect(backplane.connect()).rejects.toThrow('ECONNREFUSED');

    // The publisher was already live when the second construction failed, and
    // no field references it — leaving it open leaks a socket per attempt.
    expect(clients.length).toBe(1);
    expect(clients[0]?.quitCount).toBe(1);
  });

  it('quits both connections it built when SUBSCRIBE rejects, and stays unconnected', async () => {
    const clients: FakeRedisClient[] = [];
    const module: IRedisModule = {
      create: (): IRedisBackplaneClient => {
        const client = new FakeRedisClient();
        client.failSubscribe = new Error('SUBSCRIBE refused');
        clients.push(client);
        return client;
      },
    };
    const backplane = new RedisBackplane(
      { transport: 'redis', url: 'redis://localhost:6379', module },
      'node-a',
      'realtime',
    );

    await expect(backplane.connect()).rejects.toThrow('SUBSCRIBE refused');

    expect(clients.map((c) => c.quitCount)).toEqual([1, 1]);
    expect(clients[1]?.listenerCount).toBe(0);
    // A half-built attempt must not read as a connection.
    await expect(backplane.publish(FRAME)).rejects.toThrow('the redis transport is not connected');
    expect(clients[0]?.published).toEqual([]);
  });

  it('leaves injected connections open when SUBSCRIBE rejects', async () => {
    const client = new FakeRedisClient();
    const subscriber = new FakeRedisClient();
    subscriber.failSubscribe = new Error('SUBSCRIBE refused');
    const backplane = new RedisBackplane(
      { transport: 'redis', client, subscriber },
      'node-a',
      'realtime',
    );

    await expect(backplane.connect()).rejects.toThrow('SUBSCRIBE refused');

    // These belong to the caller, who may retry or close them.
    expect(client.quitCount).toBe(0);
    expect(subscriber.quitCount).toBe(0);
    expect(subscriber.listenerCount).toBe(0);
  });

  it('reports the open failure even when the rollback quit also fails', async () => {
    const clients: FakeRedisClient[] = [];
    const module: IRedisModule = {
      create: (): IRedisBackplaneClient => {
        const client = new FakeRedisClient();
        client.failSubscribe = new Error('SUBSCRIBE refused');
        client.failQuit = new Error('quit blew up');
        clients.push(client);
        return client;
      },
    };
    const backplane = new RedisBackplane(
      { transport: 'redis', url: 'redis://localhost:6379', module },
      'node-a',
      'realtime',
    );

    await expect(backplane.connect()).rejects.toThrow('SUBSCRIBE refused');
    expect(clients.map((c) => c.quitCount)).toEqual([1, 1]);
  });

  it('retries the open after a failed attempt', async () => {
    const clients: FakeRedisClient[] = [];
    let breakSubscribe = true;
    const module: IRedisModule = {
      create: (): IRedisBackplaneClient => {
        const client = new FakeRedisClient();
        if (breakSubscribe) {
          client.failSubscribe = new Error('SUBSCRIBE refused');
        }
        clients.push(client);
        return client;
      },
    };
    const backplane = new RedisBackplane(
      { transport: 'redis', url: 'redis://localhost:6379', module },
      'node-a',
      'realtime',
    );

    await expect(backplane.connect()).rejects.toThrow('SUBSCRIBE refused');

    // The memoized attempt is cleared on failure, so this builds a fresh pair
    // rather than re-awaiting the rejection forever.
    breakSubscribe = false;
    await backplane.connect();

    expect(clients.length).toBe(4);
    expect(clients[3]?.subscribed).toEqual(['realtime']);
    await backplane.publish(FRAME);
    expect(clients[2]?.published.length).toBe(1);
    await backplane.close();
  });

  it('reopens after a close', async () => {
    const clients: FakeRedisClient[] = [];
    const module: IRedisModule = {
      create: (): IRedisBackplaneClient => {
        const client = new FakeRedisClient();
        clients.push(client);
        return client;
      },
    };
    const backplane = new RedisBackplane(
      { transport: 'redis', url: 'redis://localhost:6379', module },
      'node-a',
      'realtime',
    );

    await backplane.connect();
    await backplane.close();
    await backplane.connect();

    expect(clients.length).toBe(4);
    expect(clients[3]?.subscribed).toEqual(['realtime']);
    await backplane.close();
  });
});

describe('RedisBackplane close racing an open', () => {
  /** A module whose second-built connection holds its SUBSCRIBE until released. */
  function gatedModule(): {
    module: IRedisModule;
    clients: FakeRedisClient[];
    release: () => void;
  } {
    const clients: FakeRedisClient[] = [];
    let release = (): void => {};
    const module: IRedisModule = {
      create: (): IRedisBackplaneClient => {
        const client = new FakeRedisClient();
        // The subscriber is the second connection built.
        if (clients.length === 1) {
          release = client.holdSubscribe();
        }
        clients.push(client);
        return client;
      },
    };
    return { module, clients, release: () => release() };
  }

  it('retires the connections it built when close lands mid-open', async () => {
    const { module, clients, release } = gatedModule();
    const backplane = new RedisBackplane(
      { transport: 'redis', url: 'redis://localhost:6379', module },
      'node-a',
      'realtime',
    );

    const connecting = backplane.connect();
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Shutdown arrives while SUBSCRIBE is still outstanding, so close() sees no
    // fields to clean up — the open itself must not hand its work over.
    await backplane.close();
    release();
    await connecting;

    expect(clients.map((c) => c.disconnectCount)).toEqual([1, 1]);
    expect(clients[1]?.disconnectCount).toBe(1);
    expect(clients[1]?.listenerCount).toBe(0);

    // The backplane is closed, not connected: publishing reaches nothing, and
    // says so.
    await expect(backplane.publish(FRAME)).rejects.toThrow('the redis transport is not connected');
    expect(clients[0]?.published).toEqual([]);
  });

  it('leaves injected connections to the caller when close lands mid-open', async () => {
    const client = new FakeRedisClient();
    const subscriber = new FakeRedisClient();
    const release = subscriber.holdSubscribe();
    const backplane = new RedisBackplane(
      { transport: 'redis', client, subscriber },
      'node-a',
      'realtime',
    );

    const connecting = backplane.connect();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await backplane.close();
    release();
    await connecting;

    // Ours to undo: the subscription and the listener. Not ours to close: the
    // connections themselves.
    expect(subscriber.subscribed).toEqual([]);
    expect(subscriber.listenerCount).toBe(0);
    expect(subscriber.quitCount).toBe(0);
    expect(client.quitCount).toBe(0);
    expect([client.disconnectCount, subscriber.disconnectCount]).toEqual([0, 0]);
  });

  it('still retires the pair when the rollback unsubscribe fails', async () => {
    const { module, clients, release } = gatedModule();
    const backplane = new RedisBackplane(
      { transport: 'redis', url: 'redis://localhost:6379', module },
      'node-a',
      'realtime',
    );

    const connecting = backplane.connect();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const subscriber = clients[1];
    if (subscriber !== undefined) {
      subscriber.failUnsubscribe = new Error('connection already gone');
    }

    await backplane.close();
    release();
    // The retirement is best-effort: a failed UNSUBSCRIBE must not surface as a
    // rejected connect() on what is already a shutdown path.
    await connecting;

    expect(clients.map((c) => c.disconnectCount)).toEqual([1, 1]);
  });

  it('reopens cleanly after a close superseded an open', async () => {
    const { module, clients, release } = gatedModule();
    const backplane = new RedisBackplane(
      { transport: 'redis', url: 'redis://localhost:6379', module },
      'node-a',
      'realtime',
    );

    const connecting = backplane.connect();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await backplane.close();
    release();
    await connecting;

    await backplane.connect();

    expect(clients.length).toBe(4);
    expect(clients[3]?.subscribed).toEqual(['realtime']);
    await backplane.publish(FRAME);
    expect(clients[2]?.published.length).toBe(1);
    await backplane.close();
  });

  it('a superseded attempt failing later does not clear the live memo', async () => {
    const clients: FakeRedisClient[] = [];
    let release = (): void => {};
    const module: IRedisModule = {
      create: (): IRedisBackplaneClient => {
        const client = new FakeRedisClient();
        // Only the first attempt's subscriber is gated, and it fails when let go.
        if (clients.length === 1) {
          client.failSubscribe = new Error('SUBSCRIBE refused');
          release = client.holdSubscribe();
        }
        clients.push(client);
        return client;
      },
    };
    const backplane = new RedisBackplane(
      { transport: 'redis', url: 'redis://localhost:6379', module },
      'node-a',
      'realtime',
    );

    const first = backplane.connect();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await backplane.close();

    // A fresh open installs a new memo while the first attempt is still pending.
    await backplane.connect();
    expect(clients.length).toBe(4);

    release();
    await first; // Cancellation won; the late rejection is absorbed.

    // The stale rejection must not retract the live attempt's memo, or the next
    // connect() would open a third pair alongside the connected one.
    await backplane.connect();
    expect(clients.length).toBe(4);
    await backplane.close();
  });
});

describe('RedisBackplane handler isolation', () => {
  it('continues delivering after a handler throws, and never throws into the driver', async () => {
    const client = new FakeRedisClient();
    const subscriber = new FakeRedisClient();
    const backplane = new RedisBackplane(
      { transport: 'redis', client, subscriber },
      'node-a',
      'realtime',
    );
    await backplane.connect();

    const reached: string[] = [];
    await backplane.subscribe(() => {
      throw new Error('consumer blew up');
    });
    await backplane.subscribe(() => reached.push('second'));

    // `emit` stands in for ioredis dispatching its `message` event; a throw
    // escaping here would be unhandled inside the driver.
    expect(() => subscriber.emit('realtime', JSON.stringify(FRAME))).not.toThrow();
    expect(reached).toEqual(['second']);
    expect(backplane.handlerErrors.map((e) => e.message)).toEqual(['consumer blew up']);
    await backplane.close();
  });
});

describe('RedisBackplane close during an outage', () => {
  async function connected() {
    const client = new FakeRedisClient();
    const subscriber = new FakeRedisClient();
    const backplane = new RedisBackplane(
      {
        transport: 'redis',
        url: 'redis://test',
        module: {
          create: (() => {
            let next = 0;
            return () => [client, subscriber][next++];
          })(),
        },
      },
      'node-a',
      'realtime',
    );
    await backplane.connect();
    return { backplane, client, subscriber };
  }

  it('still quits both connections when UNSUBSCRIBE rejects, then reports it', async () => {
    const { backplane, client, subscriber } = await connected();
    const timedOut = new Error('Command timed out');
    subscriber.failUnsubscribe = timedOut;

    // Stopping at the rejected UNSUBSCRIBE left both real connections
    // reconnecting after shutdown; every step must still run.
    await expect(backplane.close()).rejects.toBe(timedOut);
    expect([subscriber.quitCount, client.quitCount]).toEqual([1, 1]);
    expect([subscriber.disconnectCount, client.disconnectCount]).toEqual([0, 0]);
  });

  it('force-disconnects a connection whose QUIT fails and still closes the other', async () => {
    const { backplane, client, subscriber } = await connected();
    const subscriberQuit = new Error('subscriber quit timed out');
    subscriber.failQuit = subscriberQuit;
    client.failQuit = new Error('publisher quit timed out');

    await expect(backplane.close()).rejects.toBe(subscriberQuit);
    expect([subscriber.disconnectCount, client.disconnectCount]).toEqual([1, 1]);
    expect(client.quitCount).toBe(1);
  });

  it('reports a failing disconnect without skipping the other connection', async () => {
    const { backplane, client, subscriber } = await connected();
    subscriber.failQuit = new Error('quit timed out');
    subscriber.failDisconnect = new Error('disconnect failed');

    await expect(backplane.close()).rejects.toThrow('quit timed out');
    expect(client.quitCount).toBe(1);
  });

  it('leaves a client without disconnect as QUIT left it', async () => {
    const { backplane, client, subscriber } = await connected();
    Object.assign(subscriber, { disconnect: undefined });
    subscriber.failQuit = new Error('quit timed out');

    await expect(backplane.close()).rejects.toThrow('quit timed out');
    expect(client.quitCount).toBe(1);
  });

  it('resolves when every step succeeds', async () => {
    const { backplane, client, subscriber } = await connected();
    await backplane.close();
    expect([subscriber.quitCount, client.quitCount]).toEqual([1, 1]);
    expect([subscriber.disconnectCount, client.disconnectCount]).toEqual([0, 0]);
  });
});

describe('RedisBackplane rollback of a failed open', () => {
  it('force-disconnects the connections it built when their rollback QUIT also fails', async () => {
    // A SUBSCRIBE that timed out is followed by a QUIT that fails the same
    // way; without the disconnect() fallback those owned connections keep
    // reconnecting after connect() has already rejected.
    const clients: FakeRedisClient[] = [];
    const module: IRedisModule = {
      create: (): IRedisBackplaneClient => {
        const client = new FakeRedisClient();
        client.failQuit = new Error('quit timed out');
        clients.push(client);
        return client;
      },
    };
    const backplane = new RedisBackplane(
      { transport: 'redis', url: 'redis://localhost:6379', module },
      'node-a',
      'realtime',
    );
    const subscribeFailure = new Error('Command timed out');
    const original = module.create;
    module.create = (url, options) => {
      const client = original(url, options) as FakeRedisClient;
      if (clients.length === 2) {
        client.failSubscribe = subscribeFailure;
      }
      return client;
    };

    // The open's own failure is what the caller sees, not the rollback's.
    await expect(backplane.connect()).rejects.toBe(subscribeFailure);
    expect(clients.map((c) => [c.quitCount, c.disconnectCount])).toEqual([
      [1, 1],
      [1, 1],
    ]);
  });

  it('force-disconnects owned connections without QUIT when close cancels SUBSCRIBE', async () => {
    const clients: FakeRedisClient[] = [];
    let release: (() => void) | undefined;
    const module: IRedisModule = {
      create: (): IRedisBackplaneClient => {
        const client = new FakeRedisClient();
        client.failQuit = new Error('quit timed out');
        if (clients.length === 1) {
          release = client.holdSubscribe();
        }
        clients.push(client);
        return client;
      },
    };
    const backplane = new RedisBackplane(
      { transport: 'redis', url: 'redis://localhost:6379', module },
      'node-a',
      'realtime',
    );

    const connecting = backplane.connect();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await backplane.close();
    release?.();
    await connecting;

    expect(clients.map((c) => [c.quitCount, c.disconnectCount])).toEqual([
      [0, 1],
      [0, 1],
    ]);
  });
});

describe('RedisBackplane connection-error reporting', () => {
  /** A reporter that records what it was told. */
  function recordingReporter(): ConnectionErrorReporter & { calls: string[] } {
    const calls: string[] = [];
    return {
      calls,
      report: (error: unknown) => calls.push(`report:${(error as Error).message}`),
      recovered: () => calls.push('recovered'),
    };
  }

  function builtPair(): { module: IRedisModule; clients: FakeRedisClient[] } {
    const clients: FakeRedisClient[] = [];
    return {
      clients,
      module: {
        create: (): IRedisBackplaneClient => {
          const client = new FakeRedisClient();
          clients.push(client);
          return client;
        },
      },
    };
  }

  it("routes both built connections' error and ready events to the reporter", async () => {
    const { module, clients } = builtPair();
    const reporter = recordingReporter();
    const backplane = new RedisBackplane(
      {
        transport: 'redis',
        url: 'redis://localhost:6379',
        module,
        connectionErrorReporter: reporter,
      },
      'node-a',
      'realtime',
    );

    await backplane.connect();
    const [publisher, subscriber] = clients;
    publisher.emitEvent('error', new Error('refused'));
    subscriber.emitEvent('error', new Error('refused'));
    subscriber.emitEvent('ready');

    expect(publisher.eventListeners.get('error')?.length).toBe(1);
    expect(subscriber.eventListeners.get('error')?.length).toBe(1);
    expect(reporter.calls).toEqual(['report:refused', 'report:refused', 'recovered']);
    await backplane.close();
  });

  it('attaches dropping listeners to built connections when no reporter is configured', async () => {
    const { module, clients } = builtPair();
    const backplane = new RedisBackplane(
      { transport: 'redis', url: 'redis://localhost:6379', module },
      'node-a',
      'realtime',
    );

    await backplane.connect();

    // A listener must exist, or ioredis writes every error to the console.
    for (const client of clients) {
      expect(client.eventListeners.get('error')?.length).toBe(1);
      expect(() => client.emitEvent('error', new Error('refused'))).not.toThrow();
    }
    await backplane.close();
  });

  it('attaches to an injected pair when a reporter is configured (M131a X88-3)', async () => {
    const client = new FakeRedisClient();
    const subscriber = new FakeRedisClient();
    const backplane = new RedisBackplane(
      { transport: 'redis', client, subscriber, connectionErrorReporter: recordingReporter() },
      'node-a',
      'realtime',
    );

    await backplane.connect();

    // One reporter for both: an injected client's outages must be as visible as
    // a built one's, so the error/ready listeners are attached to the pair.
    expect(client.eventListeners.has('error')).toBe(true);
    expect(subscriber.eventListeners.has('error')).toBe(true);
    await backplane.close();
  });
});

describe('RedisBackplane owned publisher readiness (M139f X3-3)', () => {
  /** A module whose publisher starts `connecting` and the subscriber `ready`. */
  function connectingModule(): {
    module: IRedisModule;
    clients: Array<FakeRedisClient & { status: string }>;
  } {
    const clients: Array<FakeRedisClient & { status: string }> = [];
    return {
      clients,
      module: {
        create: (): IRedisBackplaneClient => {
          const client = Object.assign(new FakeRedisClient(), {
            status: clients.length === 0 ? 'connecting' : 'ready',
          });
          clients.push(client);
          return client;
        },
      },
    };
  }

  it('waits for the publisher to be ready before the pair is handed out', async () => {
    const { module, clients } = connectingModule();
    const backplane = new RedisBackplane(
      { transport: 'redis', url: 'redis://localhost:6379', module, commandTimeoutMs: 0 },
      'node-a',
      'realtime',
    );
    let open = false;
    const connecting = backplane.connect().then(() => {
      open = true;
    });
    await setImmediate();
    expect(open).toBe(false);
    const publisher = clients[0]!;
    // The connection watch's own `'ready'` listener, plus the open's wait.
    expect(publisher.eventListeners.get('ready')).toHaveLength(2);

    publisher.status = 'ready';
    publisher.emitEvent('ready');
    await connecting;
    expect(open).toBe(true);
    // The wait's one-shot listener is gone once it fired; the watch's stays.
    expect(publisher.eventListeners.get('ready')).toHaveLength(1);
    await backplane.publish(FRAME);
    expect(publisher.published).toHaveLength(1);
    await backplane.close();
  });

  it('refuses the open at the command timeout and closes both connections', async () => {
    const { module, clients } = connectingModule();
    const backplane = new RedisBackplane(
      { transport: 'redis', url: 'redis://localhost:6379', module, commandTimeoutMs: 20 },
      'node-a',
      'realtime',
    );
    const error: unknown = await backplane.connect().then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(BackendUnavailableError);
    expect((error as Error).message).toContain('realtime-backplane-plugin: redis transport');
    expect(((error as Error).cause as Error).message).toBe(
      'the publisher was not ready within 20 ms',
    );
    expect(clients[0]!.eventListeners.get('ready')).toHaveLength(0);
    // The publisher never became ready, so it is disconnected without a QUIT.
    expect(clients.map((client) => client.quitCount)).toEqual([0, 1]);
    expect(clients.map((client) => client.disconnectCount)).toEqual([1, 0]);
  });

  it('fails the open when the built publisher has already ended (M139f re-audit L-4.1)', async () => {
    const clients: FakeRedisClient[] = [];
    const module: IRedisModule = {
      create: (): IRedisBackplaneClient => {
        const client = Object.assign(new FakeRedisClient(), {
          status: clients.length === 0 ? 'end' : 'ready',
        });
        clients.push(client);
        return client;
      },
    };
    const backplane = new RedisBackplane(
      { transport: 'redis', url: 'redis://localhost:6379', module, commandTimeoutMs: 0 },
      'node-a',
      'realtime',
    );
    const error: unknown = await backplane.connect().then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(BackendUnavailableError);
    expect(((error as Error).cause as Error).message).toBe(
      'the publisher connection ended before it was ready',
    );
    expect(clients.map((client) => client.quitCount)).toEqual([1, 1]);
    await expect(backplane.publish(FRAME)).rejects.toThrow();
  });

  it.each(['ready', 'wait', 'close'])(
    'does not wait on a built publisher whose status is %s',
    async (status) => {
      const clients: FakeRedisClient[] = [];
      const module: IRedisModule = {
        create: (): IRedisBackplaneClient => {
          const client = Object.assign(new FakeRedisClient(), { status });
          clients.push(client);
          return client;
        },
      };
      const backplane = new RedisBackplane(
        { transport: 'redis', url: 'redis://localhost:6379', module, commandTimeoutMs: 0 },
        'node-a',
        'realtime',
      );
      await backplane.connect();
      // Only the connection watch listens; the open added no wait.
      expect(clients[0]!.eventListeners.get('ready')).toHaveLength(1);
      await backplane.close();
    },
  );

  it('ends an unbounded wait on close() and retires the pair (M139f audit L1)', async () => {
    const { module, clients } = connectingModule();
    const backplane = new RedisBackplane(
      { transport: 'redis', url: 'redis://localhost:6379', module, commandTimeoutMs: 0 },
      'node-a',
      'realtime',
    );
    const connecting = backplane.connect();
    await setImmediate();
    expect(clients[0]!.eventListeners.get('ready')).toHaveLength(2);

    await backplane.close();
    // The open sees it was superseded and releases both connections itself;
    // with no bound it force-closes them rather than waiting on QUIT (V12-53).
    await connecting;
    expect(clients.map((client) => client.disconnectCount)).toEqual([1, 1]);
    expect(clients.map((client) => client.quitCount)).toEqual([0, 0]);
    expect(clients[0]!.eventListeners.get('ready')).toHaveLength(0);
    await expect(backplane.publish(FRAME)).rejects.toThrow();
  });

  it("keeps a newer open's subscription on an injected pair, at any close() offset (V12-53)", async () => {
    // The injected pair stays caller-owned whether the open is pending or
    // installed: close never QUITs it. The newer open keeps its subscription.
    let inFlight = 0;
    let sawInstalled = false;
    for (let delay = 0; delay <= 12; delay++) {
      const client = Object.assign(new FakeRedisClient(), { status: 'ready' });
      const subscriber = Object.assign(new FakeRedisClient(), { status: 'ready' });
      // Redis keeps one subscription per channel per connection and applies
      // commands in the order they are sent: model that, not the fake's list.
      const server = new Set<string>();
      const realSubscribe = subscriber.subscribe.bind(subscriber);
      const realUnsubscribe = subscriber.unsubscribe.bind(subscriber);
      Object.assign(subscriber, {
        subscribe: (channel: string) => {
          server.add(channel);
          return realSubscribe(channel);
        },
        unsubscribe: (channel: string) => {
          server.delete(channel);
          return realUnsubscribe(channel);
        },
      });
      const backplane = new RedisBackplane(
        { transport: 'redis', client, subscriber, commandTimeoutMs: 0 },
        'node-a',
        'realtime',
      );
      const first = backplane.connect();
      for (let tick = 0; tick < delay; tick++) await Promise.resolve();
      // Publish reaches the fake synchronously only after the pair is installed.
      void backplane.publish(FRAME).catch(() => {});
      const installed = client.published.length > 0;
      const closing = backplane.close();
      // A second open on the same pair starts before the first one retires.
      const second = backplane.connect();
      await first;
      await second;
      await closing;
      await setImmediate();
      if (installed) {
        sawInstalled = true;
        expect([client.quitCount, subscriber.quitCount]).toEqual([0, 0]);
        expect([client.disconnectCount, subscriber.disconnectCount]).toEqual([0, 0]);
        await backplane.close();
        break;
      }
      expect([client.quitCount, subscriber.quitCount]).toEqual([0, 0]);
      expect([client.disconnectCount, subscriber.disconnectCount]).toEqual([0, 0]);
      inFlight = delay + 1;
      // Whatever the offset, the live open keeps its subscription.
      expect(server.has('realtime'), `offset ${delay}`).toBe(true);
      await backplane.close();
    }
    expect(inFlight).toBeGreaterThan(1);
    expect(sawInstalled).toBe(true);
  });

  it('retires the pair without waiting on a silent host after the ready wait (V12-53)', async () => {
    const { module, clients } = connectingModule();
    const backplane = new RedisBackplane(
      { transport: 'redis', url: 'redis://localhost:6379', module, commandTimeoutMs: 0 },
      'node-a',
      'realtime',
    );
    const connecting = backplane.connect();
    await setImmediate();
    // SUBSCRIBE was answered; now the host goes silent.
    for (const client of clients) {
      Object.assign(client, {
        unsubscribe: () => new Promise(() => undefined),
        quit: () => new Promise(() => undefined),
      });
    }
    let settled = false;
    void connecting.then(() => {
      settled = true;
    });
    await backplane.close();
    await setImmediate();
    expect(settled).toBe(true);
    expect(clients.map((client) => client.disconnectCount)).toEqual([1, 1]);
  });

  it("never waits on an injected pair's UNSUBSCRIBE, at any close() offset (V12-53)", async () => {
    for (let delay = 0; delay <= 10; delay++) {
      const client = Object.assign(new FakeRedisClient(), { status: 'ready' });
      const subscriber = Object.assign(new FakeRedisClient(), { status: 'ready' });
      let unsubscribes = 0;
      Object.assign(subscriber, {
        unsubscribe: () => {
          unsubscribes++;
          return new Promise(() => undefined);
        },
      });
      const backplane = new RedisBackplane(
        { transport: 'redis', client, subscriber, commandTimeoutMs: 0 },
        'node-a',
        'realtime',
      );
      let settled = false;
      const connecting = backplane.connect().then(() => {
        settled = true;
      });
      for (let tick = 0; tick < delay; tick++) await Promise.resolve();
      const closing = backplane.close();
      await setImmediate();
      expect(settled, `close() after ${delay} microtask(s)`).toBe(true);
      await connecting;
      // A close() after the open completed runs the ordinary close path, which
      // waits on UNSUBSCRIBE; that one is bounded by the caller's own client.
      void closing;
      expect([client.disconnectCount, subscriber.disconnectCount]).toEqual([0, 0]);
      expect([client.quitCount, subscriber.quitCount]).toEqual([0, 0]);
      expect(unsubscribes).toBeLessThanOrEqual(1);
    }
  });

  it('does not start a wait after a close() that landed during SUBSCRIBE (M139f re-audit N2)', async () => {
    const clients: Array<FakeRedisClient & { status: string }> = [];
    let release: (() => void) | undefined;
    const module: IRedisModule = {
      create: (): IRedisBackplaneClient => {
        const client = Object.assign(new FakeRedisClient(), {
          status: clients.length === 0 ? 'reconnecting' : 'ready',
        });
        if (clients.length === 1) release = client.holdSubscribe();
        clients.push(client);
        return client;
      },
    };
    const backplane = new RedisBackplane(
      { transport: 'redis', url: 'redis://localhost:6379', module, commandTimeoutMs: 0 },
      'node-a',
      'realtime',
    );
    const connecting = backplane.connect();
    await setImmediate();
    await backplane.close();
    release!();
    // SUBSCRIBE completes after the close; since V12-53 the close already
    // cancelled it, so no ready wait starts and both connections are
    // force-closed rather than sent a QUIT.
    await connecting;
    expect(clients.map((client) => client.disconnectCount)).toEqual([1, 1]);
    expect(clients.map((client) => client.quitCount)).toEqual([0, 0]);
    expect(clients[0]!.eventListeners.get('ready')).toHaveLength(0);
  });

  it('settles for a close() at every microtask around the wait start (M139f re-audit N3)', async () => {
    for (let delay = 0; delay <= 14; delay++) {
      const clients: Array<FakeRedisClient & { status: string }> = [];
      let release: (() => void) | undefined;
      const module: IRedisModule = {
        create: (): IRedisBackplaneClient => {
          const client = Object.assign(new FakeRedisClient(), {
            status: clients.length === 0 ? 'reconnecting' : 'ready',
          });
          if (clients.length === 1) release = client.holdSubscribe();
          clients.push(client);
          return client;
        },
      };
      const backplane = new RedisBackplane(
        { transport: 'redis', url: 'redis://localhost:6379', module, commandTimeoutMs: 0 },
        'node-a',
        'realtime',
      );
      let settled = false;
      const connecting = backplane.connect().then(() => {
        settled = true;
      });
      await setImmediate();
      release!();
      for (let tick = 0; tick < delay; tick++) await Promise.resolve();
      await backplane.close();
      await setImmediate();
      expect(settled, `close() after ${delay} microtask(s)`).toBe(true);
      await connecting;
      // Released exactly once each: a QUIT after the SUBSCRIBE settled, or a
      // forced close when the close() cancelled it (V12-53).
      expect(clients.map((client) => client.quitCount + client.disconnectCount)).toEqual([1, 1]);
      expect(clients[0]!.eventListeners.get('ready')).toHaveLength(0);
    }
  });

  it('fails the open when the publisher ends while it waits, even unbounded', async () => {
    const { module, clients } = connectingModule();
    const backplane = new RedisBackplane(
      { transport: 'redis', url: 'redis://localhost:6379', module, commandTimeoutMs: 0 },
      'node-a',
      'realtime',
    );
    const connecting = backplane.connect().then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    await setImmediate();
    const publisher = clients[0]!;
    publisher.status = 'end';
    publisher.emitEvent('end');
    const error = await connecting;
    expect(error).toBeInstanceOf(BackendUnavailableError);
    expect(((error as Error).cause as Error).message).toBe(
      'the publisher connection ended before it was ready',
    );
    expect(clients.map((client) => client.quitCount)).toEqual([1, 1]);
    expect(publisher.eventListeners.get('ready')).toHaveLength(0);
    expect(publisher.eventListeners.get('end')).toHaveLength(0);
  });

  it.each(['ready', 'end'] as const)(
    're-reads the status once its listeners exist: %s without an event',
    async (later) => {
      const clients: FakeRedisClient[] = [];
      const module: IRedisModule = {
        create: (): IRedisBackplaneClient => {
          const client = new FakeRedisClient();
          if (clients.length === 0) {
            // `waitForReady` reads `connecting` and starts the wait; every later
            // read — the re-check in the wait's body — sees the new status.
            let reads = 0;
            Object.defineProperty(client, 'status', {
              get: () => (reads++ === 0 ? 'connecting' : later),
            });
          } else {
            Object.assign(client, { status: 'ready' });
          }
          clients.push(client);
          return client;
        },
      };
      const backplane = new RedisBackplane(
        { transport: 'redis', url: 'redis://localhost:6379', module, commandTimeoutMs: 0 },
        'node-a',
        'realtime',
      );
      const outcome = await backplane.connect().then(
        () => 'resolved',
        () => 'rejected',
      );
      expect(outcome).toBe(later === 'ready' ? 'resolved' : 'rejected');
      expect(clients[0]!.eventListeners.get('end') ?? []).toHaveLength(0);
      await backplane.close();
    },
  );

  it('does not wait on an injected pair, whatever its status', async () => {
    const client = Object.assign(new FakeRedisClient(), { status: 'connecting' });
    const subscriber = Object.assign(new FakeRedisClient(), { status: 'connecting' });
    const backplane = new RedisBackplane(
      { transport: 'redis', client, subscriber, commandTimeoutMs: 0 },
      'node-a',
      'realtime',
    );
    await backplane.connect();
    // Only the connection watch listens for `'ready'`; nothing waited on it.
    expect(client.eventListeners.get('ready')).toHaveLength(1);
    await backplane.close();
  });
});

describe('RedisBackplane close() during a SUBSCRIBE that never answers (V12-53)', () => {
  /** A module whose subscriber (the second client) holds SUBSCRIBE until released. */
  function hangingModule(): {
    module: IRedisModule;
    clients: FakeRedisClient[];
    release: () => void;
  } {
    const clients: FakeRedisClient[] = [];
    let release = (): void => undefined;
    return {
      clients,
      release: () => release(),
      module: {
        create: (): IRedisBackplaneClient => {
          const client = Object.assign(new FakeRedisClient(), { status: 'ready' });
          if (clients.length === 1) release = client.holdSubscribe();
          clients.push(client);
          return client;
        },
      },
    };
  }

  it('settles the open and force-closes the owned pair, even unbounded', async () => {
    const { module, clients } = hangingModule();
    const backplane = new RedisBackplane(
      { transport: 'redis', url: 'redis://localhost:6379', module, commandTimeoutMs: 0 },
      'node-a',
      'realtime',
    );
    let settled = false;
    const connecting = backplane.connect().then(() => {
      settled = true;
    });
    await setImmediate();
    expect(settled).toBe(false);

    await backplane.close();
    await setImmediate();
    expect(settled).toBe(true);
    await connecting;
    // Disconnected, not QUIT: the host that never answered SUBSCRIBE would not
    // answer QUIT either.
    expect(clients.map((client) => client.disconnectCount)).toEqual([1, 1]);
    expect(clients.map((client) => client.quitCount)).toEqual([0, 0]);
    expect(clients[1]!.listenerCount).toBe(0);
    expect(clients[0]!.eventListeners.get('error') ?? []).toHaveLength(1);
    clients[0]!.emitEvent('end');
    expect(clients[0]!.eventListeners.get('error') ?? []).toHaveLength(0);
  });

  it('settles for a close() at every microtask around the SUBSCRIBE', async () => {
    for (let delay = 0; delay <= 10; delay++) {
      const { module, clients } = hangingModule();
      const backplane = new RedisBackplane(
        { transport: 'redis', url: 'redis://localhost:6379', module, commandTimeoutMs: 0 },
        'node-a',
        'realtime',
      );
      let settled = false;
      const connecting = backplane.connect().then(() => {
        settled = true;
      });
      for (let tick = 0; tick < delay; tick++) await Promise.resolve();
      await backplane.close();
      await setImmediate();
      expect(settled, `close() after ${delay} microtask(s)`).toBe(true);
      await connecting;
      expect(clients.map((client) => client.disconnectCount)).toEqual([1, 1]);
    }
  });

  it('cancels an opening borrowed pair and removes its listeners', async () => {
    const client = Object.assign(new FakeRedisClient(), { status: 'ready' });
    const subscriber = Object.assign(new FakeRedisClient(), { status: 'ready' });
    subscriber.holdSubscribe();
    const backplane = new RedisBackplane(
      { transport: 'redis', client, subscriber, commandTimeoutMs: 0 },
      'node-a',
      'realtime',
    );
    const connecting = backplane.connect();
    await setImmediate();
    await backplane.close();
    await connecting;
    expect([client.disconnectCount, subscriber.disconnectCount]).toEqual([0, 0]);
    expect([client.quitCount, subscriber.quitCount]).toEqual([0, 0]);
    expect(subscriber.listenerCount).toBe(0);
    expect(subscriber.eventListeners.get('error') ?? []).toHaveLength(0);
  });

  it('handles a SUBSCRIBE that rejects after the close', async () => {
    const { module, clients, release } = hangingModule();
    const backplane = new RedisBackplane(
      { transport: 'redis', url: 'redis://localhost:6379', module, commandTimeoutMs: 0 },
      'node-a',
      'realtime',
    );
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const connecting = backplane.connect();
      await setImmediate();
      const subscriber = clients[1]!;
      subscriber.failSubscribe = new Error('Connection is closed.');
      await backplane.close();
      await connecting;
      release();
      await setImmediate();
      await setImmediate();
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('a disconnect-less owned client gets a QUIT nothing waits on', async () => {
    const clients: FakeRedisClient[] = [];
    const module: IRedisModule = {
      create: (): IRedisBackplaneClient => {
        const client = Object.assign(new FakeRedisClient(), { status: 'ready' });
        // An adapter without ioredis's synchronous close, whose QUIT fails.
        Object.defineProperty(client, 'disconnect', { value: undefined });
        client.failQuit = new Error('no answer');
        if (clients.length === 1) client.holdSubscribe();
        clients.push(client);
        return client;
      },
    };
    const backplane = new RedisBackplane(
      { transport: 'redis', url: 'redis://localhost:6379', module, commandTimeoutMs: 0 },
      'node-a',
      'realtime',
    );
    const connecting = backplane.connect();
    await setImmediate();
    await backplane.close();
    await connecting;
    expect(clients.map((client) => client.quitCount)).toEqual([1, 1]);
  });

  it('cancels at once when the close() landed before SUBSCRIBE was sent', async () => {
    let connected = (): void => undefined;
    const client = Object.assign(new FakeRedisClient(), {
      status: 'wait',
      connect: () =>
        new Promise<void>((resolve) => {
          connected = resolve;
        }),
    });
    const subscriber = Object.assign(new FakeRedisClient(), { status: 'ready' });
    subscriber.holdSubscribe();
    const backplane = new RedisBackplane(
      { transport: 'redis', client, subscriber, commandTimeoutMs: 0 },
      'node-a',
      'realtime',
    );
    const connecting = backplane.connect();
    await setImmediate();
    // The open is still in the injected client's connect(); close() lands now,
    // before any SUBSCRIBE exists to cancel.
    await backplane.close();
    connected();
    await connecting;
    expect(subscriber.listenerCount).toBe(0);
    // Nothing was sent, so the caller's connection was never subscribed.
    expect(subscriber.subscribeCalls).toBe(0);
  });

  it('unsubscribes an injected pair whose SUBSCRIBE answers after the close', async () => {
    const client = Object.assign(new FakeRedisClient(), { status: 'ready' });
    const subscriber = Object.assign(new FakeRedisClient(), { status: 'ready' });
    const answer = subscriber.holdSubscribe();
    const backplane = new RedisBackplane(
      { transport: 'redis', client, subscriber, commandTimeoutMs: 0 },
      'node-a',
      'realtime',
    );
    const connecting = backplane.connect();
    await setImmediate();
    await backplane.close();
    await connecting;
    answer();
    await setImmediate();
    expect(subscriber.subscribed).toEqual([]);
  });

  it('settles when an injected subscribe() runs close() before it returns', async () => {
    const client = Object.assign(new FakeRedisClient(), { status: 'ready' });
    const subscriber = Object.assign(new FakeRedisClient(), { status: 'ready' });
    const errorListeners = subscriber.eventListeners.get('error')?.length ?? 0;
    // Re-entrant: close() runs inside subscribe(), and the host never answers.
    Object.assign(subscriber, {
      subscribe: () => {
        void backplane.close();
        return new Promise(() => undefined);
      },
    });
    // Read by the subscribe() above only when connect() calls it.
    const backplane = new RedisBackplane(
      { transport: 'redis', client, subscriber, commandTimeoutMs: 0 },
      'node-a',
      'realtime',
    );
    let settled = false;
    void backplane.connect().then(() => {
      settled = true;
    });
    await setImmediate();
    expect(settled).toBe(true);
    expect(subscriber.listenerCount).toBe(0);
    expect(subscriber.eventListeners.get('error')?.length ?? 0).toBe(errorListeners);

    // The cancelled attempt is not memoized: a later connect() opens again.
    Object.assign(subscriber, { subscribe: () => Promise.resolve(1) });
    await backplane.connect();
    expect(subscriber.listenerCount).toBe(1);
    await backplane.close();
  });

  it('ignores an injected SUBSCRIBE that fails after the close', async () => {
    const client = Object.assign(new FakeRedisClient(), { status: 'ready' });
    const subscriber = Object.assign(new FakeRedisClient(), { status: 'ready' });
    const answer = subscriber.holdSubscribe();
    const backplane = new RedisBackplane(
      { transport: 'redis', client, subscriber, commandTimeoutMs: 0 },
      'node-a',
      'realtime',
    );
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const connecting = backplane.connect();
      await setImmediate();
      await backplane.close();
      await connecting;
      subscriber.failSubscribe = new Error('Connection is closed.');
      answer();
      await setImmediate();
      await setImmediate();
      expect(unhandled).toEqual([]);
      expect(subscriber.subscribed).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it("leaves a newer open's subscription on the same injected pair alone", async () => {
    const client = Object.assign(new FakeRedisClient(), { status: 'ready' });
    const subscriber = Object.assign(new FakeRedisClient(), { status: 'ready' });
    const answer = subscriber.holdSubscribe();
    const backplane = new RedisBackplane(
      { transport: 'redis', client, subscriber, commandTimeoutMs: 0 },
      'node-a',
      'realtime',
    );
    const first = backplane.connect();
    await setImmediate();
    await backplane.close();
    await first;
    // A second open on the same pair, waiting on the same unanswered SUBSCRIBE.
    const second = backplane.connect();
    await setImmediate();
    answer();
    await second;
    await setImmediate();
    // Both SUBSCRIBEs landed; the cancelled one must not undo the live one's.
    expect(subscriber.subscribed).toEqual(['realtime', 'realtime']);
    await backplane.close();
  });

  it("a cancelled open does not clear the next open's wait", async () => {
    const clients: FakeRedisClient[] = [];
    const module: IRedisModule = {
      create: (): IRedisBackplaneClient => {
        const client = Object.assign(new FakeRedisClient(), { status: 'ready' });
        // Every subscriber (each second client) holds SUBSCRIBE.
        if (clients.length % 2 === 1) client.holdSubscribe();
        clients.push(client);
        return client;
      },
    };
    const backplane = new RedisBackplane(
      { transport: 'redis', url: 'redis://localhost:6379', module, commandTimeoutMs: 0 },
      'node-a',
      'realtime',
    );
    const first = backplane.connect();
    await setImmediate();
    const closing = backplane.close();
    // Started before the first open's cleanup runs, so its wait is the newer one.
    const second = backplane.connect();
    await closing;
    await first;
    await setImmediate();
    expect(clients).toHaveLength(4);
    // The second open is still waiting, and a close() must still cancel it.
    await backplane.close();
    await second;
    expect(clients.map((client) => client.disconnectCount)).toEqual([1, 1, 1, 1]);
  });

  it('swallows a disconnect that throws', async () => {
    const clients: FakeRedisClient[] = [];
    const module: IRedisModule = {
      create: (): IRedisBackplaneClient => {
        const client = Object.assign(new FakeRedisClient(), { status: 'ready' });
        client.failDisconnect = new Error('already closed');
        if (clients.length === 1) client.holdSubscribe();
        clients.push(client);
        return client;
      },
    };
    const backplane = new RedisBackplane(
      { transport: 'redis', url: 'redis://localhost:6379', module, commandTimeoutMs: 0 },
      'node-a',
      'realtime',
    );
    const connecting = backplane.connect();
    await setImmediate();
    await backplane.close();
    await expect(connecting).resolves.toBeUndefined();
    expect(clients.map((client) => client.disconnectCount)).toEqual([1, 1]);
  });
});

describe('Redis frame age and publication uncertainty', () => {
  it.each([0, 100])(
    'stamps frames and applies receiver maxFrameAgeMs=%s',
    async (maxFrameAgeMs) => {
      const client = new FakeRedisClient();
      const subscriber = new FakeRedisClient();
      let now = 1;
      const warn = vi.fn();
      const backplane = new RedisBackplane(
        { transport: 'redis', client, subscriber, maxFrameAgeMs },
        'node-a',
        'frames',
        { failed: vi.fn(), succeeded: vi.fn(), warn },
        () => now,
      );
      await backplane.connect();
      await backplane.publish(FRAME);
      expect(JSON.parse(client.published[0]!.message)).toEqual({ ...FRAME, sentAtMs: 1 });
      const handler = vi.fn();
      await backplane.subscribe(handler);
      now = 1000;
      subscriber.emit('frames', JSON.stringify({ ...FRAME, sentAtMs: 1 }));
      expect(handler).toHaveBeenCalledTimes(maxFrameAgeMs === 0 ? 1 : 0);
      subscriber.emit('frames', JSON.stringify({ ...FRAME, sentAtMs: now }));
      expect(handler).toHaveBeenLastCalledWith(FRAME);
      const before = warn.mock.calls.length;
      vi.spyOn(client, 'publish').mockRejectedValueOnce(new Error('secret'));
      await expect(backplane.publish(FRAME)).rejects.toThrow('secret');
      expect(warn).toHaveBeenCalledTimes(before);
      vi.spyOn(client, 'publish').mockRejectedValueOnce(new Error('Connection is closed.'));
      await expect(backplane.publish(FRAME)).rejects.toThrow();
      expect(warn.mock.calls.at(-1)![0]).toContain('may still arrive late');
      const afterReset = warn.mock.calls.length;
      await backplane.publish(FRAME);
      vi.spyOn(client, 'publish').mockRejectedValueOnce(new Error('Command timed out'));
      await expect(backplane.publish(FRAME)).rejects.toThrow();
      expect(warn).toHaveBeenCalledTimes(afterReset + 1);
      expect(warn.mock.calls.at(-1)![0].includes('drop frames')).toBe(maxFrameAgeMs > 0);
      await backplane.close();
    },
  );
});
