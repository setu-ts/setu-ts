/**
 * `KvSessionStore` — the committed {@linkcode ISessionStore} over a Workers KV
 * namespace, so a Worker can use the server-side session strategy and its
 * immediate revocation.
 *
 * @module
 */

import { optionChecks } from '@setu-ts/common';
import type { ISessionStore, SessionData, SessionWriteOptions } from '@setu-ts/common';
import { BackendUnavailableError } from '@setu-ts/common';
import type { IKvNamespace } from '../bindings/facades.ts';
import type { CacheClock } from './kv-cache-store.ts';
import { assertKvKeyBytes } from './kv-key-limit.ts';
import type { EnvelopeRead } from './kv-envelope.ts';
import { decodeEnvelope, encodeEnvelope, physicalTtlSeconds } from './kv-envelope.ts';

/**
 * Options for {@linkcode KvSessionStore}.
 *
 * @since 0.2.0
 */
export interface KvSessionStoreOptions {
  /**
   * Prefix applied to every session key. Defaults to `'session:'`, so sharing
   * one namespace with a cache store is safe by default.
   */
  readonly prefix?: string;
}

/** The default key prefix — set so the store is namespace-safe unconfigured. */
const DEFAULT_PREFIX = 'session:';

/**
 * How long a refused write waits before its single retry: KV refuses a second
 * write to one key within a second, so the retry must fall outside that
 * window.
 */
const KV_WRITE_RETRY_MS = 1_100;

/** The source label the retry's backend fault carries. */
const KV_SESSION_SOURCE = 'cloudflare-plugin: kv session store';

/**
 * Whether an error is KV's one-write-per-second refusal, which the retry
 * answers: the platform rejects it with an error whose message carries `429`.
 */
function isWriteRateLimited(error: unknown): boolean {
  return error instanceof Error && error.message.includes('429');
}

/**
 * The timer source a retry needs, when the clock carries one. Applications
 * pass `IRuntimeServices`, which does; a bare `{ now }` clock gets none, and
 * the refusal propagates as it did before the retry existed.
 */
function retryTimersOf(clock: CacheClock): ((fn: () => void, ms: number) => unknown) | undefined {
  const timers = clock as CacheClock & {
    readonly setTimeout?: (fn: () => void, ms: number) => unknown;
  };
  if (typeof timers.setTimeout !== 'function') return undefined;
  return timers.setTimeout.bind(clock);
}

/**
 * A session store backed by Workers KV.
 *
 * Constructed by the application and handed to `SessionPlugin`, not registered
 * by `CloudflarePlugin`: `SessionPluginOptions.store` is read when the plugin
 * is **constructed**, which is before any application exists, so a store
 * published in the service registry could never reach it.
 *
 * KV's eventual consistency applies. A `destroy()` propagates within seconds
 * rather than instantly, which is still strictly better than the cookie
 * strategy, where a stolen cookie stays valid until `maxAge`.
 *
 * KV also refuses a second write to one key within a second. A `write` that
 * meets that refusal waits out the window and tries once more; a newer
 * `write` or a `destroy` of the same id through this store cancels the
 * waiting retry. A write already sent to KV cannot be called back, so it can
 * land after a `destroy`. `SessionPlugin` looks for its sign-out marker after
 * a successful write to a restored session and removes the row when it sees
 * one. The marker is a KV write too and may not be visible yet, so a
 * signed-out session can come back. Use `DurableObjectSessionStore` where a
 * sign-out must hold. A refused retry, or a cancelled retry of a changed session,
 * throws `BackendUnavailableError` (503); a cancelled retry that only extends the
 * lifetime ends quietly.
 *
 * @example
 * ```typescript
 * import { env } from 'cloudflare:workers';
 * import { createRuntimeServices } from '@setu-ts/runtime';
 * import { KvSessionStore } from '@setu-ts/cloudflare-plugin';
 *
 * const runtime = createRuntimeServices({ env });
 *
 * app.register(SessionPlugin({
 *   secret: String(env.SESSION_SECRET),
 *   mode: 'sign',
 *   store: new KvSessionStore(env.SESSIONS as IKvNamespace, runtime),
 * }));
 * ```
 * @since 0.2.0
 */
export class KvSessionStore implements ISessionStore {
  readonly #kv: IKvNamespace;
  readonly #clock: CacheClock;
  readonly #prefix: string;
  /**
   * Per id, the newest write that has not finished. A newer `write` replaces
   * the entry and a `destroy` removes it, which is what cancels the older
   * write's retry. The value is an object of its own per write, so a cancelled
   * write never matches a later one.
   */
  readonly #unfinished = new Map<string, object>();

