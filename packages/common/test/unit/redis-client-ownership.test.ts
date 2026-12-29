import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  closeOwnedRedisClient,
  closesGivenRedisClient,
  fromNodeRedis,
  openGivenRedisClient,
} from '../../src/index.ts';
import { nodeRedisFake } from '../fixtures/node-redis-fake.ts';

describe('closesGivenRedisClient', () => {
  it('is false for a client the application created', () => {
    expect(closesGivenRedisClient({ status: 'ready' })).toBe(false);
    expect(closesGivenRedisClient(fromNodeRedis(nodeRedisFake()))).toBe(false);
  });

  it('is true for an adapter that creates its own client, and for its duplicate', () => {
    const adapter = fromNodeRedis(() => nodeRedisFake());
    expect(closesGivenRedisClient(adapter)).toBe(true);
    expect(closesGivenRedisClient(adapter.duplicate!())).toBe(true);
  });

  it('reads the mark another installed copy of the package set', () => {
    const other = Object.defineProperty(
      {},
      Symbol.for('@setu-ts/common.redis.created-by-factory'),
      { value: true },
    );
    expect(closesGivenRedisClient(other)).toBe(true);
  });
});

describe('closeOwnedRedisClient', () => {
  const refused = (): Promise<unknown> => Promise.reject(new Error('EPIPE'));
  const answered = (): Promise<unknown> => Promise.resolve('OK');

  it.each([
    ['an open client that answers', true, answered, ['quit'], undefined],
    ['an open client that refuses', true, refused, ['quit', 'disconnect'], 'EPIPE'],
    ['a client that was never open', false, answered, ['disconnect'], undefined],
  ])('closes %s', async (_name, opened, reply, expected, failure) => {
    const calls: string[] = [];
    const client = {
      quit(): Promise<unknown> {
        calls.push('quit');
        return reply();
      },
      disconnect(): void {
        expect(this).toBe(client);
        calls.push('disconnect');
      },
    };
    const closing = closeOwnedRedisClient(client, opened);
    if (failure === undefined) await expect(closing).resolves.toBeUndefined();
    else await expect(closing).rejects.toThrow(failure);
    expect(calls).toEqual(expected);
  });

  it.each([
    ['wait', false],
    ['connecting', false],
    ['connect', false],
    ['ready', true],
    ['reconnecting', false],
    [undefined, true],
  ])('reads from the status %s whether the client is open: %s', async (status, open) => {
    const client = { status, quit: vi.fn(answered), disconnect: vi.fn() };
    for (const opened of [undefined, true]) {
      vi.clearAllMocks();
      await closeOwnedRedisClient(client, opened);
      expect(client.quit).toHaveBeenCalledTimes(open ? 1 : 0);
      expect(client.disconnect).toHaveBeenCalledTimes(open ? 0 : 1);
    }
  });

  it.each([true, false])('sends QUIT when there is no disconnect(), opened: %s', async (opened) => {
    const quit = vi.fn(answered);
    await closeOwnedRedisClient({ quit }, opened);
    expect(quit).toHaveBeenCalledOnce();
    await expect(closeOwnedRedisClient({ quit: refused }, opened)).rejects.toThrow('EPIPE');
  });
});

