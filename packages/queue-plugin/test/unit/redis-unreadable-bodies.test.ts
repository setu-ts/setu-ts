/**
 * A stored body that no reader accepts never reaches a processor: the
 * reserve hands the readable rows of its batch over and sets every
 * unreadable row aside under its own claim — bytes unchanged, lease, claim,
 * stall count and start-rate entry dropped, record finished as `failed` —
 * with one warning per job whose text carries the job's name and id and
 * nothing from the body. A failed set-aside is reported and the row comes
 * back when its lease runs out. The same treatment applies on the fallback
 * path without `eval`, and to a body that turned unreadable while a delivery
 * was running it.
 */
import { describe, expect, it } from 'vitest';
import { RedisQueue } from '../../src/adapters/redis-queue.ts';
import { RESERVE_SCRIPT, SET_ASIDE_SCRIPT } from '../../src/adapters/redis-queue-scripts.ts';
import { StaleClaimError } from '../../src/errors.ts';
import { FakeEvalRedisClient, FakeRedisClient } from '../fixtures/fake-ioredis-client.ts';
import type { IRedisQueueClient, StoredJob } from '../../src/interfaces/index.ts';

const NAME = 'resize';
const unreadableBody = '{"id":"bad","name":"resize","da';

/** A readable stored job for `name`, due at once. */
function job(id: string): StoredJob {
  return { id, name: NAME, data: { n: 1 }, attempts: 0, maxAttempts: 3, availableAtMs: 0 };
}

/** Seeds one stored body as due, the way a producer would have written it. */
async function seedDue(client: FakeRedisClient, id: string, raw: string): Promise<void> {
  await client.hset(`queue:${NAME}:jobs`, id, raw);
  await client.zadd(`queue:${NAME}:ready`, 0, id);
}

describe('an unreadable body on the script path', () => {
  it('is set aside with its bytes unchanged, and the good row of its batch is returned', async () => {
    const client = new FakeEvalRedisClient();
    const warnings: string[] = [];
    const queue = new RedisQueue({ client, reportWarning: (message) => warnings.push(message) });
    await queue.connect();
    await seedDue(client, 'bad', unreadableBody);
    await seedDue(client, 'good', JSON.stringify(job('good')));

    const leased = await queue.reserve<{ n: number }>(NAME, 5, 100);
    expect(leased.map((j) => j.id)).toEqual(['good']);
    expect(leased[0]?.data).toEqual({ n: 1 });

    expect(await client.zrangebyscore(`queue:${NAME}:dead`, '-inf', '+inf')).toEqual(['bad']);
    expect(await client.hget(`queue:${NAME}:jobs`, 'bad')).toBe(unreadableBody);
    // The delivered job is leased; the set-aside row is out of processing.
    expect(await client.zrangebyscore(`queue:${NAME}:processing`, '-inf', '+inf')).toEqual([
      'good',
    ]);
    expect(await client.hget(`queue:${NAME}:claims`, 'bad')).toBeNull();
    expect(await client.hget(`queue:${NAME}:stalls`, 'bad')).toBeNull();
    expect(await client.hget(`queue:${NAME}:record:bad`, 'state')).toBe('failed');

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toBe(
      `RedisQueue: the stored body of job "bad" on ${JSON.stringify(NAME)} ` +
        'is not a readable job; the job was set aside in the dead set',
    );

    // A second reserve does not return it.
    expect(await queue.reserve(NAME, 5, 100)).toEqual([]);
    await queue.disconnect();
  });

  it('with a retention, the bytes move into the dead-jobs hash', async () => {
    const client = new FakeEvalRedisClient();
    const queue = new RedisQueue({ client, deadLetterTtlMs: 60_000 });
    await queue.connect();
    await seedDue(client, 'bad', unreadableBody);
    expect(await queue.reserve(NAME, 5, 100)).toEqual([]);
    expect(await client.hget(`queue:${NAME}:dead-jobs`, 'bad')).toBe(unreadableBody);
    expect(await client.hget(`queue:${NAME}:jobs`, 'bad')).toBeNull();
    expect(await client.zrangebyscore(`queue:${NAME}:dead`, '-inf', '+inf')).toEqual(['bad']);
    await queue.disconnect();
  });

  it('two readable rows and one unreadable row: both readable rows are returned', async () => {
    const client = new FakeEvalRedisClient();
    const queue = new RedisQueue({ client });
    await queue.connect();
    await seedDue(client, 'bad', unreadableBody);
    await seedDue(client, 'good-1', JSON.stringify(job('good-1')));
    await seedDue(client, 'good-2', JSON.stringify(job('good-2')));
    const leased = await queue.reserve(NAME, 10, 100);
    expect(leased.map((j) => j.id).sort()).toEqual(['good-1', 'good-2']);
    expect(await client.zrangebyscore(`queue:${NAME}:dead`, '-inf', '+inf')).toEqual(['bad']);
    await queue.disconnect();
  });

  it('a body that vanished leaves nothing behind', async () => {
    const client = new FakeEvalRedisClient();
    const queue = new RedisQueue({ client });
    await queue.connect();
    await client.zadd(`queue:${NAME}:ready`, 0, 'vanished');
    expect(await queue.reserve(NAME, 5, 100)).toEqual([]);
    expect(await client.zrangebyscore(`queue:${NAME}:processing`, '-inf', '+inf')).toEqual([]);
    expect(await client.hget(`queue:${NAME}:claims`, 'vanished')).toBeNull();
    await queue.disconnect();
  });
});

