/**
 * The Redis schedule store on its own: replies it cannot read, and a
 * connection that ends between two commands.
 *
 * @module
 */
import { describe, expect, it, vi } from 'vitest';
import {
  isScheduleTime,
  isTimeOf,
  listRecurringRows,
  nextRecurringTime,
  readRecurring,
} from '../../src/adapters/queue-adapter.ts';
import type { IRecurringOccurrence } from '../../src/adapters/queue-adapter.ts';
import { RedisSchedules } from '../../src/adapters/redis-schedules.ts';
import type { IRedisQueueClient, StoredJob } from '../../src/interfaces/index.ts';
import { FakeEvalRedisClient, FakeRedisClient } from '../fixtures/fake-ioredis-client.ts';
import { active, everyMinute, row } from '../fixtures/recurring.ts';

const KEYS = ['q:schedules', 'q:schedules.due', 'q:schedules.epoch'] as const;
const JOB_KEYS = ['q:beat:jobs', 'q:beat:ready', ''] as const;
const job: StoredJob = {
  id: 'j',
  name: 'beat',
  data: null,
  attempts: 0,
  maxAttempts: 1,
  availableAtMs: 100,
};
const next = { job, nextRunAtMs: 60_000 };
const body = (id: string) => row(id, 'beat').raw!;

/** A client that answers each script with the next reply. */
function replying(...replies: unknown[]) {
  const sent: (string | number)[][] = [];
  const client = {
    zcard: () => Promise.resolve(0),
    eval: (_script: string, _count: number, ...args: (string | number)[]) => {
      sent.push(args);
      return Promise.resolve(replies.shift());
    },
  } as unknown as IRedisQueueClient;
  return { client, sent, store: new RedisSchedules('q:', () => {}) };
}

/** A client without `eval` that answers each raw command by name. */
function commands(replies: Record<string, unknown>) {
  const client = {
    zcard: () => Promise.resolve(0),
    call: (command: string) => Promise.resolve(replies[command] ?? null),
  } as unknown as IRedisQueueClient;
  return { client, store: new RedisSchedules('q:', () => {}) };
}

const unreadable = 'RedisQueue received an invalid recurring schedule reply';