describe('closeOwnedRedisClient on a server that does not answer', () => {
  const silent = (): Promise<unknown> => new Promise(() => {});

  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('ends the client after 5 seconds and rejects', async () => {
    const client = { quit: vi.fn(silent), disconnect: vi.fn() };
    const closing = closeOwnedRedisClient(client, true);
    const outcome = expect(closing).rejects.toThrow('did not answer QUIT within 5000 ms');
    await vi.advanceTimersByTimeAsync(4_999);
    expect(client.disconnect).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await outcome;
    expect(client.disconnect).toHaveBeenCalledOnce();
  });

  it('rejects after 5 seconds when there is no disconnect()', async () => {
    const outcome = expect(closeOwnedRedisClient({ quit: silent })).rejects.toThrow('5000 ms');
    await vi.advanceTimersByTimeAsync(5_000);
    await outcome;
  });

  it('takes the time limit and the timers of the caller', async () => {
    const client = { quit: vi.fn(silent), disconnect: vi.fn() };
    const due: [() => void, number][] = [];
    const timing = {
      setTimer: (fn: () => void, ms: number) => due.push([fn, ms]),
      clearTimer: vi.fn(),
    };
    const outcome = expect(
      closeOwnedRedisClient(client, true, { timeoutMs: 1_000, timing }),
    ).rejects.toThrow('did not answer QUIT within 1000 ms');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(client.disconnect).not.toHaveBeenCalled();
    expect(due.map(([, ms]) => ms)).toEqual([1_000]);
    due[0]![0]();
    await outcome;
    expect(client.disconnect).toHaveBeenCalledOnce();
  });

  it('survives a QUIT that is refused after the client was ended', async () => {
    let refuse: (error: Error) => void = () => {};
    const quit = () => new Promise((_resolve, reject) => void (refuse = reject));
    const client = { quit, disconnect: vi.fn(() => refuse(new Error('Connection is closed.'))) };
    const outcome = expect(closeOwnedRedisClient(client, true)).rejects.toThrow('5000 ms');
    await vi.advanceTimersByTimeAsync(5_000);
    await outcome;
    expect(client.disconnect).toHaveBeenCalledOnce();
  });

  it('reports the QUIT failure when disconnect() throws too', async () => {
    const client = {
      quit: () => Promise.reject(new Error('QUIT refused')),
      disconnect: () => {
        throw new Error('already ended');
      },
    };
    await expect(closeOwnedRedisClient(client)).rejects.toThrow('QUIT refused');
  });

  it('leaves no timer behind once QUIT was answered', async () => {
    await closeOwnedRedisClient({ quit: () => Promise.resolve('OK') });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('openGivenRedisClient', () => {
  it.each(['connecting', 'connect', 'ready', 'reconnecting', 'close', 'end'])(
    'leaves a client whose status is %s alone',
    async (status) => {
      const connect = vi.fn(() => Promise.reject(new Error('already connecting')));
      await openGivenRedisClient({ status, connect });
      expect(connect).not.toHaveBeenCalled();
    },
  );

  it.each([{ status: 'wait' }, {}])('opens a client that is not open yet: %j', async (state) => {
    const client = {
      ...state,
      opened: false,
      connect(): Promise<void> {
        this.opened = true;
        return Promise.resolve();
      },
    };
    await openGivenRedisClient(client);
    expect(client.opened).toBe(true);
  });

  it('accepts a client without connect() and passes a connect() failure on', async () => {
    await expect(openGivenRedisClient({ status: 'wait' })).resolves.toBeUndefined();
    const refused = new Error('refused');
    await expect(
      openGivenRedisClient({ status: 'wait', connect: () => Promise.reject(refused) }),
    ).rejects.toBe(refused);
  });

  it('opens an unopened node-redis client once', async () => {
    const raw = nodeRedisFake();
    const adapter = fromNodeRedis(raw);
    await openGivenRedisClient(adapter);
    await openGivenRedisClient(adapter);
    expect(raw.connect).toHaveBeenCalledTimes(1);
  });

  it('refuses through the client when a factory-made adapter has ended', async () => {
    const adapter = fromNodeRedis(() => nodeRedisFake());
    adapter.disconnect();
    expect(adapter.status).toBe('end');
    await expect(openGivenRedisClient(adapter)).rejects.toThrow('The client is closed');
  });

  it('never reopens an ended adapter around a client the application created', async () => {
    const raw = nodeRedisFake();
    const adapter = fromNodeRedis(raw);
    adapter.disconnect();
    await expect(openGivenRedisClient(adapter)).resolves.toBeUndefined();
    expect(raw.connect).not.toHaveBeenCalled();
  });
});