describe('a set-aside that fails', () => {
  /**
   * Delegates every command to the fake but makes the given scripts
   * explode — the shape of a client whose script call fails. The fake's
   * methods read private fields, so every delegation goes through
   * `apply(client, …)` rather than through a derived object.
   */
  function breaking(
    client: FakeEvalRedisClient,
    failing: ReadonlySet<string> = new Set([SET_ASIDE_SCRIPT]),
  ): IRedisQueueClient {
    const commands = [
      'zadd',
      'zrangebyscore',
      'zrem',
      'hset',
      'hget',
      'hdel',
      'del',
      'quit',
      'connect',
      'ping',
      'zcard',
      'expire',
    ];
    const delegate: Record<string, unknown> = {};
    for (const key of commands) {
      const method = (client as unknown as Record<string, unknown>)[key];
      if (typeof method === 'function') {
        delegate[key] = (...args: unknown[]) =>
          (method as (...a: unknown[]) => unknown).apply(client, args);
      }
    }
    const evaluate = (client as unknown as Record<string, unknown>)['eval'] as (
      ...a: unknown[]
    ) => Promise<unknown>;
    delegate['eval'] = async (script: string, ...rest: unknown[]) => {
      if (failing.has(script)) throw new Error('script exploded');
      return await evaluate.apply(client, [script, ...rest]);
    };
    return delegate as unknown as IRedisQueueClient;
  }

  it('is reported once, the good rows are returned, and the row comes back after its lease', async () => {
    const client = new FakeEvalRedisClient();
    const warnings: string[] = [];
    const queue = new RedisQueue({
      client: breaking(client),
      reportWarning: (message) => warnings.push(message),
      visibilityTimeoutMs: 1_000,
    });
    await queue.connect();
    await seedDue(client, 'bad', unreadableBody);
    await seedDue(client, 'good', JSON.stringify(job('good')));

    const leased = await queue.reserve(NAME, 5, 100);
    expect(leased.map((j) => j.id)).toEqual(['good']);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toBe(
      `RedisQueue: setting aside the unreadable body of job "bad" on ${JSON.stringify(NAME)} ` +
        'failed; it stays leased and is tried again when its lease runs out',
    );
    expect(await client.zrangebyscore(`queue:${NAME}:dead`, '-inf', '+inf')).toEqual([]);

    // The lease runs out: the store reclaims the row and tries it again —
    // the stall count is the mark of that reclaim.
    client.serverNowMs += 1_000;
    await queue.reserve(NAME, 5, 100);
    expect(Number(await client.hget(`queue:${NAME}:stalls`, 'bad'))).toBe(1);
    expect(warnings).toHaveLength(2);
    await queue.disconnect();
  });

  it('reports a round of failures once and does not try the rest of the queue', async () => {
    const client = new FakeEvalRedisClient();
    const warnings: string[] = [];
    const queue = new RedisQueue({
      client: breaking(client),
      reportWarning: (message) => warnings.push(message),
    });
    await queue.connect();
    for (let i = 0; i < 6; i++) await seedDue(client, `bad-${i}`, '{');
    expect(await queue.reserve(NAME, 3, 100)).toEqual([]);
    expect(warnings).toEqual([
      `RedisQueue: setting aside the unreadable body of job "bad-0" and 2 more on "${NAME}" ` +
        'failed; it stays leased and is tried again when its lease runs out',
    ]);
    expect(await client.zcard(`queue:${NAME}:ready`)).toBe(3);
    await queue.disconnect();
  });

  it('sets the rows of one round aside together, not one after the other', async () => {
    const client = new FakeEvalRedisClient();
    const open = Promise.withResolvers<void>();
    let started = 0;
    const evaluate = client.eval.bind(client);
    client.eval = async (script, numKeys, ...rest) => {
      if (script === SET_ASIDE_SCRIPT) {
        if (++started === 3) open.resolve();
        await open.promise;
      }
      return await evaluate(script, numKeys, ...rest);
    };
    const queue = new RedisQueue({ client });
    await queue.connect();
    for (let i = 0; i < 3; i++) await seedDue(client, `bad-${i}`, '{');
    expect(await queue.reserve(NAME, 3, 100)).toEqual([]);
    expect(started).toBe(3);
    await queue.disconnect();
  });

  it('hands over the jobs of the first round when the second one fails', async () => {
    const client = new FakeEvalRedisClient();
    const failing = new Set<string>();
    const evaluate = client.eval.bind(client);
    client.eval = async (script, numKeys, ...rest) => {
      const answer = await evaluate(script, numKeys, ...rest);
      if (script === SET_ASIDE_SCRIPT) failing.add(RESERVE_SCRIPT);
      return answer;
    };
    const queue = new RedisQueue({ client: breaking(client, failing) });
    await queue.connect();
    await seedDue(client, 'bad', unreadableBody);
    await seedDue(client, 'good', JSON.stringify(job('good')));
    expect((await queue.reserve(NAME, 5, 100)).map((j) => j.id)).toEqual(['good']);
    // Nothing is in hand now, so the fault reaches the caller.
    await expect(queue.reserve(NAME, 5, 100)).rejects.toThrow('script exploded');
    await queue.disconnect();
  });

  it('a claim another delivery took over is left alone', async () => {
    const client = new FakeEvalRedisClient();
    const queue = new RedisQueue({ client });
    await queue.connect();
    await seedDue(client, 'bad', unreadableBody);

    // The state a reserve leaves behind for a leased row: this delivery's
    // token holds the claim.
    await client.zadd(`queue:${NAME}:processing`, 100, 'bad');
    await client.hset(`queue:${NAME}:claims`, 'bad', 'token-1');
    const moved = await client.eval(
      SET_ASIDE_SCRIPT,
      8,
      `queue:${NAME}:processing`,
      `queue:${NAME}:dead`,
      `queue:${NAME}:jobs`,
      `queue:${NAME}:dead-jobs`,
      `queue:${NAME}:claims`,
      `queue:${NAME}:stalls`,
      `queue:${NAME}:rate`,
      `queue:${NAME}:record:`,
      'bad',
      'token-1',
      '0',
      '1',
      604_800_000,
      100,
    );
    expect(moved).toBe(1);
    expect(await client.zrangebyscore(`queue:${NAME}:dead`, '-inf', '+inf')).toEqual(['bad']);

    // Again, with another delivery's token on the claim: the script refuses
    // and the row stays exactly where it is.
    await client.zadd(`queue:${NAME}:processing`, 100, 'bad-2');
    await client.hset(`queue:${NAME}:jobs`, 'bad-2', unreadableBody.replace('"bad"', '"bad-2"'));
    await client.hset(`queue:${NAME}:claims`, 'bad-2', 'taken-over');
    const refused = await client.eval(
      SET_ASIDE_SCRIPT,
      8,
      `queue:${NAME}:processing`,
      `queue:${NAME}:dead`,
      `queue:${NAME}:jobs`,
      `queue:${NAME}:dead-jobs`,
      `queue:${NAME}:claims`,
      `queue:${NAME}:stalls`,
      `queue:${NAME}:rate`,
      `queue:${NAME}:record:`,
      'bad-2',
      'token-1',
      '0',
      '1',
      604_800_000,
      100,
    );
    expect(refused).toBe(0);
    expect(await client.zrangebyscore(`queue:${NAME}:dead`, '-inf', '+inf')).toEqual(['bad']);
    expect(await client.hget(`queue:${NAME}:jobs`, 'bad-2')).toBe(
      unreadableBody.replace('"bad"', '"bad-2"'),
    );
    expect(await client.zrangebyscore(`queue:${NAME}:processing`, '-inf', '+inf')).toEqual([
      'bad-2',
    ]);
    await queue.disconnect();
  });
});

