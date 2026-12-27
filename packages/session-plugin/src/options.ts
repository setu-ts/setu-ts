/**
 * Plugin options and their resolution to a fully-defaulted internal config.
 *
 * Resolution lives here, apart from the plugin factory, so that defaults are
 * unit-testable on their own and so both the plugin and the service read one
 * resolved shape rather than each re-deriving defaults.
 *
 * @module
 */
import type { ISessionStore } from '@setu-ts/common';

import type { SessionMode } from './codec/crypto.ts';

/** Default session cookie name. */
const DEFAULT_COOKIE_NAME = 'setu_session';
/** Default absolute session lifetime, matching the 2 hours of the reference implementation. */
const DEFAULT_MAX_AGE_SECONDS = 7200;
/**
 * Default cookie byte budget. Browsers drop cookies above roughly 4096 bytes,
 * so this is the point past which a session would silently fail to persist.
 */
const DEFAULT_MAX_COOKIE_BYTES = 4096;
/** Default form field carrying the CSRF token. */
const DEFAULT_CSRF_FIELD = '_csrf';
/** Default header that may carry the CSRF token instead of the form field. */
const DEFAULT_CSRF_HEADER = 'x-csrf-token';
/** Methods that never require a CSRF token. */
const DEFAULT_IGNORE_METHODS: readonly string[] = ['GET', 'HEAD', 'OPTIONS'];

/**
 * Cookie attributes for the session cookie.
 *
 * Defaults are the secure ones (AI_GUIDELINES §13.4): `HttpOnly`, `Secure`, and
 * `SameSite=Lax`. `secure: false` is the documented escape hatch for
 * plain-HTTP local development.
 *
 * @since 0.2.0
 */
export interface SessionCookieOptions {
  /** Cookie name. Default `'setu_session'`. */
  readonly name?: string;
  /** `Path` scope. Default `'/'`. */
  readonly path?: string;
  /** `Domain` scope. Omitted by default, producing a host-only cookie. */
  readonly domain?: string;
  /** `SameSite` policy. Default `'lax'`. */
  readonly sameSite?: 'strict' | 'lax' | 'none';
  /** `Secure` attribute. Default `true`; `'auto'` follows the trusted request protocol. */
  readonly secure?: boolean | 'auto';
  /** `HttpOnly` attribute. Default `true`. */
  readonly httpOnly?: boolean;
}

/**
 * Form-CSRF options.
 *
 * @since 0.2.0
 */
export interface CsrfFormOptions {
  /** Form field carrying the token. Default `'_csrf'`. */
  readonly fieldName?: string;
  /**
   * Header that may carry the token instead of a form field, for `fetch`-based
   * posts and for bodies that are not a form. It is read before the body: a
   * non-empty header is the token checked, and the body is then not read. URL-encoded and
   * `multipart/form-data` bodies (with a `boundary`) are also parsed for a
   * string field named `fieldName`. Default `'x-csrf-token'`; header reading
   * cannot be disabled — a synchroniser token that cannot be presented is not a
   * security control.
   */
  readonly headerName?: string;
  /** Methods that skip verification. Default `['GET', 'HEAD', 'OPTIONS']`. */
  readonly ignoreMethods?: readonly string[];
  /**
   * Request paths exempt from form-CSRF verification, matched by exact string
   * equality or `RegExp.test`. Omitted means no path is exempt.
   *
   * Use this only for a protocol endpoint that cannot carry a browser session
   * token (for example, a separately-mounted Connect/gRPC surface). Do not use
   * it to bypass CSRF for application form routes.
   */
  readonly exclude?: readonly (string | RegExp)[];
  /**
   * Skip verification for header credentials (including X-API-Key) ONLY when a
   * header-credential strategy authenticated it AND the request restored no session — the session
   * `session-plugin` parked for the request is new (M113e, V9-27, L3). Default
   * `true`. A request the bearer rule exempts also gets no browser session: whatever
   * its handler writes to the session is not committed and no `Set-Cookie` is
   * sent (L4), so it cannot plant a session in a browser whose cookie no longer
   * restores.
   *
   * Form CSRF defends credentials the BROWSER attaches by itself — the session
   * cookie. Header API keys and bearer tokens are never attached by the browser, and a
   * page on another origin cannot add an `Authorization` or `X-API-Key` header without a CORS
   * preflight the server approves, so a cross-site form cannot forge a
   * bearer-authenticated API call. The exemption is decided by the credential
   * that actually authenticated the request AND the session it restored, not by
   * the header's presence: a request carrying a valid session cookie must
   * present a CSRF token even with a valid bearer token, because the handler
   * would otherwise act on that browser's session — an origin CORS lets send
   * credentials can send its own valid bearer token beside the victim's cookie,
   * authenticating as the attacker while the session middleware restored the
   * victim's session (M113e, L3). A non-browser API client sends no session
   * cookie, so its new session keeps the exemption. It fails closed when the
   * session or the credential source is missing. `Basic` credentials are NOT
   * exempt: any present non-Bearer Authorization header prevents exemption, even beside
   * X-API-Key. Browsers re-send cached Basic credentials automatically. `false`
   * verifies every unsafe request, the behaviour before 0.10.0.
   *
   * Requires authentication to run before form CSRF, which the default
   * priorities guarantee (300 then 325).
   */
  readonly exemptBearer?: boolean;
}

