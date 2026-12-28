/**
 * Per-issuer key-set cache: discovery, fetch, rotation and bounds. Internal.
 *
 * Every timing is on the MONOTONIC clock (`runtime.hrtime()`). While usable
 * keys are held, an unknown `kid` triggers at most one refetch per
 * `minRefreshIntervalMs`. While nothing usable is held the wait after a
 * failure starts at one second and doubles up to that interval, so one failed
 * first contact does not lock everybody out for a minute. On failure the last
 * good set stays usable for `maxStaleMs` after it was last confirmed; beyond
 * that it is dropped, so a key the provider removed cannot keep authenticating
 * while its endpoint is unreachable.
 *
 * Concurrent refreshes share one in-flight fetch, except on a runtime whose
 * I/O ends with the request that started it (Cloudflare Workers): there each
 * request fetches for itself, and only finished results are shared.
 *
 * @module
 */

import { resolveProbeTiming } from '@setu-ts/common';
import type { IRuntimeServices } from '@setu-ts/common';
import type { IAuthHttp } from '../interfaces/index.ts';
import type { Jwk } from './key-selection.ts';
import type { CompiledIssuer } from './trusted-issuer.ts';
import { isAcceptableFetchUrl } from './trusted-issuer.ts';
import { isWeakRsaJwk } from '../utils/rsa-size.ts';

/** Largest key-set or discovery response accepted, in bytes. */
export const MAX_RESPONSE_BYTES: number = 64 * 1024;
/** Largest number of keys accepted in one key set. */
export const MAX_KEYS = 64;

/** Cached key-set state, as the health indicator reports it. */
export type KeySetState = 'current' | 'stale' | 'expired' | 'unfetched';

/**
 * Reports one refresh failure and one recovery. `reason` is a fixed code, never
 * response data. Internal: not exported from the package barrel.
 */
export interface RefreshFailureReporter {
  /**
   * Reports one failed fetch.
   *
   * @param issuer - The issuer whose cache failed
   * @param reason - The fixed failure code
   */
  failed(issuer: string, reason: string): void;
  /**
   * Reports a successful fetch, so the next failure is a state change again.
   *
   * @param issuer - The issuer whose cache recovered
   */
  recovered(issuer: string): void;
  /**
   * Reports keys left out of a fetched set because they are RSA keys under 2048
   * bits, or RSA keys that cannot be read.
   *
   * @param issuer - The issuer that published them
   * @param count - How many were left out
   */
  weakKeys(issuer: string, count: number): void;
}

class RefreshError extends Error {}

/** Another overlapping discovery attempt already recorded a completion. */
class OverlappingDiscoveryFailure extends Error {}

/** The wait after the first failure while nothing usable is held. */
const FIRST_RETRY_MS = 1000;

/** The refusal of a discovery read inside its wait; no request was made. */
const DISCOVERY_COOLDOWN = 'discovery-cooldown';

/**
 * Key-set cache for one issuer.
 */
export class IssuerKeySet {
  readonly #issuer: CompiledIssuer;
  readonly #runtime: IRuntimeServices;
  readonly #http: IAuthHttp;
  readonly #report: RefreshFailureReporter;
  readonly #requestBound: boolean;
  #keys: readonly Jwk[] | null = null;
  #confirmedAt = 0;
  #everFetched = false;
  #keyStartedAt = -Infinity;
  #keyFinishedAt = -Infinity;
  /** Failed key-set reads since the last good one. */
  #failures = 0;
  #inflight: Promise<void> | null = null;
  #discovery: Readonly<Record<string, unknown>> | null = null;
  #discoveryAt = 0;
  #discoveryStartedAt = -Infinity;
  #discoveryFinishedAt = -Infinity;
  /** Failed discovery reads since the last good one. */
  #discoveryFailures = 0;
  // The last discovery failure code, kept across a cooldown call so a sign-in
  // route can report the original cause rather than "cooldown".
  #discoveryFailure: string | null = null;
  // Shared by the key-set path and the sign-in routes, so a burst of logins
  // cannot each fetch the document.
  #discoveryInflight: Promise<void> | null = null;
  #closed = false;
  readonly #controllers = new Set<AbortController>();