  /**
   * @param kv - The KV namespace binding
   * @param clock - Wall clock; pass `IRuntimeServices`
   * @param options - Key prefix
   */
  constructor(kv: IKvNamespace, clock: CacheClock, options?: KvSessionStoreOptions) {
    const checks = optionChecks('cloudflare-plugin');
    const config = checks.object('options', options);
    this.#kv = kv;
    this.#clock = clock;
    this.#prefix =
      config?.prefix === '' ? '' : (checks.text('prefix', config?.prefix) ?? DEFAULT_PREFIX);
  }

  async read(id: string): Promise<SessionData | null> {
    const key = this.#key(id);
    assertKvKeyBytes(key);
    const read = await this.#read(key);

    if (read.kind === 'expired') {
      // Only this store's own expired row is swept. A key sharing the namespace
      // that this store did not write reads as a miss and is left alone.
      await this.#kv.delete(key);
      return null;
    }
    // No `?? null` here, unlike the cache store: `SessionData` is a record, so
    // a hit's value is never null and the coalesce would be an unreachable
    // branch. A row whose `v` is literally null is not something `write` can
    // produce.
    return read.kind === 'hit' ? read.value : null;
  }

  async write(
    id: string,
    data: SessionData,
    ttlMs: number,
    options?: SessionWriteOptions,
  ): Promise<void> {
    const key = this.#key(id);
    assertKvKeyBytes(key);
    // This data is newer than that of a write still under way.
    const token = {};
    this.#unfinished.set(id, token);
    try {
      await this.#put(key, data, ttlMs);
    } catch (error: unknown) {
      // Anything else than the one-write-per-second refusal passes unchanged.
      if (!isWriteRateLimited(error)) throw error;
      await this.#retryOnce(id, token, key, data, ttlMs, options?.refreshOnly === true, error);
    } finally {
      if (this.#unfinished.get(id) === token) this.#unfinished.delete(id);
    }
  }

  async destroy(id: string): Promise<boolean> {
    const key = this.#key(id);
    assertKvKeyBytes(key);
    // Cancels the retry of a write of this id that is still waiting.
    this.#unfinished.delete(id);
    // One read, one delete: going through `read` would issue a second delete
    // for a row that had already expired.
    const read = await this.#read(key);
    await this.#kv.delete(key);
    return read.kind === 'hit';
  }

  /**
   * Waits out KV's one-write-per-second window and tries the write once more.
   *
   * A newer `write` or a `destroy` of the same id takes this write's entry out
   * of `#unfinished`, during its first attempt or during the wait; the check
   * after each is what cancels it. Nothing cancels the second attempt once it
   * is sent. Each call owns its own wait — no promise is shared between calls,
   * because on Workers one request must never await another request's work.
   *
   * Without a timer on the clock there is nothing to wait with, and the
   * refusal propagates unchanged.
   *
   * @param token - This write's entry in `#unfinished`
   * @param refreshOnly - Whether a cancelled write loses no change, and then ends quietly
   * @param refused - The refusal that triggered the retry, rethrown as is
   */
  async #retryOnce(
    id: string,
    token: object,
    key: string,
    data: SessionData,
    ttlMs: number,
    refreshOnly: boolean,
    refused: unknown,
  ): Promise<void> {
    // Superseded: a newer write owns the row, or a destroy removed it. The
    // older data must not come back either way.
    const superseded = (): boolean => {
      if (this.#unfinished.get(id) === token) return false;
      if (refreshOnly) return true;
      throw new BackendUnavailableError(KV_SESSION_SOURCE, { cause: refused });
    };
    if (superseded()) return;
    const schedule = retryTimersOf(this.#clock);
    if (schedule === undefined) throw refused;
    await new Promise<void>((resolve) => {
      schedule(resolve, KV_WRITE_RETRY_MS);
    });
    if (superseded()) return;
    try {
      await this.#put(key, data, ttlMs);
    } catch (error: unknown) {
      if (!isWriteRateLimited(error)) throw error;
      throw new BackendUnavailableError(KV_SESSION_SOURCE, { cause: error });
    }
  }

  /** Writes one envelope row. */
  async #put(key: string, data: SessionData, ttlMs: number): Promise<void> {
    const ttlSeconds = ttlMs / 1000;
    await this.#kv.put(key, encodeEnvelope(data, this.#clock.now() + ttlMs), {
      expirationTtl: physicalTtlSeconds(ttlSeconds),
    });
  }

  /**
   * Reads a row without touching it, so the caller decides whether a sweep is
   * warranted. Both entry points funnel through it.
   */
  async #read(key: string): Promise<EnvelopeRead<SessionData>> {
    return decodeEnvelope<SessionData>(await this.#kv.get(key), this.#clock.now());
  }

  /** Applies the key prefix. */
  #key(id: string): string {
    return `${this.#prefix}${id}`;
  }
}