describe('a run of unreadable bodies in front of a good one', () => {
  it('the good job is returned by the sixth reserve of a limit of 1', async () => {
    const client = new FakeEvalRedisClient();
    const queue = new RedisQueue({ client });
    await queue.connect();
    for (let i = 0; i < 500; i++) {
      await seedDue(client, `bad-${i}`, unreadableBody.replace('"bad"', `"bad-${i}"`));
    }
    await seedDue(client, 'good', JSON.stringify(job('good')));

    for (let call = 1; call <= 6; call++) {
      const leased = await queue.reserve(NAME, 1, 100);
      if (leased.length > 0) {
        expect(call).toBeLessThanOrEqual(6);
        expect(leased.map((j) => j.id)).toEqual(['good']);
        await queue.disconnect();
        return;
      }
    }
    throw new Error('the good job was not returned within six reserves');
  });

  it('with a limiter, a set-aside row does not spend the window', async () => {
    const client = new FakeEvalRedisClient();
    const queue = new RedisQueue({ client });
    await queue.connect();
    for (let i = 0; i < 500; i++) {
      await seedDue(client, `bad-${i}`, unreadableBody.replace('"bad"', `"bad-${i}"`));
    }
    await seedDue(client, 'good', JSON.stringify(job('good')));

    for (let call = 1; call <= 6; call++) {
      const leased = await queue.reserve(NAME, 1, 100, {
        limiter: { max: 1, durationMs: 60_000 },
      });
      if (leased.length > 0) {
        expect(call).toBeLessThanOrEqual(6);
        expect(leased.map((j) => j.id)).toEqual(['good']);
        // Only the delivered job's start is in the window; every set-aside
        // removed its own token.
        expect(await client.zcard(`queue:${NAME}:rate`)).toBe(1);
        await queue.disconnect();
        return;
      }
    }
    throw new Error('the good job was not returned within six reserves');
  });
});

