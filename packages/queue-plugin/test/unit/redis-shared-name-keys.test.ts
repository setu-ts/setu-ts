/**
 * The keys one job name builds stay inside that name's own space: the dead
 * payloads live in `<name>:dead-jobs`, so a name such as `x:dead` does not
 * share its jobs hash with another name's dead payloads; every key the store
 * touches for one name is the literal list proven here; and a record read
 * whose id carries a `:` is refused without asking Redis, because the id
 * completes the record key and could carry it into another name's keys.
 */
import { describe, expect, it } from 'vitest';
import { RedisQueue } from '../../src/adapters/redis-queue.ts';
import { FakeEvalRedisClient, FakeRedisClient } from '../fixtures/fake-ioredis-client.ts';
import type { StoredJob } from '../../src/interfaces/index.ts';

/** A stored job for `name`, due at `availableAtMs`. */
function job(name: string, id: string, availableAtMs = 0): StoredJob {
  return { id, name, data: { n: 1 }, attempts: 0, maxAttempts: 3, availableAtMs };
}

/** Every Redis key the recorded calls and scripts of one client mention. */
function touchedKeys(client: FakeEvalRedisClient): string[] {
  const keys = new Set<string>();
  for (const call of client.calls) {
    if (call.method === 'del') {
      for (const key of call.args) keys.add(String(key));
    } else if (call.args[0] !== undefined) {
      keys.add(String(call.args[0]));
    }
  }
  for (const entry of client.evals) {
    const numKeys = Number(entry[1]);
    for (const key of entry.slice(2, 2 + numKeys)) keys.add(String(key));
  }
  return [...keys].sort();
}

describe('the keys one name touches', () => {
  it('a full life of the name mail touches exactly this literal list of keys', async () => {
    const client = new FakeEvalRedisClient();
    const queue = new RedisQueue({ client, deadLetterTtlMs: 60_000 });
    await queue.connect();
    await queue.enqueue(job('mail', 'm1', 100));
    const [first] = await queue.reserve('mail', 1, 100);
    if (first === undefined) throw new Error('the job was not leased');
    await queue.ack('mail', first.id, first.claimToken);

    await queue.enqueue(job('mail', 'm2', 100), 500);
    client.serverNowMs = 600;
    const [second] = await queue.reserve('mail', 1, 100);
    if (second === undefined) throw new Error('the job was not leased');
    const secondToken = second.claimToken;
    if (secondToken === undefined) throw new Error('the delivery has no claim token');
    await queue.requeue('mail', 'm2', 50_000, 2, secondToken, 300);
    client.serverNowMs = 900;
    const [third] = await queue.reserve('mail', 1, 100);
    if (third === undefined) throw new Error('the job was not leased');
    const thirdToken = third.claimToken;
    if (thirdToken === undefined) throw new Error('the delivery has no claim token');
    await queue.updateJobProgress('mail', 'm2', thirdToken, '50');
    await queue.deadLetter('mail', 'm2', 900, thirdToken);
    const record1 = await queue.getJobRecord!('mail', 'm1');
    expect(record1?.state).toBe('completed');
    const record2 = await queue.getJobRecord!('mail', 'm2');
    expect(record2?.state).toBe('failed');
    // Installed: the fake exposes `zcard`.
    expect(await queue.depths!('mail')).toEqual({ ready: 0, processing: 0, dead: 1 });

    expect(touchedKeys(client)).toEqual([
      'queue:mail:claims',
      'queue:mail:claimseq',
      'queue:mail:dead',
      'queue:mail:dead-jobs',
      'queue:mail:jobs',
      'queue:mail:processing',
      'queue:mail:rate',
      'queue:mail:rate:config',
      'queue:mail:ready',
      'queue:mail:ready:1',
      'queue:mail:ready:2',
      'queue:mail:ready:3',
      'queue:mail:ready:4',
      'queue:mail:ready:5',
      'queue:mail:ready:6',
      'queue:mail:ready:7',
      'queue:mail:ready:8',
      'queue:mail:ready:9',
      'queue:mail:record:',
      'queue:mail:record:m1',
      'queue:mail:record:m2',
      'queue:mail:stalls',
    ]);
    await queue.disconnect();
  });
});

