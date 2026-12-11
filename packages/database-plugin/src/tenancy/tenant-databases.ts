/**
 * Per-tenant database services for the tenant data store's database arm
 * (M148).
 *
 * The application supplies `databases(tenantId)` — one `DatabasePluginOptions`
 * per tenant; the framework never builds a connection string. The first use of
 * a tenant builds its service through the ONE construction path
 * (`constructDatabaseService`, the same one `DatabasePlugin.register` uses)
 * and connects it; concurrent first uses for one tenant share that ONE build.
 * At most `maxOpen` services stay open, in least-recently-used order by
 * acquire time; an idle service past the bound is closed, and a service a
 * lease still holds is NEVER closed — if every service is in use the extra
 * one stays open and eviction runs again on the next `release()`.
 *
 * When the factory resolved the application's data-change hooks, every
 * per-tenant service is built with them, so its writes emit through the same
 * subscriptions; when none is registered, services are built without hooks and
 * emit nothing. The `onClose` callback runs after each service's close has
 * settled — on eviction, on `close()`, for a build `close()` waited for, and
 * for a build that failed after `databases(tenantId)` returned its options —
 * with the exact options that build's `databases(tenantId)` returned, so the
 * application can end the pool it built there.
 *
 * Internal — not exported from the package barrel.
 *
 * @module
 */
import type { IRuntimeServices, TimerHandle } from '@setu-ts/common';
import { DatabaseUnavailableError, TenantIdRefusedError } from '../errors.ts';
import type { DatabasePluginOptions, IDatabaseService } from '../interfaces/index.ts';
import type { DataChangeHooks } from '../services/data-change-hooks.ts';
import { constructDatabaseService, type ConstructionLogger } from '../plugin/database-plugin.ts';

/**
 * The most per-tenant database services open at once when the option is
 * absent.
 *
 * @internal
 * @since 0.14.0
 */
export const DEFAULT_MAX_OPEN = 16;

/**
 * The most an `acquire` waits at capacity for a close to free a slot when the
 * option is absent (M148 D39).
 *
 * @internal
 * @since 0.14.0
 */
export const DEFAULT_ACQUIRE_TIMEOUT_MS = 30_000;

/**
 * The tenant-id grammar (M148 D20): letters, digits, underscores and
 * hyphens, 1 to 128 characters. The database arm refuses an id that does
 * not match BEFORE `databases(tenantId)` runs and before any entry, LRU
 * slot or `onClose` call — the id is the key the application builds a
 * database from, and one carrying a query fragment, a path separator or a
 * space is an injection attempt, not a tenant. The refusal names the
 * grammar and never echoes the id.
 */
const TENANT_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** One acquire's lease on a per-tenant database service. */
export interface TenantDatabaseLease {
  /** The tenant's connected database service. */
  readonly service: IDatabaseService;
  /** Gives the lease back; the service may be evicted once it is idle. */
  release(): void;
}

/** The constructor's inputs, all validated by the factory before this runs. */
export interface TenantDatabasesOptions {
  /** Builds the database options for one tenant. */
  readonly databases: (tenantId: string) => DatabasePluginOptions;
  /** Most services open at once; an integer >= 1. */
  readonly maxOpen: number;
  /**
   * Most an `acquire` waits at capacity, in ms (M148 D39); an integer from
   * 1 to 2147483647. ONE total bound per acquire, however many wait rounds
   * it takes; the wait ends when a close or a build settles or an entry is
   * released idle. Past it the acquire refuses with
   * `DatabaseUnavailableError` (`reason: 'pool-saturated'`).
   */
  readonly acquireTimeoutMs: number;
  /** The runtime the per-tenant services' timers and ambient context ride. */
  readonly runtime: IRuntimeServices;
  /** The resolved logger, when one is registered. */
  readonly logger: ConstructionLogger | undefined;
  /**
   * The data-change hook registry every per-tenant service is built with, when
   * the factory resolved one; absent builds the services without hooks, and
   * they emit nothing.
   */
  readonly hooks: DataChangeHooks | undefined;
  /**
   * Called after a tenant's service has closed, with the tenant id and the
   * exact options that build's `databases(tenantId)` returned; absent skips
   * the callback. A throw or rejection is warned and never propagates.
   */
  readonly onClose:
    ((tenantId: string, options: DatabasePluginOptions) => void | Promise<void>) | undefined;
}

