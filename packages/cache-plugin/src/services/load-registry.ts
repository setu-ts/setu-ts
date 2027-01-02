/**
 * Loads, refreshes and writes that are running, per store and key.
 *
 * It answers three questions for one process: may this caller wait for a load that is already
 * running, may a finished load still write its value, and may a background refresh start. Several
 * processes sharing one Redis are not coordinated: each has its own registry.
 *
 * It holds only keys with work in progress, and for ten seconds the keys whose refresh failed.
 *
 * @module
 */
import type { IAsyncContext, TimerHandle } from '@setu-ts/common';

/** How long a key's next background refresh waits after one failed, in milliseconds. */
const REFRESH_PAUSE_MS = 10_000;

/**
 * The right to write one key, taken before its value is read. A `set`, `delete` or `clear` of the
 * key ends it, so an older value cannot replace a newer one.
 *
 * @internal
 */
export interface WriteTicket {
  /** Whether nothing has changed the key since the ticket was taken. */
  readonly current: boolean;
}

/** A ticket as the registry sees it. */
interface OpenTicket {
  current: boolean;
  /** Whether it belongs to a value the application set, not to one that was loaded. */
  readonly explicit: boolean;
  load?: LoadWrites;
  readonly otherKey?: string;
}

/**
 * One running load, as the async context of its loader sees it.
 *
 * @internal
 */
export interface LoadFrame {
  /** The store the load belongs to. */
  readonly store: object;
  /** The key being loaded. */
  readonly key: string;
  /** Whether the loader is still running. */
  running: boolean;
  /** The load whose loader started this one. */
  readonly parent: LoadFrame | undefined;
}

/** Serializes the writes of loads started for the same set of callers. */
interface LoadWrites {
  readonly key: string;
  /** The timers that bound the wait for an earlier write. */
  readonly waiting: LoadWaiting;
  pending?: Promise<unknown> | undefined;
}

/** The callers that share the loads of one key. */
interface SharedLoad {
  /** The callers without an answer yet. */
  readonly answers: Map<
    symbol,
    (result: Settled<unknown>, owner: symbol, answered: boolean) => void
  >;
  /** The callers that started a load themselves. */
  readonly owners: Set<symbol>;
  readonly writes: LoadWrites;
  /** The load started last, and whether the store answered its first read. */
  latest?: { answered: boolean };
}

/** How a load ended; a failure is data, so nobody has to handle a shared rejection. */
type Settled<T> =
  | {
      readonly ok: true;
      readonly value: T;
      /** Gives each caller that waited its own value. */
      readonly forWaiter?: () => T;
    }
  | { readonly ok: false; readonly error: unknown };

/**
 * The first store read of a load.
 *
 * @internal
 */
export interface FirstRead {
  /** Whether to load without the store because the latest load has no answer from it. */
  readonly skip: boolean;
  /** Tells that the store answered. */
  answered(): void;
}

/**
 * What a caller of {@linkcode shareLoad} gets.
 *
 * @internal
 */
export type LoadOutcome<T> =
  /** The load ended; `joined` tells whether another caller had started it. */
  | (Settled<T> & { readonly joined: boolean; readonly unavailable?: true })
  /** The caller runs inside the load it asked for, so waiting would never end. */
  | { readonly ok: 'recursive' };

/**
 * What waiting for a load needs from the runtime. Timers let another caller start a load. The
 * async context lets a loader detect a request for its own key.
 *
 * @internal
 */
export interface LoadWaiting {
  /** The delay before another load starts, in milliseconds. */
  readonly joinTimeoutMs: number;
  /** Starts a one-shot timer. */
  readonly setTimer?: ((callback: () => void, ms: number) => TimerHandle) | undefined;
  /** Cancels it. */
  readonly clearTimer?: ((handle: TimerHandle) => void) | undefined;
  /** Tells which loads the calling code runs inside. */
  readonly context?: IAsyncContext<LoadFrame> | undefined;
}

/** Everything in progress on one store. */
interface StoreWork {
  readonly tickets: Map<string, Set<OpenTicket>>;
  readonly loads: Map<string, SharedLoad>;
  readonly refreshes: Map<string, Promise<boolean>>;
  /** When each key's last refresh failed; oldest first, since every pause is equally long. */
  readonly failedRefreshes: Map<string, number>;
}

