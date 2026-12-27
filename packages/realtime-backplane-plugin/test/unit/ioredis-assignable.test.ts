/**
 * A real ioredis client is assignable to the backplane's client and subscriber
 * options without a cast. The assertion is compile-time; `pnpm run check`
 * refuses a drift.
 */
import { describe, expect, it } from 'vitest';
import { Redis } from 'ioredis';
import type { RedisBackplaneOptions } from '../../src/interfaces/index.ts';

describe('ioredis assignability to the backplane client options', () => {
  it('accepts new Redis() without a cast', () => {
    const redis = new Redis({ lazyConnect: true });
    const options: Pick<RedisBackplaneOptions, 'client' | 'subscriber'> = {
      client: redis,
      subscriber: redis,
    };
    expect(options.client).toBe(options.subscriber);
    redis.disconnect();
  });
});