/** One open per-tenant service and the leases it is currently handed out under. */
interface TenantDatabaseEntry {
  readonly tenantId: string;
  readonly service: IDatabaseService;
  readonly stopPoolProgress: (() => void) | undefined;
  /**
   * The EXACT options object this entry's build's `databases(tenantId)`
   * returned; `onClose` receives it, so the application can end the pool it
   * built there.
   */
  readonly options: DatabasePluginOptions;
  /** Unreleased acquires; `0` means idle and evictable. */
  uses: number;
}

/**
 * Holds at most `maxOpen` per-tenant `DatabaseService`s, keyed by tenant id.
 *
 * @since 0.14.0
 */
export class TenantDatabases {
  readonly #databases: (tenantId: string) => DatabasePluginOptions;
  readonly #maxOpen: number;
  readonly #acquireTimeoutMs: number;
  readonly #runtime: IRuntimeServices;
  readonly #logger: ConstructionLogger | undefined;
  readonly #hooks: DataChangeHooks | undefined;
  readonly #onClose:
    ((tenantId: string, options: DatabasePluginOptions) => void | Promise<void>) | undefined;
  /** Open services in least-recently-used order: the Map keeps insertion
   * order, and every acquire re-inserts its tenant at the most-recent end. */
  readonly #open = new Map<string, TenantDatabaseEntry>();
  /** In-flight builds, so concurrent first uses for one tenant share ONE. */
  readonly #building = new Map<string, Promise<TenantDatabaseEntry>>();
  /**
   * In-flight entry closes (M148 fix round 2, L1): an eviction closes its
   * entry fire-and-forget for the caller that evicted, but every close is
   * tracked here so `close()` can await the ones still running — it never
   * resolves while a service this pool built is still open.
   */
  readonly #closing = new Set<Promise<void>>();
  #closed = false;
  /**
   * The one shutdown (cr-380a7280): `close()` memoises it, so a second call
   * joins the first instead of running the shutdown again — `onClose` runs
   * once per service, and a second `close()` never resolves before the first.
   */
  #closePromise: Promise<void> | undefined;
  /**
   * The capacity waiters (M148 D39): each wait round adds its own resolver
   * BEFORE it re-checks the pool and removes it when the round ends, so ANY
   * capacity change — a lease released to 0, a close or build settling,
   * `close()` starting — wakes every waiter, and a round that ended by the
   * deadline leaves nothing behind (no reaction on a shared promise keeping
   * its refusal alive while the pool stays stuck).
   */
  readonly #capacityWaiters = new Set<() => void>();

  /** Creates the pool; `maxOpen` and the options are the factory's validated copies. */
  constructor(options: TenantDatabasesOptions) {
    this.#databases = options.databases;
    this.#maxOpen = options.maxOpen;
    this.#acquireTimeoutMs = options.acquireTimeoutMs;
    this.#runtime = options.runtime;
    this.#logger = options.logger;
    this.#hooks = options.hooks;
    this.#onClose = options.onClose;
  }

