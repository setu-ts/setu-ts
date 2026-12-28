/**
 * The session service registered under `CAPABILITIES.SESSION`.
 *
 * Owns the two strategies behind one surface: with no store the cookie carries
 * the whole payload, and with a store the cookie carries only an opaque id. Both
 * paths run through the same `load`/`commit` pair, so no caller can observe a
 * differently-configured session (one capability, one implementation).
 *
 * @module
 */
import type {
  ILogger,
  IRequestContext,
  ISession,
  ISessionService,
  ISessionStore,
  SessionData,
  SessionView,
} from '@setu-ts/common';
import {
  CAPABILITIES,
  parseCookie,
  requestOriginOf,
  serializeCookie,
  SESSION_STATE_KEY,
} from '@setu-ts/common';

import type { KeyRing } from '../codec/crypto.ts';
import { open, seal } from '../codec/crypto.ts';
import { SessionMiddlewareMissingError, SessionTooLargeError } from '../errors.ts';
import type { ResolvedSessionConfig } from '../options.ts';
import type { Session } from './session.ts';
import { createSession, holdsOnlyReservedKeys, parseSnapshot, restoreSession } from './session.ts';

/**
 * Whether a session payload may be sealed into the cookie on the store
 * strategy (M113e, V9-46): it holds only the reserved keys, the form-CSRF token
 * and the tenant binding. Both exist to serve requests before anyone signs in,
 * and a store row behind them buys nothing — there is nothing to revoke in a
 * session holding only those. The first write of any other key moves the
 * session into the store. Pending sign-in secrets (`auth-plugin`'s state, nonce
 * and PKCE verifier) are deliberately NOT reserved: they stay server-side.
 */
const isCookieHeld = holdsOnlyReservedKeys;

/** Whether this request called `clear()` and left no application key: the other way to sign out. */
function signsOutByClear(session: Session): boolean {
  return session.wasCleared && holdsOnlyReservedKeys(session.snapshot().data);
}

/** Whether the request signs a stored session out: `clear()` or a new id, and no key of its own left. */
function signsOut(session: Session): boolean {
  return (
    (session.wasCleared || session.wasRegenerated) && holdsOnlyReservedKeys(session.snapshot().data)
  );
}

/**
 * The two revocation marker kinds. `revoked` is written for a sign-out (`destroy()`, or a commit
 * that moves a stored session back into the cookie) and for a commit that kept its id and reached
 * its fence past every marker; `superseded` for the old id of a `regenerate()`, for a linked session
 * ended over {@linkcode MAX_LINKED_SESSIONS}, and, in the row itself when its delete fails, for the
 * id a commit wrote when its check failed, it stalled, or it was over the limit. A marker lives under its own id,
 * `<kind>:<session id>`, so a racing commit to the session id cannot overwrite it. Session ids are
 * UUIDs and never contain `:`.
 */
type MarkerKind = 'revoked' | 'superseded';

/** The payload field a marker carries, so an empty or foreign row never counts as a marker. */
const MARKER_FIELD = '__setu_marker';

const MARKER_KINDS: readonly MarkerKind[] = ['revoked', 'superseded'];

/**
 * The prefix of a successor link, `successor:<old id>`, which a committed regeneration writes
 * naming the id it moved the session to. It lives under its own key, apart from the `superseded`
 * marker, so a failed regeneration's cleanup (which writes only the marker) cannot erase it.
 */
const SUCCESSOR_PREFIX = 'successor';

/** The field of a successor link, and of a regeneration's `superseded` marker, naming the new id. */
const SUCCESSOR_FIELD = 'next';

/**
 * How much longer than `maxAge` a marker lives, so a store that rounds a TTL down to whole seconds
 * still keeps it for the whole window in which a request that loaded the session may commit.
 */
const MARKER_TTL_MARGIN_MS = 1000;

/** How many ids a walk along the links may pass before the links are pointed past the ended ones. */
const MAX_LINK_PATH = 8;

/** How many live sessions that came from overlapping regenerations stay linked to each other. */
const MAX_LINKED_SESSIONS = 16;

/**
 * The marker a failed delete overwrote a session row with. It is the row's only key, so a session
 * that stores a value of its own under that name beside others stays a session.
 */
function rowMarker(row: SessionData | null): MarkerKind | undefined {
  return row === null || Object.keys(row).length !== 1
    ? undefined
    : MARKER_KINDS.find((kind) => row[MARKER_FIELD] === kind);
}

/** Whether no session is left in a row: it is absent, or a failed delete overwrote it. */
function isGone(row: SessionData | null): boolean {
  return row === null || rowMarker(row) !== undefined;
}

/** Whether an id is a marker id rather than a session id. */
function isMarkerId(id: string): boolean {
  return [...MARKER_KINDS, SUCCESSOR_PREFIX].some((kind) => id.startsWith(`${kind}:`));
}