/**
 * Options for {@linkcode SessionPlugin}.
 *
 * @since 0.2.0
 */
export interface SessionPluginOptions {
  /**
   * The session secret, or an ordered list of secrets for rotation: index 0
   * signs/encrypts new cookies while every entry can still open existing ones,
   * so rotating a secret does not log everybody out.
   *
   * When omitted, the secret is resolved from `CAPABILITIES.SECRETS`, then
   * `CAPABILITIES.CONFIG`, then the environment. Each secret must be at least 32 characters.
   */
  readonly secret?: string | readonly string[];
  /**
   * Name looked up in the secret manager, configuration and the environment.
   * Default `'SESSION_SECRET'`.
   */
  readonly secretName?: string;
  /**
   * How the cookie is protected. `'encrypt'` (default) hides the payload with
   * AES-256-GCM; `'sign'` leaves it readable base64url JSON under an
   * HMAC-SHA256 signature, which suits the store strategy where the cookie
   * holds only an opaque id.
   */
  readonly mode?: SessionMode;
  /**
   * Where the payload lives. Omitted (default) keeps it in the cookie itself,
   * which needs no infrastructure. Set to `'memory'`, `'cache'`, or a custom
   * {@linkcode ISessionStore} to keep only an opaque id in the cookie and the
   * payload server-side, which makes immediate revocation possible.
   */
  readonly store?: 'memory' | 'cache' | ISessionStore;
  /** Absolute session lifetime in seconds. Default `7200` (2 hours). */
  readonly maxAge?: number;
  /**
   * The lifetime, in seconds, of a session that chose remember-me
   * (`ISession.setPersistence('remember')`, or `signIn({ remember: true })`):
   * its cookie's `Max-Age` and its server-side expiry. At least `maxAge`. No
   * default: without it `'remember'` throws, and every lifetime, sign-out
   * marker and stale-commit window stays exactly as `maxAge` sets it.
   * `'browser'` (a cookie without `Max-Age`) needs no option.
   *
   * @since 0.14.0
   */
  readonly rememberMaxAge?: number;
  /**
   * Re-issue the cookie on every response, extending the expiry so an active
   * user is not logged out mid-session. Default `false`, which commits only
   * when the session actually changed.
   */
  readonly rolling?: boolean;
  /**
   * Expire a session that has received no requests for this long, independently
   * of `maxAge`. Omitted by default (no idle check).
   *
   * Idleness is refreshed by any request, including a read-only one, which means
   * a configured idle timeout re-issues the cookie on every response (and, on the
   * store strategy, rewrites the stored entry) so the activity stamp can advance.
   * That is the cost of tracking activity; it does not extend absolute expiry,
   * which stays governed by `maxAge` unless `rolling` is also set.
   */
  readonly idleTimeoutMs?: number;
  /**
   * Byte budget for the serialized cookie. Default `4096`. Exceeding it throws
   * rather than emitting a cookie the browser would silently drop.
   */
  readonly maxCookieBytes?: number;
  /** Cookie attributes. */
  readonly cookie?: SessionCookieOptions;
  /**
   * Enable session-backed form CSRF. Omitted means no CSRF middleware is
   * registered; an empty object enables it with defaults.
   */
  readonly csrf?: CsrfFormOptions;
  /**
   * Bind a session to the tenant it was minted under. Default `true`: when a
   * tenant is resolved for the request, the tenant id is sealed into the
   * session on commit, and a later request presenting that session under a
   * different tenant is refused with `403` before the handler runs. When
   * either the session or the request carries no tenant, nothing is compared,
   * so an application without tenancy is inert. `false` restores the previous
   * behaviour (no seal, no compare).
   */
  readonly tenantBinding?: boolean;
  /**
   * How a store commit writes a session restored from the store. `'changes'` (default) reads the
   * current row and writes it with this request's changes applied, so a concurrent request's keys
   * survive and a key it deleted stays deleted; a missing row refuses the commit. `'snapshot'`
   * writes this request's whole payload, for an application whose keys must change together; since
   * 0.15.0 a missing row refuses that commit too.
   *
   * Neither mode is a transaction: concurrent changes to ONE key keep the last writer's, and two
   * commits that interleave between one's read and its write can still lose a key.
   * Applies only to the store strategy: set without `store`, it throws a `TypeError`.
   * @since 0.14.0
   */
  readonly storeCommit?: 'changes' | 'snapshot';
  /**
   * Check the revocation markers on every store-held restore. Default `false`.
   *
   * A sign-out or regeneration writes a marker that every commit checks, so a request already in
   * flight cannot undo it. A request that STARTS during a racing commit can still restore the row
   * for one store round trip, between that commit's write and its check. `true` closes that window
   * by reading both markers beside the row on every store-held restore (two extra keys per restore).
   * Applies only to the store strategy: set without `store`, it throws a `TypeError`.
   * @since 0.14.0
   */
  readonly restoreRevocationCheck?: boolean;
}

