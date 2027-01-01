import type { IPlugin, IRuntimeServices, TimerHandle } from '@setu-ts/common';
import { CAPABILITIES, describeValueKind, PLUGIN_PRIORITY } from '@setu-ts/common';
import { VERSION } from './version.ts';

/**
 * A clock that stands still until a test moves it.
 *
 * @since 0.15.0
 */
export interface TestClock {
  /** Gives the application this clock. Pass it in `overrides` or `plugins`. */
  readonly plugin: IPlugin;
  /**
   * The current time.
   *
   * @returns Epoch milliseconds
   */
  readonly now: () => number;
  /**
   * Moves the time forward and runs the timers that come due, in order. After
   * each timer it waits one turn of the event loop, so work the timer started
   * can arm its next timer.
   *
   * @param ms - How far to move, in milliseconds
   * @throws {RangeError} When `ms` is not a whole number from 0
   * @throws {Error} When no application has started with {@linkcode TestClock.plugin},
   *   or an earlier `advance()` is still running: await each call
   */
  advance(ms: number): Promise<void>;
}

/** One armed timer; the object is its own handle. */
interface Timer {
  readonly fn: () => void;
  readonly every: number | undefined;
  due: number;
}

/**
 * Creates a clock for tests of time: scheduled jobs, expiry, timeouts.
 *
 * It replaces the wall clock (`runtime.now()`), the steady clock
 * (`runtime.hrtime()`) and the timers (`setTimeout`, `setInterval`) of the
 * application together, so they cannot disagree. Code that calls `Date.now()`
 * or the global `setTimeout` keeps the real time.
 *
 * @example
 * ```typescript
 * const clock = createTestClock('2026-01-01T00:00:00Z');
 * const app = await createTestApp({ app: createApp(), overrides: [clock.plugin] });
 * await clock.advance(3 * 60 * 60 * 1000); // an hourly job runs three times
 * ```
 * @param start - The time to begin at: a `Date`, epoch milliseconds or a date text
 * @returns The clock
 * @throws {RangeError} When `start` is not a valid time
 * @since 0.15.0
 */
export function createTestClock(start: Date | number | string): TestClock {
  const epoch = new Date(start).getTime();
  if (Number.isNaN(epoch)) {
    throw new RangeError(
      `createTestClock: 'start' must be a valid time; received ${describeValueKind(start)}.`,
    );
  }
  let elapsed = 0;
  let base: IRuntimeServices | undefined;
  let advancing = false;
  // Insertion order breaks a tie, as in a real timer queue.
  const timers = new Set<Timer>();

  const arm = (fn: () => void, ms: number, repeat: boolean): TimerHandle => {
    // As Node does: a delay below 1 ms, or one that is no number, is 1 ms.
    const delay = ms >= 1 ? ms : 1;
    const timer: Timer = { fn, every: repeat ? delay : undefined, due: elapsed + delay };
    timers.add(timer);
    return timer;
  };
  const disarm = (handle: TimerHandle): void => void timers.delete(handle as Timer);
  const clock: Partial<IRuntimeServices> = {
    now: () => epoch + elapsed,
    // Not 0 at the start: a duration from a time that was never set shows.
    hrtime: () => 1000 + elapsed,
    setTimeout: (fn, ms) => arm(fn, ms, false),
    setInterval: (fn, ms) => arm(fn, ms, true),
    clearTimeout: disarm,
    clearInterval: disarm,
    unrefTimer: () => {},
  };

  /** The first timer due by `until`. */
  const nextDue = (until: number): Timer | undefined => {
    let next: Timer | undefined;
    for (const timer of timers) {
      if (timer.due <= until && (next === undefined || timer.due < next.due)) next = timer;
    }
    return next;
  };

  return {
    now: () => epoch + elapsed,
    plugin: {
      name: 'test-clock',
      version: VERSION,
      optionalDependencies: [CAPABILITIES.RUNTIME],
      priority: PLUGIN_PRIORITY.HIGHEST,
      register(ctx) {
        const runtime = ctx.runtime;
        base = runtime;
        // A proxy, not a copy: a runtime may be a class instance whose methods
        // read private fields.
        const patched = new Proxy(runtime, {
          get(target, key) {
            if (Object.hasOwn(clock, key)) return clock[key as keyof IRuntimeServices];
            const value: unknown = Reflect.get(target, key, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
        ctx.services.register(CAPABILITIES.RUNTIME, patched, { override: true });
      },
    },
    async advance(ms) {
      if (!Number.isSafeInteger(ms) || ms < 0) {
        throw new RangeError('TestClock.advance: ms must be a whole number from 0.');
      }
      if (base === undefined) {
        throw new Error(
          'TestClock.advance: no application uses this clock. Pass `clock.plugin` in the ' +
            '`overrides` or `plugins` of createTestApp().',
        );
      }
      if (advancing) {
        throw new Error('TestClock.advance: the previous advance() still runs. Await each call.');
      }
      const runtime = base;
      const turn = (): Promise<void> => new Promise((resolve) => runtime.setTimeout(resolve, 0));
      const until = elapsed + ms;
      if (until > Number.MAX_SAFE_INTEGER) {
        throw new RangeError('TestClock.advance: the clock cannot go that far.');
      }
      advancing = true;
      try {
        await turn();
        for (let timer = nextDue(until); timer !== undefined; timer = nextDue(until)) {
          elapsed = timer.due;
          if (timer.every === undefined) timers.delete(timer);
          else timer.due += timer.every;
          timer.fn();
          // Armed again after its callback, so behind the timers that are due then too.
          if (timer.every !== undefined && timers.delete(timer)) timers.add(timer);
          await turn();
        }
        elapsed = until;
      } finally {
        advancing = false;
      }
    },
  };
}
