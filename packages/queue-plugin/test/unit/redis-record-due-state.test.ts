/**
 * The record fields the Redis scripts write while a job waits: every record
 * carries the job's due time on the server's clock as `dueAt`, the state
 * `delayed` while that time is ahead of the server's clock and `waiting`
 * once it is not, and the number of runs already started — a put-back that
 * names the attempt coming next counts none of its own, and never below
 * zero. The record read answers `waiting` for a `delayed` record whose due
 * time has come, and reads a record without a usable due time exactly as it
 * was written.
 */
import { describe, expect, it } from 'vitest';
import { RedisQueue } from '../../src/adapters/redis-queue.ts';
import { FakeEvalRedisClient } from '../fixtures/fake-ioredis-client.ts';
import type { StoredJob } from '../../src/interfaces/index.ts';

const NAME = 'email';

const job = (availableAtMs: number): StoredJob => ({
  id: 'j1',
  name: NAME,
  data: {},
  attempts: 0,
  maxAttempts: 3,
  availableAtMs,
});

describe('the record fields the enqueue writes', () => {
  it('a wait of 500 records the due time on the server clock and delayed', async () => {
    const client = new FakeEvalRedisClient();
    const queue = new RedisQueue({ client });
    await queue.connect();
    await queue.enqueue(job(50_000), 500);
    expect(await client.hget('queue:email:record:j1', 'dueAt')).toBe('600');
    expect(await client.hget('queue:email:record:j1', 'state')).toBe('delayed');
    await queue.disconnect();
  });

  it('a wait of 0 records the server now as the due time and waiting', async () => {
    const client = new FakeEvalRedisClient();
    const queue = new RedisQueue({ client });
    await queue.connect();
    await queue.enqueue(job(999_999), 0);
    expect(await client.hget('queue:email:record:j1', 'dueAt')).toBe('100');
    expect(await client.hget('queue:email:record:j1', 'state')).toBe('waiting');
    await queue.disconnect();
  });

  it('without a wait the carried time is the due time', async () => {
    const client = new FakeEvalRedisClient();
    const queue = new RedisQueue({ client });
    await queue.connect();
    await queue.enqueue(job(1_500));
    expect(await client.hget('queue:email:record:j1', 'dueAt')).toBe('1500');
    expect(await client.hget('queue:email:record:j1', 'state')).toBe('delayed');
    await queue.disconnect();
  });
});

describe('the record fields a requeue writes', () => {
  it('a wait of 0 records waiting and the started runs, never below zero', async () => {
    const client = new FakeEvalRedisClient();
    const queue = new RedisQueue({ client });
    await queue.connect();
    await queue.enqueue(job(100));
    const [leased] = await queue.reserve(NAME, 1, 100);
    if (leased === undefined) throw new Error('the job was not leased');
    // The caller names the attempt that comes next: the second.
    await queue.requeue(NAME, 'j1', 999_999, 2, leased.claimToken, 0);
    expect(await client.hget('queue:email:record:j1', 'state')).toBe('waiting');
    expect(await client.hget('queue:email:record:j1', 'attempts')).toBe('1');
    expect(await client.hget('queue:email:record:j1', 'dueAt')).toBe('100');
    await queue.disconnect();
  });

  it('a put-back before the first run records zero attempts', async () => {
    const client = new FakeEvalRedisClient();
    const queue = new RedisQueue({ client });
    await queue.connect();
    await queue.enqueue(job(100));
    const [leased] = await queue.reserve(NAME, 1, 100);
    if (leased === undefined) throw new Error('the job was not leased');
    await queue.requeue(NAME, 'j1', 999_999, 0, leased.claimToken, 0);
    expect(await client.hget('queue:email:record:j1', 'attempts')).toBe('0');
    await queue.disconnect();
  });

  it('a wait above zero records delayed and the due time on the server clock', async () => {
    const client = new FakeEvalRedisClient();
    const queue = new RedisQueue({ client });
    await queue.connect();
    await queue.enqueue(job(100));
    const [leased] = await queue.reserve(NAME, 1, 100);
    if (leased === undefined) throw new Error('the job was not leased');
    // The carried time is far out; the wait decides.
    await queue.requeue(NAME, 'j1', 999_999, 3, leased.claimToken, 300);
    expect(await client.hget('queue:email:record:j1', 'state')).toBe('delayed');
    expect(await client.hget('queue:email:record:j1', 'attempts')).toBe('2');
    expect(await client.hget('queue:email:record:j1', 'dueAt')).toBe('400');
    await queue.disconnect();
  });

  it('without a wait the carried time decides the state and the due time', async () => {
    const client = new FakeEvalRedisClient();
    const queue = new RedisQueue({ client });
    await queue.connect();
    await queue.enqueue(job(100));
    const [leased] = await queue.reserve(NAME, 1, 100);
    if (leased === undefined) throw new Error('the job was not leased');
    await queue.requeue(NAME, 'j1', 1_000_000, 2, leased.claimToken);
    expect(await client.hget('queue:email:record:j1', 'state')).toBe('delayed');
    expect(await client.hget('queue:email:record:j1', 'dueAt')).toBe('1000000');
    client.serverNowMs = 1_000_000;
    const [second] = await queue.reserve(NAME, 1, 100);
    if (second === undefined) throw new Error('the job was not leased');
    await queue.requeue(NAME, 'j1', 500, 3, second.claimToken);
    expect(await client.hget('queue:email:record:j1', 'state')).toBe('waiting');
    expect(await client.hget('queue:email:record:j1', 'dueAt')).toBe('500');
    await queue.disconnect();
  });
});