  /**
   * @param issuer - The compiled issuer entry
   * @param runtime - Runtime services (monotonic clock and timers)
   * @param http - Outbound HTTP seam
   * @param report - Refresh-failure reporter
   */
  constructor(
    issuer: CompiledIssuer,
    runtime: IRuntimeServices,
    http: IAuthHttp,
    report: RefreshFailureReporter,
  ) {
    this.#issuer = issuer;
    this.#runtime = runtime;
    this.#http = http;
    this.#report = report;
    this.#requestBound = resolveProbeTiming(runtime).requestBound === true;
  }

  /**
   * The cached state, read without any I/O.
   *
   * @returns The state
   */
  state(): KeySetState {
    if (this.#keys === null) {
      return this.#everFetched ? 'expired' : 'unfetched';
    }
    const age = this.#runtime.hrtime() - this.#confirmedAt;
    if (age < this.#issuer.timings.ttlMs) {
      return 'current';
    }
    return age <= this.#issuer.timings.maxStaleMs ? 'stale' : 'expired';
  }

  /**
   * The fixed code of the last discovery failure, or `null` when the last
   * discovery fetch succeeded (or none has run yet).
   *
   * A cooldown call does not overwrite it: a sign-in route asking why the
   * document is unavailable reports the original cause, not `'discovery-cooldown'`.
   *
   * @returns The last discovery failure code, or `null`
   */
  lastDiscoveryFailure(): string | null {
    return this.#discoveryFailure;
  }

