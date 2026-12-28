/** Weighted, reserve-then-settle quotas with epoch or UTC calendar windows. @module */
import type { IRuntimeServices } from '@setu-ts/common';
import { describeValueKind } from '@setu-ts/common';
import { requireMethods } from '../utils/options.ts';
import { storeAnswer } from '../utils/store-answer.ts';
import { callStore } from '../utils/store-fault.ts';
import { QuotaExceededError } from './refusal.ts';

/** An immutable receipt issued by one quota. @since 0.12.0 */
export type QuotaReservation = {
  /** Caller key, before the policy prefix. */
  readonly key: string;
  /** The window charged by the reservation. */
  readonly windowId: string;
  /** Reserved integer units. */
  readonly amount: number;
};

/** Atomic storage port for weighted quotas. @since 0.12.0 */
export interface IQuotaStore {
  /** Reads used units without charging; zero when absent or expired. @since 0.13.0 */
  read(key: string, windowId: string): Promise<number>;
  /**
   * Atomically admits and adds amount only if the limit permits it. `admitted` is
   * `true` or `false`; the quota throws a `TypeError` for anything else.
   */
  reserve(
    key: string,
    windowId: string,
    amount: number,
    limit: number | undefined,
    expireAt: number,
  ): Promise<{ admitted: boolean; used: number }>;
  /**
   * Adjusts an existing window, keeping its usage between zero and MAX_SAFE_INTEGER.
   *
   * `adjustmentId` names one settlement. The store applies each id once and remembers it for
   * at least an hour: a call repeated with the same id inside that hour changes nothing and
   * resolves, so a caller that lost the first answer can ask again without charging twice.
   */
  adjust(
    key: string,
    windowId: string,
    delta: number,
    expireAt: number,
    adjustmentId: string,
  ): Promise<void>;
  /** Closes owned resources. */
  close?(): Promise<void>;
}

/** Weighted quota configuration. @since 0.12.0 */
export type QuotaOptions = {
  /** Non-empty 429 Problem detail; defaults to 'The quota for this request is spent.'. @since 0.13.0 */
  readonly message?: string;
  /** Non-empty lowercase policy name, matching [a-z0-9-]+. */
  readonly name: string;
  /** Atomic counter storage. */
  readonly store: IQuotaStore;
  /** Integer units per window; a callback may return undefined for unlimited. */
  readonly limit: number | ((key: string) => number | undefined | Promise<number | undefined>);
  /** Positive epoch-aligned milliseconds or a UTC billing period. */
  readonly window: number | 'utc-day' | 'utc-month';
  /** Clocks for window selection, expiry and settlement retries, and the source of settlement ids. */
  readonly runtime: IRuntimeServices;
};

/** Reserves units before work, then reconciles actual usage once. @since 0.12.0 */
export interface IQuota {
  /** Reads the current window without charging. @since 0.13.0 */
  usage(key: string): Promise<QuotaUsage>;
  /** Reserves units, or throws QuotaExceededError without charging. */
  reserve(key: string, amount: number): Promise<QuotaReservation>;
  /**
   * Settles an issued receipt once; fabricated or foreign receipts throw TypeError.
   * A call that fails leaves the receipt open, and the next call tries again under the same id.
   * The first amount the store applied stands: when only its answer was lost, a later call
   * resolves and changes nothing, whatever amount it names. A receipt can be tried again for 30
   * minutes after its first attempt. A later call rejects with an `Error` that is not
   * `QuotaStoreUnavailableError`, without reaching the store, because a store has to remember the
   * id for only an hour; the window keeps what it counted.
   */
  settle(reservation: QuotaReservation, actual: number): Promise<void>;
  /** Refunds an issued receipt once, with the same retry rule as {@linkcode IQuota.settle}. */
  release(reservation: QuotaReservation): Promise<void>;
}

