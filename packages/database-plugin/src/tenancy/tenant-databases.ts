/**
 * Per-tenant database services for the tenant data store's database arm.
 *
 * The application supplies `databases(tenantId)` — one `DatabasePluginOptions`
 * per tenant; the framework never builds a connection string. The first use of
 * a tenant builds its service through the ONE construction path
 * (`constructDatabaseService`, the same one `DatabasePlugin.register` uses)
 * and connects it; concurrent first uses for one tenant share that ONE build.
 * At most `maxOpen` services stay open. A service is closed for another tenant
 * only when it is idle, is the least recently used idle one, and has been open
 * for `minOpenMs`; a service a lease still holds is NEVER closed. A tenant that
 * needs a slot waits in one line, one group per tenant, in order of arrival.
 * When every service is in use the extra one is built past the bound, and the
 * pool returns to the bound as services become idle.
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
import { keepAlive } from '../services/keep-alive.ts';
import { constructDatabaseService, type ConstructionLogger } from '../plugin/database-plugin.ts';

/**
 * The most per-tenant database services open at once when the option is
 * absent.
 *
 * @internal
 * @since 0.14.1
 */
export const DEFAULT_MAX_OPEN = 16;

/**
 * The most an `acquire` waits at capacity for a close to free a slot when the
 * option is absent.
 *
 * @internal
 * @since 0.14.1
 */
export const DEFAULT_ACQUIRE_TIMEOUT_MS = 30_000;

/**
 * How long a service stays open before it may be closed for another tenant
 * when the option is absent.
 *
 * @internal
 * @since 0.15.0
 */
export const DEFAULT_MIN_OPEN_MS = 100;

/**
 * How long a running close counts as a slot about to come free. A close still
 * running after this no longer does, so the pool closes another idle service
 * instead of leaving a tenant to wait for one stuck `onClose`.
 */
const SLOW_CLOSE_MS = 1_000;

/** How long a hung close counts as proof that closing does not work at the moment. */
const HUNG_CLOSE_WINDOW_MS = 10_000;

/** The window of the churn warning, and the least time between two about hung closes. */
const WARNING_WINDOW_MS = 60_000;

/**
 * The tenant-id grammar: letters, digits, underscores and
 * hyphens, 1 to 128 characters. The database arm refuses an id that does
 * not match BEFORE `databases(tenantId)` runs and before any entry, LRU
 * slot or `onClose` call — the id is the key the application builds a
 * database from, and one carrying a query fragment, a path separator or a
 * space is an injection attempt, not a tenant. The refusal names the
 * grammar and never echoes the id.
 */
const TENANT_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** What an `acquire` gets from a pool that has been closed. */
const closedError = (): Error => new Error('TenantDatabases is closed');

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
   * Most an `acquire` waits at capacity, in ms; an integer from
   * 1 to 2147483647. It bounds the wait for a slot, not the build that
   * follows. Past it the acquire refuses with `DatabaseUnavailableError`
   * (`reason: 'pool-saturated'`). On Cloudflare Workers it also bounds the
   * wait for another request's build, a wait for a slot included
   * (`reason: 'unreachable'`).
   */
  readonly acquireTimeoutMs: number;
  /**
   * How long a service stays open after its build before it may be closed for
   * another tenant, in ms; an integer from 0 to 2147483647.
   */
  readonly minOpenMs: number;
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
  /** When the build finished, on the runtime's monotonic clock. */
  readonly openedAt: number;
  /** Unreleased acquires; `0` means idle and evictable. */
  uses: number;
}

/** One `acquire` that has no service yet. */
interface Waiter {
  /** Resolved when this waiter is given the slot and must start the build. */
  readonly turn: PromiseWithResolvers<void>;
  /** The lease, or the reason there is none. */
  readonly result: PromiseWithResolvers<TenantDatabaseLease>;
  /** The wait's deadline; cleared once the build starts or the wait ends. */
  timer: TimerHandle | undefined;
}

/** Every `acquire` of one tenant that has no service yet, oldest first. */
interface TenantGroup {
  readonly tenantId: string;
  readonly waiters: Set<Waiter>;
  /** The waiter that holds the group's slot; absent while the group is in line. */
  owner: Waiter | undefined;
  /** The build, once the owner has started it. */
  build: Promise<TenantDatabaseEntry> | undefined;
}