describe('schedule replies', () => {
  it.each([
    ['no list', null],
    ['a row that is no list', ['a']],
    ['a row without a digest', [['a', null, 1]]],
    ['an id that is no text', [[5, null, 1, '']]],
    ['a body that is no text', [['a', 5, 1, 'x']]],
    ['an empty time', [['a', null, ' ', '']]],
    ['a time that is no number', [['a', null, 'soon', '']]],
    ['a missing time', [['a', null, undefined, '']]],
  ])('refuses %s', async (_title, reply) => {
    const { client, store } = replying(reply);
    await expect(store.list(client, active)).rejects.toThrow(unreadable);
  });

  it.each([
    ['too few presence answers', [100, null, [], []]],
    ['a presence answer other than 0 or 1', [100, null, [2], []]],
    ['a clock that is no whole millisecond', [100.5, null, [1], []]],
    ['a clock past the last date', [8_640_000_000_000_001, null, [1], []]],
  ])('refuses a due check with %s', async (_title, reply) => {
    const { client, store } = replying([100, null, ''], ['e', 1], reply);
    await store.store(client, 'a', everyMinute, body('a'), 'e', active);
    await expect(store.due(client, () => 'e', active)).rejects.toThrow(unreadable);
  });

  it('refuses an unknown answer to a registration', async () => {
    const { client, store } = replying([100, null, ''], ['e', 7]);
    await expect(store.store(client, 'a', everyMinute, body('a'), 'e', active)).rejects.toThrow(
      unreadable,
    );
  });

  it('reads the schedule again when another process replaced it meanwhile', async () => {
    const { client, sent, store } = replying(
      [100, null, ''],
      ['e', -1],
      [100, body('a'), 'digest of the bytes'],
      ['e', 1],
    );
    await store.store(client, 'a', everyMinute, body('a'), 'e', active);
    expect(sent).toHaveLength(4);
    expect(sent[3]!.slice(-2)).toEqual(['digest of the bytes', '2']);
  });

  it('gives up on a schedule that others replace at every try', async () => {
    const run = vi.fn(() =>
      Promise.resolve(run.mock.calls.length % 2 === 1 ? [100, null, ''] : ['e', -1]),
    );
    const client = { eval: run } as unknown as IRedisQueueClient;
    const store = new RedisSchedules('q:', () => {});
    await expect(store.store(client, 'a', everyMinute, body('a'), 'e', active)).rejects.toThrow(
      'others keep changing',
    );
    expect(run).toHaveBeenCalledTimes(200);
  });

  it('refuses a registration whose stored body came without a digest', async () => {
    const { client, store } = replying([100, body('a')]);
    await expect(store.store(client, 'a', everyMinute, body('a'), 'e', active)).rejects.toThrow(
      unreadable,
    );
  });

  it.each([
    ['inf', Infinity],
    ['+inf', Infinity],
    ['-inf', -Infinity],
    [5, 5],
    ['5', 5],
  ])('reads the time %s and sends it back when it fires', async (reply, ms) => {
    const { client, sent, store } = replying([100, null, [], [['a', false, reply, '']]], 1);
    const { due } = await store.due(client, () => 'e', active);
    expect(due).toEqual([{ id: 'a', raw: null, nextRunAtMs: ms, digest: '' }]);
    await expect(store.fire(client, due[0]!, null, active, JOB_KEYS)).resolves.toBe(true);
    const expected = ms === Infinity ? 'inf' : ms === -Infinity ? '-inf' : ms;
    expect(sent[1]).toContain(expected);
  });

  it.each([
    ['one flat list (RESP2)', ['a', '1', 'b', '2']],
    [
      'a list of pairs (RESP3)',
      [
        ['a', 1],
        ['b', 2],
      ],
    ],
  ])('reads ids and times from %s', async (_title, reply) => {
    const { client, store } = commands({ ZRANGE: reply, TIME: ['0', '0'], ZRANGEBYSCORE: reply });
    const { due } = await store.due(client, () => 'e', active);
    expect(due).toEqual([
      { id: 'a', raw: null, nextRunAtMs: 1 },
      { id: 'b', raw: null, nextRunAtMs: 2 },
    ]);
    await expect(store.list(client, active)).resolves.toEqual([]);
  });

  it.each([
    ['an id without a time', ['a', '1', 'b']],
    ['an id that is no text', [[5, 1]]],
  ])('refuses separate commands that answer %s', async (_title, reply) => {
    const { client, store } = commands({ ZRANGE: reply });
    await expect(store.list(client, active)).rejects.toThrow(unreadable);
  });

  it('refuses a client that can send neither scripts nor raw commands', async () => {
    const store = new RedisSchedules('q:', () => {});
    await expect(store.list({} as IRedisQueueClient, active)).rejects.toThrow(
      'need eval or raw Redis commands',
    );
  });

  it('reports the unread schedules of a client that has no zcard', async () => {
    const warnings: string[] = [];
    const store = new RedisSchedules('q:', (message) => warnings.push(message));
    const client = {
      zrangebyscore: () => Promise.resolve(['x', 'y']),
      eval: () => Promise.resolve([100, null, [], []]),
    } as unknown as IRedisQueueClient;
    await store.due(client, () => 'e', active);
    await store.due(client, () => 'e', active);
    expect(warnings).toEqual([expect.stringMatching(/^RedisQueue: q:recurring:due holds 2 /)]);
  });

  it('refuses a job body that JSON cannot write, before any command', async () => {
    const { client, sent, store } = replying();
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    await expect(
      store.fire(client, row(), { ...next, job: { ...job, data: circular } }, active, JOB_KEYS),
    ).rejects.toThrow('RedisQueue recurring job body could not be copied');
    expect(sent).toEqual([]);
  });
});

