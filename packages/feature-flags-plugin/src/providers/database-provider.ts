/**
 * DatabaseProvider — polls an injected `IFlagStore` on a timer.
 *
 * @module
 */

import type { FlagContext, ILogger, IRuntimeServices } from '@setu-ts/common';
import type {
  FlagDefinition,
  FlagProvider,
  FlagProviderStatus,
  IFlagStore,
} from '../interfaces/index.ts';
import {
  deadlineRangeError,
  observeCallback,
  resolveProbeTiming,
  withDeadline,
} from '@setu-ts/common';
import { evaluateFlag, ownFlag } from '../evaluation/flag-evaluator.ts';
import { readFlagMap } from '../evaluation/flag-rows.ts';
import { checks, PROVIDER_OPTION_KEYS, refuseUnknownKeys } from '../option-values.ts';

interface PollTimer {
  readonly handle: unknown;
}

/**
 * Database-backed flag provider that polls an injected `IFlagStore`.
 *
 * Loads initial state via `store.loadFlags()` on `start()`, then polls at a
 * configurable interval. On poll failure, keeps the last good snapshot,
 * logs via the injected logger, and exposes unhealthy `status()`.
 *
 * A loaded flag map is read once per load. A definition that is not of its
 * documented form is off for everyone and logged once per distinct problem
 * text per flag, naming the flag and the member: the provider remembers the
 * last problem text per flag, logs again only when the text changes or the
 * flag was fine in between, and forgets flags that are no longer in the
 * answer. An answer that is not a plain object is a failed load: the first
 * one stops `start()`, a later one keeps the last good snapshot.
 *
 * @example
 * ```typescript
 * const provider = new DatabaseProvider(
 *   { store: myFlagStore, refreshIntervalMs: 60000 },
 *   ctx.runtime,
 *   ctx.logger,
 * );
 * await provider.start();
 * ```
 * @since 0.1.0
 */
export class DatabaseProvider implements FlagProvider {
  readonly type = 'database' as const;

  private readonly _store: IFlagStore;
  private readonly _runtime: IRuntimeServices;
  private readonly _logger: ILogger | undefined;
  private readonly _refreshIntervalMs: number;
  private readonly _requestTimeoutMs: number;

  private _snapshot: Readonly<Record<string, FlagDefinition>> = {};
  private _lastError: string | undefined;
  private _timer: PollTimer | undefined;
  /** Last problem text logged per flag, so a repeated problem is logged once. */
  private _lastProblems: Map<string, string> = new Map();
  /** Bumped by `stop()`, so a load still running writes nothing into a later start. */
  private _generation = 0;
  /** The poll load in flight, if any; a poll due while it runs is skipped. */
  private _activeLoad: object | undefined;

  /**
   * @param options - The store, the refresh interval and the load bound; the
   *   interval is a whole number of milliseconds from 1 to 2147483647, and
   *   `requestTimeoutMs` is a finite number from 0 to 2147483647 (default 5000)
   * @param runtime - The runtime's timer services
   * @param logger - Receives each malformed definition and each failed poll
   * @throws {TypeError} When the options carry a key other than `store`,
   *   `refreshIntervalMs` and `requestTimeoutMs`, or `store` is absent or has
   *   no `loadFlags` method
   * @throws {RangeError} When `refreshIntervalMs` is not a whole number from 1 to 2147483647,
   *   or `requestTimeoutMs` is not a finite number from 0 to 2147483647
   */
  constructor(
    options: {
      readonly store: IFlagStore;
      readonly refreshIntervalMs?: number;
      readonly requestTimeoutMs?: number;
    },
    runtime: IRuntimeServices,
    logger?: ILogger,
  ) {
    checks.required.object('options', options);
    refuseUnknownKeys('options', options, PROVIDER_OPTION_KEYS.database);
    if (options.requestTimeoutMs !== undefined) {
      const refusal = deadlineRangeError('options.requestTimeoutMs', options.requestTimeoutMs);
      if (refusal !== null) throw refusal;
    }
    const store: unknown = options.store;
    if (store === null || (typeof store !== 'object' && typeof store !== 'function')) {
      throw new TypeError(
        "feature-flags-plugin: 'database' requires options.store: an object with a loadFlags method.",
      );
    }
    if (typeof (store as { readonly loadFlags?: unknown }).loadFlags !== 'function') {
      throw new TypeError(
        "feature-flags-plugin: 'database' options.store is missing the loadFlags method.",
      );
    }
    this._store = store as IFlagStore;
    this._runtime = runtime;
    this._logger = logger;
    this._refreshIntervalMs =
      checks.timerMs('options.refreshIntervalMs', options.refreshIntervalMs) ?? 30_000;
    this._requestTimeoutMs = options.requestTimeoutMs ?? 5000;
  }