describe('several free slots', () => {
  it('a limiter with room for one start still reaches the good job behind unreadable ones', async () => {
    const client = new FakeEvalRedisClient();
    const queue = new RedisQueue({ client });
    await queue.connect();
    for (let i = 0; i < 40; i++) await seedDue(client, `bad-${i}`, '{');
    await seedDue(client, 'good', JSON.stringify(job('good')));
    const leased = await queue.reserve(NAME, 5, 100, { limiter: { max: 1, durationMs: 60_000 } });
    expect(leased.map((j) => j.id)).toEqual(['good']);
    expect(await client.zcard(`queue:${NAME}:rate`)).toBe(1);
    await queue.disconnect();
  });

  it('ids without a body take no slot from the job behind them', async () => {
    const client = new FakeEvalRedisClient();
    const queue = new RedisQueue({ client });
    await queue.connect();
    for (let i = 0; i < 40; i++) await client.zadd(`queue:${NAME}:ready`, 0, `gone-${i}`);
    await seedDue(client, 'good', JSON.stringify(job('good')));
    expect((await queue.reserve(NAME, 1, 100)).map((j) => j.id)).toEqual(['good']);
    await queue.disconnect();
  });
});

describe('the retention of jobs set aside', () => {
  it.each([
    ['with eval', () => new FakeEvalRedisClient()],
    ['without eval', () => new FakeRedisClient()],
  ])('%s, an older dead job is dropped and both dead keys expire', async (_label, make) => {
    const client = make();
    const queue = new RedisQueue({ client, deadLetterTtlMs: 60_000 });
    await queue.connect();
    await client.zadd(`queue:${NAME}:dead`, 1_000, 'older');
    await client.hset(`queue:${NAME}:dead-jobs`, 'older', '{}');
    await client.hset(`queue:${NAME}:jobs`, 'bad', unreadableBody);
    await client.zadd(`queue:${NAME}:ready`, 0, 'bad');

    expect(await queue.reserve(NAME, 5, 100_000)).toEqual([]);

    expect(await client.zrangebyscore(`queue:${NAME}:dead`, 100_000, 100_000)).toEqual(['bad']);
    expect(await client.hget(`queue:${NAME}:dead-jobs`, 'older')).toBeNull();
    expect(await client.hget(`queue:${NAME}:dead-jobs`, 'bad')).toBe(unreadableBody);
    expect(client.calls.filter((c) => c.method === 'expire').map((c) => c.args)).toEqual([
      [`queue:${NAME}:dead`, 60],
      [`queue:${NAME}:dead-jobs`, 60],
    ]);
    await queue.disconnect();
  });
});