describe('a registration that changes while a command runs', () => {
  it('stays remembered when it was added again during its removal', async () => {
    const answers = Promise.withResolvers<unknown>();
    const { client, store } = replying(
      [100, null, ''],
      ['e', 1],
      answers.promise,
      [100, null, ''],
      ['e', 1],
      [100, 'other', [0], []],
      ['other', 1],
    );
    await store.store(client, 'a', everyMinute, body('a'), 'e', active);
    const removing = store.remove(client, 'a', active);
    await store.store(client, 'a', everyMinute, body('a'), 'e', active);
    answers.resolve(1);
    await expect(removing).resolves.toBe(true);
    // Still remembered, so a store that lost its data gets it back.
    await expect(store.due(client, () => 'e', active)).resolves.not.toHaveProperty('restoreError');
    const { client: later, sent } = replying([100, 'other', [1], []]);
    await store.due(later, () => 'e', active);
    expect(sent[0]).toContain('a');
  });

  it('is not remembered again when it was removed during its restore', async () => {
    const restored = Promise.withResolvers<unknown>();
    const { client, sent, store } = replying(
      [100, null, ''],
      ['e', 1],
      [100, null, [0], []],
      restored.promise,
      1,
      [100, 'e2', [], []],
    );
    await store.store(client, 'a', everyMinute, body('a'), 'e', active);
    const reading = store.due(client, () => 'e2', active);
    while (sent.length < 4) await Promise.resolve();
    await store.remove(client, 'a', active);
    restored.resolve(['e2', 1]);
    await reading;
    await store.due(client, () => 'unused', active);
    expect(sent.at(-1)).not.toContain('a');
  });
});

describe('a due check on a connection that ended', () => {
  it('answers with nothing due instead of an error', async () => {
    const { client, sent, store } = replying();
    await expect(
      store.due(
        client,
        () => 'e',
        () => false,
      ),
    ).resolves.toEqual({
      nowMs: 0,
      due: [],
    });
    expect(sent).toEqual([]);
  });
});

describe('a removal and a due check at the same time', () => {
  it('does not store a schedule again that is being removed', async () => {
    const removal = Promise.withResolvers<unknown>();
    const { client, sent, store } = replying([100, null, ''], ['e', 1], removal.promise, [
      100,
      null,
      [],
      [],
    ]);
    await store.store(client, 'a', everyMinute, body('a'), 'e', active);
    const removing = store.remove(client, 'a', active);
    await store.due(client, () => 'e2', active);
    removal.resolve(1);
    await expect(removing).resolves.toBe(true);
    // Store, two commands; removal; due check. No restore of the removed one.
    expect(sent).toHaveLength(4);
  });

  it('keeps the registration when its removal fails', async () => {
    const { client, sent, store } = replying([100, null, ''], ['e', 1]);
    await store.store(client, 'a', everyMinute, body('a'), 'e', active);
    const refusing = {
      zcard: () => Promise.resolve(0),
      eval: () => Promise.reject(new Error('READONLY')),
    } as unknown as IRedisQueueClient;
    await expect(store.remove(refusing, 'a', active)).rejects.toThrow('READONLY');
    await store.due(client, () => 'e', active).catch(() => {});
    expect(sent.at(-1)).toContain('a');
  });

  it('does not list a removed schedule as due again without eval', async () => {
    const fake = new FakeRedisClient();
    await fake.connect();
    const store = new RedisSchedules('q:', () => {});
    await store.store(fake, 'a', everyMinute, body('a'), 'e', active);
    fake.clearData();
    const created = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();
    const client = {
      zcard: (key: string) => fake.zcard(key),
      call: async (command: string, ...args: (string | number)[]) => {
        const answer = await fake.call(command, ...args);
        if (command === 'HSETNX') {
          created.resolve();
          await go.promise;
        }
        return answer;
      },
    } as unknown as IRedisQueueClient;
    const checking = store.due(client, () => 'e2', active);
    await created.promise;
    await expect(store.remove(fake, 'a', active)).resolves.toBe(true);
    go.resolve();
    await checking;
    await expect(fake.call('ZRANGE', KEYS[1], 0, -1, 'WITHSCORES')).resolves.toEqual([]);
  });
});