  /**
   * Evaluates the flag against the current snapshot.
   *
   * @param flag - Flag name.
   * @param context - Targeting context.
   * @returns Whether the flag is enabled.
   */
  isEnabled(flag: string, context?: FlagContext): boolean {
    return evaluateFlag(flag, ownFlag(this._snapshot, flag), context);
  }

  /**
   * Loads initial state ONCE and arms the poll interval ONCE.
   *
   * @throws {TypeError} When the store's first answer is not a plain object
   */
  async start(): Promise<void> {
    const generation = this._generation;
    let flags: Readonly<Record<string, FlagDefinition>> | undefined;
    try {
      flags = await this._load(generation);
    } catch (err) {
      // A stop() during the load cancels this start: it arms no timer.
      if (generation !== this._generation) return;
      throw err;
    }
    if (flags === undefined || generation !== this._generation) return;
    this._snapshot = flags;
    this._lastError = undefined;

    // Arm the repeating interval exactly once (never inside _poll).
    // If the store rejects repeatedly, status() reports degraded but
    // isEnabled continues serving the last good snapshot.
    this._timer = {
      handle: this._runtime.setInterval(() => this._poll(), this._refreshIntervalMs),
    };
  }

  /**
   * Stops the poll timer. Guards against stop()-before-arm (no-op if start
   * was never called or the timer is already cleared). Bumping the generation
   * makes a load still running write nothing when it finishes.
   */
  stop(): Promise<void> {
    this._generation += 1;
    // The old load is ignored from here on, so it must not hold back a later start's polls.
    this._activeLoad = undefined;
    if (this._timer) {
      this._runtime.clearInterval(this._timer.handle);
      this._timer = undefined;
    }
    return Promise.resolve();
  }

  /**
   * Returns status: healthy when the last poll succeeded; degraded when it failed.
   */
  status(): FlagProviderStatus {
    if (this._lastError !== undefined) {
      return { healthy: false, detail: this._lastError };
    }
    return { healthy: true };
  }

  /**
   * Reads one answer of the store, bounded by `requestTimeoutMs`. The answer
   * that is not a plain object is a failed load; each malformed definition it
   * holds is left out and logged once per distinct problem text per flag,
   * naming the flag and the member. Replacing the remembered problems with
   * this load's forgets flags that were fine or are no longer in the answer.
   * Returns `undefined` when a `stop()` made this load stale: it logs nothing
   * and changes nothing.
   *
   * @param generation - The lifecycle generation this load started under
   */
  private async _load(
    generation: number,
  ): Promise<Readonly<Record<string, FlagDefinition>> | undefined> {
    const answer: unknown = await withDeadline(() => this._store.loadFlags(), {
      timeoutMs: this._requestTimeoutMs,
      onTimeout: () =>
        new Error(
          `[feature-flags] DatabaseProvider load timed out after ${this._requestTimeoutMs} ms`,
        ),
      timing: resolveProbeTiming(this._runtime),
    });
    if (generation !== this._generation) return undefined;
    const problems = new Map<string, string>();
    const flags = readFlagMap('store.loadFlags()', answer, (flag, problem) => {
      problems.set(flag, problem);
    });
    for (const [flag, problem] of problems) {
      if (this._lastProblems.get(flag) === problem) continue;
      // A failing logger must not keep the checked definitions from being used.
      observeCallback(
        () => this._logger?.warn(problem),
        () => undefined,
      );
    }
    this._lastProblems = problems;
    return flags;
  }

  /**
   * Poll callback — called by the single interval armed in start().
   *
   * Loads flags into the snapshot; on failure records the error via
   * `this._lastError`, logs via `this._logger?.warn`, and keeps the last
   * good snapshot. A subsequent successful poll clears the recorded error.
   * Does NOT re-arm the interval.
   */
  private _poll = async (): Promise<void> => {
    // A poll due while a load runs is skipped, so an older answer can never
    // replace a newer one.
    if (this._activeLoad !== undefined) return;
    const generation = this._generation;
    const token: object = {};
    this._activeLoad = token;
    try {
      const flags = await this._load(generation);
      if (flags === undefined || generation !== this._generation) return;
      this._snapshot = flags;
      this._lastError = undefined;
    } catch (err) {
      if (generation !== this._generation) return;
      this._lastError = err instanceof Error ? err.message : String(err);
      this._logger?.warn(`[feature-flags] DatabaseProvider poll failed: ${this._lastError}`);
    } finally {
      if (this._activeLoad === token) this._activeLoad = undefined;
    }
  };
}
