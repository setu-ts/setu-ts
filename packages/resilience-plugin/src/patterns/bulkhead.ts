/**
 * Bulkhead pattern — a concurrency limiter with a bounded FIFO waiter queue.
 *
 * @module
 */
import type { BulkheadPolicy, ResilientCall } from '@setu-ts/common';
import { optionChecks } from '@setu-ts/common';
import { BulkheadFullError } from '../errors.ts';
import { abortReasonOf, throwIfAborted } from './abort.ts';

const checks = optionChecks('resilience-plugin');

/**
 * Refuses bulkhead policies that cannot execute a finite, safe limit.
 *
 * Reads each field once and returns the read-once copy, so a getter cannot
 * pass the check and hand the limiter a different value and a later mutation
 * of the caller's object cannot slip past. The copy is frozen: the limiter
 * keeps exactly what was validated.
 *
 * @param value - The policy to validate
 * @param label - Configuration location for the diagnostic
 * @returns The validated copy
 * @throws {RangeError} When `maxConcurrent` is not a safe integer of at least
 * 1 (or `Infinity`), or `maxQueue`, when set, is not a safe integer of at
 * least 0 (or `Infinity`)
 * @internal
 */
export function validateBulkheadPolicy(value: BulkheadPolicy, label: string): BulkheadPolicy {
  const policy = checks.required.object(label, value);
  // One read of each field: the validated value is the one used.
  const maxConcurrent = policy.maxConcurrent;
  const maxQueue = policy.maxQueue;

  if (maxConcurrent !== Infinity && (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1)) {
    throw new RangeError(
      `${label}: maxConcurrent must be a safe integer of at least 1, or Infinity`,
    );
  }
  if (
    maxQueue !== undefined &&
    maxQueue !== Infinity &&
    (!Number.isSafeInteger(maxQueue) || maxQueue < 0)
  ) {
    throw new RangeError(`${label}: maxQueue must be a safe integer of at least 0, or Infinity`);
  }

  return Object.freeze({
    maxConcurrent,
    ...(maxQueue === undefined ? {} : { maxQueue }),
  });
}

/**
 * A waiter parked in the FIFO queue.
 *
 * It carries both settlement paths, because a queued caller can leave the queue
 * two ways: a slot frees up (`grant`), or its signal aborts (`cancel`).
 */
interface QueuedWaiter {
  /** Admits the waiter to a concurrency slot. */
  readonly grant: () => void;
  /** Rejects the waiter and detaches its abort listener. */
  readonly cancel: (reason: Error) => void;
}

/**
 * Caps concurrent in-flight executions and sheds excess load once the queue is
 * full. Internal to the resilience plugin — not exported from `src/index.ts`.
 */
export class Bulkhead {
  readonly #maxConcurrent: number;
  readonly #maxQueue: number;
  /**
   * Keeps a whole call — queue wait included — alive after its request, on a
   * platform that ends I/O with the request that started it. Absent elsewhere.
   */
  readonly #keepAlive: ((work: Promise<unknown>) => void) | undefined;
  /**
   * Keeps the waiting call's own request open and returns what ends that, on a
   * platform that ends a request with nothing of its own left to run.
   */
  readonly #holdRequest: (() => () => void) | undefined;

  /** Whether a slot goes straight to the next waiter. */
  readonly #handsOver: boolean;

  /** In-flight execution count. */
  #active = 0;
  /** FIFO queue of waiters awaiting an execution slot. */
  #queue: QueuedWaiter[] = [];
  /**
   * Waiters told of a free slot that have not looked at it yet, each with the
   * number of slots freed since, that one included. Filled on Cloudflare Workers
   * only. They keep their place in `maxQueue` until they look. One whose request has
   * ended never looks and loses its place once `maxConcurrent` more slots have been
   * freed; several slots can be freed before a live one looks.
   */
  #told = new Map<QueuedWaiter, number>();

  /**
   * @param policy - The concurrency limit and queue bound
   * @param keepAlive - Handed each admitted call's whole run promise, so a
   *   queued call that is admitted keeps going after its request has ended;
   *   absent when the runtime has no `waitUntil`
   * @param holdRequest - Called when a call starts to wait for a slot; what it
   *   returns is called when that wait ends. Given on Cloudflare Workers only
   * @throws {RangeError} When `maxConcurrent` is not a safe integer of at least
   * 1 (or `Infinity`), or `maxQueue`, when set, is not a safe integer of at
   * least 0 (or `Infinity`)
   */
  constructor(
    policy: BulkheadPolicy,
    keepAlive?: (work: Promise<unknown>) => void,
    holdRequest?: () => () => void,
  ) {
    const checked = validateBulkheadPolicy(policy, 'bulkhead');
    this.#maxConcurrent = checked.maxConcurrent;
    this.#maxQueue = checked.maxQueue ?? 0;
    this.#keepAlive = keepAlive;
    this.#holdRequest = holdRequest;
    this.#handsOver = holdRequest === undefined;
  }

  /** The current in-flight execution count. */
  get active(): number {
    return this.#active;
  }

  /**
   * The current number of queued waiters. Those told of a free slot count too: they
   * wait until they have taken it.
   */
  get queued(): number {
    return this.#queue.length + this.#told.size;
  }