describe('a removal that fails during a restore without eval', () => {
  it.each([
    ['after the undo', false],
    ['before the undo', true],
  ])('leaves nothing half stored when it fails %s', async (_title, early) => {
    const fake = new FakeRedisClient();
    await fake.connect();
    const store = new RedisSchedules('q:', () => {});
    await store.store(fake, 'a', everyMinute, body('a'), 'e', active);
    fake.clearData();
    const created = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();
    const removal = Promise.withResolvers<unknown>();
    const client = {
      zcard: (key: string) => fake.zcard(key),
      call: async (command: string, ...args: (string | number)[]) => {
        const answer = await fake.call(command, ...args);
        if (command === 'HSETNX') {
          created.resolve();
          await go.promise;
        }
        if (command === 'HDEL' && early) {
          removal.reject(new Error('READONLY'));
          await removing;
        }
        return answer;
      },
    } as unknown as IRedisQueueClient;
    const checking = store.due(client, () => 'e2', active);
    await created.promise;
    const failing = {
      zcard: (key: string) => fake.zcard(key),
      call: () => removal.promise,
    } as unknown as IRedisQueueClient;
    const removing = expect(store.remove(failing, 'a', active)).rejects.toThrow('READONLY');
    go.resolve();
    await checking;
    removal.reject(new Error('READONLY'));
    await removing;
    await store.due(client, () => 'e3', active);
    await expect(fake.call('ZRANGE', KEYS[1], 0, -1)).resolves.toContain('a');
  });
});

describe('separate commands on a connection that ends', () => {
  type Operation = (store: RedisSchedules, client: IRedisQueueClient, on: () => boolean) => unknown;
  const occurrence: IRecurringOccurrence = row('a', 'beat', {}, everyMinute, 0);
  /** `wipe`: the store lost its data, so a due check writes the schedule again. */
  const operations: readonly {
    title: string;
    wipe?: boolean;
    /** Commands that are sent together once the first of them was: `[first, last]`. */
    together?: readonly [number, number];
    run: Operation;
  }[] = [
    {
      title: 'store',
      run: (store, client, on) => store.store(client, 'a', everyMinute, body('a'), 'e', on),
    },
    {
      title: 'remove',
      together: [1, 2],
      run: (store, client, on) => store.remove(client, 'a', on),
    },
    { title: 'list', run: (store, client, on) => store.list(client, on) },
    { title: 'due', run: (store, client, on) => store.due(client, () => 'e2', on) },
    {
      title: 'restore',
      wipe: true,
      together: [8, 9],
      run: (store, client, on) => store.due(client, () => 'e2', on),
    },
    {
      title: 'fire',
      together: [3, 5],
      run: (store, client, on) => store.fire(client, occurrence, next, on, JOB_KEYS),
    },
    {
      title: 'set aside',
      run: (store, client, on) => store.fire(client, occurrence, null, on, JOB_KEYS),
    },
  ];

  async function attempt(wipe: boolean, run: Operation, allowed: number): Promise<number> {
    const fake = new FakeRedisClient();
    await fake.connect();
    const store = new RedisSchedules('q:', () => {});
    await store.store(fake, 'a', everyMinute, body('a'), 'e', active);
    await fake.zadd(KEYS[1], 0, 'a');
    if (wipe) fake.clearData();
    let sent = 0;
    const client = {
      call: (command: string, ...args: (string | number)[]) => {
        sent++;
        return fake.call(command, ...args);
      },
      zcard: (key: string) => {
        sent++;
        return fake.zcard(key);
      },
    } as unknown as IRedisQueueClient;
    await Promise.resolve(run(store, client, () => sent < allowed)).catch((error: unknown) => {
      expect(error).toMatchObject({ message: 'RedisQueue recurring connection changed' });
    });
    return sent;
  }

  it.each(operations)('$title stops between commands', async ({ wipe = false, together, run }) => {
    const all = await attempt(wipe, run, Infinity);
    expect(all).toBeGreaterThan(1);
    for (let allowed = 1; allowed < all; allowed++) {
      const [first, last] = together ?? [0, 0];
      const parted = allowed >= first && allowed < last;
      expect(await attempt(wipe, run, allowed)).toBe(parted ? last : allowed);
    }
  });
});