/**
 * Holds at most `maxOpen` per-tenant `DatabaseService`s, keyed by tenant id.
 *
 * @since 0.14.1
 */
export class TenantDatabases {
  readonly #databases: (tenantId: string) => DatabasePluginOptions;
  readonly #maxOpen: number;
  readonly #minOpenMs: number;
  readonly #acquireTimeoutMs: number;
  readonly #runtime: IRuntimeServices;
  readonly #logger: ConstructionLogger | undefined;
  readonly #hooks: DataChangeHooks | undefined;
  readonly #onClose:
    ((tenantId: string, options: DatabasePluginOptions) => void | Promise<void>) | undefined;
  /** Open services in least-recently-used order: the Map keeps insertion
   * order, and every acquire re-inserts its tenant at the most-recent end. */
  readonly #open = new Map<string, TenantDatabaseEntry>();
  /** The tenants in line for a slot, in order of arrival. */
  readonly #waiting = new Map<string, TenantGroup>();
  /** The tenants that hold a slot for a build about to start or running. */
  readonly #building = new Map<string, TenantGroup>();
  /**
   * The closes still running, with the time each started. `close()` awaits
   * them, so it never resolves while a service this pool built is still open.
   */
  readonly #closing = new Map<Promise<void>, number>();
  /** The pool's one timer: when the next step has something new to do. */
  #timer: TimerHandle | undefined;
  /** Services closed to make room since `#churnSince`. */
  #churn = 0;
  #churnSince = 0;
  /** When a close last finished; closes older than this are not hung in a row. */
  #closeSettledAt = 0;
  /** When the pool last reported that closing does not work. */
  #stuckReportedAt = -Infinity;
  #closed = false;
  /**
   * The one shutdown: `close()` memoises it, so a second call
   * joins the first instead of running the shutdown again — `onClose` runs
   * once per service, and a second `close()` never resolves before the first.
   */
  #closePromise: Promise<void> | undefined;
  /** Creates the pool; `maxOpen` and the options are the factory's validated copies. */
  constructor(options: TenantDatabasesOptions) {
    this.#databases = options.databases;
    this.#maxOpen = options.maxOpen;
    this.#minOpenMs = options.minOpenMs;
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
   *   with by default
   * @throws {DatabaseUnavailableError} When no slot came free within
   *   `acquireTimeoutMs` (`reason: 'pool-saturated'`), or on Cloudflare
   *   Workers when another request was still opening the database at its end
   *   (`reason: 'unreachable'`)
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
    if (this.#closed) throw closedError();
    const open = this.#open.get(tenantId);
    if (open !== undefined) {
      const lease = this.#lease(open);
      this.#serve();
      return lease;
    }
    const waiter: Waiter = {
      turn: Promise.withResolvers<void>(),
      result: Promise.withResolvers<TenantDatabaseLease>(),
      timer: undefined,
    };
    const group = this.#join(tenantId, waiter);
    // A request that waits for a build of another request has nothing of its own left to run, and
    // Cloudflare Workers would end it. One pending timer keeps it open and ends the wait: the other
    // request, and with it the build, may be gone.
    const holding =
      group.owner !== waiter && this.#runtime.platform() === 'cloudflare-workers'
        ? this.#runtime.setTimeout(() => this.#endBuildWait(group, waiter), this.#acquireTimeoutMs)
        : undefined;
    try {
      return await this.#wait(group, waiter);
    } finally {
      if (holding !== undefined) this.#runtime.clearTimeout(holding);
    }
  }

  /**
   * Waits for a joined group's lease, and starts the build when the slot is this waiter's.
   *
   * @param group - The tenant's group, which the waiter has joined
   * @param waiter - The calling acquire
   * @returns The lease
   */
  async #wait(group: TenantGroup, waiter: Waiter): Promise<TenantDatabaseLease> {
    // A free slot is taken in this same synchronous step, so two acquires can
    // never both see it. Otherwise the wait ends with the slot or the result.
    if (group.owner !== waiter) {
      if (group.build === undefined) this.#armDeadline(group, waiter);
      await Promise.race([waiter.turn.promise, waiter.result.promise]);
    }
    // The build starts HERE, in the acquire, and never in the step that gave
    // the slot away: `databases(tenantId)` then runs in the ambient context of
    // a request for that tenant. The owner is read again because the deadline
    // or `close()` may have taken the slot back since.
    if (group.owner === waiter && group.build === undefined) this.#startBuild(group);
    return await waiter.result.promise;
  }