  /**
   * Returns the usable key set, refreshing first when it is past its TTL (or
   * when `force` is set, for an unknown `kid`) and the cooldown allows.
   *
   * @param force - Refresh even within the TTL, subject to the cooldown
   * @returns The keys, or `null` when no usable set exists
   */
  async keys(force = false): Promise<readonly Jwk[] | null> {
    const fresh =
      this.#keys !== null &&
      this.#runtime.hrtime() - this.#confirmedAt < this.#issuer.timings.ttlMs;
    // A caller whose cached set is still fresh and who did not ask for a
    // refresh never waits on someone else's: otherwise one unknown `kid`
    // would park every valid request behind a slow or blocked fetch.
    if (fresh && !force) return this.#usable();

    if (!this.#requestBound && this.#inflight !== null) {
      await this.#inflight;
    } else if (
      !this.#closed &&
      this.#cooldownElapsed(
        this.#keyStartedAt,
        this.#keyFinishedAt,
        this.#failures,
        this.#usable() !== null,
      )
    ) {
      const refresh = this.#refresh();
      if (this.#requestBound) {
        await refresh;
      } else {
        this.#inflight = refresh.finally(() => {
          this.#inflight = null;
        });
        await this.#inflight;
      }
    }
    return this.#usable();
  }

  /**
   * Stops refreshing and aborts shared fetches. Request-bound fetches keep
   * their own deadline, and cached keys stay usable for draining requests.
   */
  close(): void {
    this.#closed = true;
    for (const controller of this.#controllers) {
      controller.abort();
    }
  }

  #usable(): readonly Jwk[] | null {
    if (this.#keys === null) {
      return null;
    }
    if (this.#runtime.hrtime() - this.#confirmedAt > this.#issuer.timings.maxStaleMs) {
      this.#keys = null;
      return null;
    }
    return this.#keys;
  }

  #cooldownElapsed(
    startedAt: number,
    finishedAt: number,
    failures: number,
    usable: boolean,
    now = this.#runtime.hrtime(),
  ): boolean {
    // Request-bound work may disappear. A cold reader can retry after the
    // last completion, even if another attempt never came back.
    const lastAttempt =
      this.#requestBound && !usable
        ? finishedAt
        : Math.max(startedAt, this.#requestBound || failures > 0 ? finishedAt : -Infinity);
    return now - lastAttempt >= this.#waitMs(failures, usable);
  }

  #countsFailure(startedAt: number, finishedAt: number): boolean {
    // Same-tick starts can overlap, too.
    return !this.#requestBound || startedAt > finishedAt;
  }

  /** How long to leave the provider alone after the last attempt. */
  #waitMs(failures: number, usable: boolean): number {
    const interval = this.#issuer.timings.minRefreshIntervalMs;
    return usable || failures === 0
      ? interval
      : Math.min(interval, FIRST_RETRY_MS * 2 ** (failures - 1));
  }

  async #refresh(): Promise<void> {
    const previousStartedAt = this.#keyStartedAt;
    const startedAt = this.#runtime.hrtime();
    this.#keyStartedAt = startedAt;
    try {
      const jwksUri = this.#issuer.jwksUri ?? (await this.#discover());
      const document = await this.#fetchJson(jwksUri);
      const keys = document.keys;
      if (!Array.isArray(keys)) {
        throw new RefreshError('key-set-malformed');
      }
      if (keys.length > MAX_KEYS) {
        throw new RefreshError('key-set-too-many-keys');
      }
      const readable = keys.filter(
        (key): key is Jwk => typeof key === 'object' && key !== null && !Array.isArray(key),
      );
      this.#keys = readable.filter((key) => !isWeakRsaJwk(key));
      this.#confirmedAt = this.#runtime.hrtime();
      this.#keyFinishedAt = this.#confirmedAt;
      this.#everFetched = true;
      this.#failures = 0;
      this.#report.recovered(this.#issuer.name);
      const weak = readable.length - this.#keys.length;
      if (weak > 0) this.#report.weakKeys(this.#issuer.name, weak);
    } catch (error) {
      const reason = error instanceof RefreshError ? error.message : 'key-set-fetch-failed';
      // A refusal inside the discovery wait asked nobody, and an overlapping
      // discovery failure was already counted and reported.
      if (reason === DISCOVERY_COOLDOWN || error instanceof OverlappingDiscoveryFailure) {
        if (this.#keyStartedAt === startedAt) this.#keyStartedAt = previousStartedAt;
        return;
      }
      if (!this.#countsFailure(startedAt, this.#keyFinishedAt)) return;
      this.#failures++;
      // The wait follows the failure: a provider that hangs until the timeout
      // would otherwise be asked again at once.
      this.#keyFinishedAt = this.#runtime.hrtime();
      this.#report.failed(this.#issuer.name, reason);
    }
  }

  /**
   * The cached OpenID Connect discovery document, fetched when absent or past
   * the key-set TTL, and checked against the configured issuer.
   *
   * Exposed so the sign-in routes (M100c) read the authorization, token, and
   * end-session endpoints from the SAME issuer-checked document that supplies
   * `jwks_uri` — otherwise a spoofed document could send a login one place and
   * a verification another. Returns `null` when the document cannot be read,
   * rather than throwing, so a provider outage answers a login failure instead
   * of a 500.
   *
   * @returns The document, or `null` when it could not be fetched or was rejected
   */
  async discovery(): Promise<Readonly<Record<string, unknown>> | null> {
    if (this.#closed) {
      return null;
    }
    try {
      await this.#ensureDiscovery();
      // Recovery is reported here, not inside the shared fetch: on the key-set
      // path a fresh document followed by a failing JWKS read is still a
      // failure, and resetting the reporter there would re-warn every refresh.
      this.#report.recovered(this.#issuer.name);
    } catch (error) {
      const reason = error instanceof RefreshError ? error.message : 'discovery-fetch-failed';
      // A cooldown is not a new cause and asked nobody: keep the failure that
      // armed it, so the sign-in route reports the original code, and report nothing.
      if (reason !== DISCOVERY_COOLDOWN && !(error instanceof OverlappingDiscoveryFailure)) {
        if (!this.#requestBound) this.#discoveryFailure = reason;
        this.#report.failed(this.#issuer.name, reason);
      }
    }
    // A failed or cooled-down refresh keeps serving the last issuer-checked
    // document for as long as the keys it produced would stay usable.
    return this.#usableDiscovery() ? this.#discovery : null;
  }

  #usableDiscovery(now = this.#runtime.hrtime()): boolean {
    return this.#discovery !== null && now - this.#discoveryAt <= this.#issuer.timings.maxStaleMs;
  }

  /** Fetches an issuer-checked discovery document when the cache needs one. */
  async #ensureDiscovery(): Promise<void> {
    const now = this.#runtime.hrtime();
    if (this.#discovery !== null && now - this.#discoveryAt < this.#issuer.timings.ttlMs) {
      return;
    }
    if (!this.#requestBound && this.#discoveryInflight !== null) {
      await this.#discoveryInflight;
      return;
    }
    // The login route is unauthenticated, so it gets the key set's cooldown:
    // once an attempt has failed, a stream of logins cannot become a stream of
    // fetches. Until then, request-bound logins that overlap each fetch.
    const usable = this.#usableDiscovery(now);
    if (
      !this.#cooldownElapsed(
        this.#discoveryStartedAt,
        this.#discoveryFinishedAt,
        this.#discoveryFailures,
        usable,
        now,
      )
    ) {
      if (this.#discovery === null || (this.#requestBound && !usable)) {
        throw new RefreshError(DISCOVERY_COOLDOWN);
      }
      return;
    }

    const refresh = this.#refreshDiscovery(now);
    if (this.#requestBound) {
      await refresh;
    } else {
      this.#discoveryInflight = refresh.finally(() => {
        this.#discoveryInflight = null;
      });
      await this.#discoveryInflight;
    }
  }

  async #refreshDiscovery(startedAt: number): Promise<void> {
    this.#discoveryStartedAt = startedAt;
    try {
      const document = await this.#fetchJson(this.#issuer.discoveryUrl ?? '');
      // OpenID Connect Discovery §4.3: a mismatched issuer means a spoofed or
      // misrouted document.
      if (document.issuer !== this.#issuer.issuer) {
        throw new RefreshError('discovery-issuer-mismatch');
      }
      this.#discovery = document;
      this.#discoveryAt = this.#runtime.hrtime();
      this.#discoveryFinishedAt = this.#discoveryAt;
      this.#discoveryFailure = null;
      this.#discoveryFailures = 0;
    } catch (error) {
      if (!this.#countsFailure(startedAt, this.#discoveryFinishedAt)) {
        throw new OverlappingDiscoveryFailure('discovery refresh failed', { cause: error });
      }
      this.#discoveryFailures++;
      this.#discoveryFinishedAt = this.#runtime.hrtime();
      if (this.#requestBound) {
        this.#discoveryFailure =
          error instanceof RefreshError ? error.message : 'discovery-fetch-failed';
      }
      throw error;
    }
  }

  /**
   * Reads `jwks_uri` from the discovery document, fetching it when absent or
   * past the key-set TTL. The whole document is kept for later readers.
   */
  async #discover(): Promise<string> {
    await this.#ensureDiscovery();
    const jwksUri = this.#discovery?.jwks_uri;
    if (typeof jwksUri !== 'string' || !isAcceptableFetchUrl(jwksUri)) {
      throw new RefreshError('discovery-jwks-uri-invalid');
    }
    return jwksUri;
  }

  async #fetchJson(url: string): Promise<Readonly<Record<string, unknown>>> {
    const controller = new AbortController();
    if (!this.#requestBound) this.#controllers.add(controller);
    // Raced rather than trusted: an injected seam that ignores the signal would
    // otherwise hold a sign-in route (and the stop drain) open. The abort —
    // from the timer or from close() — settles the race either way.
    const aborted = Promise.withResolvers<never>();
    const onAbort = (): void => aborted.reject(new RefreshError('fetch-aborted'));
    controller.signal.addEventListener('abort', onAbort, { once: true });
    const timer = this.#runtime.setTimeout(
      () => controller.abort(),
      this.#issuer.timings.fetchTimeoutMs,
    );
    let response: { readonly status: number; readonly body: string };
    try {
      response = await Promise.race([
        this.#http.get(url, { signal: controller.signal, maxBytes: MAX_RESPONSE_BYTES }),
        aborted.promise,
      ]);
    } finally {
      // Detached before anything can abort later: a rejection of `aborted` after
      // the race settled would have no handler.
      controller.signal.removeEventListener('abort', onAbort);
      this.#runtime.clearTimeout(timer);
      if (!this.#requestBound) this.#controllers.delete(controller);
    }
    if (response.status !== 200) {
      throw new RefreshError('http-status');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(response.body);
    } catch {
      throw new RefreshError('invalid-json');
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new RefreshError('invalid-json');
    }
    return parsed as Readonly<Record<string, unknown>>;
  }
}