const workByStore = new WeakMap<object, StoreWork>();

/** The work of a store, created on first use. */
function workOf(store: object): StoreWork {
  let work = workByStore.get(store);
  if (work === undefined) {
    work = {
      tickets: new Map(),
      loads: new Map(),
      refreshes: new Map(),
      failedRefreshes: new Map(),
    };
    workByStore.set(store, work);
  }
  return work;
}

/**
 * Takes a ticket for a key. Give it back with {@linkcode releaseTicket}.
 *
 * @param store - The store object the key lives in
 * @param key - The complete key
 * @param explicit - Whether the value was given by the application rather than loaded
 * @param otherKey - A second key whose changes also end this ticket
 * @returns The ticket
 * @internal
 */
export function takeTicket(
  store: object,
  key: string,
  explicit = false,
  otherKey?: string,
): WriteTicket {
  const { tickets } = workOf(store);
  const ticket: OpenTicket = {
    current: true,
    explicit,
    ...(otherKey === undefined ? {} : { otherKey }),
  };
  for (const name of otherKey === undefined ? [key] : [key, otherKey]) {
    const held = tickets.get(name);
    if (held === undefined) tickets.set(name, new Set([ticket]));
    else held.add(ticket);
  }
  return ticket;
}

/**
 * Gives a ticket back once its work is over. A ticket that was ended already is ignored.
 *
 * @param store - The store object
 * @param key - The complete key
 * @param ticket - The ticket from {@linkcode takeTicket}
 * @internal
 */
export function releaseTicket(store: object, key: string, ticket: WriteTicket): void {
  const { tickets } = workOf(store);
  const open = ticket as OpenTicket;
  const otherKey = open.load?.key === key ? open.otherKey : open.load?.key;
  for (const name of otherKey === undefined ? [key] : [key, otherKey]) {
    const held = tickets.get(name);
    if (held?.delete(open) === true && held.size === 0) tickets.delete(name);
  }
}

/**
 * Ends the tickets of a key, and lets the next caller start a new load instead of joining one that
 * began before the change.
 *
 * @param store - The store object
 * @param key - The complete key, or `undefined` for every key of the store
 * @param loadedOnly - Leave the tickets of values the application set, so that only loads lose
 *   theirs. Used after a change is written, and before a committed value is: a later `set` may
 *   already be waiting then
 * @internal
 */
export function endTickets(store: object, key: string | undefined, loadedOnly = false): void {
  const { tickets, loads, refreshes } = workOf(store);
  for (const name of key === undefined ? [...tickets.keys()] : [key]) {
    const held = tickets.get(name);
    if (held === undefined) continue;
    for (const ticket of held) {
      if (loadedOnly && ticket.explicit) continue;
      ticket.current = false;
      const load = ticket.load;
      if (load !== undefined && loads.get(load.key)?.writes === load) loads.delete(load.key);
      releaseTicket(store, name, ticket);
    }
  }
  for (const running of [loads, refreshes]) {
    if (key === undefined) running.clear();
    else running.delete(key);
  }
}

/**
 * How many tickets are held on a store.
 *
 * @param store - The store object
 * @returns The number of loads and writes in progress
 * @internal
 */
export function openTicketCount(store: object): number {
  const open = new Set<OpenTicket>();
  for (const held of workOf(store).tickets.values()) {
    for (const ticket of held) open.add(ticket);
  }
  return open.size;
}

/**
 * Whether the calling code runs inside a load of this key.
 *
 * @param store - The store object
 * @param key - The complete key
 * @param context - The context loads run in
 * @returns `true` inside a loader of the key that has not finished
 * @internal
 */
export function insideLoadOf(
  store: object,
  key: string,
  context: IAsyncContext<LoadFrame> | undefined,
): boolean {
  for (let frame = context?.get(); frame !== undefined; frame = frame.parent) {
    if (frame.running && frame.store === store && frame.key === key) return true;
  }
  return false;
}

/**
 * Runs a loader so that {@linkcode insideLoadOf} answers `true` inside it.
 *
 * @param store - The store object
 * @param key - The complete key
 * @param context - The context to run in, if the runtime has one
 * @param loader - The work
 * @returns What the loader returns
 * @internal
 */