  /**
   * Leases the tenant's service, building and connecting it on first use.
   *
   * @param tenantId - The resolved tenant; a string matching the id grammar
   *   (letters, digits, underscores and hyphens, 1 to 128 characters)
   * @returns The service and the `release` that gives the lease back
   * @throws {TenantIdRefusedError} When the tenant id is not a string
   *   matching the id grammar — refused before `databases(tenantId)` runs,
   *   before any entry is cached, and with no `onClose` call; the message
   *   names the grammar and never contains the id, and the error carries a
   *   `404` hint — the same status the registry answers `Unknown Tenant`
   *   with by default (M148 D28)
   * @throws {Error} When the pool is closed, or when the build failed (the
   *   build error propagates unchanged, and the failed build is removed so
   *   the next call retries)
   * @since 0.14.0
   */
  async acquire(tenantId: string): Promise<TenantDatabaseLease> {
    // The id grammar is checked at the ONE entry every caller goes through,
    // before the closed check, the caches and the build: a refused id leaves
    // no entry, no LRU slot and no `onClose` call, and `databases(tenantId)`
    // never runs for it. The string check comes FIRST: a regex test coerces
    // any value to a string, so `undefined` and `null` would pass the
    // grammar as the ids "undefined" and "null" and reach the factory (the
    // schema arm checks its resolved name the same way).
    if (typeof tenantId !== 'string' || !TENANT_ID.test(tenantId)) {
      throw new TenantIdRefusedError(TENANT_ID.source);
    }
    if (this.#closed) {
      throw new Error('TenantDatabases is closed');
    }
    const existing = this.#open.get(tenantId);
    if (existing !== undefined) {
      return this.#lease(tenantId, existing);
    }
    let pending = this.#building.get(tenantId);
    // I2: ONE deadline for this whole acquire, armed lazily on the FIRST
    // wait round. Every later wait round races the same `timedOut`, so
    // however many rounds it takes, the acquire is refused no later than
    // `acquireTimeoutMs` after it first started waiting — never re-armed
    // round after round.
    let timedOut: Promise<never> | undefined;
    let timer: TimerHandle | undefined;
    try {
      while (pending === undefined) {
        // I1: the tenant may already be OPEN — an acquire that resumed ahead
        // of this one leased it — or its build may be in flight. Leasing the
        // open entry, or joining the build, is what keeps one tenant on ONE
        // service: a second build here would be leased over the open entry,
        // and the first service would never be closed. The loop re-checks
        // both after every wait, because the `await`s below let other
        // acquires (and close()) run first.
        const opened = this.#open.get(tenantId);
        if (opened !== undefined) {
          return this.#lease(tenantId, opened);
        }
        pending = this.#building.get(tenantId);
        if (pending !== undefined) break;
        // The overshoot is decided HERE, in the same synchronous step as the
        // build registration below: two acquires woken together cannot both
        // see "nothing building" and start two builds past `maxOpen`.
        if (this.#atCapacity() && !this.#mayOvershoot()) {
          // D36 (cr-60518998): entries whose close is still running count
          // against `maxOpen` too — at capacity this acquire waits for
          // capacity to change before building, so the documented ceiling
          // holds under churn. The wait is bounded (M148 D39): past
          // `acquireTimeoutMs` it refuses with `DatabaseUnavailableError`
          // (`reason: 'pool-saturated'`) instead of letting the request hang
          // behind a close that never settles.
          if (timedOut === undefined) {
            timedOut = new Promise<never>((_, reject) => {
              timer = this.#runtime.setTimeout(
                () =>
                  reject(
                    new DatabaseUnavailableError(
                      `The per-tenant database pool stayed at its maxOpen bound of ${String(this.#maxOpen)} for longer than acquireTimeoutMs (${String(this.#acquireTimeoutMs)} ms); no service slot was freed.`,
                      { reason: 'pool-saturated' },
                    ),
                  ),
                this.#acquireTimeoutMs,
              );
            });
            // The deadline rejects once; this catch keeps that rejection
            // handled on every exit that never awaits it (the timer itself
            // is cleared in the `finally` below, so a wait that ends early
            // never fires it at all).
            void timedOut.catch((): void => {});
          }
          await this.#waitForCapacity(timedOut);
          if (this.#closed) {
            throw new Error('TenantDatabases is closed');
          }
          continue;
        }
        if (this.#closed) {
          throw new Error('TenantDatabases is closed');
        }
        // Registered SYNCHRONOUSLY: a `close()` arriving after this point sees
        // the in-flight build here and closes the service it produces. (The
        // `#closed` check above runs in the same synchronous step as this
        // registration, so it can never escape a close that started earlier.)
        pending = this.#build(tenantId);
        this.#building.set(tenantId, pending);
      }
    } finally {
      // The timer is cleared on EVERY exit of the acquire — served, refused
      // by the deadline, refused by close(), or the overshoot build — so an
      // armed timer can never fire for an acquire that no longer waits.
      if (timer !== undefined) this.#runtime.clearTimeout(timer);
    }
    let entry: TenantDatabaseEntry;
    try {
      entry = await pending;
    } finally {
      // The in-flight entry is cleared HERE, in the same synchronous step as
      // the lease below, never inside the build: an acquire arriving between
      // a build's end and its lease would otherwise find neither the build nor
      // an open entry, and build the tenant a second time. A failed build is
      // cleared the same way, so the next call retries; its error propagates
      // unchanged. Either way the build settles out of the counted set —
      // I3: waiters are woken to re-evaluate.
      if (this.#building.get(tenantId) === pending) this.#building.delete(tenantId);
      this.#notifyCapacity();
    }
    if (this.#closed) {
      // `close()` ran while the build was in flight. The entry was never
      // opened — only a lease puts an entry in `#open` — so close() waits
      // for every in-flight build and closes the service it produced itself;
      // this acquire only refuses, and closes nothing a second time.
      throw new Error('TenantDatabases is closed');
    }
    return this.#lease(tenantId, entry);
  }