describe('stored schedule bodies and times', () => {
  it.each([
    ['nothing', null],
    ['text that is not JSON', '{'],
    ['null', 'null'],
    ['a list', '[]'],
    ['a number', '5'],
    ['another id', body('b')],
    ['no cron', JSON.stringify({ id: 'a', name: 'beat', data: null })],
    ['no data', JSON.stringify({ id: 'a', name: 'beat', cron: everyMinute })],
    ['a name that is no job name', JSON.stringify({ id: 'a', name: '', cron: 'x', data: 1 })],
  ])('reads %s as no schedule', (_title, raw) => {
    expect(readRecurring('a', raw)).toBeNull();
    expect(listRecurringRows([{ id: 'a', raw, nextRunAtMs: 0 }])).toEqual([]);
  });

  it('lists by id and leaves out a time that is no date', () => {
    const at = (id: string, nextRunAtMs: number) => ({ id, raw: body(id), nextRunAtMs });
    expect(
      listRecurringRows([at('b', 1), at('a', 2), at('c', Infinity), at('B', 3)]).map(
        ({ id }) => id,
      ),
    ).toEqual(['B', 'a', 'b']);
  });

  it('has no next time past the last date', () => {
    const last = 8_640_000_000_000_000;
    expect([last, -last, last + 1, 0.5, NaN].map(isScheduleTime)).toEqual([
      true,
      true,
      false,
      false,
      false,
    ]);
    expect(() => nextRecurringTime(everyMinute, last)).toThrow();
  });
});

it('gives a restored schedule without eval the due time that an earlier try did not store', async () => {
  const fake = new FakeRedisClient();
  await fake.connect();
  const store = new RedisSchedules('q:', () => {});
  await store.store(fake, 'a', everyMinute, body('a'), 'e', active);
  fake.clearData();
  let failing = true;
  const client = {
    zcard: (key: string) => fake.zcard(key),
    call: (command: string, ...args: (string | number)[]) =>
      command === 'ZADD' && failing
        ? Promise.reject(new Error('READONLY'))
        : fake.call(command, ...args),
  } as unknown as IRedisQueueClient;
  expect((await store.due(client, () => 'e2', active)).restoreError?.message).toContain('READONLY');
  await expect(fake.call('HGET', KEYS[0], 'a')).resolves.not.toBeNull();
  failing = false;
  expect((await store.due(client, () => 'e3', active)).restoreError).toBeUndefined();
  await expect(fake.call('ZRANGE', KEYS[1], 0, -1)).resolves.toContain('a');
});