describe('a body that turned unreadable while a delivery ran it', () => {
  it('requeue answers a lost claim and a fault as for a readable body', async () => {
    const client = new FakeEvalRedisClient();
    const queue = new RedisQueue({ client });
    await queue.connect();
    await seedDue(client, 'j1', JSON.stringify(job('j1')));
    const [leased] = await queue.reserve(NAME, 1, 100);
    await client.hset(`queue:${NAME}:jobs`, 'j1', '');
    await expect(queue.requeue(NAME, 'j1', 200, 2, 'another')).rejects.toBeInstanceOf(
      StaleClaimError,
    );
    expect(await client.zcard(`queue:${NAME}:dead`)).toBe(0);
    const evaluate = client.eval.bind(client);
    client.eval = () => Promise.reject(new Error('gone'));
    await expect(queue.requeue(NAME, 'j1', 200, 2, leased.claimToken)).rejects.toThrow('gone');
    client.eval = evaluate;
    await queue.requeue(NAME, 'j1', 200, 2, leased.claimToken, 50);
    // Stamped with the time of the call: the due time less the wait.
    expect(await client.zrangebyscore(`queue:${NAME}:dead`, 150, 150)).toEqual(['j1']);
    await queue.disconnect();
  });

  it('keeps the readable jobs when setting one aside fails on a client without eval', async () => {
    const client = new FakeRedisClient();
    const warnings: string[] = [];
    const queue = new RedisQueue({ client, reportWarning: (message) => warnings.push(message) });
    await queue.connect();
    for (const [id, stored] of [
      ['a', JSON.stringify(job('a'))],
      ['bad', '{'],
      ['c', JSON.stringify(job('c'))],
    ] as const) {
      await seedDue(client, id, stored);
    }
    const add = client.zadd.bind(client);
    client.zadd = (key, ...rest) =>
      key.endsWith(':dead') ? Promise.reject(new Error('READONLY')) : add(key, ...rest);
    expect((await queue.reserve(NAME, 5, 100)).map((j) => j.id)).toEqual(['a', 'c']);
    expect(warnings).toEqual([
      `RedisQueue: setting aside the unreadable body of job "bad" on "${NAME}" failed; ` +
        'it stays in the processing set',
    ]);
    expect(await client.zrangebyscore(`queue:${NAME}:processing`, '-inf', '+inf')).toContain('bad');
    await queue.disconnect();
  });

  it('requeue sets it aside on a client without eval', async () => {
    const client = new FakeRedisClient();
    const warnings: string[] = [];
    const queue = new RedisQueue({ client, reportWarning: (message) => warnings.push(message) });
    await queue.connect();
    await queue.enqueue(job('j1'));
    await queue.reserve(NAME, 1, 100);
    await client.hset(`queue:${NAME}:jobs`, 'j1', '{');
    await queue.requeue(NAME, 'j1', 200, 2);
    expect(await client.zrangebyscore(`queue:${NAME}:dead`, '-inf', '+inf')).toEqual(['j1']);
    expect(await client.zrangebyscore(`queue:${NAME}:processing`, '-inf', '+inf')).toEqual([]);
    expect(warnings).toHaveLength(1);
    await queue.disconnect();
  });

  it('requeue sets it aside instead of throwing a parser error', async () => {
    const client = new FakeEvalRedisClient();
    const warnings: string[] = [];
    const queue = new RedisQueue({ client, reportWarning: (message) => warnings.push(message) });
    await queue.connect();
    await seedDue(client, 'j1', JSON.stringify(job('j1')));
    const [leased] = await queue.reserve(NAME, 1, 100);
    if (leased === undefined) throw new Error('the job was not leased');
    await client.hset(`queue:${NAME}:jobs`, 'j1', '{"id":"j1","name":"resize"');

    await queue.requeue(NAME, 'j1', 200, 2, leased.claimToken);

    expect(await client.zrangebyscore(`queue:${NAME}:dead`, '-inf', '+inf')).toEqual(['j1']);
    expect(await client.zrangebyscore(`queue:${NAME}:processing`, '-inf', '+inf')).toEqual([]);
    expect(await client.hget(`queue:${NAME}:claims`, 'j1')).toBeNull();
    expect(warnings).toHaveLength(1);
    await queue.disconnect();
  });
});

