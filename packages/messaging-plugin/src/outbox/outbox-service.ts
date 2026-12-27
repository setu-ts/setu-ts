/**
 * The `IOutbox` service (M107 §3.5–§3.12): the atomic write, the coalesced
 * single-flight relay, the per-store lap state, purge, operator release, and
 * the closing drain.
 *
 * The plugin constructs it at `register()` and activates it at `onInit` with
 * the resolved, verified stores; every call before activation rejects
 * {@linkcode OutboxNotReadyError}.
 *
 * @module
 */
import type {
  ILogger,
  IMessageBroker,
  IOutboxStore,
  IOutboxWriteScope,
  IRuntimeServices,
  ITelemetryService,
} from '@setu-ts/common';
import { publishIdProblem, ScheduledDeliveryUnsupportedError, traceHeaders } from '@setu-ts/common';

import { writeLogLine } from '../brokers/broker-logger.ts';
import { describeError } from '../brokers/describe-error.ts';
import type { IntegrationEventDefinition } from '../integration/definition.ts';
import { prepareIntegrationPublish } from '../integration/prepare.ts';
import type { IOutbox, OutboxSweepResult, OutboxWriteInput } from '../interfaces/index.ts';
import {
  OutboxNotReadyError,
  OutboxReleaseFailedUnsupportedError,
  OutboxRowStateError,
  OutboxUnknownTenantError,
} from './errors.ts';
import type { ResolvedOutboxOptions } from './options.ts';
import { PositionClock } from './position.ts';
import { encodeOutboxRecord } from './record-codec.ts';
import type { LapHolder, OutboxRelayObserver } from './relay.ts';
import { boundedCall, SweepBudget, sweepStore } from './relay.ts';

/**
 * The stores the plugin resolved and verified at `onInit`.
 *
 * @internal
 */
export type ActiveOutboxStores =
  | { readonly kind: 'single'; readonly store: IOutboxStore }
  | { readonly kind: 'per-tenant'; readonly stores: ReadonlyMap<string, IOutboxStore> };

/**
 * What the outbox service is built from.
 *
 * @internal
 */
export interface OutboxServiceDeps {
  readonly runtime: IRuntimeServices;
  /** The composed broker the relay publishes through. */
  readonly broker: IMessageBroker;
  readonly options: ResolvedOutboxOptions;
  /** Telemetry, when registered: captures the write's trace and spans each relay publish. */
  readonly telemetry?: ITelemetryService;
  /** The logger, read at call time. */
  readonly logger?: () => ILogger | undefined;
  /** Optional metrics hooks. */
  readonly observer?: OutboxRelayObserver;
  /**
   * Asks the broker whether it is reachable, so the relay can tell a broker
   * outage from a row's own fault. Absent when the broker cannot be questioned.
   *
   * @since 0.15.0
   */
  readonly reachable?: () => Promise<boolean | undefined>;
}

/**
 * This instance's own health signals (M107 §3.11 per-instance reasons).
 *
 * @internal
 */
export interface OutboxInstanceSignals {
  /** The current or last completed lap of some store overflowed the blocked-set cap. */
  readonly blockedKeyCap: boolean;
  /** The most recent sweep ended on a rejected or expired store call. */
  readonly storeWriteFailing: boolean;
  /** A relay overlap was observed inside `overlapWindowMs`. */
  readonly relayOverlap: boolean;
  /** The most recent finished sweep, when any. */
  readonly lastSweep?: OutboxSweepResult;
}

/** A sweep answer that did no work. */
function emptyResult(
  origin: OutboxSweepResult['origin'],
  endedBy: OutboxSweepResult['endedBy'],
): OutboxSweepResult {
  return { origin, scanned: 0, published: 0, failures: 0, poisoned: 0, endedBy };
}

/** Refuses a malformed tenant id without quoting it. */
function validateTenantId(tenantId: unknown): string | undefined {
  if (tenantId === undefined) return undefined;
  if (publishIdProblem(tenantId) !== null) {
    throw new RangeError(
      'outbox: tenantId must be a valid id (1-128 bytes, no control characters)',
    );
  }
  return tenantId as string;
}

/**
 * The transactional outbox.
 *
 * @internal
 */