  /**
   * Closes every service and refuses later acquires. A second call returns
   * the SAME promise as the first (cr-380a7280): the shutdown runs once, so
   * `onClose` runs once per service, and the second call resolves when the
   * first does — never before it.
   *
   * @returns Resolves once every open service has been closed, every build
   *   that was in flight has settled with its produced service closed too,
   *   AND every eviction's close that was still in flight has settled —
   *   `close()` never resolves while a service this pool built is still open.
   *   A build still in flight when this ran settles here and `close()` closes
   *   the service it produced; its acquire — finding the pool closed —
   *   refuses with the closed error and closes nothing itself. A failed build
   *   produces no service; its acquire carries the error. A service whose
   *   close fails is warned about and skipped, never allowed to fail the
   *   shutdown. The `onClose` callback, when one was given, runs after each
   *   service's close has settled and is awaited here; its failure is warned
   *   and skipped the same way.
   * @since 0.14.0
   */
  close(): Promise<void> {
    // cr-380a7280: ONE shutdown promise. The first call starts `#shutdown`,
    // which sets `#closed` synchronously before its first await; every later
    // call returns the same promise, so `onClose` runs once per service and a
    // second `close()` resolves when the first does — never before it.
    this.#closePromise ??= this.#shutdown();
    return this.#closePromise;
  }

  /**
   * The shutdown `close()` runs once: closes every service, awaits the
   * builds and eviction closes still in flight, and refuses later acquires.
   *
   * @returns Resolves once every open service has been closed, every build
   *   that was in flight has settled with its produced service closed too,
   *   AND every eviction's close that was still in flight has settled —
   *   `close()` never resolves while a service this pool built is still open.
   *   A build still in flight when this ran settles here and `close()` closes
   *   the service it produced; its acquire — finding the pool closed —
   *   refuses with the closed error and closes nothing itself. A failed build
   *   produces no service; its acquire carries the error. A service whose
   *   close fails is warned about and skipped, never allowed to fail the
   *   shutdown. The `onClose` callback, when one was given, runs after each
   *   service's close has settled and is awaited here; its failure is warned
   *   and skipped the same way.
   */
  async #shutdown(): Promise<void> {
    this.#closed = true;
    // I3: waiters parked at capacity re-evaluate now — they find the pool
    // closed and refuse with the closed error instead of waiting on.
    this.#notifyCapacity();
    const open = [...this.#open.values()];
    this.#open.clear();
    const building = [...this.#building.values()];
    await Promise.all([
      ...open.map((entry) => this.#closeEntry(entry)),
      ...building.map(async (pending) => {
        let entry: TenantDatabaseEntry;
        try {
          entry = await pending;
        } catch {
          // A failed build produces no service; the acquire awaiting it
          // carries the error, and there is nothing here to close.
          return;
        }
        await this.#closeEntry(entry);
      }),
      // M148 fix round 2 (L1): the eviction closes still in flight. An
      // eviction is fire-and-forget for the caller that evicted, but a
      // service it is closing was built by this pool, so `close()` waits for
      // it — a snapshot of the set is taken HERE, before any await: after
      // this point no new close can start (the pool is closed, so no acquire
      // runs, and `#open` is empty, so a release's eviction finds nothing).
      ...this.#closing,
    ]);
  }

  /**
   * Builds and connects one tenant's service. The entry is NOT opened here:
   * only a lease puts an entry in `#open`, so a concurrent acquire's eviction
   * can never close a service whose lease has not been handed out yet, and a
   * build still in flight when `close()` runs is waited for by `close()`,
   * which closes the service it produced — rather than leaking into a pool
   * nothing will ever close.
   *
   * M148 fix round 2 (L2): a failure AFTER `databases(tenantId)` returned its
   * options runs the `onClose` callback with those exact options — awaited, a
   * failure warned like every other `onClose` failure — because the
   * application built its pool there and the callback is its only way to end
   * it. The ORIGINAL build error is rethrown unchanged either way.
   */
  async #build(tenantId: string): Promise<TenantDatabaseEntry> {
    const options = this.#databases(tenantId);
    try {
      if (options.encryption !== undefined) {
        // Per-tenant keyrings are out of scope: the plugin's encryption
        // depends on the `field-keyring` capability or an application keyring
        // shared across connections, and a per-tenant service must not
        // silently pick up another tenant's keys.
        throw new TypeError(
          'TenantDatabases: a per-tenant DatabasePluginOptions may not carry field-level encryption; per-tenant keyrings are out of scope',
        );
      }
      const constructed = await constructDatabaseService(
        options,
        this.#runtime,
        this.#logger,
        this.#hooks,
      );
      return {
        tenantId,
        service: constructed.service,
        stopPoolProgress: constructed.stopPoolProgress,
        options,
        uses: 0,
      };
    } catch (error) {
      // M148 fix round 2 (L2): the build failed AFTER `databases(tenantId)`
      // handed over its options — the application built a pool there, and
      // `onClose` is the only way to end it. Run it with the exact options
      // that build got, awaited; a failure is warned like every other
      // onClose failure, and the ORIGINAL build error is rethrown unchanged.
      if (this.#onClose !== undefined) {
        try {
          await this.#onClose(tenantId, options);
        } catch {
          this.#warn('The onClose hook of a per-tenant database service failed.');
        }
      }
      throw error;
    }
  }

  /**
   * Opens the entry under a lease: marks it leased, puts it in `#open` at the
   * most-recently-used end, and evicts past the bound. A lease is the ONLY
   * thing that opens an entry, so eviction only ever sees a service that is
   * leased (`uses > 0`, never closed) or released and idle (`uses === 0`).
   */
  #lease(tenantId: string, entry: TenantDatabaseEntry): TenantDatabaseLease {
    entry.uses++;
    // Deleting first re-inserts at the end — the acquire-time ordering the
    // eviction reads — and is also how a freshly built entry is opened.
    this.#open.delete(tenantId);
    this.#open.set(tenantId, entry);
    // A build past the bound evicts here as well: the new service is leased
    // (never itself evictable), and the idle least-recently-used services give
    // their places up before the acquire returns.
    this.#evict();
    return {
      service: entry.service,
      release: (): void => {
        entry.uses--;
        this.#evict();
        // I3: a lease ending can turn the entry idle — evictable, capacity
        // changing — so waiters re-evaluate.
        if (entry.uses === 0) this.#notifyCapacity();
      },
    };
  }