/** Fully-defaulted configuration the service and middleware read. */
export interface ResolvedSessionConfig {
  readonly mode: SessionMode;
  readonly cookieName: string;
  readonly cookiePath: string;
  readonly cookieDomain?: string;
  readonly cookieSameSite: 'strict' | 'lax' | 'none';
  readonly cookieSecure: boolean | 'auto';
  readonly cookieHttpOnly: boolean;
  readonly maxAgeSeconds: number;
  readonly maxAgeMs: number;
  /** The remember-me lifetime in milliseconds, when `rememberMaxAge` is set. */
  readonly rememberMaxAgeMs?: number;
  /** The longest lifetime any session can have: sign-out markers live this long. */
  readonly longestLifetimeMs: number;
  readonly rolling: boolean;
  readonly idleTimeoutMs?: number;
  readonly maxCookieBytes: number;
  readonly tenantBinding: boolean;
  readonly storeCommit: 'changes' | 'snapshot';
  readonly restoreRevocationCheck: boolean;
}

/**
 * Resolves plugin options into a fully-defaulted config.
 *
 * @param options - The caller's options
 * @returns The resolved configuration
 * @throws {TypeError} If a numeric option is not positive, `cookie.secure` is invalid,
 *   `cookie.secure: 'auto'` conflicts with `cookie.sameSite: 'none'`, or `storeCommit` or
 *   `restoreRevocationCheck` is invalid or set without `store`
 * @since 0.2.0
 */