describe('which names share which keys', () => {
  /** The suffixes the store builds under one name; the mail test pins them. */
  const SUFFIXES = [
    'ready',
    'ready:1',
    'ready:2',
    'ready:3',
    'ready:4',
    'ready:5',
    'ready:6',
    'ready:7',
    'ready:8',
    'ready:9',
    'processing',
    'claims',
    'stalls',
    'claimseq',
    'rate',
    'rate:config',
    'dead',
    'dead-jobs',
    'jobs',
  ] as const;

  /** Every key the store builds for one name: the suffix keys and the record keys. */
  function keys(name: string, id = 'j1'): string[] {
    return [
      ...SUFFIXES.map((suffix) => `queue:${name}:${suffix}`),
      `queue:${name}:record:`,
      `queue:${name}:record:${id}`,
    ];
  }

  const NAMES = ['x', 'x:dead', 'x:dead-jobs', 'x:ready', 'x:rate', 'x:record', 'recurring', 'a.b'];

  /** The pairs that still share a key, as data. */
  const SHARED_KEY_PAIRS: readonly {
    readonly left: string;
    readonly right: string;
    readonly key: string;
  }[] = [
    {
      left: "the name 'recurring'",
      right: 'the recurring jobs store',
      key: 'queue:recurring:jobs',
    },
  ];

  /**
   * The pairs that still share through a record key, as data: the record key
   * of `name` for id `id` is the same string as a store key of `other`. The
   * store refuses such reads (an id carrying a `:`) and the service mints
   * colon-free ids, but a directly given id equal to one of `other`'s
   * suffixes still lands there.
   */
  const RECORD_ID_CROSSINGS: readonly {
    readonly name: string;
    readonly other: string;
    readonly id: string;
    readonly key: string;
  }[] = [{ name: 'x', other: 'x:record', id: 'jobs', key: 'queue:x:record:jobs' }];

  it('no two of the eight names share any key', () => {
    const built = new Map<string, string[]>(NAMES.map((name) => [name, keys(name)]));
    for (let a = 0; a < NAMES.length; a++) {
      for (let b = a + 1; b < NAMES.length; b++) {
        const shared = built.get(NAMES[a]!)!.filter((key) => built.get(NAMES[b]!)!.includes(key));
        expect(shared, `${NAMES[a]} and ${NAMES[b]} share ${JSON.stringify(shared)}`).toEqual([]);
      }
    }
  });

  it('the only key a name shares outside its own space is the recurring store hash', () => {
    const recurringStore = ['queue:recurring:due', 'queue:recurring:jobs'];
    const recurringKeys = keys('recurring');
    const shared = recurringKeys.filter((key) => recurringStore.includes(key));
    expect(shared).toEqual(SHARED_KEY_PAIRS.map((pair) => pair.key));
    // and none of the other seven names touches the recurring store
    for (const name of NAMES.filter((n) => n !== 'recurring')) {
      expect(keys(name).filter((key) => recurringStore.includes(key))).toEqual([]);
    }
  });

  it('a record id equal to a key ending of the name x:record is the key of that name', () => {
    for (const crossing of RECORD_ID_CROSSINGS) {
      const recordKey = `queue:${crossing.name}:record:${crossing.id}`;
      expect(recordKey).toBe(crossing.key);
      expect(keys(crossing.other)).toContain(crossing.key);
    }
    // every other colon-continuation name of the table is safe: the record
    // prefix inserts `record:` between the name and the id, so only a name
    // continuing with exactly `record:` can be reached
    for (const rest of ['dead', 'dead-jobs', 'ready', 'rate']) {
      const recordKey = `queue:x:record:${rest}:jobs`;
      const otherKey = `queue:x:${rest}:jobs`;
      expect(recordKey).not.toBe(otherKey);
    }
  });
});

describe('the record read and ids that carry a colon', () => {
  // Installed at connect: the fake exposes `eval` and records are kept by default.
  it('answers null for an id with a colon without sending any command', async () => {
    const client = new FakeEvalRedisClient();
    const queue = new RedisQueue({ client });
    await queue.connect();
    await queue.enqueue(job('email', 'plain', 100));
    const record = await queue.getJobRecord!('email', 'plain');
    expect(record?.id).toBe('plain');

    const evalsBefore = client.evals.length;
    for (const id of ['a:b', ':', 'x:y:z']) {
      expect(await queue.getJobRecord!('email', id)).toBeNull();
    }
    expect(client.evals.length).toBe(evalsBefore);
    await queue.disconnect();
  });

  it('an empty id carries no colon and is asked as before', async () => {
    const client = new FakeEvalRedisClient();
    const queue = new RedisQueue({ client });
    await queue.connect();
    const evalsBefore = client.evals.length;
    expect(await queue.getJobRecord!('email', '')).toBeNull();
    expect(client.evals.length).toBe(evalsBefore + 1);
    expect(client.evals.at(-1)).toContain('queue:email:record:');
    await queue.disconnect();
  });
});

describe('a client without eval uses the same dead-jobs key', () => {
  it('the dead-letter move, the payload bytes and the retention backstop all land there', async () => {
    const client = new FakeRedisClient();
    const queue = new RedisQueue({ client, deadLetterTtlMs: 60_000 });
    await queue.connect();
    const before = client.calls.length;
    await queue.enqueue(job('email', 'j', 0));
    const [leased] = await queue.reserve('email', 1, 0);
    if (leased === undefined) throw new Error('the job was not leased');
    await queue.deadLetter('email', 'j', 500, leased.claimToken);

    const tail = client.calls.slice(before);
    const firstArgs = tail.map((call) => call.args[0] as string);
    expect(firstArgs).toContain('queue:email:dead-jobs');
    expect(firstArgs).not.toContain('queue:email:dead:jobs');
    // the payload moved with its bytes unchanged
    const move = tail.find(
      (call) => call.method === 'hset' && call.args[0] === 'queue:email:dead-jobs',
    );
    expect(move?.args).toEqual([
      'queue:email:dead-jobs',
      'j',
      JSON.stringify(job('email', 'j', 0)),
    ]);
    // the live jobs hash no longer holds it, and the backstop arms both keys
    expect(tail.some((call) => call.method === 'hdel' && call.args[0] === 'queue:email:jobs')).toBe(
      true,
    );
    const expirations = tail.filter((call) => call.method === 'expire');
    expect(expirations.map((call) => call.args)).toEqual([
      ['queue:email:dead', 60],
      ['queue:email:dead-jobs', 60],
    ]);
    await queue.disconnect();
  });
});