it('returns to a schedule that failed once while others keep it busy', async () => {
  const fake = new FakeEvalRedisClient();
  await fake.connect();
  const add = async (id: string, dueAt: number) => {
    await fake.call('HSET', KEYS[0], id, body(id));
    await fake.call('ZADD', KEYS[1], dueAt, id);
  };
  await add('failed-once', -1000);
  const store = new RedisSchedules('q:', () => {});
  const reads: number[] = [];
  for (let tick = 0; tick < 12; tick++) {
    fake.serverNowMs = tick * 100;
    // More become due in every tick than one read returns.
    for (let i = 0; i < 100; i++) await add(`t${tick}-${i}`, fake.serverNowMs);
    const { due } = await store.due(fake, () => 'e', active);
    expect(due).toHaveLength(100);
    for (const one of due) {
      if (one.id === 'failed-once') reads.push(tick);
      else await store.fire(fake, one, null, active, ['q:jobs', 'q:ready', '']);
    }
  }
  expect(reads.length).toBeGreaterThan(3);
});

it('reads past rows whose ids look the same', async () => {
  const fake = new FakeEvalRedisClient();
  await fake.connect();
  const store = new RedisSchedules('q:', () => {});
  await store.due(fake, () => 'e', active);
  // Bytes that are no UTF-8 all arrive as the same replacement character.
  const page = Array.from({ length: 100 }, () => ['\uFFFD', null, '0', 'x']);
  const evaluate = vi.spyOn(fake, 'eval').mockResolvedValue([0, 'e', [], page]);
  await store.due(fake, () => 'e', active);
  await store.due(fake, () => 'e', active);
  expect(evaluate.mock.calls.map((call) => String(call[5]))).toEqual(['0', '100']);
});

it.each(['with', 'without'])('reads past schedules that cannot be fired, %s eval', async (kind) => {
  const fake = kind === 'with' ? new FakeEvalRedisClient() : new FakeRedisClient();
  await fake.connect();
  for (let i = 0; i < 230; i++) {
    const id = `s${String(i).padStart(3, '0')}`;
    await fake.call('HSET', KEYS[0], id, body(id));
    await fake.call('ZADD', KEYS[1], i - 230, id);
  }
  const store = new RedisSchedules('q:', () => {});
  const read = async () => (await store.due(fake, () => 'e', active)).due;
  const jobKeys = ['q:jobs', 'q:ready', ''] as const;
  const first = await read();
  expect([first.length, first[0]!.id]).toEqual([100, 's000']);
  // 40 of them leave the due set; the other 60 cannot be fired.
  for (const due of first.slice(0, 40)) {
    expect(await store.fire(fake, due, null, active, jobKeys)).toBe(true);
  }
  const second = await read();
  expect([second.length, second[0]!.id]).toEqual([100, 's100']);
  const third = await read();
  expect([third.length, third[0]!.id]).toEqual([30, 's200']);
  expect((await read())[0]!.id).toBe('s040');
});

it.each(
  ['with', 'without'].flatMap((kind) =>
    (['fired', 'fired into the past', 'set aside', 'removed'] as const).map(
      (how) => [how, kind] as const,
    ),
  ),
)('does not step over rows another instance %s, %s eval', async (how, kind) => {
  const fake = kind === 'with' ? new FakeEvalRedisClient() : new FakeRedisClient();
  await fake.connect();
  for (let i = 0; i < 160; i++) {
    const id = `s${String(i).padStart(3, '0')}`;
    await fake.call('HSET', KEYS[0], id, body(id));
    await fake.call('ZADD', KEYS[1], i - 160, id);
  }
  const [a, b] = [new RedisSchedules('q:', () => {}), new RedisSchedules('q:', () => {})];
  const jobKeys = ['q:jobs', 'q:ready', ''] as const;
  const next = (id: string) =>
    how === 'set aside'
      ? null
      : {
          job: { ...job, id: `job-${id}` },
          nextRunAtMs: how === 'fired' ? fake.serverNowMs + 60_000 : 0,
        };
  const page = (await a.due(fake, () => 'e', active)).due;
  expect((await b.due(fake, () => 'e', active)).due).toEqual(page);
  for (const [i, row] of page.entries()) {
    const [first, second] = i % 2 === 0 ? [a, b] : [b, a];
    if (how === 'removed') await first.remove(fake, row.id, active);
    expect(await first.fire(fake, row, next(row.id), active, jobKeys)).toBe(how !== 'removed');
    expect(await second.fire(fake, row, next(row.id), active, jobKeys)).toBe(false);
  }
  for (const store of [a, b]) {
    const rest = (await store.due(fake, () => 'e', active)).due;
    expect([rest.length, rest[0]!.id]).toEqual([how === 'fired into the past' ? 100 : 60, 's100']);
  }
});

