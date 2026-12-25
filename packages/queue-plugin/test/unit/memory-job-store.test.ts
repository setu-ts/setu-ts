import { describe, expect, it } from 'vitest';
import { JobRecords, ReadyJobs } from '../../src/adapters/memory-job-store.ts';
import { resolveResultsOptions } from '../../src/state/job-record.ts';
import type { StoredJob } from '../../src/interfaces/index.ts';

const job = (id: string, availableAtMs = 0, priority?: number): StoredJob => ({
  id,
  name: 'email',
  data: {},
  attempts: 1,
  maxAttempts: 3,
  availableAtMs,
  ...(priority === undefined ? {} : { priority }),
});

/** Repeatable numbers in 0..max. */
function numbers(seed: number): (max: number) => number {
  let state = seed;
  return (max) => {
    state = (state * 48271) % 2147483647;
    return state % max;
  };
}

describe('waiting jobs', () => {
  it('come out by priority, then time, then arrival, as a sort would order them', () => {
    const random = numbers(7);
    const ready = new ReadyJobs();
    let model: StoredJob[] = [];
    for (let step = 0; step < 3000; step++) {
      if (random(3) > 0) {
        const added = job(String(step), random(50), [undefined, 0, 3, 9][random(4)]);
        ready.add(added);
        model.push(added);
      } else {
        const [limit, nowMs] = [random(6), random(50)];
        // `sort` is stable, so equal jobs keep their arrival order.
        const due = model
          .filter((waiting) => waiting.availableAtMs <= nowMs)
          .sort(
            (a, b) => (b.priority ?? 0) - (a.priority ?? 0) || a.availableAtMs - b.availableAtMs,
          )
          .slice(0, limit);
        expect(ready.take(limit, nowMs).map(({ id }) => id)).toEqual(due.map(({ id }) => id));
        model = model.filter((waiting) => !due.includes(waiting));
      }
      expect(ready.size).toBe(model.length);
    }
  });

  it('cost a logarithm of the backlog to add and to take', () => {
    const readsPerJob = (count: number): number => {
      const random = numbers(11);
      const ready = new ReadyJobs();
      let reads = 0;
      for (let n = 0; n < count; n++) {
        const at = random(1_000_000);
        ready.add({
          ...job(String(n)),
          get availableAtMs() {
            reads += 1;
            return at;
          },
        });
      }
      while (ready.take(1, 1_000_000).length > 0);
      return reads / count;
    };
    const [small, large] = [readsPerJob(500), readsPerJob(16_000)];
    // 32 times the jobs is five more levels, each a few reads. A sort or a scan
    // reads the whole backlog for each job.
    expect(large - small).toBeLessThan(5 * 10);
  });
});

describe('job records', () => {
  const HOUR = 3_600_000;
  const records = (options: { maxRecords?: number } = {}) => {
    let nowMs = 0;
    const bounds = resolveResultsOptions(options);
    if (bounds === undefined || bounds === false) throw new Error('records are off');
    return { store: new JobRecords(bounds, () => nowMs), at: (ms: number) => void (nowMs = ms) };
  };

  it('keep a completed job 24 hours and a failed one 7 days', () => {
    const { store, at } = records();
    for (const id of ['done', 'failed', 'waiting']) store.added(job(id));
    store.finished('done', 'completed', '1', undefined);
    store.finished('failed', 'failed', undefined, 'Error');
    at(24 * HOUR - 1);
    expect(store.get('done')).toMatchObject({ state: 'completed', resultJson: '1' });
    at(24 * HOUR);
    expect(store.get('done')).toBeUndefined();
    expect(store.get('failed')).toMatchObject({ state: 'failed', failureName: 'Error' });
    at(7 * 24 * HOUR);
    expect(store.get('failed')).toBeUndefined();
    expect(store.get('waiting')).toMatchObject({ state: 'waiting' });
  });

  it('drop the expired ones when another job finishes', () => {
    const { store, at } = records();
    store.added(job('old'));
    store.finished('old', 'completed', undefined, undefined);
    at(24 * HOUR);
    store.added(job('new'));
    store.finished('new', 'completed', undefined, undefined);
    // Back at the start the old one would be within its time, were it still kept.
    at(0);
    expect(store.get('old')).toBeUndefined();
    expect(store.get('new')).toBeDefined();
  });

  it('keep the newest finished jobs of both kinds, and every unfinished one', () => {
    const { store, at } = records({ maxRecords: 2 });
    const kept = () => ['a', 'b', 'c', 'd', 'open'].filter((id) => store.get(id) !== undefined);
    for (const id of ['a', 'b', 'c', 'd', 'open']) store.added(job(id));
    const finish = (id: string, state: 'completed' | 'failed', ms: number) => {
      at(ms);
      store.finished(id, state, undefined, undefined);
    };
    finish('a', 'failed', 1);
    finish('b', 'completed', 2);
    finish('c', 'completed', 3);
    expect(kept()).toEqual(['b', 'c', 'd', 'open']);
    finish('d', 'failed', 4);
    expect(kept()).toEqual(['c', 'd', 'open']);
  });

  it.each([
    ['failed', 'completed'],
    ['completed', 'failed'],
  ] as const)('drop the one that finished first in one millisecond: %s, then %s', (one, two) => {
    const { store } = records({ maxRecords: 1 });
    for (const id of ['second', 'first']) store.added(job(id));
    store.finished('first', one, undefined, undefined);
    store.finished('second', two, undefined, undefined);
    expect(store.get('first')).toBeUndefined();
    expect(store.get('second')).toMatchObject({ state: two });
  });

  it('start again for an id added again, and ignore one never added', () => {
    const { store } = records({ maxRecords: 1 });
    store.added(job('a'));
    store.finished('a', 'completed', '1', undefined);
    store.added(job('a', 5));
    expect(store.get('a')).toMatchObject({ state: 'delayed', resultJson: undefined });
    store.finished('unknown', 'completed', undefined, undefined);
    expect(store.get('unknown')).toBeUndefined();
    expect(store.get('a')).toBeDefined();
  });
});
