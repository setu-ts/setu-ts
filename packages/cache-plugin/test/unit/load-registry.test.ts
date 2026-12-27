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

  it('lets one waiter overtake a load that takes too long; the others wait for that one', async () => {
    const store = {};
    const timers = manualTimers();
    const gates = [deferred<string>(), deferred<string>()];
    const tickets: WriteTicket[] = [];
    const work = (ticket: WriteTicket): Promise<string> => {
      tickets.push(ticket);
      return gates[tickets.length - 1]!.promise;
    };
    const callers = [1, 2, 3].map(() => shareLoad(store, 'key', work, timers.waiting));
    await settle();
    expect(tickets).toHaveLength(1);
    timers.fire();
    await settle();
    expect(tickets).toHaveLength(2);
    expect(tickets.map((ticket) => ticket.current)).toEqual([false, true]);

    gates[1]!.resolve('new');
    await expect(callers[1]).resolves.toEqual({ ok: true, value: 'new', joined: false });
    await expect(callers[2]).resolves.toEqual({ ok: true, value: 'new', joined: true });
    gates[0]!.resolve('old');
    await expect(callers[0]).resolves.toEqual({ ok: true, value: 'old', joined: false });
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
