/**
 * The subscriber connection's link watch: the transport reports the link lost
 * on the client's lifecycle events, and back only once a fresh SUBSCRIBE of
 * the topic has been answered after `ready`. Driven with fake clients, one
 * case per real-client shape.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import { setImmediate } from 'node:timers/promises';
import type { RealtimeLinkChange } from '@setu-ts/common';
import { RedisBackplane } from '../../src/transports/redis-backplane.ts';
import type { IRedisBackplaneClient } from '../../src/interfaces/index.ts';

/**
 * A client pair member whose lifecycle events a test emits by hand. Its
 * `subscribe` can be held on a gate, the way a real client's SUBSCRIBE is
 * outstanding while the connection is coming back.
 */
class LifecycleClient implements IRedisBackplaneClient {
  readonly published: Array<{ channel: string; message: string }> = [];
  readonly subscribeCalls: string[] = [];
  quitCount = 0;
  disconnectCount = 0;
  /** When set, `subscribe` rejects with this and nothing is subscribed. */
  failSubscribe: Error | undefined;
  status = 'ready';
  readonly #listeners = new Map<string, Array<(channel: string, message: string) => void>>();
  #gate: Promise<void> | undefined;
  #release: (() => void) | undefined;

  /**
   * Holds every `subscribe` that has not answered yet until the returned
   * function runs, so a test can keep SUBSCRIBE outstanding.
   */
  holdSubscribe(): () => void {
    const gate = Promise.withResolvers<void>();
    this.#gate = gate.promise;
    this.#release = gate.resolve;
    return () => {
      this.#gate = undefined;
      this.#release?.();
    };
  }

  /** How many listeners are attached to an event. */
  listenerCount(event: string): number {
    return this.#listeners.get(event)?.length ?? 0;
  }

  publish(channel: string, message: string): Promise<number> {
    this.published.push({ channel, message });
    return Promise.resolve(1);
  }

  async subscribe(channel: string): Promise<unknown> {
    this.subscribeCalls.push(channel);
    if (this.#gate !== undefined) await this.#gate;
    if (this.failSubscribe !== undefined) throw this.failSubscribe;
    return 1;
  }

  unsubscribe(): Promise<unknown> {
    return Promise.resolve(0);
  }

  on(event: string, listener: (channel: string, message: string) => void): void {
    const list = this.#listeners.get(event) ?? [];
    list.push(listener);
    this.#listeners.set(event, list);
  }

  off(event: string, listener: (channel: string, message: string) => void): void {
    const list = this.#listeners.get(event);
    if (list === undefined) return;
    this.#listeners.set(
      event,
      list.filter((registered) => registered !== listener),
    );
  }

  quit(): Promise<unknown> {
    this.quitCount++;
    return Promise.resolve('OK');
  }

  disconnect(): void {
    this.disconnectCount++;
  }

