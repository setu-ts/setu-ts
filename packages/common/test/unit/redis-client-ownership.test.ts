import { describe, expect, it, vi } from 'vitest';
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
});