  /**
   * Whether a NEW build would push the pool past its bound: open entries,
   * entries whose close is still running, and builds still in flight together
   * fill it (M148 D36, D39). Read synchronously, so the fast path below never
   * yields before the build is registered.
   */
  #atCapacity(): boolean {
    return this.#open.size + this.#closing.size + this.#building.size >= this.#maxOpen;
  }

  /**
   * Whether a build at capacity is the documented overshoot: every open
   * entry is leased and nothing is closing or building, so nothing could
   * ever free a slot and waiting would only run to the deadline. The
   * overshoot service stays open, and eviction runs again on the next
   * `release()`.
   */
  #mayOvershoot(): boolean {
    return (
      this.#firstIdleEntry() === undefined && this.#closing.size === 0 && this.#building.size === 0
    );
  }

  /** Wakes every capacity waiter: the pool's state may have changed (I3). */
  #notifyCapacity(): void {
    const waiters = [...this.#capacityWaiters];
    this.#capacityWaiters.clear();
    for (const wake of waiters) wake();
  }

  /**
   * One capacity wait round (M148 D36, D39): the caller re-checks the pool
   * after it returns. An evicted entry stays counted — through `#closing` —
   * until its close settles, and a build in flight is counted through
   * `#building` until it settles, so "at most `maxOpen` services" is not
   * momentarily exceeded. With an idle open entry, that entry's close is
   * started (the same tracked close an eviction runs). The round then races
   * its own waiter against `timedOut` — the ONE deadline the calling acquire
   * armed — so it ends on ANY capacity change (a release to idle, a close
   * settling, a build settling or failing, `close()` starting). Past the
   * acquire's `acquireTimeoutMs` the deadline rejects with
   * `DatabaseUnavailableError` (`reason: 'pool-saturated'`, a 503) naming
   * `maxOpen` and `acquireTimeoutMs`, never the tenant id.
   *
   * I4 termination: a round returns at once when the pool has a free slot
   * or may overshoot (a closed pool never reaches here: `acquire` refuses it
   * first, and re-checks after every round); otherwise something is closing or building
   * (an idle entry's close was just started if there was one), so a notify
   * is coming, or the deadline rejects. The waiter is removed when the round
   * ends, however it ends.
   *
   * @param timedOut - The acquire's one deadline rejection (I2), armed in
   *   {@linkcode acquire} and never here
   */
  async #waitForCapacity(timedOut: Promise<never>): Promise<void> {
    const idle = this.#firstIdleEntry();
    if (idle !== undefined) {
      // Evict now instead of at lease time: the close starts immediately and
      // is tracked like every other, so its settling wakes this waiter.
      this.#open.delete(idle.tenantId);
      void this.#closeAndTrack(idle);
    }
    // I3: the waiter is registered BEFORE the re-check, so a notify landing
    // between the check and the await resolves it and is never lost.
    const { promise: changed, resolve } = Promise.withResolvers<void>();
    this.#capacityWaiters.add(resolve);
    try {
      if (!this.#atCapacity() || this.#mayOvershoot()) return;
      await Promise.race([changed, timedOut]);
    } finally {
      this.#capacityWaiters.delete(resolve);
    }
  }

  /** The least recently used open entry no lease holds, or `undefined`. */
  #firstIdleEntry(): TenantDatabaseEntry | undefined {
    for (const entry of this.#open.values()) {
      if (entry.uses === 0) return entry;
    }
    return undefined;
  }

  /**
   * Closes one entry and keeps the close in `#closing` until it settles — the
   * one close both an eviction and a capacity wait run (M148 D36). The
   * tracking promise settles out of the set either way; its rejection arm
   * keeps a close that rejects (none today: `#closeEntry` swallows its own
   * failures) from escaping as an unhandled rejection.
   *
   * @param entry - The entry whose service to close
   * @returns The tracked close, for a caller that must await the slot
   */
  #closeAndTrack(entry: TenantDatabaseEntry): Promise<void> {
    const closing = this.#closeEntry(entry);
    this.#closing.add(closing);
    void closing.then(
      () => {
        this.#closing.delete(closing);
        // I3: a settle frees the slot it held — waiters re-evaluate.
        this.#notifyCapacity();
      },
      () => {
        this.#closing.delete(closing);
        // I3: same on the rejection arm (none today: `#closeEntry` swallows
        // its own failures).
        this.#notifyCapacity();
      },
    );
    return closing;
  }

  /**
   * Warns at the pool's logger, catching a logger that throws itself
   * (cr-594702f7): cleanup — an eviction, a close, a failed build's
   * `onClose` — must run to completion even when the logger is down, and a
   * logger failure must never replace the original error a caller should see.
   *
   * @param message - The fixed warning message
   */
  #warn(message: string): void {
    try {
      this.#logger?.warn(message);
    } catch {
      // The logger is down: the warning is lost, the cleanup continues.
    }
  }

  /**
   * Closes the least recently used IDLE services until at most `maxOpen` are
   * open. A service a lease still holds is never closed; if every service is
   * in use the extra one stays open, and this runs again on the next
   * `release()`.
   */
  #evict(): void {
    for (const [tenantId, entry] of this.#open) {
      if (this.#open.size <= this.#maxOpen) return;
      if (entry.uses > 0) continue;
      this.#open.delete(tenantId);
      // M148 fix round 2 (L1): fire-and-forget for the caller — the eviction
      // never awaits the close — but the close is TRACKED (D36) so `close()`
      // can wait for it and an acquire at capacity counts it.
      void this.#closeAndTrack(entry);
    }
  }

  /**
   * Stops the pool observation, closes one service, and runs the `onClose`
   * callback once the close has settled — a close failure and a callback
   * throw or rejection are each warned about and skipped, never allowed to
   * fail the shutdown or the eviction that runs them.
   */
  async #closeEntry(entry: TenantDatabaseEntry): Promise<void> {
    entry.stopPoolProgress?.();
    try {
      await entry.service.close();
    } catch {
      this.#warn('A per-tenant database service failed to close.');
    }
    if (this.#onClose !== undefined) {
      try {
        await this.#onClose(entry.tenantId, entry.options);
      } catch {
        this.#warn('The onClose hook of a per-tenant database service failed.');
      }
    }
  }
}