  /**
   * Runs `fn` in a concurrency slot, queuing if saturated and shedding if the
   * queue is also full.
   *
   * A waiter whose `signal` aborts while queued leaves the queue and rejects
   * with the abort reason, and its `fn` never runs. Without that path a
   * cancelled call would keep occupying queue depth and eventually execute —
   * the same "keeps running after cancellation" defect the timeout layer had,
   * relocated to the queue.
   *
   * An admitted call's WHOLE run — the queue wait included — is handed to
   * `keepAlive`, so a queued call that is later admitted keeps going after the
   * request that made it has ended. A call refused at once with
   * {@linkcode BulkheadFullError} has nothing to keep alive.
   *
   * @typeParam T - The protected call's result type
   * @param fn - The protected call, handed the cancellation signal
   * @param signal - Optional caller-owned signal cancelling the call
   * @returns The call result
   * @throws {BulkheadFullError} When concurrency is saturated and the queue is
   * full
   * @throws {Error} The abort reason when the signal aborts before or while
   * queued
   */
  run<T>(fn: ResilientCall<T>, signal?: AbortSignal): Promise<T> {
    try {
      throwIfAborted(signal);
    } catch (reason: unknown) {
      return Promise.reject(reason);
    }
    if (this.#active >= this.#maxConcurrent && this.queued >= this.#maxQueue) {
      return Promise.reject(new BulkheadFullError());
    }
    const work = this.#run(fn, signal);
    if (this.#keepAlive !== undefined) {
      try {
        this.#keepAlive(work);
      } catch {
        // The host refuses the hand-over; the call still runs.
      }
    }
    return work;
  }

  /** Runs an admitted call: waits for a slot when saturated, then executes. */
  async #run<T>(fn: ResilientCall<T>, signal?: AbortSignal): Promise<T> {
    if (this.#active >= this.#maxConcurrent) {
      const releaseRequest = this.#holdRequest?.();
      try {
        let told = await this.#waitForSlot(signal);
        this.#told.delete(told);
        while (!this.#handsOver && this.#active >= this.#maxConcurrent) {
          // An earlier waiter, or a call that arrived just now, was first.
          throwIfAborted(signal);
          told = await this.#waitForSlot(signal);
          this.#told.delete(told);
        }
      } finally {
        releaseRequest?.();
      }
      // A slot handed over is already counted; see `#releaseSlot`.
      if (!this.#handsOver) this.#active++;
    } else {
      this.#active++;
    }

    try {
      // Aborted between the wake-up and here: the slot goes on to the next one.
      throwIfAborted(signal);
      let result: T | Promise<T>;
      try {
        result = fn(signal ?? new AbortController().signal);
      } catch (error) {
        result = Promise.reject(error);
      }
      return await result;
    } finally {
      this.#releaseSlot();
    }
  }

  /**
   * Parks the caller until a slot frees up or `signal` aborts.
   *
   * @param signal - Optional signal cancelling the wait
   * @returns A promise settling on admission
   * @throws {Error} The abort reason when cancelled while queued
   */
  #waitForSlot(signal: AbortSignal | undefined): Promise<QueuedWaiter> {
    return new Promise<QueuedWaiter>((resolve, reject) => {
      let settled = false;
      // Replaced below only when there is a signal to detach from, which is
      // what keeps `signal` narrowed inside the listener instead of cast.
      let detach = (): void => {};

      const waiter: QueuedWaiter = {
        grant: (): void => {
          if (settled) {
            return;
          }
          settled = true;
          detach();
          resolve(waiter);
        },
        cancel: (reason: Error): void => {
          if (settled) {
            return;
          }
          settled = true;
          detach();
          reject(reason);
        },
      };

      if (signal !== undefined) {
        const onAbort = (): void => {
          // Leave the queue before rejecting, so the freed depth is immediately
          // available and no slot is ever handed to an abandoned waiter.
          const index = this.#queue.indexOf(waiter);
          if (index !== -1) {
            this.#queue.splice(index, 1);
          }
          waiter.cancel(abortReasonOf(signal));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        detach = (): void => {
          signal.removeEventListener('abort', onAbort);
        };
      }

      this.#queue.push(waiter);
    });
  }

  /**
   * Passes the slot to the next waiter still in the queue, or frees it. `#active`
   * keeps counting a slot that is handed over, so a call arriving before the
   * waiter starts does not take it as well. Where the platform can end a
   * waiter's request, that waiter never starts and would keep the slot for good.
   * There the slot is freed and every waiter is told, in order: the first one
   * whose request is alive takes it, and the others wait again.
   */
  #releaseSlot(): void {
    if (!this.#handsOver) {
      this.#active--;
      for (const [waiter, freed] of this.#told) {
        if (freed >= this.#maxConcurrent) this.#told.delete(waiter);
        else this.#told.set(waiter, freed + 1);
      }
      for (const waiter of this.#queue.splice(0)) {
        this.#told.set(waiter, 1);
        waiter.grant();
      }
      return;
    }
    const next = this.#queue.shift();
    if (next === undefined) this.#active--;
    next?.grant();
  }
}