  /** Emits a lifecycle event to its listeners. */
  emit(event: string, value?: unknown): void {
    for (const listener of [...(this.#listeners.get(event) ?? [])]) {
      (listener as (first: unknown, second: unknown) => void)(value, undefined);
    }
  }
}

function makePair(topic = 'frames'): {
  backplane: RedisBackplane;
  publisher: LifecycleClient;
  subscriber: LifecycleClient;
} {
  const publisher = new LifecycleClient();
  const subscriber = new LifecycleClient();
  const backplane = new RedisBackplane(
    { transport: 'redis', client: publisher, subscriber },
    'link-origin',
    topic,
  );
  return { backplane, publisher, subscriber };
}

/** Drains the promise chains of a link resubscribe. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
  await setImmediate();
}

describe('RedisBackplane link change', () => {
  it('reports nothing while nothing is lost, even on a plain ready', async () => {
    const { backplane, subscriber } = makePair();
    const changes: RealtimeLinkChange[] = [];
    backplane.onLinkChange((change) => changes.push(change));
    await backplane.connect();

    subscriber.emit('ready');
    await settle();

    expect(changes).toEqual([]);
    // Only the open's own SUBSCRIBE exists; a ready without a loss must not
    // subscribe again.
    expect(subscriber.subscribeCalls).toEqual(['frames']);
    await backplane.close();
  });

  it('reports lost once for an ioredis outage that emits close, reconnecting and end', async () => {
    const { backplane, subscriber } = makePair();
    const changes: RealtimeLinkChange[] = [];
    backplane.onLinkChange((change) => changes.push(change));
    await backplane.connect();

    subscriber.emit('close');
    subscriber.emit('reconnecting');
    subscriber.emit('end');
    await settle();

    expect(changes).toEqual([{ connected: false }]);
    await backplane.close();
  });

  it('reports lost once for a client that emits only reconnecting and end', async () => {
    const { backplane, subscriber } = makePair();
    const changes: RealtimeLinkChange[] = [];
    backplane.onLinkChange((change) => changes.push(change));
    await backplane.connect();

    subscriber.emit('reconnecting');
    subscriber.emit('end');
    await settle();

    expect(changes).toEqual([{ connected: false }]);
    await backplane.close();
  });

  it('reports back once SUBSCRIBE is answered after ready, subscribing to the topic again', async () => {
    const { backplane, subscriber } = makePair();
    const changes: RealtimeLinkChange[] = [];
    backplane.onLinkChange((change) => changes.push(change));
    await backplane.connect();

    subscriber.emit('close');
    await settle();
    expect(changes).toEqual([{ connected: false }]);

    // ioredis emits ready before its own resubscription is answered, so the
    // transport subscribes itself and waits for the answer.
    subscriber.emit('ready');
    await settle();
    expect(subscriber.subscribeCalls).toEqual(['frames', 'frames']);
    expect(changes).toEqual([{ connected: false }, { connected: true }]);

    // A further ready without a loss changes nothing and subscribes no more.
    subscriber.emit('ready');
    await settle();
    expect(changes).toEqual([{ connected: false }, { connected: true }]);
    expect(subscriber.subscribeCalls).toEqual(['frames', 'frames']);
    await backplane.close();
  });

  it('stays lost when the connection drops again while SUBSCRIBE is awaited', async () => {
    const { backplane, subscriber } = makePair();
    const changes: RealtimeLinkChange[] = [];
    backplane.onLinkChange((change) => changes.push(change));
    await backplane.connect();

    subscriber.emit('close');
    await settle();
    const release = subscriber.holdSubscribe();
    subscriber.emit('ready');
    await settle();
    // The connection drops again while that SUBSCRIBE is outstanding.
    subscriber.emit('close');
    await settle();
    release();
    await settle();

    expect(changes).toEqual([{ connected: false }]);

    // The next ready tries again and reports the return.
    subscriber.emit('ready');
    await settle();
    expect(changes).toEqual([{ connected: false }, { connected: true }]);
    await backplane.close();
  });

  it('reports back when SUBSCRIBE is answered after the command bound', async () => {
    const subscriber = new LifecycleClient();
    const backplane = new RedisBackplane(
      { transport: 'redis', client: new LifecycleClient(), subscriber, commandTimeoutMs: 5 },
      'link-origin',
      'frames',
    );
    const changes: RealtimeLinkChange[] = [];
    backplane.onLinkChange((change) => changes.push(change));
    await backplane.connect();

    subscriber.emit('close');
    const release = subscriber.holdSubscribe();
    subscriber.emit('ready');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(changes).toEqual([{ connected: false }]);
    release();
    await settle();
    expect(changes).toEqual([{ connected: false }, { connected: true }]);
    await backplane.close();
  });

  it('stays lost when SUBSCRIBE fails, and waits for the next ready', async () => {
    const { backplane, subscriber } = makePair();
    const changes: RealtimeLinkChange[] = [];
    backplane.onLinkChange((change) => changes.push(change));
    await backplane.connect();

    subscriber.emit('close');
    await settle();
    subscriber.failSubscribe = new Error('READONLY');
    subscriber.emit('ready');
    await settle();
    expect(changes).toEqual([{ connected: false }]);

    subscriber.failSubscribe = undefined;
    subscriber.emit('ready');
    await settle();
    expect(changes).toEqual([{ connected: false }, { connected: true }]);
    await backplane.close();
  });

  it('reports nothing when close() lands while SUBSCRIBE is awaited', async () => {
    const { backplane, subscriber } = makePair();
    const changes: RealtimeLinkChange[] = [];
    backplane.onLinkChange((change) => changes.push(change));
    await backplane.connect();

    subscriber.emit('close');
    await settle();
    const release = subscriber.holdSubscribe();
    subscriber.emit('ready');
    await settle();

    await backplane.close();
    release();
    await settle();
    // The close is our own doing, not a return of the link.
    expect(changes).toEqual([{ connected: false }]);
  });

  it('comes off the client on close, so later events reach nobody', async () => {
    const { backplane, subscriber } = makePair();
    const changes: RealtimeLinkChange[] = [];
    backplane.onLinkChange((change) => changes.push(change));
    await backplane.connect();
    expect(subscriber.listenerCount('ready')).toBe(2);

    await backplane.close();

    expect(subscriber.listenerCount('close')).toBe(0);
    expect(subscriber.listenerCount('reconnecting')).toBe(0);
    expect(subscriber.listenerCount('end')).toBe(0);
    expect(subscriber.listenerCount('ready')).toBe(0);

    subscriber.emit('close');
    subscriber.emit('ready');
    await settle();
    expect(changes).toEqual([]);
  });

  it('stops reporting once the handler is removed', async () => {
    const { backplane, subscriber } = makePair();
    const changes: RealtimeLinkChange[] = [];
    const off = backplane.onLinkChange((change) => changes.push(change));
    await backplane.connect();

    off();
    subscriber.emit('close');
    await settle();

    expect(changes).toEqual([]);
    await backplane.close();
  });

  it('isolates handlers: one that throws does not stop the others', async () => {
    const { backplane, subscriber } = makePair();
    const seen: boolean[] = [];
    backplane.onLinkChange(() => {
      throw new Error('first handler refuses');
    });
    backplane.onLinkChange((change) => {
      if (change.connected) return undefined;
      seen.push(change.connected);
      // A rejecting handler returns its failure; the reporter observes it.
      return Promise.reject(new Error('second handler refuses'));
    });
    await backplane.connect();

    subscriber.emit('close');
    await settle();

    expect(seen).toEqual([false]);
    await backplane.close();
  });

  it('starts every open fresh, so a stale loss is not reported back', async () => {
    const { backplane, subscriber } = makePair();
    const changes: RealtimeLinkChange[] = [];
    backplane.onLinkChange((change) => changes.push(change));
    await backplane.connect();
    subscriber.emit('close');
    await settle();
    await backplane.close();

    // The pair is the application's own, so the second open reuses it and the
    // subscription count follows both opens.
    await backplane.connect();
    subscriber.emit('ready');
    await settle();
    expect(changes).toEqual([{ connected: false }]);
    expect(subscriber.subscribeCalls).toEqual(['frames', 'frames']);

    subscriber.emit('close');
    await settle();
    expect(changes).toEqual([{ connected: false }, { connected: false }]);
    await backplane.close();
  });
});
