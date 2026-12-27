/**
 * The due time lives on the Redis server's clock: `enqueue` and `requeue`
 * measure a wait from the server's TIME and keep the carried
 * `availableAtMs` when no wait was given, `reserve` compares due selection
 * and a reclaimed lease against its own TIME read, and a client without
 * `eval` keeps the caller's clock and today's commands. The mirror of each
 * script in `FakeEvalRedisClient` moves with these tests; the live-server
 * proofs are `redis-server-clock-real.test.ts`.
 */
import { describe, expect, it } from 'vitest';
import { RedisQueue } from '../../src/adapters/redis-queue.ts';
import { FakeEvalRedisClient, FakeRedisClient } from '../fixtures/fake-ioredis-client.ts';
import type { StoredJob } from '../../src/interfaces/index.ts';

/** A stored job for `name` 'email', carried due at `availableAtMs`. */
function job(id: string, availableAtMs: number): StoredJob {
  return {
    id,
    name: 'email',
    data: { n: 1 },
    attempts: 0,
    maxAttempts: 3,
    availableAtMs,
  };
}

describe('the wait reaches the scripts as ARGV', () => {
  it('enqueue passes the wait as the last ARGV, empty when none was given', async () => {
    const client = new FakeEvalRedisClient();
    const queue = new RedisQueue({ client });
    await queue.connect();
    await queue.enqueue(job('w', 100), 500);
    expect(client.evals.at(-1)!.at(-1)).toBe(500);
    await queue.enqueue(job('none', 100));
    expect(client.evals.at(-1)!.at(-1)).toBe('');
    await queue.disconnect();
  });

  it('requeue passes the wait as the last ARGV, empty when none was given', async () => {
    const client = new FakeEvalRedisClient();
    const queue = new RedisQueue({ client });
    await queue.connect();
    await queue.enqueue(job('r', 100));
    const [leased] = await queue.reserve('email', 1, 100);
    await queue.requeue('email', 'r', 200, 1, leased.claimToken, 300);
    expect(client.evals.at(-1)!.at(-1)).toBe(300);
    // A second delivery settles without a wait: the ARGV is empty again.
    client.serverNowMs = 400;
    const [second] = await queue.reserve('email', 1, 100);
    await queue.requeue('email', 'r', 250, 2, second.claimToken);
    expect(client.evals.at(-1)!.at(-1)).toBe('');
    await queue.disconnect();
  });
});