export async function runInsideLoad<T>(
  store: object,
  key: string,
  context: IAsyncContext<LoadFrame> | undefined,
  loader: () => Promise<T>,
): Promise<T> {
  if (context === undefined) return await loader();
  const frame: LoadFrame = { store, key, running: true, parent: context.get() };
  try {
    return await context.run(frame, loader);
  } finally {
    frame.running = false;
  }
}

/**
 * Shares the first successful load of a key. A caller that waits `joinTimeoutMs` in which no load
 * started starts one. If the latest load has no answer from the store, the next one skips it.
 *
 * A failed load is its own caller's answer at once. The failure of the load started last is also
 * the answer of every caller that started none, so a load that never ends holds back only itself.
 *
 * Every waiting caller has a timer of its own: Cloudflare Workers ends a request that waits only
 * for the work of another request.
 *
 * @param store - The store object
 * @param key - The complete key
 * @param work - The load
 * @param waiting - The delay, timers and context
 * @param copying - Gives each caller that joined the winning load its own copy
 * @param reportsRead - Whether the work reports the answer to its first read
 * @param otherKey - A second key whose changes prevent a write
 * @returns How the load ended, and whether another caller started the winning load
 * @internal
 */
export async function shareLoad<T>(
  store: object,
  key: string,
  work: (ticket: WriteTicket, read: FirstRead) => Promise<T>,
  waiting: LoadWaiting,
  copying?: (value: T) => () => T,
  reportsRead = false,
  otherKey?: string,
): Promise<LoadOutcome<T>> {
  const { loads } = workOf(store);
  const existing = loads.get(key);
  if (existing !== undefined && insideLoadOf(store, key, waiting.context))
    return { ok: 'recursive' };
  const group: SharedLoad = existing ?? {
    answers: new Map(),
    owners: new Set(),
    writes: { key, waiting },
  };
  const owner = Symbol();
  const start = (): void => {
    const skip = group.latest?.answered === false;
    const ticket = takeTicket(store, key, false, otherKey) as OpenTicket;
    ticket.load = group.writes;
    if (loads.get(key) !== group) {
      ticket.current = false;
      releaseTicket(store, key, ticket);
    }
    const state = { answered: !reportsRead };
    group.latest = state;
    group.owners.add(owner);
    const read: FirstRead = {
      skip,
      answered: () => {
        state.answered = true;
      },
    };
    const end = (result: Settled<T>): void => {
      releaseTicket(store, key, ticket);
      if (group.answers.size === 0) return;
      if (!result.ok && group.latest !== state) {
        group.answers.get(owner)?.(result, owner, state.answered);
        group.answers.delete(owner);
        return;
      }
      if (loads.get(key) === group) loads.delete(key);
      for (const held of workOf(store).tickets.get(key) ?? []) {
        if (held.load !== group.writes) continue;
        held.current = false;
        releaseTicket(store, key, held);
      }
      let shared: Settled<T> = result;
      if (result.ok && copying !== undefined && group.answers.size > 1) {
        try {
          shared = { ...result, forWaiter: copying(result.value) };
        } catch (error) {
          shared = { ok: false, error };
        }
      }
      for (const [caller, answer] of group.answers) {
        // A caller whose own load still runs waits for that one.
        if (!result.ok && caller !== owner && group.owners.has(caller)) continue;
        group.answers.delete(caller);
        answer(shared, owner, state.answered);
      }
    };
    void Promise.resolve()
      .then(() => runInsideLoad(store, key, waiting.context, () => work(ticket, read)))
      .then(
        (value) => end({ ok: true, value }),
        (error: unknown) => end({ ok: false, error }),
      );
  };

  const outcome = new Promise<LoadOutcome<T>>((resolve, reject) => {
    group.answers.set(owner, (settled, winner, answered) => {
      // Calls sharing one store key use the same value type.
      const result = settled as Settled<T>;
      const joined = winner !== owner;
      try {
        if (!result.ok) {
          resolve({ ...result, joined, ...(joined && !answered ? { unavailable: true } : {}) });
        } else {
          resolve({
            ok: true,
            joined,
            value: joined && result.forWaiter !== undefined ? result.forWaiter() : result.value,
          });
        }
      } catch (error) {
        reject(error);
      }
    });
  });
  if (existing === undefined) {
    loads.set(key, group);
    start();
    return await outcome;
  }
  const stop = startWhenQuiet(group, waiting, () => {
    if (group.answers.has(owner)) start();
  });
  try {
    return await outcome;
  } finally {
    stop();
  }
}

