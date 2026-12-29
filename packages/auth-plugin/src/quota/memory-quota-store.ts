/** Single-process weighted counters; expired windows are swept in amortised batches. @module */
import type { IRuntimeServices } from '@setu-ts/common';
import { sweepExpired } from '../stores/sweep-expired.ts';
import type { IQuotaStore } from './quota.ts';
import { quotaStoreKey } from './store-key.ts';
import { requireMethods } from '../utils/options.ts';

/** How long an applied adjustment id is remembered, so a repeated settlement changes nothing. */
const ADJUSTMENT_MEMORY_MS = 3_600_000;

/**
 * In-process quota storage with a synchronous atomic critical section.
 * An expired window reads as empty; amortised sweeps reclaim expired windows,
 * keeping memory proportional to live windows plus the sweep slack (minimum 1,024).
 * The id of each settlement is kept for an hour and swept the same way.
 * @since 0.12.0
 */
export class MemoryQuotaStore implements IQuotaStore {
  readonly #runtime: IRuntimeServices;
  readonly #windows = new Map<string, { used: number; expireAt: number }>();
  #sweepAt = 1_024;
  /** Adjustment ids applied in the last hour, keyed by the window and the id. */
  readonly #adjustments = new Map<string, { expireAt: number }>();
  #adjustmentsSweepAt = 1_024;

  /**
   * @param runtime - Clock used to expire windows
   * @throws {TypeError} If `runtime` is not an object with a `now` method
   */
  constructor(runtime: IRuntimeServices) {
    this.#runtime = requireMethods('MemoryQuotaStore', 'runtime', runtime, ['now']);
  }

  /** Reads used units, treating an absent or expired window as zero. @since 0.13.0 */
  read(key: string, windowId: string): Promise<number> {
    return Promise.resolve(this.#used(quotaStoreKey(key, windowId)));
  }

  #used(storeKey: string): number {
    const now = this.#runtime.now();
    this.#sweepAt = sweepExpired(this.#windows, this.#sweepAt, (entry) => entry.expireAt <= now);
    const entry = this.#windows.get(storeKey);
    return entry === undefined || entry.expireAt <= now ? 0 : entry.used;
  }

  /** @inheritdoc */
  reserve(
    key: string,
    windowId: string,
    amount: number,
    limit: number | undefined,
    expireAt: number,
  ): Promise<{ admitted: boolean; used: number }> {
    const storeKey = quotaStoreKey(key, windowId);
    const used = this.#used(storeKey);
    if (amount > Number.MAX_SAFE_INTEGER - used || (limit !== undefined && amount > limit - used))
      return Promise.resolve({ admitted: false, used });
    const next = used + amount;
    this.#windows.set(storeKey, { used: next, expireAt });
    return Promise.resolve({ admitted: true, used: next });
  }

  /** @inheritdoc */
  adjust(
    key: string,
    windowId: string,
    delta: number,
    expireAt: number,
    adjustmentId: string,
  ): Promise<void> {
    const now = this.#runtime.now();
    // The ids have their own threshold: a burst of settlements must not make the windows sweep.
    this.#adjustmentsSweepAt = sweepExpired(
      this.#adjustments,
      this.#adjustmentsSweepAt,
      (entry) => entry.expireAt <= now,
    );
    const storeKey = quotaStoreKey(key, windowId);
    const marker = `${storeKey}:adj:${adjustmentId}`;
    const remembered = this.#adjustments.get(marker);
    // An entry the clock has passed is forgotten, whether or not a sweep removed it yet.
    if (remembered !== undefined && remembered.expireAt > now) return Promise.resolve();
    this.#adjustments.set(marker, { expireAt: now + ADJUSTMENT_MEMORY_MS });
    const used = Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, this.#used(storeKey) + delta));
    this.#windows.set(storeKey, { used, expireAt });
    return Promise.resolve();
  }
}
