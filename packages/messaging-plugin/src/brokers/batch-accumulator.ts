/**
 * The accumulate-under-`maxWaitMs` buffer of M149 D8 (plan §3.17 R6).
 *
 * {@linkcode createBatchAccumulator} is the buffer the arms with no native
 * batch primitive (memory, RabbitMQ, Pub/Sub) accumulate under `maxWaitMs`,
 * flushing at `maxSize` or at the wait bound, whichever comes first. The
 * `maxSize` splitter the native arms route a delivery through
 * (`chunkBatch`) lives in `@setu-ts/common` — the one shared home for a helper
 * both this package and `cloudflare-plugin` need (M149 I6).
 *
 * It settles nothing: settlement is per arm and per batch, because every
 * broker's ack/nack surface differs. It moves items; the arm decides what
 * resolving or throwing does to them.
 *
 * @module
 * @since 0.14.0
 */
import type { TimerHandle } from '@setu-ts/common';

/** Timer source for the wait bound; `IRuntimeServices` satisfies it. */
export interface BatchAccumulatorClock {
  /** Schedules the `maxWaitMs` partial-batch flush. */
  setTimeout(fn: () => void, ms: number): TimerHandle;
  /** Cancels a scheduled flush. */
  clearTimeout(handle: TimerHandle): void;
}

/** The accumulator a batch subscription drives. */
export interface BatchAccumulator<T> {
  /**
   * Buffers one delivered item. Flushes when the buffer reaches `maxSize`,
   * and arms the `maxWaitMs` timer when the first item of an idle buffer
   * arrives.
   *
   * @param item - The delivered item
   * @returns Nothing
   * @throws Never
   * @since 0.14.0
   */
  add(item: T): void;
  /**
   * Delivers what is buffered without waiting for `maxSize` or `maxWaitMs`.
   *
   * @returns Whether anything was buffered
   * @throws Never
   * @since 0.15.0
   */
  flush(): boolean;
  /**
   * Hands back what is buffered and delivers none of it; the caller settles it.
   *
   * @returns The buffered items, oldest first
   * @throws Never
   * @since 0.15.0
   */
  take(): T[];
  /**
   * Clears the wait timer and drops the buffer WITHOUT flushing — the
   * subscription is going away, and unflushed items stay unacked for the
   * broker's own redelivery.
   *
   * @returns Nothing
   * @throws Never
   * @since 0.14.0
   */
  dispose(): void;
}

/**
 * Builds the accumulate-under-`maxWaitMs` buffer for one batch subscription.
 *
 * Flushes are SERIALIZED: while one batch is being settled, arrivals keep
 * buffering, so one handler invocation never overlaps another on the same
 * subscription. When the running flush finishes, the arrivals follow the
 * same rule as any other: a full batch flushes at once, a partial one waits
 * out the wait bound its first item armed.
 *
 * `onFlush` is the arm's settlement step and is CONTRACTED TO BE TOTAL — it
 * observes every failure it can meet (the arms' per-message failure paths all
 * do). A rejection from it is a broker defect; the accumulator observes it so
 * it can never end the process as an unhandled rejection, and the remaining
 * buffered items stay for the next flush.
 *
 * @param deps - Clock, bounds and the flush sink
 * @returns The accumulator
 * @throws Never
 * @since 0.14.1
 * @internal
 */
export function createBatchAccumulator<T>(deps: {
  readonly clock: BatchAccumulatorClock;
  readonly maxSize: number;
  readonly maxWaitMs: number;
  readonly onFlush: (items: readonly T[]) => void | Promise<void>;
}): BatchAccumulator<T> {
  let buffer: T[] = [];
  let timer: TimerHandle | undefined;
  let flushing = false;

  const clearTimer = (): void => {
    if (timer !== undefined) {
      deps.clock.clearTimeout(timer);
      timer = undefined;
    }
  };

  // Whether the buffer holds a batch to deliver now: a full one, or a partial
  // one whose wait bound already passed (no live timer guards it).
  const due = (): boolean =>
    buffer.length >= deps.maxSize || (buffer.length > 0 && timer === undefined);

  const drain = async (): Promise<void> => {
    // Terminates: every pass splices at least one item off `buffer`, and the
    // loop continues only while `due()` holds, so it runs at most as many
    // passes as there are buffered items.
    do {
      const items = buffer.splice(0, deps.maxSize);
      // The wait timer guards the buffer's OLDEST item. Once the buffer
      // empties nothing is left to guard, so it is cleared here: left armed,
      // it would be orphaned by the next item's timer, survive `dispose()`,
      // and fire an early flush into a reused buffer.
      if (buffer.length === 0) clearTimer();
      await Promise.resolve(deps.onFlush(items)).catch(() => {
        // Contracted total; see the function JSDoc. The items were already
        // spliced off, so a defect here drops exactly this flush.
      });
      // Items that arrived during the flush follow the same rule as any
      // other: a full batch flushes now, a partial one waits out its own
      // wait bound, armed when its first item arrived.
    } while (due());
  };

  const startDrain = (): void => {
    if (flushing || buffer.length === 0) return;
    flushing = true;
    clearTimer();
    void drain().finally(() => {
      flushing = false;
      // A full batch, or a wait bound that fired, landing after the last
      // pass but before this line found the flush still running: start it
      // now, so no buffered item waits for an arrival that may never come.
      if (due()) startDrain();
    });
  };

  const expire = (): void => {
    timer = undefined;
    startDrain();
  };

  return {
    add(item: T): void {
      if (buffer.length === 0) {
        // The wait bound starts with the FIRST item of an idle buffer, as
        // `maxWaitMs` documents: "longest wait before a partial batch is
        // delivered".
        timer = deps.clock.setTimeout(expire, deps.maxWaitMs);
      }
      buffer.push(item);
      if (buffer.length >= deps.maxSize) startDrain();
    },
    flush(): boolean {
      if (buffer.length === 0) return false;
      // Without a timer the buffer counts as due, so a flush already running
      // takes these items in its next pass.
      clearTimer();
      startDrain();
      return true;
    },
    take(): T[] {
      clearTimer();
      return buffer.splice(0);
    },
    dispose(): void {
      clearTimer();
      buffer = [];
    },
  };
}
