/**
 * `maxQueue` bounds the tasks that wait for a worker. A task that an idle,
 * starting or startable worker is about to take is not waiting.
 */
import { describe, expect, it } from 'vitest';

import { WorkerQueueFullError } from '../../src/errors.ts';
import type { WorkerPoolPluginOptions } from '../../src/interfaces/index.ts';
import { WorkerPoolService } from '../../src/services/worker-pool-service.ts';
import { createFakeRuntime, FakeHost, FakeTimers } from '../fixtures/fakes.ts';

const RESIZE = 'file:///tasks/resize.ts';
const HASH = 'file:///tasks/hash.ts';

function setup(options: WorkerPoolPluginOptions) {
  const host = new FakeHost(4);
  const timers = new FakeTimers();
  const service = new WorkerPoolService({ ...options, host }, createFakeRuntime(timers));
  const outcomes: string[] = [];
  /** Starts a call and records how it ends, so no rejection stays unhandled. */
  const run = (module: string, input: string, signal?: AbortSignal): Promise<void> =>
    service.run<string, string>(module, input, signal === undefined ? {} : { signal }).then(
      (result) => void outcomes.push(result),
      (error: unknown) =>
        void outcomes.push(
          error instanceof WorkerQueueFullError ? `${input}: full` : `${input}: ${String(error)}`,
        ),
    );
  /** Every input a worker was given, in order of dispatch per worker. */
  const dispatched = (): unknown[] =>
    host.handles.flatMap((handle) => handle.requests.map((request) => request.input));
  return { service, host, timers, run, outcomes, dispatched };
}

/** Lets every settled promise reach its handlers. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe('maxQueue', () => {
  // workers, maxQueue → how many of ten calls made at once are taken.
  for (const [workers, maxQueue, taken] of [
    [1, 0, 1],
    [4, 0, 4],
    [4, 1, 5],
    [2, 3, 5],
    [4, Infinity, 10],
  ] as const) {
    it(`takes ${taken} of ten calls with ${workers} workers and maxQueue ${maxQueue}`, async () => {
      const { host, run, outcomes, dispatched } = setup({
        maxWorkers: workers,
        defaultPoolSize: workers,
        maxQueue,
      });
      const calls = Array.from({ length: 10 }, (_, index) => run(RESIZE, `task ${index}`));
      await settle();
      expect(outcomes).toHaveLength(10 - taken);
      expect(outcomes.every((outcome) => outcome.endsWith(': full'))).toBe(true);

      for (const handle of host.handles) handle.emitReady();
      // Each worker answers what it was given until nothing is left.
      for (let answered = 0; answered < taken;) {
        for (const handle of host.handles) {
          for (let next = handle.answered ?? 0; next < handle.requests.length; next++) {
            handle.replyOk(`done ${String(handle.requests[next]!.input)}`, next);
            handle.answered = next + 1;
            answered++;
          }
        }
      }
      await Promise.all(calls);
      const expected = Array.from({ length: taken }, (_, index) => `task ${index}`);
      expect([...dispatched()].sort()).toEqual(expected);
      expect(outcomes.filter((outcome) => outcome.startsWith('done')).sort()).toEqual(
        expected.map((input) => `done ${input}`),
      );
    });
  }

  it('runs a task at once on an idle worker when nothing may wait', async () => {
    const { host, run, outcomes } = setup({ maxWorkers: 1, maxQueue: 0 });
    const first = run(RESIZE, 'first');
    host.handles[0]!.emitReady();
    host.handles[0]!.replyOk('one');
    await first;
    const second = run(RESIZE, 'second');
    await run(RESIZE, 'third');
    host.handles[0]!.replyOk('two');
    await second;
    expect(outcomes).toEqual(['one', 'third: full', 'two']);
    expect(host.handles).toHaveLength(1);
  });

  it('takes over the idle worker of another module, and refuses while it is busy', async () => {
    const { host, run, outcomes } = setup({ maxWorkers: 1, maxQueue: 0 });
    const resize = run(RESIZE, 'resize');
    host.handles[0]!.emitReady();
    await run(HASH, 'early');
    host.handles[0]!.replyOk('resized');
    await resize;
    const hash = run(HASH, 'hash');
    await run(HASH, 'second hash');
    await settle();
    host.handles[1]!.emitReady();
    host.handles[1]!.replyOk('hashed');
    await hash;
    expect(outcomes).toEqual(['early: full', 'resized', 'second hash: full', 'hashed']);
  });

  it('gives the place of a cancelled waiting call to the next one, which runs once', async () => {
    const { service, host, run, outcomes, dispatched } = setup({ maxWorkers: 1, maxQueue: 1 });
    const running = run(RESIZE, 'running');
    host.handles[0]!.emitReady();
    const cancel = new AbortController();
    const waiting = run(RESIZE, 'waiting', cancel.signal);
    await run(RESIZE, 'refused');
    cancel.abort(new Error('client left'));
    await waiting;
    expect(service.stats()[0]).toMatchObject({ queued: 0, busy: 1 });
    const next = run(RESIZE, 'next');
    host.handles[0]!.replyOk('first');
    host.handles[0]!.replyOk('second');
    await Promise.all([running, next]);
    expect(outcomes).toEqual(['refused: full', 'waiting: Error: client left', 'first', 'second']);
    expect(dispatched()).toEqual(['running', 'next']);
  });

  it('frees the place of a call that waited longer than its limit', async () => {
    const { host, timers, run, outcomes, dispatched } = setup({
      maxWorkers: 1,
      maxQueue: 0,
      taskTimeoutMs: 100,
    });
    const slow = run(RESIZE, 'slow');
    timers.fire(100);
    await slow;
    const next = run(RESIZE, 'next');
    host.handles.at(-1)!.emitReady();
    host.handles.at(-1)!.replyOk('done');
    await next;
    expect(outcomes[0]).toMatch(/^slow: WorkerTaskTimeoutError/);
    expect(outcomes[1]).toBe('done');
    expect(dispatched()).toEqual(['next']);
  });
});

describe('maxMemoryMb', () => {
  it('reaches each worker, the entry of its pool first', () => {
    const { host, run } = setup({ maxMemoryMb: 256, pools: { [HASH]: { maxMemoryMb: 64 } } });
    void run(RESIZE, 'a');
    void run(HASH, 'b');
    expect(host.spawnOptions).toEqual([{ maxMemoryMb: 256 }, { maxMemoryMb: 64 }]);
  });

  it('passes no options without a limit', () => {
    const { host, run } = setup({});
    void run(RESIZE, 'a');
    expect(host.spawnOptions).toEqual([undefined]);
  });
});