/**
 * What a {@linkcode SessionService.commit} did: `'written'` (the session was persisted and its
 * cookie sent, or a destroy cleared it), `'refused'` (the session was revoked or superseded while
 * this request ran, its row was gone, or the request loaded the session `maxAge` or more ago; no
 * cookie was sent), or `'skipped'` (nothing needed writing, or the policy declined the commit).
 * @since 0.14.1
 */
export type SessionCommitOutcome = 'written' | 'refused' | 'skipped';

/**
 * Which commits a response allows, computed by the session middleware from the response. Both
 * default to `true`. A response a shared cache may store sets both to `false`, so it carries no
 * session cookie for a commit that only refreshes the expiry or only stores a new session's
 * reserved keys (a CSRF mint, a tenant binding). A `404` to a request that is not a document
 * navigation sets `reservedOnlyNew` to `false` too, so a missing asset starts no session.
 * @since 0.14.1
 */
export interface SessionCommitPolicy {
  /** Allow a commit that only refreshes the session (`rolling` or `idleTimeoutMs`). */
  readonly refresh?: boolean;
  /** Allow committing a NEW session that holds only reserved keys. */
  readonly reservedOnlyNew?: boolean;
}

/**
 * Key under which the middleware parks the live session in
 * {@linkcode IRequestContext.state}.
 *
 * `ctx.state` is the carrier rather than a new `IRequestContext` member because
 * that interface is fully `readonly`: adding a `session` field would oblige
 * every producer — the kernel, the testing package's `createTestContext`, and
 * every hand-rolled double — to construct one, and would type it as present on
 * requests the middleware never touched.
 *
 * Re-exported from `@setu-ts/common`, where it is defined so the
 * multi-tenancy plugin's tenant-side tenant-binding compare (M101c, V8-7)
 * reads the same key; exactly one definition exists.
 */
export { SESSION_STATE_KEY };

/** Runtime capabilities the service needs, injected for testability. */
export interface SessionServiceDeps {
  /** Web Crypto, from `IRuntimeServices.subtle`. */
  readonly subtle: SubtleCrypto;
  /** Random bytes, from `IRuntimeServices.randomBytes`. */
  readonly randomBytes: (length: number) => Uint8Array;
  /** Wall-clock milliseconds, from `IRuntimeServices.now`. */
  readonly now: () => number;
  /** Identifier source, from `IRuntimeServices.uuid`. */
  readonly uuid: () => string;
}

/**
 * Loads, exposes, and commits the per-request session.
 *
 * @since 0.2.0
 */
export class SessionService implements ISessionService {
  readonly #config: ResolvedSessionConfig;
  readonly #ring: KeyRing;
  readonly #deps: SessionServiceDeps;
  readonly #store: ISessionStore | undefined;
  /** When each store-held session was loaded, so a commit outliving every marker is refused. */
  readonly #loadedAt = new WeakMap<Session, number>();
  /** The id a genuine cookie presented when its row was gone or marked, by the fresh session served. */
  readonly #presentedGone = new WeakMap<Session, string>();

  /**
   * @param config - Resolved configuration
   * @param ring - Derived key ring; index 0 seals
   * @param deps - Runtime capabilities
   * @param store - Server-side store; omit for the cookie strategy
   */
  constructor(
    config: ResolvedSessionConfig,
    ring: KeyRing,
    deps: SessionServiceDeps,
    store?: ISessionStore,
  ) {
    this.#config = config;
    this.#ring = ring;
    this.#deps = deps;
    this.#store = store;
  }

  /** Which strategy is in effect, for the health indicator. */
  get strategy(): 'cookie' | 'store' {
    return this.#store === undefined ? 'cookie' : 'store';
  }

  /** How the cookie is protected, for the health indicator. */
  get mode(): string {
    return this.#ring.mode;
  }

  /** How many keys can open a cookie, for the health indicator. */
  get keyCount(): number {
    return this.#ring.keys.length;
  }

  from(ctx: IRequestContext): ISession {
    const session = ctx.state.get(SESSION_STATE_KEY);
    if (session === undefined) {
      throw new SessionMiddlewareMissingError();
    }
    return session as ISession;
  }