/** Current usage and epoch-millisecond reset time. @since 0.13.0 */
export type QuotaUsage = {
  /** Units already used in this window. @since 0.13.0 */
  readonly used: number;
  /** Resolved limit, or undefined for unlimited. @since 0.13.0 */
  readonly limit: number | undefined;
  /** Non-negative units left, or undefined for unlimited. @since 0.13.0 */
  readonly remaining: number | undefined;
  /** Epoch-millisecond end of this window. @since 0.13.0 */
  readonly windowEndsAt: number;
};

const DAY_MS = 86_400_000;
/**
 * How long after its first attempt a settlement may be tried again. Half of the hour a store
 * remembers the id, so a slow retry still arrives while the store knows it.
 */
const SETTLEMENT_RETRY_MS = 1_800_000;
const UNITS_MESSAGE = 'Quota amounts and limits must be non-negative safe integers';
const encoder = new TextEncoder();

function validateKey(key: string): void {
  if (
    typeof key !== 'string' ||
    key.length === 0 ||
    !key.isWellFormed() ||
    encoder.encode(key).byteLength > 512
  )
    throw new TypeError(
      `Quota key must be well-formed, non-empty and at most 512 UTF-8 bytes; received ${describeValueKind(key)}`,
    );
}

async function resolveLimit(
  limit: QuotaOptions['limit'],
  key: string,
): Promise<number | undefined> {
  const resolved =
    typeof limit === 'function'
      ? await callStore('auth-plugin: quota limit', () => limit(key))
      : limit;
  if (resolved !== undefined) validateAmount(resolved);
  return resolved;
}