describe('a stored record that does not decode', () => {
  it('reads as none, with one warning for that id', async () => {
    const client = new FakeEvalRedisClient();
    const warnings: string[] = [];
    const queue = new RedisQueue({ client, reportWarning: (message) => warnings.push(message) });
    await queue.connect();
    await client.hset('queue:email:record:j1', 'id', 'j1');
    await client.hset('queue:email:record:j1', 'name', 'email');
    await client.hset('queue:email:record:j1', 'state', 'waiting');
    await client.hset('queue:email:record:j1', 'attempts', '1');
    await client.hset('queue:email:record:j1', 'progress', '{');
    const recordOf = queue.getJobRecord;
    if (recordOf === undefined) throw new Error('records are kept on this client');
    expect(await recordOf('email', 'j1')).toBeNull();
    expect(await recordOf('email', 'j1')).toBeNull();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('"j1"');
    await queue.disconnect();
  });
});

describe('an unreadable body on the fallback path without eval', () => {
  it('is removed from processing and added to the dead set, and the good job is returned', async () => {
    const client = new FakeRedisClient();
    const warnings: string[] = [];
    const queue = new RedisQueue({ client, reportWarning: (message) => warnings.push(message) });
    await queue.connect();
    const now = Date.now();
    await queue.enqueue(job('good'));
    await client.hset(`queue:${NAME}:jobs`, 'bad', unreadableBody);
    await client.zadd(`queue:${NAME}:ready`, now, 'bad');

    const leased = await queue.reserve<{ n: number }>(NAME, 5, now);
    expect(leased.map((j) => j.id)).toEqual(['good']);
    expect(await client.zrangebyscore(`queue:${NAME}:dead`, '-inf', '+inf')).toEqual(['bad']);
    // The delivered job is leased; the set-aside row is out of processing.
    expect(await client.zrangebyscore(`queue:${NAME}:processing`, '-inf', '+inf')).toEqual([
      'good',
    ]);
    expect(await client.hget(`queue:${NAME}:jobs`, 'bad')).toBe(unreadableBody);
    expect(warnings).toHaveLength(1);
    await queue.disconnect();
  });

  it('a body that vanished leaves the id out of processing', async () => {
    const client = new FakeRedisClient();
    const queue = new RedisQueue({ client });
    await queue.connect();
    const now = Date.now();
    await client.zadd(`queue:${NAME}:ready`, now, 'vanished');
    expect(await queue.reserve(NAME, 5, now)).toEqual([]);
    expect(await client.zrangebyscore(`queue:${NAME}:processing`, '-inf', '+inf')).toEqual([]);
    await queue.disconnect();
  });
});
