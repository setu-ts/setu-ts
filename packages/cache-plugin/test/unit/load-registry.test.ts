import { AsyncLocalStorage } from 'node:async_hooks';
import type { IAsyncContext } from '@setu-ts/common';
import { describe, expect, it } from 'vitest';

import type { LoadFrame, LoadWaiting, WriteTicket } from '../../src/services/load-registry.ts';
import {
  endTickets,
  insideLoadOf,
  openTicketCount,
  releaseTicket,
  shareLoad,
  writeLoadedValue,
  startRefresh,
  takeTicket,
} from '../../src/services/load-registry.ts';

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void; reject(e: unknown): void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

/** Lets every promise that is ready run. */
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Timers a test fires itself. */
function manualTimers(): { waiting: LoadWaiting; fire(): void; open(): number } {
  const timers = new Map<number, () => void>();
  let id = 0;
  return {
    waiting: {
      joinTimeoutMs: 5_000,
      setTimer: (callback, ms) => {
        expect(ms).toBe(5_000);
        timers.set(++id, callback);
        return id as never;
      },
      clearTimer: (handle) => void timers.delete(handle as never),
    },
    fire: () => {
      for (const [key, callback] of [...timers]) {
        timers.delete(key);
        callback();
      }
    },
    open: () => timers.size,
  };
}

function asyncContext(): IAsyncContext<LoadFrame> {
  const storage = new AsyncLocalStorage<LoadFrame>();
  return {
    run: (value, work) => storage.run(value, work),
    get: () => storage.getStore(),
  } as IAsyncContext<LoadFrame>;
}