export class OutboxService implements IOutbox {
  readonly #deps: OutboxServiceDeps;
  readonly #instanceId: string;
  readonly #clock = new PositionClock();
  readonly #laps = new Map<IOutboxStore, LapHolder>();
  readonly #observer: OutboxRelayObserver;
  #stores: ActiveOutboxStores | undefined;
  #rotation = 0;
  #closing = false;
  #scheduledEnding = false;
  #inflight: Promise<OutboxSweepResult> | undefined;
  /** The sweep the relay job started last; it can end before the application's. */
  #relaySweep: Promise<OutboxSweepResult> | undefined;
  /** Ends the relay jobs that wait for a sweep of the application. */
  readonly #endWaiting = new Set<() => void>();
  #followUp: Promise<OutboxSweepResult | undefined> | undefined;
  #cancelFollowUp: (() => void) | undefined;
  #lastSweep: OutboxSweepResult | undefined;
  #lastRelayOverlapAt: number | undefined;
  #saturated = false;

  /**
   * @param deps - Runtime, broker, resolved options and optional hooks
   */
  constructor(deps: OutboxServiceDeps) {
    this.#deps = deps;
    this.#instanceId = deps.runtime.uuid();
    const forward = deps.observer;
    this.#observer = {
      published: (topic) => forward?.published(topic),
      publishFailed: (topic) => forward?.publishFailed(topic),
      poisoned: (topic, row) => {
        // One error line per row that became `failed`: the row id, the topic
        // when known, and the attempt count — never the envelope or the error
        // text. A throwing logger must not fail the sweep.
        writeLogLine(() =>
          this.#deps.logger?.()?.error('outbox: a row became failed', {
            rowId: row.id,
            ...(topic !== undefined ? { topic } : {}),
            attempts: row.attempts,
          }),
        );
        forward?.poisoned(topic, row);
      },
      overlap: (kind) => {
        this.#lastRelayOverlapAt = deps.runtime.hrtime();
        forward?.overlap(kind);
      },
    };
  }

  /** This relay instance's id — the first half of every `sentBy` it writes. */
  get instanceId(): string {
    return this.#instanceId;
  }

  /** Whether the outbox is closing: dispatch is a no-op and failures write nothing. */
  get closing(): boolean {
    return this.#closing;
  }

  /**
   * Activates the outbox with the stores the plugin resolved and verified.
   *
   * @param stores - The active stores
   */
  activate(stores: ActiveOutboxStores): void {
    this.#stores = stores;
  }

  /**
   * Every active store, in a stable order, or `undefined` before
   * {@linkcode activate} — what the health indicator reads.
   *
   * @returns The stores, or `undefined`
   */
  activeStores(): readonly IOutboxStore[] | undefined {
    const stores = this.#stores;
    return stores === undefined ? undefined : this.#list(stores);
  }

  /**
   * This instance's per-instance health signals.
   *
   * @returns The signals
   */
  instanceSignals(): OutboxInstanceSignals {
    const at = this.#lastRelayOverlapAt;
    let blockedKeyCap = false;
    for (const holder of this.#laps.values()) {
      if (holder.lap?.blockedOverflow === true || holder.lastLapOverflowed) blockedKeyCap = true;
    }
    return {
      blockedKeyCap,
      storeWriteFailing: this.#lastSweep?.endedBy === 'store-failure',
      relayOverlap:
        at !== undefined && this.#deps.runtime.hrtime() - at <= this.#deps.options.overlapWindowMs,
      ...(this.#lastSweep !== undefined ? { lastSweep: this.#lastSweep } : {}),
    };
  }

  /** @inheritdoc */
  async write<T>(
    scope: IOutboxWriteScope,
    definition: IntegrationEventDefinition<T>,
    payload: T,
    input?: OutboxWriteInput,
  ): Promise<string> {
    const stores = this.#stores;
    if (stores === undefined) throw new OutboxNotReadyError();
    // The database service also has `getRepository`, but its repository writes
    // outside the caller's transaction. Its `transaction` is a function; a unit
    // of work has none. Refuse before anything is prepared or appended, so the
    // caller's business write rolls back with the rejection.
    if (typeof (scope as { readonly transaction?: unknown }).transaction === 'function') {
      throw new TypeError(
        'outbox: write needs the unit of work the transaction(...) callback received, not the database service',
      );
    }
    // Each input member is read exactly once.
    const metadata = input?.metadata;
    const options = input?.options;
    const rawTenantId = input?.tenantId;
    const { runtime, telemetry } = this.#deps;
    const prepared = await prepareIntegrationPublish(
      runtime,
      definition,
      payload,
      metadata,
      options,
    );
    // M149 D7: a future-dated row blocks its ordering key — every later row
    // with that key waits behind it — so a delay through the outbox is
    // refused at the write, before anything is appended. The remedy is the
    // one the error names: a delayed queue job that writes the row when due.
    if (prepared.options.delayMs !== undefined) {
      throw new ScheduledDeliveryUnsupportedError(
        'outbox',
        'a future-dated row would block its ordering key; enqueue a delayed queue job that writes the row instead',
      );
    }
    // The propagation the row carries — `traceparent` beside
    // the allowlisted `baggage` — is written by `common`'s `traceHeaders` from
    // the active span context and the active telemetry context's accepted
    // entries, never hand-built here. The relay restores both.
    const active = telemetry?.activeSpanContext?.();
    const activeBaggage = telemetry?.activeBaggage?.();
    const propagation =
      active === undefined
        ? null
        : traceHeaders(
            active,
            activeBaggage !== undefined && Object.keys(activeBaggage).length > 0
              ? activeBaggage
              : undefined,
          );
    const tenantId = validateTenantId(rawTenantId);
    const store = this.#select(stores, tenantId);
    const now = runtime.now();
    const record = encodeOutboxRecord({
      topic: definition.topic,
      envelope: prepared.envelope,
      options: prepared.options,
      position: this.#clock.next(now, prepared.envelope.id),
      createdAt: now,
      maxEnvelopeBytes: this.#deps.options.maxEnvelopeBytes,
      ...(tenantId !== undefined ? { tenantId } : {}),
      ...(propagation?.traceparent !== undefined ? { traceparent: propagation.traceparent } : {}),
      ...(propagation?.baggage !== undefined ? { baggage: propagation.baggage } : {}),
    });
    await store.append(scope, record);
    return record.id;
  }

  /** @inheritdoc */
  dispatch(): void {
    try {
      if (this.#closing || this.#stores === undefined) return;
      let promise: Promise<unknown>;
      const running = this.#inflight;
      if (this.#followUp !== undefined) {
        promise = this.#followUp;
      } else if (running === undefined) {
        promise = this.#start('dispatch');
      } else {
        // One follow-up waits behind the running sweep; further requests join it.
        promise = this.#queueFollowUp(running);
      }
      const guarded = promise.then(noop, (error: unknown) => this.#logFailure(error));
      const background = this.#deps.options.background;
      if (background !== undefined) background(guarded);
    } catch (error) {
      this.#logFailure(error);
    }
  }

  /** @inheritdoc */
  async sweep(): Promise<OutboxSweepResult> {
    if (this.#stores === undefined) throw new OutboxNotReadyError();
    const shared = this.#inflight;
    if (shared !== undefined && shared === this.#relaySweep) {
      const result = await shared;
      // That one ends early when the application begins to stop; this one does not.
      if (result.endedBy !== 'closing' || this.#closing) return result;
    }
    if (this.#closing) return emptyResult('scheduled', 'closing');
    return await (this.#inflight ?? this.#start('scheduled'));
  }

  /**
   * The relay job's sweep, which also ends when {@linkcode endScheduledSweeps}
   * was called. While a sweep of the application runs, it waits for that one
   * instead, until then at most.
   *
   * @returns The sweep result
   * @since 0.15.0
   */
  async sweepOnSchedule(): Promise<OutboxSweepResult> {
    if (this.#stores === undefined) throw new OutboxNotReadyError();
    if (this.#closing || this.#scheduledEnding) return emptyResult('scheduled', 'closing');
    const running = this.#inflight;
    if (running === undefined) {
      const isEnding = (): boolean => this.#closing || this.#scheduledEnding;
      return await (this.#relaySweep = this.#start('scheduled', isEnding));
    }
    let end = noop;
    const ended = new Promise<OutboxSweepResult>((resolve) => {
      end = () => resolve(emptyResult('scheduled', 'closing'));
    });
    this.#endWaiting.add(end);
    try {
      return await Promise.race([running, ended]);
    } finally {
      this.#endWaiting.delete(end);
    }
  }

  /**
   * Deletes settled rows older than `retainSentMs` from every store.
   *
   * One deadline, `sweepDeadlineMs` on the monotonic clock, bounds the whole
   * run — every store's queries and deletes together — because the scheduled
   * purge job holds the scheduler's handler mutex exactly as a sweep does, and
   * an unbounded purge against a hung store could outlive the mutex's `ttlMs`.
   * A store call still running at the deadline rejects the purge; rows already
   * deleted stay deleted and the rest are purged at the next interval.
   *
   * @returns The number of rows deleted
   */
  async purge(): Promise<number> {
    const stores = this.#stores;
    if (stores === undefined) throw new OutboxNotReadyError();
    const { runtime, options } = this.#deps;
    const before = runtime.now() - options.retainSentMs;
    const budget = new SweepBudget(runtime, options.sweepDeadlineMs);
    let deleted = 0;
    for (const store of this.#list(stores)) {
      deleted += await boundedCall(runtime, budget, options.sweepDeadlineMs, 'purge', () =>
        store.purge(before, options.purgeBatch),
      );
    }
    return deleted;
  }

  /** @inheritdoc */
  async release(
    id: string,
    action: 'retry' | 'discard',
    options?: { readonly tenantId?: string },
  ): Promise<void> {
    const stores = this.#stores;
    if (stores === undefined) throw new OutboxNotReadyError();
    // The operator named the row: a malformed id is the caller's, so it
    // answers 400 with its own sentence instead of a masked 500.
    if (typeof id !== 'string' || id.length === 0) {
      throw new OutboxRowStateError('invalid-id');
    }
    const store = this.#releaseStore(stores, action, options);
    const transition = await store.release(id, action, this.#deps.runtime.now());
    if (transition.outcome === 'missing') throw new OutboxRowStateError('missing');
    if (transition.outcome === 'not-failed') {
      throw new OutboxRowStateError('not-failed', transition.status);
    }
  }

  /** @inheritdoc */
  async releaseFailed(
    action: 'retry' | 'discard',
    options?: { readonly tenantId?: string },
  ): Promise<number> {
    const stores = this.#stores;
    if (stores === undefined) throw new OutboxNotReadyError();
    const store = this.#releaseStore(stores, action, options);
    if (store.releaseFailed === undefined) throw new OutboxReleaseFailedUnsupportedError();
    return await store.releaseFailed(action, this.#deps.runtime.now());
  }

  /**
   * The action and tenant rules shared by `release` and `releaseFailed`:
   * a valid action, then the store the tenant selects.
   */
  #releaseStore(
    stores: ActiveOutboxStores,
    action: 'retry' | 'discard',
    options?: { readonly tenantId?: string },
  ): IOutboxStore {
    if (action !== 'retry' && action !== 'discard') {
      throw new TypeError("outbox: release action must be 'retry' or 'discard'");
    }
    return this.#select(stores, validateTenantId(options?.tenantId));
  }

  /**
   * Ends the scheduled sweep after the row it is on, and every later one before
   * its first row. Called when the application begins to stop: the scheduler
   * waits for its running jobs then, and a backlog would hold that wait for the
   * whole sweep. Sweeps the application asks for, through `dispatch()` or
   * `sweep()`, go on until {@linkcode close}. As while closing, a publish that
   * fails in a scheduled sweep then writes nothing.
   *
   * @since 0.15.0
   */
  endScheduledSweeps(): void {
    this.#scheduledEnding = true;
    for (const end of this.#endWaiting) end();
  }

  /**
   * Starts closing: dispatch becomes a no-op, failures write nothing, and the
   * in-flight sweep (and any queued follow-up) is awaited. Idempotent.
   *
   * @returns A promise settling when no sweep is running
   */
  async close(): Promise<void> {
    this.#closing = true;
    this.#cancelFollowUp?.();
    await this.#followUp?.then(noop, noop);
    await this.#inflight?.then(noop, noop);
  }

  /** Selects the store for a tenant. */
  #select(stores: ActiveOutboxStores, tenantId: string | undefined): IOutboxStore {
    if (stores.kind === 'single') return stores.store;
    const store = tenantId === undefined ? undefined : stores.stores.get(tenantId);
    if (store === undefined) throw new OutboxUnknownTenantError();
    return store;
  }

  /** Every active store, in a stable order. */
  #list(stores: ActiveOutboxStores): readonly IOutboxStore[] {
    return stores.kind === 'single' ? [stores.store] : [...stores.stores.values()];
  }

  /** Starts a sweep and makes it the in-flight one until it settles. */
  #start(
    origin: OutboxSweepResult['origin'],
    isEnding: () => boolean = () => this.#closing,
  ): Promise<OutboxSweepResult> {
    const sweep = this.#sweepOnce(origin, isEnding);
    this.#inflight = sweep;
    const clear = (): void => {
      if (this.#inflight === sweep) this.#inflight = undefined;
    };
    sweep.then((result) => {
      clear();
      if (result.failures !== 0 || this.#closing) return;
      if (result.endedBy === 'publish-limit') {
        if (!this.#saturated) {
          this.#saturated = true;
          this.#logSaturation('warn');
        }
        void this.#queueFollowUp(sweep).catch((error: unknown) => this.#logFailure(error));
      } else if (result.endedBy === 'complete' && this.#saturated) {
        this.#saturated = false;
        this.#logSaturation('info');
      }
    }, clear);
    return sweep;
  }

  #queueFollowUp(running: Promise<OutboxSweepResult>): Promise<OutboxSweepResult | undefined> {
    return (this.#followUp ??= running.then(noop, noop).then(() => {
      if (this.#closing) {
        this.#followUp = undefined;
        return undefined;
      }
      return new Promise<OutboxSweepResult | undefined>((resolve, reject) => {
        const handle = this.#deps.runtime.setTimeout(() => {
          this.#cancelFollowUp = undefined;
          this.#followUp = undefined;
          if (this.#closing) resolve(undefined);
          else (this.#inflight ?? this.#start('dispatch')).then(resolve, reject);
        }, 0);
        this.#cancelFollowUp = () => {
          this.#deps.runtime.clearTimeout(handle);
          this.#cancelFollowUp = undefined;
          this.#followUp = undefined;
          resolve(undefined);
        };
      });
    }));
  }

  #logSaturation(level: 'warn' | 'info'): void {
    writeLogLine(() => {
      const logger = this.#deps.logger?.();
      return level === 'warn'
        ? logger?.warn('outbox relay is at its sweep budget', {
            publishLimit: this.#deps.options.publishLimit,
            intervalMs: this.#deps.options.intervalMs,
          })
        : logger?.info('outbox relay caught up');
    });
  }

  /** One sweep over every store, in rotating order, within one budget. */
  async #sweepOnce(
    origin: OutboxSweepResult['origin'],
    isEnding: () => boolean,
  ): Promise<OutboxSweepResult> {
    const { runtime, broker, telemetry, options } = this.#deps;
    const stores = this.#list(this.#stores!);
    const budget = new SweepBudget(runtime, options.sweepDeadlineMs);
    const ctx = {
      runtime,
      broker,
      telemetry,
      options,
      instanceId: this.#instanceId,
      origin,
      isClosing: isEnding,
      observer: this.#observer,
      budget,
      ...(this.#deps.reachable !== undefined ? { reachable: this.#deps.reachable } : {}),
    };
    const start = this.#rotation % stores.length;
    this.#rotation = (start + 1) % stores.length;
    let endedBy: OutboxSweepResult['endedBy'] = 'complete';
    for (let index = 0; index < stores.length; index++) {
      const store = stores[(start + index) % stores.length]!;
      let holder = this.#laps.get(store);
      if (holder === undefined) {
        holder = { lap: undefined, lastLapOverflowed: false };
        this.#laps.set(store, holder);
      }
      const end = await sweepStore(ctx, store, holder);
      if (end !== 'lap-complete') {
        endedBy = end;
        break;
      }
    }
    const result: OutboxSweepResult = {
      origin,
      scanned: budget.scanned,
      published: budget.published,
      failures: budget.failures,
      poisoned: budget.poisoned,
      endedBy,
    };
    this.#lastSweep = result;
    return result;
  }

  /** Logs a dispatched sweep's failure; the logger is read at call time. */
  #logFailure(error: unknown): void {
    writeLogLine(() =>
      this.#deps.logger?.()?.error('outbox: a dispatched sweep failed', {
        error: describeError(error),
      }),
    );
  }
}

/** Discards a value. */
function noop(): void {}