/** Whether a value is a non-negative safe integer, the only kind of amount a quota counts. */
function isUnits(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function validateAmount(value: number): void {
  if (!isUnits(value)) {
    throw new TypeError(`${UNITS_MESSAGE}; received ${describeValueKind(value)}`);
  }
}

function currentWindow(now: number, window: QuotaOptions['window']) {
  if (typeof window === 'number') {
    const id = Math.floor(now / window);
    const end = (id + 1) * window;
    return { id: String(id), end, expireAt: end + DAY_MS };
  }
  const date = new Date(now);
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  const day = date.getUTCDate();
  const start = Date.UTC(year, month, window === 'utc-day' ? day : 1);
  const end = window === 'utc-day' ? start + DAY_MS : Date.UTC(year, month + 1, 1);
  return {
    id: date.toISOString().slice(0, window === 'utc-day' ? 10 : 7),
    end,
    expireAt: end + DAY_MS,
  };
}

/** What a receipt settles against: the expiry of its window and the id of its one adjustment. */
interface Receipt {
  readonly expireAt: number;
  readonly adjustmentId: string;
  /** When the first attempt started, once there was one. */
  firstAttempt?: { readonly wall: number; readonly monotonic: number };
}

/**
 * Creates a standalone weighted quota. No plugin or capability token is registered.
 * @param options - Policy, atomic store, window and runtime clock
 * @returns A quota whose receipts can be settled only by this instance
 * @throws {TypeError} For invalid configuration, keys or integer units, and
 *   when the store lacks one of the methods the quota calls (`read`,
 *   `reserve`, `adjust`) or the runtime lacks `now`, `hrtime` or `uuid`
 * @example
 * ```typescript
 * const quota = createQuota({ name: 'spend', store, limit: 1000, window: 'utc-month', runtime });
 * const receipt = await quota.reserve('tenant-a', 100);
 * await quota.settle(receipt, 80);
 * ```
 * @since 0.12.0
 */
export function createQuota(options: QuotaOptions): IQuota {
  const { name, limit, window, message } = options;
  const store = requireMethods('createQuota', 'store', options.store, [
    'read',
    'reserve',
    'adjust',
  ]);
  const runtime = requireMethods('createQuota', 'runtime', options.runtime, [
    'now',
    'hrtime',
    'uuid',
  ]);
  if (message !== undefined && (typeof message !== 'string' || message.length === 0)) {
    throw new TypeError('Quota message must be a non-empty string');
  }
  if (typeof name !== 'string' || !/^[a-z0-9-]+$/.test(name))
    throw new TypeError('Quota name must match [a-z0-9-]+');
  if (typeof limit !== 'function') validateAmount(limit);
  if (
    typeof window === 'number'
      ? !Number.isSafeInteger(window) || window <= 0
      : window !== 'utc-day' && window !== 'utc-month'
  ) {
    throw new TypeError('Quota window must be positive integer milliseconds, utc-day or utc-month');
  }
  // A receipt is issued exactly when it has a record here.
  const receipts = new WeakMap<QuotaReservation, Receipt>();
  // The settlement in flight, or the completed one. An entry is removed when its promise
  // rejects, so the next call sends the same adjustment id again.
  const settlements = new WeakMap<QuotaReservation, Promise<void>>();

  function settle(reservation: QuotaReservation, actual: number): Promise<void> {
    // Validated on every call, before anything else, and refused the way an async call refuses.
    if (!isUnits(actual)) {
      return Promise.reject(
        new TypeError(`${UNITS_MESSAGE}; received ${describeValueKind(actual)}`),
      );
    }
    const receipt = receipts.get(reservation);
    if (receipt === undefined) {
      return Promise.reject(new TypeError('Quota reservation was not issued by this quota'));
    }
    const running = settlements.get(reservation);
    // A settlement already in flight answers for this call too; a completed one means there is
    // nothing left to do.
    if (running !== undefined) return running;
    const wall = runtime.now();
    const monotonic = runtime.hrtime();
    const first = (receipt.firstAttempt ??= { wall, monotonic });
    // Both clocks: the monotonic one can stand still while the machine sleeps, and the wall
    // clock can be set back.
    if (Math.max(wall - first.wall, monotonic - first.monotonic) > SETTLEMENT_RETRY_MS) {
      return Promise.reject(
        new Error('Quota settlement was first tried over 30 minutes ago and cannot be repeated'),
      );
    }
    // The store is called inside an async function, so one that throws synchronously rejects
    // like one that returns a rejected promise.
    const attempt = (async (): Promise<void> => {
      await callStore('auth-plugin: quota store', () =>
        store.adjust(
          `${name}:${reservation.key}`,
          reservation.windowId,
          actual - reservation.amount,
          receipt.expireAt,
          receipt.adjustmentId,
        ),
      );
    })();
    // Set synchronously, so a second call in the same microtask joins this one.
    settlements.set(reservation, attempt);
    // Deliberately detached: the handler only forgets the failed attempt, so it cannot reject.
    void attempt.then(undefined, () => {
      settlements.delete(reservation);
    });
    return attempt;
  }

  return {
    async usage(key): Promise<QuotaUsage> {
      validateKey(key);
      const resolvedLimit = await resolveLimit(limit, key);
      const period = currentWindow(runtime.now(), window);
      const used = await callStore('auth-plugin: quota store', () =>
        store.read(`${name}:${key}`, period.id),
      );
      return {
        used,
        limit: resolvedLimit,
        remaining: resolvedLimit === undefined ? undefined : Math.max(0, resolvedLimit - used),
        windowEndsAt: period.end,
      };
    },
    async reserve(key, amount): Promise<QuotaReservation> {
      validateAmount(amount);
      validateKey(key);
      const resolvedLimit = await resolveLimit(limit, key);
      const now = runtime.now();
      const period = currentWindow(now, window);
      const result = await callStore('auth-plugin: quota store', () =>
        store.reserve(`${name}:${key}`, period.id, amount, resolvedLimit, period.expireAt),
      );
      if (!storeAnswer(result.admitted, 'IQuotaStore.reserve().admitted'))
        throw new QuotaExceededError(
          name,
          Math.max(1, Math.ceil((period.end - now) / 1000)),
          message,
        );
      const reservation = Object.freeze({ key, windowId: period.id, amount });
      receipts.set(reservation, { expireAt: period.expireAt, adjustmentId: runtime.uuid() });
      return reservation;
    },
    settle,
    release(reservation): Promise<void> {
      return settle(reservation, 0);
    },
  };
}