/**
 * Calls `start` once `joinTimeoutMs` have passed in which no load of the group started. Another
 * start begins the wait again, so callers never start two loads within one wait.
 *
 * @returns Stops the timer
 */
function startWhenQuiet(
  group: SharedLoad,
  { setTimer, clearTimer, joinTimeoutMs }: LoadWaiting,
  start: () => void,
): () => void {
  if (setTimer === undefined || clearTimer === undefined) return () => {};
  let timer: TimerHandle | undefined;
  const wait = (): void => {
    const seen = group.latest;
    timer = setTimer(() => {
      timer = undefined;
      if (group.latest === seen) start();
      else wait();
    }, joinTimeoutMs);
  };
  wait();
  return () => {
    if (timer !== undefined) clearTimer(timer);
  };
}

/**
 * Stores a loaded value in order with other writes for the same waiting callers.
 * A successful write ends the rights of older loads that have yet to write. An earlier write that
 * does not settle within `joinTimeoutMs` is no longer waited for, so it cannot block the key.
 *
 * @param store - The store object
 * @param ticket - The load's ticket
 * @param write - Writes and reports whether the value was stored
 * @internal
 */
export async function writeLoadedValue(
  store: object,
  ticket: WriteTicket,
  write: () => Promise<boolean>,
): Promise<boolean> {
  const { load } = ticket as OpenTicket;
  if (load === undefined) {
    return ticket.current && (await write());
  }
  const previous = load.pending;
  const pending = (async () => {
    if (previous !== undefined) await settledInTime(previous, load.waiting);
    if (!ticket.current || !(await write())) return false;
    for (const older of workOf(store).tickets.get(load.key) ?? []) {
      if (older === ticket) break;
      if (older.load !== load) continue;
      older.current = false;
      releaseTicket(store, load.key, older);
    }
    return true;
  })();
  load.pending = pending;
  try {
    return await pending;
  } finally {
    if (load.pending === pending) load.pending = undefined;
  }
}

/** Waits until `work` settles, at most `joinTimeoutMs` where the runtime has timers. */
async function settledInTime(
  work: Promise<unknown>,
  { setTimer, clearTimer, joinTimeoutMs }: LoadWaiting,
): Promise<void> {
  await new Promise<void>((resolve) => {
    const timer = setTimer?.(resolve, joinTimeoutMs);
    const done = (): void => {
      if (timer !== undefined) clearTimer?.(timer);
      resolve();
    };
    work.then(done, done);
  });
}

/**
 * Starts the background refresh of a key, unless one runs or one failed within the last ten
 * seconds.
 *
 * @param store - The store object
 * @param key - The complete key
 * @param now - The wall clock, in milliseconds
 * @param work - The refresh; it checks its ticket right before it writes
 * @returns Settles with whether the refresh succeeded, also for one already running; `undefined`
 *   while the key pauses
 * @internal
 */
export function startRefresh(
  store: object,
  key: string,
  now: () => number,
  work: (ticket: WriteTicket) => Promise<void>,
): Promise<boolean> | undefined {
  const { refreshes, failedRefreshes } = workOf(store);
  const running = refreshes.get(key);
  if (running !== undefined) return running;
  const at = now();
  for (const [failed, since] of failedRefreshes) {
    // A clock set back must not lengthen a pause.
    if (at >= since && at - since < REFRESH_PAUSE_MS) break;
    failedRefreshes.delete(failed);
  }
  if (failedRefreshes.has(key)) return undefined;

  const ticket = takeTicket(store, key);
  const end = (succeeded: boolean): boolean => {
    releaseTicket(store, key, ticket);
    if (refreshes.get(key) === refresh) refreshes.delete(key);
    if (!succeeded) {
      failedRefreshes.delete(key);
      failedRefreshes.set(key, now());
    }
    return succeeded;
  };
  const refresh: Promise<boolean> = Promise.resolve()
    .then(() => work(ticket))
    .then(
      () => end(true),
      () => end(false),
    );
  refreshes.set(key, refresh);
  return refresh;
}
