/**
 * The Durable Object side of the Durable Object-backed rate limit store.
 *
 * One object per key; one storage entry carrying the fixed window — its count,
 * its start and its width — with the alarm as the sweeper at `resetTime`. A
 * Durable Object executes one request at a time, so the read-compare-write in
 * `#increment` is atomic with no transaction: parallel increments through the
 * same object serialize and count.
 *
 * The record lives in `state.storage`, never in a field: a Durable Object is
 * evicted after inactivity, and a window routinely outlives that.
 *
 * @module
 * @since 0.15.0
 */
import { optionChecks } from '@setu-ts/common';

/**
 * The storage surface {@linkcode RateLimitObjectCore} needs.
 *
 * Shaped exactly like the idempotency object's state facade: the published
 * `IDurableObjectStorage` is deliberately not widened with `setAlarm`, so each
 * object names the surface it uses.
 *
 * @since 0.15.0
 */
export interface IRateLimitObjectState {
  /** The object's transactional storage, plus the alarm it schedules. */
  readonly storage: {
    /** Reads a value. */
    get<T>(key: string): Promise<T | undefined>;
    /** Writes a value. */
    put<T>(key: string, value: T): Promise<void>;
    /** Deletes a value. */
    delete(key: string): Promise<boolean>;
    /** Arms the object's single alarm. */
    setAlarm(scheduledTimeMs: number): Promise<void>;
  };
}

/**
 * Options for {@linkcode RateLimitObjectCore}.
 *
 * @since 0.15.0
 */
export interface RateLimitObjectCoreOptions {
  /**
   * Wall-clock source, in epoch milliseconds. Defaults to `Date.now`.
   *
   * The same seam the idempotency and distributed lock objects take: a
   * Durable Object is constructed by the platform as `(state, env)` with no
   * route to `IRuntimeServices`, so this class IS the runtime boundary for the
   * object, and injecting the seam keeps window expiry testable without
   * waiting.
   */
  readonly now?: () => number;
}

/** The one storage key. */
const RECORD_KEY = 'rate-limit:record';

/** The persisted record shape. */
interface StoredWindow {
  /** Requests counted in the window so far. */
  readonly c: number;
  /** The window's start, epoch ms. */
  readonly s: number;
  /** The window's width, ms — carried so the record can expire on its own. */
  readonly m: number;
}

/** The JSON answer an increment returns. */
interface IncrementAnswer {
  readonly count: number;
  readonly resetTime: number;
}

/** Parses a positive-integer field, or `undefined`. */
function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : undefined;
}

/**
 * The rate limit Durable Object.
 *
 * @example
 * ```typescript
 * import { DurableObject } from 'cloudflare:workers';
 * import { RateLimitObjectCore } from '@setu-ts/cloudflare-plugin';
 *
 * export class RateLimitObject extends DurableObject {
 *   #core = new RateLimitObjectCore(this.ctx);
 *   override fetch(request: Request): Promise<Response> {
 *     return this.#core.fetch(request);
 *   }
 *   override alarm(): Promise<void> {
 *     return this.#core.alarm();
 *   }
 * }
 * ```
 * @since 0.15.0
 */
export class RateLimitObjectCore {
  readonly #state: IRateLimitObjectState;
  readonly #now: () => number;

  /**
   * Creates the core over a Durable Object's state.
   *
   * @param state - The Durable Object's `ctx`
   * @param options - Optional seams; the defaults are the deployment path
   */
  constructor(state: IRateLimitObjectState, options: RateLimitObjectCoreOptions = {}) {
    const checks = optionChecks('cloudflare-plugin');
    const config = checks.required.object('options', options);
    this.#state = state;
    this.#now = checks.func('now', config.now)?.bind(config) ?? Date.now;
  }

  /**
   * Routes one rate limit operation.
   *
   * @param request - The request the store sent
   * @returns The operation's JSON result, a 400 for a body the route cannot
   *   read, or a 404 for an unknown path
   */
  async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === '/increment') {
      const body = await this.#readIncrement(request);
      if (body === undefined) return new Response('Bad request', { status: 400 });
      return Response.json((await this.#increment(body.windowMs)) satisfies IncrementAnswer);
    }
    if (pathname === '/reset') {
      if ((await this.#json(request)) === undefined) {
        return new Response('Bad request', { status: 400 });
      }
      await this.#state.storage.delete(RECORD_KEY);
      return Response.json({ cleared: true });
    }
    return new Response('Not found', { status: 404 });
  }

  /**
   * The alarm handler: deletes an expired window, or re-arms a live one.
   *
   * A `reset` deletes the record and leaves any alarm armed; this finds no
   * record and returns (a no-op).
   *
   * @returns A promise resolved once the object's state is settled
   */
  async alarm(): Promise<void> {
    const record = await this.#readRaw();
    if (record === undefined) return;
    const resetTime = record.s + record.m;
    if (resetTime <= this.#now()) {
      await this.#state.storage.delete(RECORD_KEY);
      return;
    }
    await this.#state.storage.setAlarm(resetTime);
  }

  /** Reads a JSON body into a plain record, or `undefined` when unparseable. */
  async #json(request: Request): Promise<Record<string, unknown> | undefined> {
    let parsed: unknown;
    try {
      parsed = await request.json();
    } catch {
      return undefined;
    }
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  }

  /**
   * Parses and validates an `/increment` body FIRST (no storage access on
   * failure): the window must be a whole number of milliseconds.
   */
  async #readIncrement(request: Request): Promise<{ readonly windowMs: number } | undefined> {
    const raw = await this.#json(request);
    const windowMs = raw === undefined ? undefined : positiveInt(raw.windowMs);
    return windowMs === undefined ? undefined : { windowMs };
  }

  /** Reads the stored window exactly as persisted, its width included. */
  async #readRaw(): Promise<StoredWindow | undefined> {
    return await this.#state.storage.get<StoredWindow>(RECORD_KEY);
  }

  /**
   * Counts one call in the key's fixed window, exactly as the memory store's
   * algorithm does: the first call opens the window, `resetTime` never moves
   * within it, and a call at or after it opens a new window.
   */
  async #increment(windowMs: number): Promise<IncrementAnswer> {
    const now = this.#now();
    const existing = await this.#readRaw();
    let windowStart: number;
    let count: number;
    if (existing === undefined || existing.s + windowMs <= now) {
      // No window, or one its reset time has passed: this call opens the next.
      windowStart = now;
      count = 1;
    } else {
      windowStart = existing.s;
      count = existing.c + 1;
    }

    const record: StoredWindow = { c: count, s: windowStart, m: windowMs };
    await this.#state.storage.put(RECORD_KEY, record);
    const resetTime = windowStart + windowMs;
    // The alarm is armed once per window, not on every call.
    if (count === 1 || existing?.m !== windowMs) {
      await this.#state.storage.setAlarm(resetTime);
    }

    return { count, resetTime };
  }
}
