/**
 * The Durable Object side of the Durable Object-backed session store.
 *
 * One object per session id; one storage entry carrying the payload and its
 * expiry, with the alarm as the sweeper. A Durable Object executes one request
 * at a time, so a write replaces the record with no transaction.
 *
 * The record lives in `state.storage`, never in a field: a Durable Object is
 * evicted after inactivity, and a session's TTL routinely outlives that.
 *
 * @module
 * @since 0.15.0
 */
import type { SessionData } from '@setu-ts/common';
import { optionChecks } from '@setu-ts/common';

/**
 * The storage surface {@linkcode SessionObjectCore} needs.
 *
 * Shaped exactly like the idempotency object's state facade: the published
 * `IDurableObjectStorage` is deliberately not widened with `setAlarm`, so each
 * object names the surface it uses.
 *
 * @since 0.15.0
 */
export interface ISessionObjectState {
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
 * Options for {@linkcode SessionObjectCore}.
 *
 * @since 0.15.0
 */
export interface SessionObjectCoreOptions {
  /**
   * Wall-clock source, in epoch milliseconds. Defaults to `Date.now`.
   *
   * The same seam the idempotency and distributed lock objects take: a
   * Durable Object is constructed by the platform as `(state, env)` with no
   * route to `IRuntimeServices`, so this class IS the runtime boundary for the
   * object, and injecting the seam keeps expiry testable without waiting.
   */
  readonly now?: () => number;
}

/** The one storage key. */
const RECORD_KEY = 'session:record';

/** The persisted record shape. */
interface StoredSession {
  /** The session payload. */
  readonly v: SessionData;
  /** Expiry, epoch ms. */
  readonly e: number;
}

/** The JSON answer a read returns. */
interface ReadAnswer {
  readonly value: SessionData | null;
}

/** Parses a positive-integer field, or `undefined`. */
function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : undefined;
}

/**
 * The session Durable Object.
 *
 * @example
 * ```typescript
 * import { DurableObject } from 'cloudflare:workers';
 * import { SessionObjectCore } from '@setu-ts/cloudflare-plugin';
 *
 * export class SessionObject extends DurableObject {
 *   #core = new SessionObjectCore(this.ctx);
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
export class SessionObjectCore {
  readonly #state: ISessionObjectState;
  readonly #now: () => number;

  /**
   * Creates the core over a Durable Object's state.
   *
   * @param state - The Durable Object's `ctx`
   * @param options - Optional seams; the defaults are the deployment path
   */
  constructor(state: ISessionObjectState, options: SessionObjectCoreOptions = {}) {
    const checks = optionChecks('cloudflare-plugin');
    const config = checks.required.object('options', options);
    this.#state = state;
    this.#now = checks.func('now', config.now)?.bind(config) ?? Date.now;
  }

  /**
   * Routes one session operation.
   *
   * @param request - The request the store sent
   * @returns The operation's JSON result, a 400 for a body the route cannot
   *   read, or a 404 for an unknown path
   */
  async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === '/read') {
      if ((await this.#json(request)) === undefined) {
        return new Response('Bad request', { status: 400 });
      }
      return Response.json({ value: await this.#readValue() } satisfies ReadAnswer);
    }
    if (pathname === '/write') {
      const body = await this.#readWrite(request);
      if (body === undefined) return new Response('Bad request', { status: 400 });
      await this.#write(body.value, body.ttlMs);
      return Response.json({ written: true });
    }
    if (pathname === '/destroy') {
      if ((await this.#json(request)) === undefined) {
        return new Response('Bad request', { status: 400 });
      }
      return Response.json({ existed: await this.#destroy() });
    }
    return new Response('Not found', { status: 404 });
  }

  /**
   * The alarm handler: deletes an expired record, or re-arms an unexpired one.
   *
   * A `destroy` deletes the record and leaves any alarm armed; this finds no
   * record and returns (a no-op).
   *
   * @returns A promise resolved once the object's state is settled
   */
  async alarm(): Promise<void> {
    const record = await this.#readRaw();
    if (record === undefined) return;
    if (record.e <= this.#now()) {
      await this.#state.storage.delete(RECORD_KEY);
      return;
    }
    await this.#state.storage.setAlarm(record.e);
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
   * Parses and validates a `/write` body FIRST (no storage access on
   * failure): the payload must be a record, and the TTL a whole number of
   * milliseconds.
   */
  async #readWrite(
    request: Request,
  ): Promise<{ readonly value: SessionData; readonly ttlMs: number } | undefined> {
    const raw = await this.#json(request);
    if (raw === undefined) return undefined;
    const ttlMs = positiveInt(raw.ttlMs);
    const value = raw.value;
    if (
      ttlMs === undefined ||
      typeof value !== 'object' ||
      value === null ||
      Array.isArray(value)
    ) {
      return undefined;
    }
    return { value: value as SessionData, ttlMs };
  }

  /** Reads the stored record exactly as persisted, expiry included. */
  async #readRaw(): Promise<StoredSession | undefined> {
    return await this.#state.storage.get<StoredSession>(RECORD_KEY);
  }

  /** Reads the stored record, treating an expired one as absent. */
  async #read(): Promise<StoredSession | undefined> {
    const record = await this.#readRaw();
    if (record === undefined) return undefined;
    if (record.e <= this.#now()) return undefined;
    return record;
  }

  /** The payload of the live record, or `null` when absent or expired. */
  async #readValue(): Promise<SessionData | null> {
    const record = await this.#read();
    return record === undefined ? null : record.v;
  }

  /** Replaces the record, re-arming the alarm at its new expiry. */
  async #write(value: SessionData, ttlMs: number): Promise<void> {
    const record: StoredSession = { v: value, e: this.#now() + ttlMs };
    await this.#state.storage.put(RECORD_KEY, record);
    await this.#state.storage.setAlarm(record.e);
  }

  /** Deletes the live record, saying whether there was one. */
  async #destroy(): Promise<boolean> {
    const record = await this.#read();
    if (record === undefined) return false;
    await this.#state.storage.delete(RECORD_KEY);
    return true;
  }
}