  /**
   * Closes every service and refuses later acquires. A second call returns
   * the SAME promise as the first: the shutdown runs once, so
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
    // ONE shutdown promise. The first call starts `#shutdown`,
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
    this.#clearTimer();
    const builds: Promise<TenantDatabaseEntry>[] = [];
    for (const group of [...this.#waiting.values(), ...this.#building.values()]) {
      if (group.build !== undefined) {
        builds.push(group.build);
        continue;
      }
      group.owner = undefined;
      this.#settle(group, (waiter) => waiter.result.reject(closedError()));
    }
    this.#waiting.clear();
    const open = [...this.#open.values()];
    this.#open.clear();
    await Promise.all([
      ...open.map((entry) => this.#closeEntry(entry)),
      // A failed build produces no service; its acquire carries the error.
      ...builds.map((build) =>
        build.then(
          (entry) => this.#closeEntry(entry),
          () => {},
        ),
      ),
      // No new close can start once the pool is closed, so this copy is whole.
      ...this.#closing.keys(),
    ]);
  }

  /** Adds a waiter to its tenant's group, putting a new group at the end of the line. */
  #join(tenantId: string, waiter: Waiter): TenantGroup {
    const existing = this.#building.get(tenantId) ?? this.#waiting.get(tenantId);
    if (existing !== undefined) {
      existing.waiters.add(waiter);
      return existing;
    }
    const group: TenantGroup = {
      tenantId,
      waiters: new Set([waiter]),
      owner: undefined,
      build: undefined,
    };
    this.#waiting.set(tenantId, group);
    this.#serve();
    return group;
  }

  /** Ends one waiter's wait for another request's build; the wait for a slot has its own deadline. */
  #endBuildWait(group: TenantGroup, waiter: Waiter): void {
    if (group.owner === waiter) return;
    if (group.build === undefined) {
      // The slot deadline is due at this same moment; a build that starts first would cancel it.
      this.#clearDeadline(waiter);
      this.#refuseSlotWait(group, waiter);
      return;
    }
    group.waiters.delete(waiter);
    waiter.result.reject(
      new DatabaseUnavailableError(
        `This request waited acquireTimeoutMs (${String(this.#acquireTimeoutMs)} ms) for a tenant database that another request is opening, including any wait for a slot.`,
      ),
    );
  }

  /** Bounds one waiter's wait for a slot by `acquireTimeoutMs`. */
  #armDeadline(group: TenantGroup, waiter: Waiter): void {
    waiter.timer = this.#runtime.setTimeout(
      () => this.#refuseSlotWait(group, waiter),
      this.#acquireTimeoutMs,
    );
  }

  /** Refuses one waiter whose wait for a slot ran out. */
  #refuseSlotWait(group: TenantGroup, waiter: Waiter): void {
    group.waiters.delete(waiter);
    waiter.result.reject(
      new DatabaseUnavailableError(
        `The per-tenant database pool stayed at its maxOpen bound of ${String(this.#maxOpen)} for longer than acquireTimeoutMs (${String(this.#acquireTimeoutMs)} ms); no service slot was freed.`,
        { reason: 'pool-saturated' },
      ),
    );
    if (group.owner === waiter) {
      // The slot stays with the tenant while it has another waiter.
      this.#giveTurn(group);
    }
    if (group.waiters.size === 0) {
      this.#waiting.delete(group.tenantId);
      this.#building.delete(group.tenantId);
    }
    this.#serve();
  }

  /** Gives a group's slot to its oldest waiter. */
  #giveTurn(group: TenantGroup): void {
    const [oldest] = group.waiters;
    group.owner = oldest;
    oldest?.turn.resolve();
  }

  /** Starts the build of a group that holds a slot; no deadline applies from here on. */
  #startBuild(group: TenantGroup): void {
    for (const waiter of group.waiters) this.#clearDeadline(waiter);
    group.build = this.#build(group.tenantId);
    // The build and the step that settles its waiters are handed to
    // `waitUntil` together, so a build admitted from a queue keeps going
    // after the request that queued it has ended.
    keepAlive(
      this.#runtime,
      group.build.then(
        (entry) => {
          this.#building.delete(group.tenantId);
          if (this.#closed) {
            // `close()` waits for the build and closes its service itself.
            this.#settle(group, (waiter) => waiter.result.reject(closedError()));
            return;
          }
          // The entry opens already leased to every waiter, in one synchronous
          // step, so no eviction can come between the build and its leases.
          this.#settle(group, (waiter) => waiter.result.resolve(this.#lease(entry)));
          this.#serve();
        },
        (error: unknown) => {
          this.#building.delete(group.tenantId);
          this.#settle(group, (waiter) => waiter.result.reject(error));
          this.#serve();
        },
      ),
    );
  }

  /** Ends the wait of every waiter in a group. */
  #settle(group: TenantGroup, end: (waiter: Waiter) => void): void {
    for (const waiter of group.waiters) {
      this.#clearDeadline(waiter);
      end(waiter);
    }
    group.waiters.clear();
  }

  #clearDeadline(waiter: Waiter): void {
    if (waiter.timer !== undefined) this.#runtime.clearTimeout(waiter.timer);
    waiter.timer = undefined;
  }

  /**
   * Builds and connects one tenant's service. The entry is NOT opened here:
   * only a lease puts an entry in `#open`, so a concurrent acquire's eviction
   * can never close a service whose lease has not been handed out yet, and a
   * build still in flight when `close()` runs is waited for by `close()`,
   * which closes the service it produced — rather than leaking into a pool
   * nothing will ever close.
   *
   * A failure AFTER `databases(tenantId)` returned its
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
        openedAt: this.#runtime.hrtime(),
        uses: 0,
      };
    } catch (error) {
      // The build failed AFTER `databases(tenantId)`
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
   * Lets request-bound work finish after its request, where the runtime can.
   * Internal: the tenant data store's database arm hands its whole
   * lease-run over through this, so the slot it holds frees once the work
   * ends even when its request has ended first.
   *
   * @param work - Work that must finish even though its request has ended
   */
  keepAlive(work: Promise<unknown>): void {
    keepAlive(this.#runtime, work);
  }

  /**
   * Leases an entry and moves it to the most-recently-used end. A lease is the
   * ONLY thing that opens an entry, so an eviction only ever sees a service
   * that is leased (never closed) or released and idle.
   */
  #lease(entry: TenantDatabaseEntry): TenantDatabaseLease {
    entry.uses++;
    this.#open.delete(entry.tenantId);
    this.#open.set(entry.tenantId, entry);
    return {
      service: entry.service,
      release: (): void => {
        entry.uses--;
        if (entry.uses === 0) this.#serve();
      },
    };
  }

  /**
   * The one step that gives slots away and makes room for more. It is
   * synchronous and runs after every change it depends on: a new group, a
   * lease, a release, a settled close or build, an expired waiter, the timer.
   */
  #serve(): void {
    if (this.#closed) return;
    for (const [tenantId, group] of this.#waiting) {
      if (!this.#mayBuild()) break;
      this.#waiting.delete(tenantId);
      this.#building.set(tenantId, group);
      this.#giveTurn(group);
    }
    this.#makeRoom();
  }

  /**
   * Whether one more build may start: a slot is free — open services, running
   * closes and builds all hold one — or every open service is in use and
   * nothing is closing or building, so waiting could only run to the deadline.
   * That second case is the documented overshoot.
   */
  #mayBuild(): boolean {
    if (this.#open.size + this.#closing.size + this.#building.size < this.#maxOpen) return true;
    if (this.#closing.size > 0 || this.#building.size > 0) return false;
    for (const entry of this.#open.values()) {
      if (entry.uses === 0) return false;
    }
    return true;
  }

  /**
   * Closes the least recently used idle services until the tenants in line can
   * all be served within `maxOpen`; with nobody in line this is what brings the
   * pool back to its bound after an overshoot. A service younger than
   * `minOpenMs` is waited for, never passed over for a more recently used one.
   *
   * A close that has hung is replaced by closing one more service, but until a
   * close finishes again only one runs at a time for the tenants in line. While
   * two hung within `HUNG_CLOSE_WINDOW_MS`, or once more than half of `maxOpen`
   * (rounded up) hung since one last finished, or hung closes hold every slot,
   * none is started for them: it would only take other tenants' services away.
   */
  #makeRoom(): void {
    this.#clearTimer();
    let excess = this.#open.size + this.#building.size - this.#maxOpen;
    if (excess + this.#waiting.size <= 0 && this.#closing.size === 0) return;
    const now = this.#runtime.hrtime();
    let next = Infinity;
    let hung = 0;
    let hungLately = 0;
    let hungSinceSettled = 0;
    for (const startedAt of this.#closing.values()) {
      const left = startedAt + SLOW_CLOSE_MS - now;
      if (left > 0) {
        next = Math.min(next, left);
        continue;
      }
      hung++;
      if (startedAt < this.#closeSettledAt) continue;
      hungSinceSettled++;
      const retry = startedAt + HUNG_CLOSE_WINDOW_MS - now;
      if (retry <= 0) continue;
      hungLately++;
      next = Math.min(next, retry);
    }
    // Closes that hold every slot leave none to free, whatever finished in between.
    const stuck = hung >= this.#maxOpen || hungSinceSettled > Math.ceil(this.#maxOpen / 2);
    if (stuck) this.#reportStuck(hung, now);
    if (!stuck && hungLately < 2) {
      const wanted = excess + this.#waiting.size + hung;
      const running = this.#closing.size - hung;
      excess = hungSinceSettled === 0 ? wanted : Math.min(wanted, Math.max(excess, 1 - running));
    }
    for (const entry of this.#open.values()) {
      if (excess <= 0) break;
      if (entry.uses > 0) continue;
      const left = entry.openedAt + this.#minOpenMs - now;
      if (left > 0) {
        next = Math.min(next, left);
        break;
      }
      excess--;
      this.#open.delete(entry.tenantId);
      this.#countChurn(now);
      this.#closeAndTrack(entry, now);
      // Come back when this close has hung, too: nothing else may wake the pool.
      next = Math.min(next, SLOW_CLOSE_MS);
    }
    // With nobody in line and the bound kept there is nothing to come back for.
    if (next !== Infinity && (this.#waiting.size > 0 || excess > 0)) {
      this.#timer = this.#runtime.setTimeout(() => this.#serve(), Math.ceil(next));
    }
  }

  #clearTimer(): void {
    if (this.#timer !== undefined) this.#runtime.clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  /** Warns once a minute that no service is closed for new tenants. */
  #reportStuck(hung: number, now: number): void {
    if (now - this.#stuckReportedAt < WARNING_WINDOW_MS) return;
    this.#stuckReportedAt = now;
    this.#warn(
      `The per-tenant database pool stopped making room for new tenants: ${String(hung)} of its closes have not finished (maxOpen ${String(this.#maxOpen)}). A tenant without an open service gets a 503 until a close finishes; check onClose and the connections to the databases.`,
    );
  }

  /** Warns once a minute when more than `maxOpen` services were closed in it. */
  #countChurn(now: number): void {
    if (this.#churn === 0 || now - this.#churnSince >= WARNING_WINDOW_MS) {
      this.#churn = 0;
      this.#churnSince = now;
    }
    this.#churn++;
    if (this.#churn === this.#maxOpen + 1) {
      this.#warn(
        `The per-tenant database pool closed ${String(this.#churn)} services within ${String(Math.ceil(now - this.#churnSince))} ms to make room for other tenants. Each one is rebuilt on its tenant's next request; raise maxOpen (${String(this.#maxOpen)}) when more tenants than that are active at once.`,
      );
    }
  }

  /**
   * Closes one entry and keeps the close in `#closing`, holding its slot, until
   * it settles. `#closeEntry` handles its own failures, so it never rejects.
   */
  #closeAndTrack(entry: TenantDatabaseEntry, now: number): void {
    const closing = this.#closeEntry(entry);
    this.#closing.set(closing, now);
    // A background close outlives the request that triggered the eviction.
    keepAlive(this.#runtime, closing);
    void closing.then(() => {
      this.#closing.delete(closing);
      this.#closeSettledAt = this.#runtime.hrtime();
      this.#serve();
    });
  }

  /**
   * Warns at the pool's logger, catching a logger that throws itself:
   * cleanup — an eviction, a close, a failed build's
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