  /**
   * Loads the session for a request, falling back to a fresh one whenever the
   * cookie is absent, malformed, tampered with, expired, idle, or (on the store
   * strategy) no longer present server-side.
   *
   * @param ctx - The request context
   * @returns The session to serve this request with
   * @since 0.2.0
   */
  async load(ctx: IRequestContext): Promise<Session> {
    const now = this.#deps.now();
    const raw = this.#readCookieValue(ctx.request.headers);
    let gone: string | undefined;

    if (raw !== undefined && raw !== '') {
      const restored = await this.#restore(raw, now, (id) => (gone = id));
      if (restored !== null) {
        return this.#withRemember(restored);
      }
    }

    const fresh = createSession(now, this.#config.maxAgeMs, this.#deps.uuid);
    if (gone !== undefined) this.#presentedGone.set(fresh, gone);
    return this.#withRemember(fresh);
  }

  /** Lets a session choose remember-me when `rememberMaxAge` is configured. */
  #withRemember(session: Session): Session {
    if (this.#config.rememberMaxAgeMs !== undefined) session.allowRemember();
    return session;
  }

  /** The lifetime a session's chosen persistence gives it. */
  #lifetimeOf(session: Session): number {
    return session.persistence === 'remember'
      ? (this.#config.rememberMaxAgeMs ?? this.#config.maxAgeMs)
      : this.#config.maxAgeMs;
  }

  /**
   * Opens a session from a `Headers` object alone — the headers-only read for
   * non-HTTP entry points that have no request context to commit onto (a
   * WebSocket `onOpen` handler, an auth strategy reading a cookie).
   *
   * Read-only by contract: it runs the same envelope-open, snapshot-parse, and
   * store-read path as {@linkcode SessionService.load} but never advances the
   * session's `seen` stamp, never commits, and never writes to the store. It
   * returns `null` for every condition `load` treats as "no usable session" —
   * the cookie is absent or empty, the envelope cannot be opened, the snapshot
   * cannot be parsed, the absolute expiry or idle timeout has passed, or (on
   * the store strategy) the stored entry is gone.
   *
   * @param headers - The request headers to read the session cookie from
   * @returns A read-only {@linkcode SessionView}, or `null` when there is no usable session
   * @since 0.3.0
   */
  async fromHeaders(headers: Headers): Promise<SessionView | null> {
    const raw = this.#readCookieValue(headers);
    if (raw === undefined || raw === '') {
      return null;
    }

    const restored = await this.#restore(raw, this.#deps.now());
    if (restored === null) {
      return null;
    }

    return { id: restored.id, data: restored.snapshot().data };
  }

  /**
   * Deletes the stored row a regeneration superseded, without committing the
   * session. The session middleware calls it when the request throws: the
   * new session is not written then, but a `regenerate()` is a revocation of
   * the old id (an auth-session stamp mismatch relies on it, M131b), and the old
   * row must not survive the throw. A no-op without a store or a regeneration.
   * A sign-in or second-factor step that regenerates and then throws therefore
   * also loses the pre-login stored session (fails closed; the user starts again).
   * A `clear()` and `regenerate()` under a replaced cookie ends the renewed session.
   *
   * @param session - The request's session
   * @since 0.12.0
   */
  async revokeSuperseded(session: Session): Promise<void> {
    if (!session.wasRegenerated) return;
    // A logout by `clear()` and `regenerate()` that then throws is still a sign-out.
    if (this.#hadRow(session)) {
      const signedOut = holdsOnlyReservedKeys(session.snapshot().data);
      await this.#revoke(session.loadedId, signedOut ? 'revoked' : 'superseded');
    } else if (signsOutByClear(session)) {
      await this.#endRenewed(session);
    }
  }

  /**
   * Writes the session back, when it needs writing.
   *
   * A clean session emits no header at all: committing on every request would
   * rewrite the cookie on pure reads and defeat downstream caching.
   *
   * On the store strategy a commit to a restored session checks the revocation
   * markers after its write and deletes its own write when the session was
   * signed out or superseded while this request ran, so an in-flight request
   * cannot undo a `destroy()` or `regenerate()`. A commit whose row is gone is
   * refused too, except a regeneration another regeneration overtook, when no sign-out
   * there is seen. A refused
   * commit sends no cookie.
   *
   * @param ctx - The request context
   * @param session - The session returned by {@linkcode SessionService.load}
   * @param policy - Which commits this response allows; both allowed when omitted
   * @returns What the commit did
   * @throws {SessionTooLargeError} If the serialized cookie exceeds the budget
   * @since 0.2.0
   */
  async commit(
    ctx: IRequestContext,
    session: Session,
    policy: SessionCommitPolicy = {},
  ): Promise<SessionCommitOutcome> {
    const store = this.#store;
    const source = this.#hadRow(session) ? session.loadedId : null;

    if (session.isDestroyed) {
      // Only the id the request restored from the store has a row. After a
      // `regenerate()` in this same request `session.id` is a new id that was
      // never written, and a new or cookie-held session has no row at all, so
      // neither gets a marker: anonymous `POST /logout` traffic writes nothing.
      // A new session served for a replaced cookie ends the renewed one instead.
      if (source !== null) await this.#revoke(source, 'revoked');
      else await this.#endRenewed(session);
      ctx.response.appendHeader('set-cookie', this.#cookie(ctx, '', 0));
      return 'written';
    }

    if (signsOutByClear(session)) await this.#endRenewed(session);

    // A lifetime chosen in this request moves the session to a new id, which fences an
    // earlier-loaded request's commit of the old lifetime (M147).
    session.rotateForPersistence();

    const rolling = this.#config.rolling;
    // An idle timeout has to be refreshed by activity to mean anything, and
    // `seen` only advances when this method commits. Without this, a user making
    // read-only requests inside the idle window never refreshes it and is signed
    // out while demonstrably active — so a configured idle timeout commits on
    // every request exactly as `rolling` does. It does NOT extend absolute
    // expiry; only `rolling` does that (see below).
    const refreshesIdleWindow = rolling || this.#config.idleTimeoutMs !== undefined;
    const changed = session.isDirty || session.wasRegenerated;
    if (!changed && !(refreshesIdleWindow && !session.isNew)) {
      return 'skipped';
    }
    if (!changed && policy.refresh === false) {
      return 'skipped';
    }
    if (
      session.isNew &&
      !session.wasRegenerated &&
      policy.reservedOnlyNew === false &&
      holdsOnlyReservedKeys(session.snapshot().data)
    ) {
      return 'skipped';
    }

    const now = this.#deps.now();
    // A marker lives at least the longest session lifetime from its sign-out, which came after this
    // request loaded the session. A commit later than that could no longer see one, so it is refused
    // outright. That lifetime is `maxAge` unless `rememberMaxAge` is set.
    if (
      source !== null &&
      now - (this.#loadedAt.get(session) ?? now) >= this.#config.longestLifetimeMs
    ) {
      // A regeneration is still a revocation of the old id (an auth-session stamp relies on it),
      // and so is a sign-out by `clear()`.
      if (session.wasRegenerated) {
        await this.revokeSuperseded(session);
      } else if (signsOutByClear(session)) {
        await this.#revoke(source, 'revoked');
      }
      return this.#refused(ctx);
    }

    if (store !== undefined && source !== null) {
      if (session.wasRegenerated) {
        // A regeneration whose source was signed out while this request ran must not carry that
        // session's data to a fresh id. The row is read too, because a store can lose a marker.
        const [revoked, row] = await this.#orSignOut(
          session,
          Promise.all([this.#hasMarker(source, ['revoked']), store.read(source)]),
        );
        // The row itself says so when a sign-out could not delete it.
        if (revoked || rowMarker(row) === 'revoked') {
          // That sign-out may have failed before it reached a renewed session; this one retries.
          if (signsOut(session)) await this.#revoke(source, 'revoked');
          return this.#refused(ctx);
        }
        // Another regeneration may have replaced the row. It writes its link before it deletes the
        // row, so the link is read after the row. A `superseded` marker alone does not show that:
        // a regeneration that failed writes one too.
        if (
          isGone(row) &&
          (await this.#orSignOut(session, this.#successorOf(source))) === undefined
        ) {
          await this.revokeSuperseded(session);
          return this.#refused(ctx);
        }
      } else if (
        this.#config.storeCommit === 'snapshot' &&
        (await this.#orSignOut(session, this.#readRow(source))) === null
      ) {
        return await this.#refusedWithoutRow(ctx, session, source);
      }
    }

    session.touch(now);
    // A lifetime chosen in this request (remember-me) starts now; `rolling` extends by the lifetime
    // the session chose, or by `maxAge` for one that never chose.
    if (rolling || session.persistenceChanged) {
      session.extend(now + this.#lifetimeOf(session));
    }

    // The payload to persist. In `'changes'` mode a commit to the row this
    // request restored applies only this request's changes to the row as it is
    // now, so a concurrent request's keys survive; a missing row means the
    // session was revoked or expired, and the commit is refused.
    let data = session.snapshot().data;
    const mergesOntoRow =
      store !== undefined &&
      source !== null &&
      !session.wasRegenerated &&
      this.#config.storeCommit === 'changes';
    if (mergesOntoRow) {
      const current = await this.#orSignOut(session, this.#readRow(source));
      if (current === null) {
        return await this.#refusedWithoutRow(ctx, session, source);
      }
      data = session.applyChangesTo(current);
    }

    // A stored session moves into the cookie, which ends it, only by `clear()` or a new id. One
    // whose last key was deleted keeps an empty row: it may only have used up a one-time value.
    const cookieHeld =
      store !== undefined &&
      isCookieHeld(data) &&
      (source === null || session.wasCleared || session.wasRegenerated);
    if (store !== undefined && !cookieHeld && !session.wasStoreHeld && !session.isNew) {
      // A copied anonymous cookie must not know the promoted row's id. Avoid
      // regenerate(): this id has no row to revoke or regeneration to record.
      session.rotateId(this.#deps.uuid());
    }

    const snapshot = { ...session.snapshot(), data };
    const ttlMs = Math.max(snapshot.exp - now, 0);

    // On the store strategy the payload goes server-side and the cookie carries
    // only the id, which is why the same envelope stays well under any limit —
    // unless the session holds only reserved keys and has no row to keep, in which case the cookie
    // carries them and no row is written (M113e, V9-46), so anonymous traffic
    // rendering forms does not grow the store.
    const payload =
      store === undefined
        ? snapshot
        : cookieHeld
          ? { ...snapshot, held: 'cookie' as const }
          : {
              id: snapshot.id,
              data: {},
              exp: snapshot.exp,
              seen: snapshot.seen,
              ...(snapshot.life === undefined ? {} : { life: snapshot.life }),
            };

    const sealed = await seal(
      this.#deps.subtle,
      this.#ring,
      JSON.stringify(payload),
      this.#deps.randomBytes,
    );
    // A browser-session cookie carries no Max-Age; the server still ends it at `exp`.
    const header = this.#cookie(
      ctx,
      sealed,
      snapshot.life === 'browser' ? undefined : Math.ceil(ttlMs / 1000),
    );

    // Checked BEFORE the store write, so a rejected commit leaves no trace. The
    // reverse order persisted a row for a session whose cookie was never sent,
    // which would then be unreachable but still occupying its TTL.
    if (header.length > this.#config.maxCookieBytes) {
      throw new SessionTooLargeError(header.length, this.#config.maxCookieBytes);
    }

    // The id an earlier regeneration of the same session moved it to. A sign-out there marks only
    // the ids from there on. Read just before this commit's own link replaces that one.
    let renewed: string | undefined;
    let replaced: string | undefined;
    if (session.wasRegenerated && source !== null && !cookieHeld) {
      renewed = await this.#successorOf(source);
      if (await this.#endedSince(renewed)) {
        await this.revokeSuperseded(session);
        return this.#refused(ctx);
      }
      // Before this commit's own link replaces the one naming that session, which would otherwise
      // be out of a sign-out's reach until the fence, or for good when this commit fails.
      if (renewed !== undefined) await this.#link(snapshot.id, renewed);
    }

    if (store !== undefined) {
      if (session.wasRegenerated && source !== null) {
        // The old id is superseded — or, when this commit moves the session into
        // the cookie (a logout by `clear()` and `regenerate()`), revoked, so an
        // in-flight regeneration on the old cookie is refused too.
        if (cookieHeld) {
          await this.#revoke(source, 'revoked');
        } else {
          replaced = await this.#revoke(source, 'superseded', snapshot.id);
        }
      } else if (cookieHeld && source !== null) {
        // Moving a stored session into the cookie (a logout by `clear()`)
        // revokes its row: otherwise a copy of the old id-only cookie would
        // keep restoring the signed-in data until its TTL.
        await this.#revoke(source, 'revoked');
      }

      if (!cookieHeld) {
        await store.write(snapshot.id, snapshot.data, ttlMs);
        if (await this.#fenced(session, source, snapshot.id, [renewed, replaced])) {
          return this.#refused(ctx);
        }
      }
    }

    ctx.response.appendHeader('set-cookie', header);
    return 'written';
  }

  /**
   * Reports store reachability for the health indicator.
   *
   * @returns `true`/`false` from the store's own check, or `undefined` when
   *   there is no store or it exposes no check
   * @since 0.2.0
   */
  async storeHealth(): Promise<boolean | undefined> {
    const check = this.#store?.isHealthy;
    if (check === undefined || this.#store === undefined) {
      return undefined;
    }
    return await check.call(this.#store);
  }

  /** Releases store resources; called from the plugin's `onClose`. */
  async close(): Promise<void> {
    await this.#store?.close?.();
  }

  /**
   * Reads the session cookie value from a `Headers` object.
   *
   * The single cookie read both entry points — {@linkcode SessionService.load}
   * and {@linkcode SessionService.fromHeaders} — delegate through, so the two
   * can never observe a differently-named cookie.
   */
  #readCookieValue(headers: Headers): string | undefined {
    return parseCookie(headers.get('cookie'))[this.#config.cookieName];
  }

  /**
   * Opens a cookie and rebuilds the session, or returns `null` when any step
   * says this request has no usable session. `onGone` receives the id of an authentic cookie,
   * inside its lifetime, whose row is gone or carries a marker.
   */
  async #restore(raw: string, now: number, onGone?: (id: string) => void): Promise<Session | null> {
    const plaintext = await open(this.#deps.subtle, this.#ring, raw);
    if (plaintext === null) {
      return null;
    }

    const snapshot = parseSnapshot(plaintext);
    if (snapshot === null || isMarkerId(snapshot.id)) {
      return null;
    }

    if (this.#store === undefined) {
      return restoreSession(snapshot, now, this.#deps.uuid, this.#config.idleTimeoutMs);
    }

    if (snapshot.held === 'cookie') {
      // A cookie-held session (M113e, V9-46) has no row to read. It must hold
      // reserved keys only — `commit` never seals anything else this way, so
      // anything else is refused rather than trusted.
      if (!isCookieHeld(snapshot.data)) {
        return null;
      }
      return restoreSession(snapshot, now, this.#deps.uuid, this.#config.idleTimeoutMs);
    }

    const [stored, marked] = await Promise.all([
      this.#readRow(snapshot.id),
      this.#config.restoreRevocationCheck
        ? this.#hasMarker(snapshot.id, MARKER_KINDS)
        : Promise.resolve(false),
    ]);
    if (stored === null || marked) {
      // Revoked or expired server-side. The cookie is authentic but the
      // session behind it is gone, so this must not restore.
      if (snapshot.exp > now) onGone?.(snapshot.id);
      return null;
    }
    const restored = restoreSession(
      { ...snapshot, data: stored },
      now,
      this.#deps.uuid,
      this.#config.idleTimeoutMs,
      true,
    );
    if (restored !== null) {
      this.#loadedAt.set(restored, now);
    }
    return restored;
  }

  /** Whether the session was restored from a store row, which is the only kind a marker fences. */
  #hadRow(session: Session): boolean {
    return this.#store !== undefined && session.wasStoreHeld;
  }

  /**
   * Revokes a stored id: writes its marker FIRST, then deletes the row. A
   * marker that is written fences every later commit to the id even when the
   * delete then fails. Every step is attempted even after one failed, and the
   * first fault is then thrown, so a sign-out never reports success with a step
   * missing.
   *
   * A regeneration also writes a successor link, `successor:<old>`, naming
   * its new id, before its fence (a regeneration the fence refuses leaves a
   * link to the id it deleted, which a sign-out revokes harmlessly). A sign-out then reads its id's link and revokes the id
   * it names, and so on along the whole chain: a regeneration writes its link
   * before its fence reads `revoked`, and a sign-out writes `revoked` before
   * reading the link, so on a linearizable store one of them always sees the
   * other — the regeneration refuses, or the sign-out ends the new session. A
   * failed regeneration's cleanup writes only the `superseded` marker, never
   * the link. The link names one successor: when two requests regenerate the
   * same id, the later link overwrites the earlier. The `superseded` marker
   * names the new id too, and is read between the link write and its own: at
   * least one of two regenerations then learns the other's id, from the marker
   * here or from the link at its fence.
   *
   * @returns The id another regeneration of `id` had moved the session to
   */
  async #revoke(
    id: string,
    kind: MarkerKind,
    successor?: string,
    visited: Set<string> = new Set(),
    followChain = true,
  ): Promise<string | undefined> {
    const store = this.#store!;
    const ttlMs = this.#config.longestLifetimeMs + MARKER_TTL_MARGIN_MS;
    const outermost = visited.size === 0;
    visited.add(id);
    let fault: { readonly error: unknown } | undefined;
    let replaced: string | undefined;
    if (successor !== undefined) {
      // Before the marker, so the link exists whenever a sign-out can see the regeneration at all.
      // A failed link write still marks and deletes the old id below: the commit then throws
      // before writing the new row, so no successor exists for a link to name.
      try {
        await this.#link(id, successor);
        replaced = await this.#successorOf(id, 'superseded');
      } catch (error) {
        fault = { error };
      }
    }
    try {
      await store.write(
        `${kind}:${id}`,
        {
          [MARKER_FIELD]: kind,
          ...(successor === undefined ? {} : { [SUCCESSOR_FIELD]: successor }),
        },
        ttlMs,
      );
    } catch (error) {
      fault ??= { error };
    }
    try {
      await this.#removeRow(id, kind);
    } catch (error) {
      fault ??= { error };
    }
    if (kind === 'revoked' && followChain) {
      // The whole chain, also after a fault here: a later id may still be within reach.
      // Overlapping regenerations link to each other in a ring, so the visited set is what ends the
      // walk.
      try {
        const next = await this.#successorOf(id);
        if (next !== undefined && !visited.has(next)) {
          await this.#revoke(next, 'revoked', undefined, visited);
        }
      } catch (error) {
        fault ??= { error };
      }
    }
    if (fault !== undefined) throw fault.error;
    if (outermost && visited.size > MAX_LINK_PATH) {
      // Every id is revoked now: a repeated sign-out needs to reach only the last one. The sign-out
      // is complete, so a fault here does not fail it.
      const last = [...visited].at(-1)!;
      visited.delete(last);
      try {
        for (const ended of visited) await this.#link(ended, last);
      } catch {
        // The links that stay unchanged still name the next id.
      }
    }
    return replaced;
  }

  /**
   * Deletes a session row. When the delete fails, the row is overwritten with a marker, which
   * {@linkcode SessionService.#readRow} reads as no row, and the delete's error is thrown.
   */
  async #removeRow(id: string, kind: MarkerKind): Promise<void> {
    const store = this.#store!;
    try {
      await store.destroy(id);
    } catch (error) {
      // As long as a marker, so no cookie outlives it.
      const ttlMs = this.#config.longestLifetimeMs + MARKER_TTL_MARGIN_MS;
      await store.write(id, { [MARKER_FIELD]: kind }, ttlMs).catch(() => undefined);
      throw error;
    }
  }

  /** Reads a session row; one that a failed delete overwrote with a marker counts as gone. */
  async #readRow(id: string): Promise<SessionData | null> {
    const row = await this.#store!.read(id);
    return isGone(row) ? null : row;
  }

  /**
   * Awaits a store read a commit makes before it revokes anything. When the read fails and the
   * request is a sign-out, the session is still revoked, and the read's error is thrown.
   */
  async #orSignOut<T>(session: Session, read: Promise<T>): Promise<T> {
    try {
      return await read;
    } catch (error) {
      if (signsOut(session)) {
        await this.#revoke(session.loadedId, 'revoked').catch(() => undefined);
      }
      throw error;
    }
  }

  /**
   * Ends the session a sign-out presented under an id that a regeneration had already replaced: the
   * request's cookie was authentic, but its row was gone or marked when it was loaded. Without
   * a link it costs one read and writes nothing.
   */
  async #endRenewed(session: Session): Promise<void> {
    const gone = this.#presentedGone.get(session);
    if (gone !== undefined && (await this.#successorOf(gone)) !== undefined) {
      await this.#revoke(gone, 'revoked');
    }
  }

  /** Writes the link a sign-out of `id` follows to `next`; it lives as long as a marker. */
  #link(id: string, next: string): Promise<void> {
    return this.#store!.write(
      `${SUCCESSOR_PREFIX}:${id}`,
      { [MARKER_FIELD]: SUCCESSOR_PREFIX, [SUCCESSOR_FIELD]: next },
      this.#config.longestLifetimeMs + MARKER_TTL_MARGIN_MS,
    );
  }

  /**
   * Links the regenerations of one id in a ring, so a sign-out of any of them ends all
   * (two that write links at once can still leave one out: the README names the limits). Each
   * sibling's own links stay, as they name the ids that session moved to since; the last id of its
   * chain gets the next link.
   */
  async #linkAll(written: string, siblings: ReadonlySet<string>): Promise<void> {
    const seen = new Set([written]);
    const path: string[] = [];
    let tail = written;
    for (const sibling of siblings) {
      if (seen.has(sibling)) continue;
      await this.#link(tail, sibling);
      let current: string | undefined = sibling;
      while (current !== undefined && !seen.has(current)) {
        seen.add(current);
        path.push(current);
        tail = current;
        current = await this.#successorOf(current);
      }
    }
    if (tail !== written) await this.#link(tail, written);
    if (path.length > MAX_LINK_PATH) {
      // The ring is complete already, so a fault here only leaves it long until the next renewal.
      await this.#shorten(written, path, siblings).catch(() => undefined);
    }
  }

  /**
   * Keeps the ring of linked sessions short: ends live ones over {@linkcode MAX_LINKED_SESSIONS},
   * but never `written` or the session a sibling lives on as, and points the links past ended ids.
   */
  async #shorten(
    written: string,
    path: readonly string[],
    siblings: ReadonlySet<string>,
  ): Promise<void> {
    const rows = await Promise.all(path.map((id) => this.#store!.read(id)));
    const live = new Set(path.filter((_, index) => !isGone(rows[index]!)));
    const kept = new Set(
      [...siblings].map((id) => path.slice(path.indexOf(id)).find((next) => live.has(next))),
    );
    for (const id of [...live].filter((each) => !kept.has(each))) {
      // `written` is live too.
      if (live.size < MAX_LINKED_SESSIONS) break;
      await this.#revoke(id, 'superseded');
      live.delete(id);
    }
    // An id counts as ended once its row is gone, its marker is there and its link still names the id
    // the walk saw, read in that order: a renewal writes its link and marker before it deletes the
    // row, so one that ran since then shows here. Any other id stays in the ring.
    const ended = await Promise.all(
      path.map(
        async (id, index) =>
          !live.has(id) &&
          (await this.#hasMarker(id, MARKER_KINDS)) &&
          (await this.#successorOf(id)) === (path[index + 1] ?? written),
      ),
    );
    // The first of each run of ended ids is what a walk reaches; the others drop out of the ring.
    for (const [index, id] of path.entries()) {
      if (!ended[index] || ended[index - 1]) continue;
      const next = path.find((_, later) => later > index && !ended[later]) ?? written;
      if (next !== path[index + 1]) await this.#link(id, next);
    }
  }

  /** The id a regeneration of `id` moved the session to, from its link or its `superseded` marker. */
  async #successorOf(
    id: string,
    kind: typeof SUCCESSOR_PREFIX | 'superseded' = SUCCESSOR_PREFIX,
  ): Promise<string | undefined> {
    const row = await this.#store!.read(`${kind}:${id}`);
    const next = row?.[SUCCESSOR_FIELD];
    return row?.[MARKER_FIELD] === kind && typeof next === 'string' && !isMarkerId(next)
      ? next
      : undefined;
  }

  /** Whether the session was signed out under `id` or under an id a later regeneration gave it. */
  async #endedSince(id: string | undefined): Promise<boolean> {
    const visited = new Set<string>();
    let current = id;
    while (current !== undefined && !visited.has(current)) {
      visited.add(current);
      const [next, revoked] = await Promise.all([
        this.#successorOf(current),
        this.#signedOut(current),
      ]);
      if (revoked) return true;
      current = next;
    }
    return false;
  }

  /** Whether a sign-out ended `id`: its marker says so, or its row when the delete failed. */
  async #signedOut(id: string): Promise<boolean> {
    const [marked, row] = await Promise.all([
      this.#hasMarker(id, ['revoked']),
      this.#store!.read(id),
    ]);
    return marked || rowMarker(row) === 'revoked';
  }

  /** Whether any of the given markers is present for `id`; a read fault propagates. */
  async #hasMarker(id: string, kinds: readonly MarkerKind[]): Promise<boolean> {
    const store = this.#store!;
    const rows = await Promise.all(kinds.map((kind) => store.read(`${kind}:${id}`)));
    return rows.some((row, index) => row !== null && row[MARKER_FIELD] === kinds[index]);
  }

  /**
   * The write-then-verify fence, run after a commit's row write: a write to
   * the restored id checks both markers of that id, and a regenerating write
   * checks that its source, its own new id and the sessions other
   * regenerations of the source moved to (`others`, and the link read again)
   * were not signed out meanwhile, and that no overlapping one ended its new id over the limit.
   * It links itself with those sessions first.
   * When the check fails, or the check itself throws, the commit deletes its
   * own write.
   */
  async #fenced(
    session: Session,
    source: string | null,
    written: string,
    others: readonly (string | undefined)[],
  ): Promise<boolean> {
    if (source === null) {
      // A fresh id with no stored source: no other request can hold it.
      return false;
    }
    const kinds: readonly MarkerKind[] = session.wasRegenerated ? ['revoked'] : MARKER_KINDS;
    let marked: boolean;
    try {
      if (session.wasRegenerated) {
        const known = [...others, await this.#successorOf(source)];
        const siblings = new Set(
          known.filter((id): id is string => id !== undefined && id !== written),
        );
        // Before the checks, so that a sign-out of either session sees the link or is seen here.
        await this.#linkAll(written, siblings);
        const [signedOut, ...ended] = await Promise.all([
          this.#hasMarker(written, kinds),
          this.#signedOut(source),
          ...[...siblings].map((id) => this.#endedSince(id)),
        ]);
        // A sign-out that reached the new id may have read its link before the siblings were in it.
        if (signedOut) await this.#revoke(written, 'revoked');
        marked = signedOut || ended.includes(true);
        // Last, so that whichever overlapping commit answers last still has its session: one that
        // ended this session over the limit after this read is itself still running.
        if (!marked && (await this.#hasMarker(written, ['superseded']))) {
          await this.#removeRow(written, 'superseded');
          return true;
        }
      } else {
        marked = await this.#hasMarker(source, kinds);
      }
    } catch (error) {
      await this.#removeRow(written, 'superseded').catch(() => undefined);
      throw error;
    }
    // The read above saw every marker still alive when it ran. A marker lives at least the longest
    // session lifetime past the load, so only a fence that finishes within that window has covered
    // the write: a commit that stalled past it (after its first age check) is refused too.
    const now = this.#deps.now();
    const stale = now - (this.#loadedAt.get(session) ?? now) >= this.#config.longestLifetimeMs;
    if (marked || (stale && session.wasRegenerated)) {
      // A commit that only stalled is no sign-out: a sibling that reads the row must not take it so.
      await this.#removeRow(written, marked ? 'revoked' : 'superseded');
    } else if (stale) {
      // The row is this session's own, shared by every request on it, and no marker can now say
      // whether it was signed out: end it under a `revoked` marker, which every commit and
      // regeneration that checks its markers afterwards refuses, so a signed-out row this write put
      // back cannot move to a new id from then on (a regeneration that committed during the stall
      // keeps its id). Its successor chain is not followed: this request signed nobody out.
      await this.#revoke(source, 'revoked', undefined, undefined, false);
    }
    return marked || stale;
  }

  /**
   * Refuses a commit whose row is gone. A request that called `clear()` and left no application key
   * is a sign-out even so, and also ends the session a regeneration moved the row to meanwhile. One
   * that deleted its last key is not: it may only have used up a one-time value.
   */
  async #refusedWithoutRow(
    ctx: IRequestContext,
    session: Session,
    source: string,
  ): Promise<SessionCommitOutcome> {
    if (signsOutByClear(session)) {
      await this.#revoke(source, 'revoked');
    }
    return this.#refused(ctx);
  }

  /** A refused commit: no cookie, one `debug` line carrying no id. */
  #refused(ctx: IRequestContext): SessionCommitOutcome {
    if (ctx.services.has(CAPABILITIES.LOGGER)) {
      ctx.services
        .get<ILogger>(CAPABILITIES.LOGGER)
        .debug('session commit refused: the session was revoked or superseded during this request');
    }
    return 'refused';
  }

  /** Builds the `Set-Cookie` header value for a value and remaining lifetime. */
  #cookie(ctx: IRequestContext, value: string, maxAge: number | undefined): string {
    const c = this.#config;
    return serializeCookie(c.cookieName, value, {
      ...(maxAge === undefined ? {} : { maxAge }),
      path: c.cookiePath,
      sameSite: c.cookieSameSite,
      secure:
        c.cookieSecure === 'auto' ? requestOriginOf(ctx).protocol === 'https' : c.cookieSecure,
      httpOnly: c.cookieHttpOnly,
      ...(c.cookieDomain === undefined ? {} : { domain: c.cookieDomain }),
    });
  }
}