describe('shareLoad', () => {
  const unbounded: LoadWaiting = { joinTimeoutMs: 5_000 };

  it('gives a caller that joins at any moment a value of its own', async () => {
    let joiners = 0;
    for (let steps = 0; steps < 12; steps++) {
      const store = {};
      const loaded = { n: 1 };
      const load = () =>
        shareLoad(
          store,
          'k',
          () => Promise.resolve(loaded),
          { joinTimeoutMs: 5000 },
          (value) => () => ({ ...value }),
        );
      const first = load();
      for (let step = 0; step < steps; step++) await Promise.resolve();
      const second = await load();
      if (!second.ok || second.ok === 'recursive') throw new Error('expected a value');
      if (second.joined) {
        joiners++;
        expect(second.value).not.toBe(loaded);
      }
      expect(second.value).toEqual(loaded);
      await first;
    }
    expect(joiners).toBeGreaterThan(1);
  });

  it('runs one load for callers of one key, and tells who joined', async () => {
    const store = {};
    const gate = deferred<string>();
    let calls = 0;
    const work = (): Promise<string> => {
      calls++;
      return gate.promise;
    };
    const both = [
      shareLoad(store, 'key', work, unbounded),
      shareLoad(store, 'key', work, unbounded),
    ];
    await settle();
    gate.resolve('value');
    await expect(Promise.all(both)).resolves.toEqual([
      { ok: true, value: 'value', joined: false },
      { ok: true, value: 'value', joined: true },
    ]);
    expect(calls).toBe(1);
    expect(openTicketCount(store)).toBe(0);
  });

  it('gives a failure to every caller, and starts again for the next one', async () => {
    const store = {};
    const error = new Error('failed');
    const fail = (): Promise<string> => Promise.reject(error);
    await expect(
      Promise.all([
        shareLoad(store, 'key', fail, unbounded),
        shareLoad(store, 'key', fail, unbounded),
      ]),
    ).resolves.toEqual([
      { ok: false, error, joined: false },
      { ok: false, error, joined: true },
    ]);
    await expect(
      shareLoad(store, 'key', () => Promise.resolve('again'), unbounded),
    ).resolves.toEqual({ ok: true, value: 'again', joined: false });
  });

  it('keeps keys and stores apart', async () => {
    const [a, b] = [{}, {}];
    const outcomes = await Promise.all([
      shareLoad(a, 'x', () => Promise.resolve(1), unbounded),
      shareLoad(a, 'y', () => Promise.resolve(2), unbounded),
      shareLoad(b, 'x', () => Promise.resolve(3), unbounded),
    ]);
    expect(outcomes).toEqual([1, 2, 3].map((value) => ({ ok: true, value, joined: false })));
  });

  it('answers five callers with the first load to finish after another starts', async () => {
    const store = {};
    const timers = manualTimers();
    const first = deferred<string>();
    const second = deferred<string>();
    const tickets: WriteTicket[] = [];
    const answers: string[] = [];
    const work = (ticket: WriteTicket): Promise<string> => {
      tickets.push(ticket);
      return tickets.length === 1 ? first.promise : second.promise;
    };
    const callers = Array.from({ length: 5 }, () =>
      shareLoad(store, 'key', work, timers.waiting).then((outcome) => {
        if (outcome.ok === true) answers.push(outcome.value);
      }),
    );
    await settle();
    expect(tickets).toHaveLength(1);
    timers.fire();
    await settle();
    expect(tickets).toHaveLength(2);
    first.resolve('first');
    await settle();
    expect(answers).toEqual(Array<string>(5).fill('first'));
    expect(timers.open()).toBe(0);
    await Promise.all(callers);
    second.resolve('second');
    await settle();
    expect(openTicketCount(store)).toBe(0);
  });

  it('answers the first caller even when its load never finishes', async () => {
    const store = {};
    const timers = manualTimers();
    const first = shareLoad(store, 'key', () => new Promise<string>(() => {}), timers.waiting);
    const second = shareLoad(store, 'key', () => Promise.resolve('replacement'), timers.waiting);
    expect(timers.open()).toBe(1);
    timers.fire();
    await expect(Promise.all([first, second])).resolves.toEqual([
      { ok: true, value: 'replacement', joined: true },
      { ok: true, value: 'replacement', joined: false },
    ]);
    expect(timers.open()).toBe(0);
    expect(openTicketCount(store)).toBe(0);
    await expect(
      shareLoad(store, 'key', () => Promise.resolve('fresh'), timers.waiting),
    ).resolves.toEqual({ ok: true, value: 'fresh', joined: false });
  });

  it('stops waiting for an earlier write that never settles', async () => {
    const store = {};
    const timers = manualTimers();
    const written: number[] = [];
    const load = (value: number, write: () => Promise<boolean>) =>
      shareLoad(
        store,
        'k',
        async (ticket) => {
          await writeLoadedValue(store, ticket, write);
          return value;
        },
        timers.waiting,
      );
    const first = load(1, () => new Promise(() => {}));
    await new Promise((resolve) => setImmediate(resolve));
    const second = load(2, () => Promise.resolve(written.push(2) > 0));
    timers.fire();
    await new Promise((resolve) => setImmediate(resolve));
    expect(written).toEqual([]);
    timers.fire();
    expect(await second).toMatchObject({ ok: true, value: 2 });
    expect(await first).toMatchObject({ ok: true, value: 2 });
    expect(written).toEqual([2]);
    expect(timers.open()).toBe(0);
  });

  it('answers a caller at once when its own load fails, and the others with the newer one', async () => {
    const store = {};
    const timers = manualTimers();
    const [first, second] = [deferred<string>(), deferred<string>()];
    const error = new Error('first failure');
    const owner = shareLoad(store, 'key', () => first.promise, timers.waiting);
    const others = [1, 2].map(() => shareLoad(store, 'key', () => second.promise, timers.waiting));
    timers.fire();
    await settle();
    first.reject(error);
    await expect(owner).resolves.toEqual({ ok: false, error, joined: false });
    second.resolve('second');
    await expect(Promise.all(others)).resolves.toEqual([
      { ok: true, value: 'second', joined: false },
      { ok: true, value: 'second', joined: true },
    ]);
    expect(timers.open()).toBe(0);
    expect(openTicketCount(store)).toBe(0);
  });

  it('answers the waiting callers with a newer failure while an older load hangs', async () => {
    const store = {};
    const timers = manualTimers();
    const hanging = deferred<string>();
    const error = new Error('second failure');
    let hangingAnswered = false;
    let ticket: WriteTicket | undefined;
    const first = shareLoad(
      store,
      'key',
      (held) => {
        ticket = held;
        return hanging.promise;
      },
      timers.waiting,
    ).then((outcome) => {
      hangingAnswered = true;
      return outcome;
    });
    const others = [1, 2].map(() =>
      shareLoad(store, 'key', () => Promise.reject(error), timers.waiting),
    );
    await settle();
    timers.fire();
    await expect(Promise.all(others)).resolves.toEqual([
      { ok: false, error, joined: false },
      { ok: false, error, joined: true },
    ]);
    expect(hangingAnswered).toBe(false);
    expect(ticket?.current).toBe(false);
    await expect(
      shareLoad(store, 'key', () => Promise.resolve('next'), timers.waiting),
    ).resolves.toEqual({ ok: true, value: 'next', joined: false });
    hanging.resolve('late');
    await expect(first).resolves.toEqual({ ok: true, value: 'late', joined: false });
    expect(timers.open()).toBe(0);
    expect(openTicketCount(store)).toBe(0);
  });

  it('gives every waiting caller a timer, and starts one extra load per elapsed wait', async () => {
    const store = {};
    const timers = manualTimers();
    const gates = Array.from({ length: 5 }, () => deferred<string>());
    let count = 0;
    const callers = gates.map((gate) =>
      shareLoad(
        store,
        'key',
        () => {
          count++;
          return gate.promise;
        },
        timers.waiting,
      ),
    );
    await settle();
    for (const expected of [2, 3, 4]) {
      // Everyone without a load waits on its own timer: Workers needs that.
      expect(timers.open()).toBe(6 - expected);
      timers.fire();
      await settle();
      expect(count).toBe(expected);
    }
    gates[2]!.resolve('third');
    await expect(Promise.all(callers)).resolves.toEqual(
      gates.map((_, index) => ({ ok: true, value: 'third', joined: index !== 2 })),
    );
    expect(timers.open()).toBe(0);
    expect(openTicketCount(store)).toBe(0);
  });

  it('answers a loader that asks for its own key, and nobody else, with "recursive"', async () => {
    const store = {};
    const waiting: LoadWaiting = { joinTimeoutMs: 5_000, context: asyncContext() };
    const inner = (): Promise<string> => Promise.resolve('inner');
    const outcome = await shareLoad(
      store,
      'key',
      async () => [
        await shareLoad(store, 'key', inner, waiting),
        await shareLoad(store, 'other', () => shareLoad(store, 'key', inner, waiting), waiting),
        await shareLoad(store, 'free', inner, waiting),
      ],
      waiting,
    );
    expect(outcome).toEqual({
      ok: true,
      joined: false,
      value: [
        { ok: 'recursive' },
        { ok: true, value: { ok: 'recursive' }, joined: false },
        { ok: true, value: 'inner', joined: false },
      ],
    });
  });

  it('does not count work that outlives its loader as recursive', async () => {
    const store = {};
    const context = asyncContext();
    const waiting: LoadWaiting = { joinTimeoutMs: 5_000, context };
    let later!: Promise<boolean>;
    await shareLoad(
      store,
      'key',
      () => {
        expect(insideLoadOf(store, 'key', context)).toBe(true);
        later = settle().then(() => insideLoadOf(store, 'key', context));
        return Promise.resolve();
      },
      waiting,
    );
    await expect(later).resolves.toBe(false);
  });
});