describe('the record read and a due time', () => {
  it.each([undefined, null, 5, {}])('returns no record for the non-string id %j', async (id) => {
    const queue = new RedisQueue({ client: new FakeEvalRedisClient() });
    await queue.connect();
    try {
      await expect(queue.getJobRecord!(NAME, id as string)).resolves.toBeNull();
    } finally {
      await queue.disconnect();
    }
  });

  it('returns no record for an unknown string id', async () => {
    const queue = new RedisQueue({ client: new FakeEvalRedisClient() });
    await queue.connect();
    try {
      await expect(queue.getJobRecord!(NAME, 'unknown')).resolves.toBeNull();
    } finally {
      await queue.disconnect();
    }
  });

  it('a delayed record whose due time has come reads waiting', async () => {
    const client = new FakeEvalRedisClient();
    const queue = new RedisQueue({ client });
    await queue.connect();
    await client.hset('queue:email:record:j1', 'state', 'delayed');
    await client.hset('queue:email:record:j1', 'dueAt', '1000');
    client.serverNowMs = 1_000;
    const recordOf = queue.getJobRecord;
    if (recordOf === undefined) throw new Error('records are kept on this client');
    const record = await recordOf(NAME, 'j1');
    expect(record?.state).toBe('waiting');
    // The due time is not part of the record a caller reads.
    expect(record && Object.hasOwn(record, 'dueAt')).toBe(false);
    await queue.disconnect();
  });

  it('a delayed record whose due time is ahead reads delayed', async () => {
    const client = new FakeEvalRedisClient();
    const queue = new RedisQueue({ client });
    await queue.connect();
    await client.hset('queue:email:record:j1', 'state', 'delayed');
    await client.hset('queue:email:record:j1', 'dueAt', '1000');
    client.serverNowMs = 999;
    const recordOf = queue.getJobRecord;
    if (recordOf === undefined) throw new Error('records are kept on this client');
    expect((await recordOf(NAME, 'j1'))?.state).toBe('delayed');
    await queue.disconnect();
  });

  it.each([
    ['a record without a due time', {}],
    ['a due time that is no number', { dueAt: 'not-a-number' }],
  ])('%s reads with the state it carries', async (_label, fields) => {
    const client = new FakeEvalRedisClient();
    const queue = new RedisQueue({ client });
    await queue.connect();
    await client.hset('queue:email:record:j1', 'state', 'delayed');
    for (const [field, value] of Object.entries(fields)) {
      await client.hset('queue:email:record:j1', field, String(value));
    }
    client.serverNowMs = 5_000;
    const recordOf = queue.getJobRecord;
    if (recordOf === undefined) throw new Error('records are kept on this client');
    expect((await recordOf(NAME, 'j1'))?.state).toBe('delayed');
    await queue.disconnect();
  });
});