export function resolveSessionConfig(options: SessionPluginOptions = {}): ResolvedSessionConfig {
  const maxAgeSeconds = options.maxAge ?? DEFAULT_MAX_AGE_SECONDS;
  requirePositive(maxAgeSeconds, 'maxAge');

  const maxCookieBytes = options.maxCookieBytes ?? DEFAULT_MAX_COOKIE_BYTES;
  requirePositive(maxCookieBytes, 'maxCookieBytes');

  if (options.idleTimeoutMs !== undefined) {
    requirePositive(options.idleTimeoutMs, 'idleTimeoutMs');
  }
  if (options.rememberMaxAge !== undefined) {
    requirePositive(options.rememberMaxAge, 'rememberMaxAge');
    if (options.rememberMaxAge < maxAgeSeconds) {
      throw new TypeError(
        "SessionPlugin option 'rememberMaxAge' must be at least 'maxAge' (both in seconds).",
      );
    }
  }

  const cookie = options.cookie ?? {};
  if (
    cookie.secure !== undefined &&
    typeof cookie.secure !== 'boolean' &&
    cookie.secure !== 'auto'
  ) {
    throw new TypeError("SessionPlugin option 'cookie.secure' must be a boolean or 'auto'.");
  }
  if (cookie.secure === 'auto' && cookie.sameSite === 'none') {
    throw new TypeError(
      "SessionPlugin options 'cookie.secure' and 'cookie.sameSite' conflict: 'auto' cannot use 'none'.",
    );
  }

  if (options.storeCommit !== undefined) {
    requireStore(options, 'storeCommit');
    if (options.storeCommit !== 'changes' && options.storeCommit !== 'snapshot') {
      throw new TypeError("SessionPlugin option 'storeCommit' must be 'changes' or 'snapshot'.");
    }
  }
  if (options.restoreRevocationCheck !== undefined) {
    requireStore(options, 'restoreRevocationCheck');
    if (typeof options.restoreRevocationCheck !== 'boolean') {
      throw new TypeError("SessionPlugin option 'restoreRevocationCheck' must be a boolean.");
    }
  }

  // Built in two steps because exactOptionalPropertyTypes forbids assigning
  // `undefined` to an optional property — the optional keys are spread in only
  // when they have a value.
  const base = {
    mode: options.mode ?? 'encrypt',
    cookieName: cookie.name ?? DEFAULT_COOKIE_NAME,
    cookiePath: cookie.path ?? '/',
    cookieSameSite: cookie.sameSite ?? 'lax',
    cookieSecure: cookie.secure ?? true,
    cookieHttpOnly: cookie.httpOnly ?? true,
    maxAgeSeconds,
    maxAgeMs: maxAgeSeconds * 1000,
    longestLifetimeMs: (options.rememberMaxAge ?? maxAgeSeconds) * 1000,
    rolling: options.rolling ?? false,
    maxCookieBytes,
    tenantBinding: options.tenantBinding ?? true,
    storeCommit: options.storeCommit ?? 'changes',
    restoreRevocationCheck: options.restoreRevocationCheck ?? false,
  } as const;

  return {
    ...base,
    ...(cookie.domain === undefined ? {} : { cookieDomain: cookie.domain }),
    ...(options.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: options.idleTimeoutMs }),
    ...(options.rememberMaxAge === undefined
      ? {}
      : { rememberMaxAgeMs: options.rememberMaxAge * 1000 }),
  };
}

/** Fully-defaulted form-CSRF configuration. */
export interface ResolvedCsrfConfig {
  readonly fieldName: string;
  readonly headerName: string;
  readonly ignoreMethods: ReadonlySet<string>;
  readonly exemptBearer: boolean;
}

/**
 * Resolves form-CSRF options into a fully-defaulted config.
 *
 * @param options - The caller's CSRF options
 * @returns The resolved configuration, with methods upper-cased for comparison
 * @since 0.2.0
 */
export function resolveCsrfConfig(options: CsrfFormOptions = {}): ResolvedCsrfConfig {
  const methods = options.ignoreMethods ?? DEFAULT_IGNORE_METHODS;
  return {
    fieldName: options.fieldName ?? DEFAULT_CSRF_FIELD,
    headerName: options.headerName ?? DEFAULT_CSRF_HEADER,
    ignoreMethods: new Set(methods.map((m) => m.toUpperCase())),
    exemptBearer: resolveExemptBearer(options.exemptBearer),
  };
}

/**
 * Resolves `csrf.exemptBearer`, refusing a non-boolean so a value such as
 * `'false'` from an untyped config cannot silently leave the exemption on.
 */
function resolveExemptBearer(value: unknown): boolean {
  if (value === undefined) return true;
  if (typeof value !== 'boolean') {
    throw new TypeError("SessionPlugin option 'csrf.exemptBearer' must be a boolean.");
  }
  return value;
}

/** Rejects a store-strategy option set without a store. */
function requireStore(options: SessionPluginOptions, name: string): void {
  if (options.store === undefined) {
    throw new TypeError(
      `SessionPlugin option '${name}' applies only to the store strategy; set 'store' as well.`,
    );
  }
}

/** Rejects a non-positive or non-finite numeric option at configuration time. */
function requirePositive(value: number, name: string): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new TypeError(`SessionPlugin option '${name}' must be a positive number, got ${value}.`);
  }
}