describe('a replacement without eval that lost a write', () => {
  const start = Date.UTC(2026, 0, 2);
  const crons = [
    [everyMinute, '0 * * * *'], // The old time never fits the new schedule.
    ['0 * * * *', everyMinute], // It fits, and is too late.
    ['0 0 1 1 *', '*/5 * * * *'],
    ['*/5 * * * *', '0 0 1 1 *'],
    ['0 0 * * *', '0 * * * *'],
  ] as const;
  const cases = crons.flatMap(([old, changed]) =>
    ['HSET', 'ZADD'].flatMap((failing) =>
      [changed, old].map((retried) => [old, changed, failing, retried] as const),
    ),
  );

  it.each(cases)('%s to %s, lost %s, then %s', async (old, changed, failing, retried) => {
    const fake = new FakeRedisClient();
    await fake.connect();
    fake.serverNowMs = start;
    const store = new RedisSchedules('q:', () => {});
    const add = (cron: string) =>
      store.store(fake, 'a', cron, body('a').replace(everyMinute, cron), 'e', active);
    await add(old);
    const call = fake.call.bind(fake);
    const fail = vi.spyOn(fake, 'call').mockImplementation((command, ...args) => {
      if (command !== failing) return call(command, ...args);
      fail.mockRestore();
      return Promise.reject(new Error('lost'));
    });
    await expect(add(changed)).rejects.toThrow('lost');
    await add(retried);
    expect(await store.list(fake, active)).toMatchObject([
      { id: 'a', cron: retried, nextRunAt: new Date(nextRecurringTime(retried, start)) },
    ]);
  });
});

it('does not take back a run that another process did while the schedule was stored again', async () => {
  const fake = new FakeRedisClient();
  await fake.connect();
  fake.serverNowMs = 59_999;
  const store = new RedisSchedules('q:', () => {});
  await store.store(fake, 'a', everyMinute, body('a'), 'e', active);
  const call = fake.call.bind(fake);
  const other = vi.spyOn(fake, 'call').mockImplementation(async (command, ...args) => {
    if (command === 'ZSCORE') {
      other.mockRestore();
      fake.serverNowMs = 60_000;
      await call('ZADD', KEYS[1], 120_000, 'a');
    }
    return call(command, ...args);
  });
  await store.store(fake, 'a', everyMinute, body('a'), 'e', active);
  expect(await store.list(fake, active)).toMatchObject([{ id: 'a', nextRunAt: new Date(120_000) }]);
});

it('keeps the time of an overdue schedule that is stored again', async () => {
  const fake = new FakeRedisClient();
  await fake.connect();
  const store = new RedisSchedules('q:', () => {});
  await store.store(fake, 'a', everyMinute, body('a'), 'e', active);
  fake.serverNowMs = 200_000;
  await store.store(fake, 'a', everyMinute, body('a'), 'e', active);
  expect(await store.list(fake, active)).toMatchObject([{ id: 'a', nextRunAt: new Date(60_000) }]);
});

it('knows the times a schedule can run at', () => {
  const hourly = '0 * * * *';
  expect(
    [0, 3_600_000, 60_000, 3_600_001, 0.5, NaN, Infinity].map((ms) => isTimeOf(hourly, ms)),
  ).toEqual([true, true, false, false, false, false, false]);
  expect(isTimeOf('0 0 31 2 *', 3_600_000)).toBe(false); // It has no time at all.
});
