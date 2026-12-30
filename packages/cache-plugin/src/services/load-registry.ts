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

/** A load other callers may wait for. */
interface SharedLoad {
  readonly settled: Promise<Settled<unknown>>;
  readonly ticket: OpenTicket;
  /** Whether the store answered its first read. Also `true` when the work reports no read. */
  storeAnswered: boolean;
  /** How many callers have waited for it. */
  waiters: number;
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
  /** Whether to load without the store: the load this one replaces got no answer from it. */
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
 * What waiting for a load needs from the runtime. Without timers a wait has no bound; without a
 * context a loader asking for its own key is ended by the bound.
 *
 * @internal
 */
export interface LoadWaiting {
  /** The longest wait for another caller's load, in milliseconds. */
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
 * @returns The ticket
 * @internal
 */
export function takeTicket(store: object, key: string, explicit = false): WriteTicket {
  const { tickets } = workOf(store);
  const ticket: OpenTicket = { current: true, explicit };
  const held = tickets.get(key);
  if (held === undefined) tickets.set(key, new Set([ticket]));
  else held.add(ticket);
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
  const held = tickets.get(key);
  if (held?.delete(ticket as OpenTicket) === true && held.size === 0) tickets.delete(key);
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
      held.delete(ticket);
    }
    if (held.size === 0) tickets.delete(name);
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
  let count = 0;
  for (const held of workOf(store).tickets.values()) count += held.size;
  return count;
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
 * Starts a load, or waits for the one that is running for the key.
 *
 * A caller waits at most `joinTimeoutMs`. Then the first such caller starts a load of its own, which
 * the others wait for, with a new bound; the overtaken load keeps its own caller and may no longer
 * write. When the overtaken load still had no answer from the store, the new one skips the store.
 *
 * @param store - The store object
 * @param key - The complete key
 * @param work - The load; it checks its ticket right before it writes
 * @param waiting - The bound, the timers and the context
 * @param copying - Called with the value before the caller that loaded it goes on, and only when
 *   others waited; what it returns gives each of them their value. Without it they share the value.
 * @param reportsRead - Whether the work reports the answer to its first read
 * @returns How the load ended, and whether another caller had started it
 * @internal
 */
export async function shareLoad<T>(
  store: object,
  key: string,
  work: (ticket: WriteTicket, read: FirstRead) => Promise<T>,
  waiting: LoadWaiting,
  copying?: (value: T) => () => T,
  reportsRead = false,
): Promise<LoadOutcome<T>> {
  const { loads } = workOf(store);
  let skip = false;
  for (;;) {
    const running = loads.get(key);
    if (running === undefined) {
      return {
        joined: false,
        ...(await startLoad(store, key, work, waiting.context, copying, reportsRead, skip)),
      };
    }
    if (insideLoadOf(store, key, waiting.context)) return { ok: 'recursive' };
    running.waiters++;
    // One key holds one type of value, as `ICacheStore.get` assumes too.
    const settled = (await settledWithin(running.settled, waiting)) as Settled<T> | undefined;
    if (settled?.ok === true) {
      const { value, forWaiter } = settled;
      return { ok: true, joined: true, value: forWaiter === undefined ? value : forWaiter() };
    }
    if (settled !== undefined) {
      return { joined: true, ...(running.storeAnswered ? {} : { unavailable: true }), ...settled };
    }
    skip ||= !running.storeAnswered;
    if (loads.get(key) === running) {
      running.ticket.current = false;
      loads.delete(key);
    }
  }
}

/** Registers and runs one load. */
function startLoad<T>(
  store: object,
  key: string,
  work: (ticket: WriteTicket, read: FirstRead) => Promise<T>,
  context: IAsyncContext<LoadFrame> | undefined,
  copying: ((value: T) => () => T) | undefined,
  reportsRead: boolean,
  skip: boolean,
): Promise<Settled<T>> {
  const { loads } = workOf(store);
  const ticket = takeTicket(store, key) as OpenTicket;
  const end = (settled: Settled<T>): Settled<T> => {
    releaseTicket(store, key, ticket);
    // A newer load may have taken the place.
    if (loads.get(key) === load) loads.delete(key);
    return settled;
  };
  const settled = Promise.resolve()
    .then(() =>
      runInsideLoad(store, key, context, () =>
        work(ticket, {
          skip,
          answered: () => {
            load.storeAnswered = true;
          },
        }),
      ),
    )
    .then(
      (value) =>
        end({
          ok: true,
          value,
          ...(copying !== undefined && load.waiters > 0 ? { forWaiter: copying(value) } : {}),
        }),
      (error: unknown) => end({ ok: false, error }),
    );
  const load: SharedLoad = { settled, ticket, waiters: 0, storeAnswered: !reportsRead };
  loads.set(key, load);
  return settled;
}

/** Waits for a load, or gives `undefined` once the bound has passed. */
async function settledWithin(
  settled: Promise<Settled<unknown>>,
  { joinTimeoutMs, setTimer, clearTimer }: LoadWaiting,
): Promise<Settled<unknown> | undefined> {
  if (setTimer === undefined || clearTimer === undefined) return await settled;
  let timer: TimerHandle;
  const bound = new Promise<undefined>((resolve) => {
    timer = setTimer(() => resolve(undefined), joinTimeoutMs);
  });
  try {
    return await Promise.race([settled, bound]);
  } finally {
    clearTimer(timer);
  }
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
