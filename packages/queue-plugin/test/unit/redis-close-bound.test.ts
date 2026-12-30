/** Closing the queue's own Redis client takes at most 5 seconds, and always leaves the queue closed. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RedisQueue } from '../../src/adapters/redis-queue.ts';

type Quit = () => Promise<unknown>;

const { BuiltRedis, built, state } = vi.hoisted(() => {
  const built: { status: string; ended: boolean; listeners: number }[] = [];
  const state: { quit: () => Promise<unknown> } = { quit: () => Promise.resolve('OK') };
  class BuiltRedis {
    status = 'wait';
    ended = false;
    listeners = 0;
    constructor() {
      built.push(this);
    }
    connect(): Promise<void> {
      this.status = 'ready';
      return Promise.resolve();
    }
    ping(): Promise<string> {
      return Promise.resolve('PONG');
    }
    quit(): Promise<unknown> {
      return state.quit();
    }
    disconnect(): void {
      this.ended = true;
      this.status = 'end';
    }
    on(): void {
      this.listeners++;
    }
    off(): void {
      this.listeners--;
    }
  }
  return { BuiltRedis, built, state };
});

vi.mock('ioredis', () => ({ Redis: BuiltRedis }));

beforeEach(() => {
  built.length = 0;
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const silent: Quit = () => new Promise(() => {});
const refused: Quit = () => Promise.reject(new Error('QUIT refused'));

describe('RedisQueue.disconnect()', () => {
  it('ends a client whose QUIT is not answered after 5 seconds, and rejects', async () => {
    state.quit = silent;
    const queue = new RedisQueue({ url: 'redis://localhost:6379' });
    await queue.connect();
    const closed = queue.disconnect().then(
      () => 'closed',
      (error: Error) => error.message,
    );
    await vi.advanceTimersByTimeAsync(4_999);
    expect(built[0]!.ended).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await closed).toBe('Redis did not answer QUIT within 5000 ms');
    // A client the queue built keeps its reporter: one 'error' and one 'ready' listener.
    expect(built[0]).toMatchObject({ ended: true, listeners: 2 });
  });

  it.each([
    ['is refused', refused],
    ['is not answered', silent],
  ] as const)('leaves the queue closed when QUIT %s, and reconnects afresh', async (_how, quit) => {
    state.quit = quit;
    const queue = new RedisQueue({ url: 'redis://localhost:6379' });
    await queue.connect();
    expect(typeof queue.isHealthy).toBe('function');
    const closed = expect(queue.disconnect()).rejects.toThrow('QUIT');
    // Not connected from the start of the close, not only once it settles.
    expect(queue.isReady()).toBe(false);
    await vi.advanceTimersByTimeAsync(5_000);
    await closed;
    expect(queue.isReady()).toBe(false);
    expect(queue.isHealthy).toBeUndefined();
    expect(queue.depths).toBeUndefined();
    expect(queue.claimRenewal).toBeUndefined();
    await queue.connect();
    expect(built).toHaveLength(2);
    expect(queue.isReady()).toBe(true);
  });

  it('keeps a connection opened while the old one was closing', async () => {
    state.quit = silent;
    const queue = new RedisQueue({ url: 'redis://localhost:6379' });
    await queue.connect();
    const closed = expect(queue.disconnect()).rejects.toThrow('QUIT');
    await queue.connect();
    await vi.advanceTimersByTimeAsync(5_000);
    await closed;
    expect(built.map((client) => client.ended)).toEqual([true, false]);
    expect(queue.isReady()).toBe(true);
    expect(await queue.isHealthy?.()).toBe(true);
  });
});
