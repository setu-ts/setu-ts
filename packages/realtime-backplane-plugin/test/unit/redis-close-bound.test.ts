/** Closing the Redis transport ends within a limit, also without a command timeout. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RedisBackplane } from '../../src/transports/redis-backplane.ts';
import type {
  IRedisBackplaneClient,
  IRedisModule,
  RedisBackplaneOptions,
} from '../../src/interfaces/index.ts';

type Command = 'unsubscribe' | 'quit';

class FakeRedis implements IRedisBackplaneClient {
  status = 'ready';
  readonly silent = new Set<Command>();
  readonly calls: string[] = [];

  #answer(command: Command): Promise<unknown> {
    this.calls.push(command);
    return this.silent.has(command) ? new Promise(() => {}) : Promise.resolve('OK');
  }
  unsubscribe(): Promise<unknown> {
    return this.#answer('unsubscribe');
  }
  quit(): Promise<unknown> {
    return this.#answer('quit');
  }
  subscribe(): Promise<unknown> {
    return Promise.resolve(1);
  }
  publish(): Promise<number> {
    return Promise.resolve(1);
  }
  disconnect(): void {
    this.calls.push('disconnect');
    this.status = 'end';
  }
  on(): void {}
  off(): void {}
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

/** An open transport without a command timeout, over a built or a given pair. */
async function open(own: 'built' | 'given') {
  const publisher = new FakeRedis();
  const subscriber = new FakeRedis();
  const pair = [publisher, subscriber];
  const module: IRedisModule = { create: () => pair.shift()! };
  const base = { transport: 'redis', commandTimeoutMs: 0 } as const;
  const options: RedisBackplaneOptions =
    own === 'built'
      ? { ...base, url: 'redis://localhost:6379', module }
      : { ...base, client: publisher, subscriber };
  const backplane = new RedisBackplane(options, 'a', 'realtime');
  await backplane.connect();
  const close = () =>
    backplane.close().then(
      () => 'closed',
      (error: Error) => error.message,
    );
  return { publisher, subscriber, close };
}

describe('RedisBackplane.close()', () => {
  it('ends both clients when neither answers QUIT', async () => {
    const { publisher, subscriber, close } = await open('built');
    publisher.silent.add('quit');
    subscriber.silent.add('quit');
    const closed = close();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await closed).toBe('Redis did not answer QUIT within 5000 ms');
    expect(subscriber.calls).toEqual(['unsubscribe', 'quit', 'disconnect']);
    expect(publisher.calls).toEqual(['quit', 'disconnect']);
  });

  it.each(['built', 'given'] as const)(
    'stops waiting for UNSUBSCRIBE after 5 seconds (%s pair)',
    async (own) => {
      const { subscriber, close } = await open(own);
      subscriber.silent.add('unsubscribe');
      let outcome: string | undefined;
      void close().then((result) => (outcome = result));
      await vi.advanceTimersByTimeAsync(4_999);
      expect(outcome).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(outcome).toBe('Redis did not answer UNSUBSCRIBE within 5000 ms');
      expect(subscriber.calls).toEqual(own === 'built' ? ['unsubscribe', 'quit'] : ['unsubscribe']);
    },
  );

  it('disconnects a reconnecting client without a QUIT', async () => {
    const { publisher, close } = await open('built');
    publisher.status = 'reconnecting';
    expect(await close()).toBe('closed');
    expect(publisher.calls).toEqual(['disconnect']);
  });
});
