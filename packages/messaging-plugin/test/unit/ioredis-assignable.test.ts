import { describe, expect, it } from 'vitest';
import { Redis } from 'ioredis';
import type { IRedisStreamsClient } from '../../src/interfaces/index.ts';

describe('ioredis assignability', () => {
  it('accepts an ioredis client without a cast', () => {
    const client: IRedisStreamsClient = new Redis({ lazyConnect: true });
    expect(typeof client.xreadgroup).toBe('function');
  });
});