describe('write tickets', () => {
  it('end when their key changes, and only theirs', () => {
    const store = {};
    const [a, b] = [takeTicket(store, 'a'), takeTicket(store, 'b')];
    endTickets(store, 'a');
    expect([a.current, b.current]).toEqual([false, true]);
    endTickets(store, undefined);
    expect(b.current).toBe(false);
    expect(openTicketCount(store)).toBe(0);
  });

  it('of values the application set survive a change that only ends loads', () => {
    const store = {};
    const [loaded, given] = [takeTicket(store, 'key'), takeTicket(store, 'key', true)];
    endTickets(store, 'key', true);
    expect([loaded.current, given.current]).toEqual([false, true]);
    releaseTicket(store, 'key', loaded);
    expect(openTicketCount(store)).toBe(1);
    endTickets(store, 'key');
    expect(given.current).toBe(false);
  });

  it.each(['base', 'variant'])(
    'ends a shared variant load when its %s key changes',
    async (key) => {
      const store = {};
      const timers = manualTimers();
      const gate = deferred<string>();
      let ticket: WriteTicket | undefined;
      const original = shareLoad(
        store,
        'variant',
        (held) => {
          ticket = held;
          return gate.promise;
        },
        timers.waiting,
        undefined,
        false,
        'base',
      );
      await settle();
      expect(openTicketCount(store)).toBe(1);
      endTickets(store, key);
      expect(ticket?.current).toBe(false);
      expect(openTicketCount(store)).toBe(0);
      await expect(
        shareLoad(store, 'variant', () => Promise.resolve('refreshed'), timers.waiting),
      ).resolves.toEqual({ ok: true, value: 'refreshed', joined: false });
      gate.resolve('original');
      await expect(original).resolves.toEqual({ ok: true, value: 'original', joined: false });
    },
  );

  it('a changed key is loaded anew instead of joining the load that began before', async () => {
    const store = {};
    const gate = deferred<string>();
    const old = shareLoad(store, 'key', () => gate.promise, { joinTimeoutMs: 1 });
    await settle();
    endTickets(store, 'key');
    await expect(
      shareLoad(store, 'key', () => Promise.resolve('new'), { joinTimeoutMs: 1 }),
    ).resolves.toEqual({ ok: true, value: 'new', joined: false });
    gate.resolve('old');
    await expect(old).resolves.toEqual({ ok: true, value: 'old', joined: false });
  });
});

describe('startRefresh', () => {
  it('runs once at a time and pauses a key for ten seconds after a failure', async () => {
    const store = {};
    let now = 1_000;
    const clock = (): number => now;
    let runs = 0;
    const fail = (): Promise<void> => {
      runs++;
      return Promise.reject(new Error('down'));
    };
    const first = startRefresh(store, 'key', clock, fail);
    expect(startRefresh(store, 'key', clock, fail)).toBe(first);
    await expect(first).resolves.toBe(false);

    now += 9_999;
    expect(startRefresh(store, 'key', clock, fail)).toBeUndefined();
    await expect(startRefresh(store, 'other', clock, () => Promise.resolve())).resolves.toBe(true);
    now += 1;
    await expect(startRefresh(store, 'key', clock, () => Promise.resolve())).resolves.toBe(true);
    // A success leaves no pause.
    await expect(startRefresh(store, 'key', clock, fail)).resolves.toBe(false);
    expect(runs).toBe(2);
    expect(openTicketCount(store)).toBe(0);
  });

  it('a clock set back does not lengthen the pause', async () => {
    const store = {};
    let now = 50_000;
    const clock = (): number => now;
    await startRefresh(store, 'key', clock, () => Promise.reject(new Error('down')));
    now = 10_000;
    await expect(startRefresh(store, 'key', clock, () => Promise.resolve())).resolves.toBe(true);
  });
});