describe('the due time on the server clock (eval present)', () => {
  it('a wait of 0 is due at once and is not treated as no wait', async () => {
    const client = new FakeEvalRedisClient();
    const queue = new RedisQueue({ client });
    await queue.connect();
    // The carried time is far out; the wait of 0 decides, so the reserve's
    // own nowMs argument is deliberately absurd.
    await queue.enqueue(job('zero', 1_000_000), 0);
    expect((await queue.reserve('email', 1, 9_999_999)).map((j) => j.id)).toEqual(['zero']);
    await queue.disconnect();
  });

  it('without a wait the carried availableAtMs decides', async () => {
    const client = new FakeEvalRedisClient();
    const queue = new RedisQueue({ client });
    await queue.connect();
    await queue.enqueue(job('carried', 1_500));
    client.serverNowMs = 1_499;
    expect(await queue.reserve('email', 1, 9_999_999)).toEqual([]);
    client.serverNowMs = 1_500;
    expect((await queue.reserve('email', 1, 9_999_999)).map((j) => j.id)).toEqual(['carried']);
    await queue.disconnect();
  });

  it('a requeued wait of 300 ms is scored from the server clock, not the carried time', async () => {
    const client = new FakeEvalRedisClient();
    const queue = new RedisQueue({ client });
    await queue.connect();
    await queue.enqueue(job('again', 100));
    const [leased] = await queue.reserve('email', 1, 100);
    // The carried requeue time is far out; the wait of 300 decides.
    await queue.requeue('email', 'again', 50_000, 2, leased.claimToken, 300);
    expect(client.calls.filter((c) => c.method === 'zadd').at(-1)?.args).toEqual([
      'queue:email:ready',
      400,
      'again',
    ]);
    client.serverNowMs = 399;
    expect(await queue.reserve('email', 1, 9_999_999)).toEqual([]);
    client.serverNowMs = 400;
    const [second] = await queue.reserve('email', 1, 9_999_999);
    expect(second).toMatchObject({ id: 'again', attempts: 2 });
    await queue.disconnect();
  });

  it('a requeue without a wait keeps the carried availableAtMs as the score', async () => {
    const client = new FakeEvalRedisClient();
    const queue = new RedisQueue({ client });
    await queue.connect();
    await queue.enqueue(job('kept', 100));
    const [leased] = await queue.reserve('email', 1, 100);
    await queue.requeue('email', 'kept', 2_000, 2, leased.claimToken);
    expect(client.calls.filter((c) => c.method === 'zadd').at(-1)?.args).toEqual([
      'queue:email:ready',
      2_000,
      'kept',
    ]);
    client.serverNowMs = 1_999;
    expect(await queue.reserve('email', 1, 9_999_999)).toEqual([]);
    client.serverNowMs = 2_000;
    expect((await queue.reserve('email', 1, 9_999_999)).map((j) => j.id)).toEqual(['kept']);
    await queue.disconnect();
  });

  it('a reclaimed lease is rescored from the server clock, not the caller nowMs', async () => {
    const client = new FakeEvalRedisClient();
    const queue = new RedisQueue({ client, visibilityTimeoutMs: 3_000 });
    await queue.connect();
    await queue.enqueue(job('lease', 0));
    // The first reserve runs on the server's clock; the caller's nowMs is
    // deliberately absurd.
    await queue.reserve('email', 1, 999_999);
    client.serverNowMs = 3_100;
    const [second] = await queue.reserve('email', 1, 999_999);
    expect(second).toMatchObject({ id: 'lease', attempts: 2 });
    const zadds = client.calls.filter((c) => c.method === 'zadd');
    // zadds[0] is the enqueue, zadds[1] the first lease. The reclaim then
    // rescored the job to the server's TIME, and the new lease deadline is
    // the server's TIME plus the lease length.
    expect(zadds[2]?.args).toEqual(['queue:email:ready', 3_100, 'lease']);
    expect(zadds[3]?.args).toEqual(['queue:email:processing', 6_100, 'lease']);
    await queue.disconnect();
  });

  it('the first record state follows the wait, not the carried time', async () => {
    const client = new FakeEvalRedisClient();
    const queue = new RedisQueue({ client });
    await queue.connect();
    await queue.enqueue(job('now', 999_999), 0);
    expect(await client.hget('queue:email:record:now', 'state')).toBe('waiting');
    await queue.enqueue(job('wait', 0), 500);
    expect(await client.hget('queue:email:record:wait', 'state')).toBe('delayed');
    await queue.disconnect();
  });
});

describe("a client without eval keeps the caller's clock and today's commands", () => {
  it('enqueue, reserve and requeue send exactly the commands they always sent', async () => {
    const client = new FakeRedisClient();
    const queue = new RedisQueue({ client });
    await queue.connect();
    // calls[0] is the connect itself; everything below starts after it.
    const carried = 1_500;
    const payload = JSON.stringify(job('kept', carried));
    // A wait given to a client without eval reaches no command.
    await queue.enqueue(job('kept', carried), 500);
    expect(client.calls.slice(1)).toEqual([
      { method: 'hset', args: ['queue:email:jobs', 'kept', payload] },
      { method: 'zadd', args: ['queue:email:ready', carried, 'kept'] },
    ]);

    await queue.reserve('email', 2, 1_500);
    expect(client.calls.slice(3)).toEqual([
      { method: 'zrangebyscore', args: ['queue:email:ready', '-inf', 1_500, 'LIMIT', 0, 2] },
      { method: 'zrem', args: ['queue:email:ready', 'kept'] },
      { method: 'zadd', args: ['queue:email:processing', 1_500, 'kept'] },
      { method: 'hget', args: ['queue:email:jobs', 'kept'] },
    ]);

    await queue.requeue('email', 'kept', 2_000, 2, undefined, 400);
    expect(client.calls.slice(7)).toEqual([
      { method: 'hget', args: ['queue:email:jobs', 'kept'] },
      {
        method: 'hset',
        args: [
          'queue:email:jobs',
          'kept',
          JSON.stringify({ ...job('kept', carried), attempts: 2, availableAtMs: 2_000 }),
        ],
      },
      { method: 'zrem', args: ['queue:email:processing', 'kept'] },
      { method: 'zadd', args: ['queue:email:ready', 2_000, 'kept'] },
    ]);
    await queue.disconnect();
  });
});
