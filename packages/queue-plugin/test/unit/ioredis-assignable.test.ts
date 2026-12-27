/**
 * A real ioredis client is assignable to the queue's client option without a
 * cast. The assertion is compile-time; `pnpm run check` refuses a drift.
 */
import { describe, expect, it } from 'vitest';
import { Redis } from 'ioredis';
import type { IRedisQueueClient } from '../../src/interfaces/index.ts';

describe('ioredis assignability to the queue client option', () => {
  it('accepts new Redis() without a cast', () => {
    const redis = new Redis({ lazyConnect: true });
    const client: IRedisQueueClient = redis;
    expect(typeof client.quit).toBe('function');
    redis.disconnect();
  });
});
