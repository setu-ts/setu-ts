/**
 * Plugin options and their resolution to a fully-defaulted internal config.
 *
 * Resolution lives here, apart from the plugin factory, so that defaults are
 * unit-testable on their own and so both the plugin and the service read one
 * resolved shape rather than each re-deriving defaults.
 *
 * @module
 */
import { optionChecks, parsePagePath, serializeCookie } from '@setu-ts/common';
import type { ISessionStore } from '@setu-ts/common';

import type { SessionMode } from './codec/crypto.ts';

const checks = optionChecks('session-plugin', { error: (message) => new TypeError(message) });

const csrfExemptBearer = optionChecks('session-plugin', {
  error: () => new TypeError("SessionPlugin option 'csrf.exemptBearer' must be a boolean."),
});
const storeCommitChecks = optionChecks('session-plugin', {
  error: () => new TypeError("SessionPlugin option 'storeCommit' must be 'changes' or 'snapshot'."),
});
const restoreRevocationChecks = optionChecks('session-plugin', {
  error: () => new TypeError("SessionPlugin option 'restoreRevocationCheck' must be a boolean."),
});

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
  /**
   * The sign-in page a browser is sent to, with `303`, when it submits a form
   * after its session ended: a same-origin absolute path such as `'/login'`.
   * Omitted (default), that form is answered `403` like every other refusal.
   *
   * It applies when the request restored no session, the restored session
   * holds no application data (for example only a form token), or
   * authentication ended it in this request, and a browser sent the form: a
   * form body with the `Sec-Fetch-Mode` or `Accept` header of a page load, or a
   * client page-data request. What was typed is lost. A wrong token in a live
   * session, a `fetch` call and an API client's JSON request keep the `403`.
   * The first form sent to the sign-in page's own address without a session,
   * or after authentication ended it in the request, logs one `warn`; a
   * restored anonymous session does not. The redirect shows that the session
   * was missing, which the `403` hides. {@linkcode verifyCsrfToken} ignores
   * this option and throws.
   *
   * @since 0.15.0
   */
  readonly signInPage?: string;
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
   * `CAPABILITIES.CONFIG`, then the environment. The manager must report a missing
   * secret to use a fallback. Each secret must be at least 32 characters.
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
   * tenant is resolved for the request and the session holds application data,
   * the tenant id is sealed into the session on commit, and a later request
   * presenting that session under a different tenant is refused with `403`
   * before the handler runs. An empty session, or one holding only a form
   * token, is not tied to a tenant; a value stored by any plugin (for example
   * a pending sign-in) counts as application data. A bound session is never
   * rebound; a commit that finds the stored session tied to a different tenant
   * meanwhile is refused, unless it signs the session out. When either the
   * session or the request carries no tenant, nothing is compared, so an
   * application without tenancy is inert. `false` restores the previous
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

/** Characters allowed in an HTTP header name (RFC 9110 token). */
const HEADER_NAME_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** Names a cookie field for validation messages. */
interface CookieFieldNames {
  readonly name: string;
  readonly path: string;
  readonly domain: string;
}

/** Cookie values checked before a session can start. */
interface CookieValidation {
  readonly name: string;
  readonly path: string;
  readonly domain: string | undefined;
  readonly secure: boolean | 'auto';
  readonly sameSite: 'strict' | 'lax' | 'none';
  readonly fields: CookieFieldNames;
  readonly lifetimes: readonly (readonly [string, number])[];
}

/** Runs one serializeCookie check and reports its refusal under the plugin's field name. */
function checkSerializedCookie(field: string, rule: string, serialize: () => void): void {
  try {
    serialize();
  } catch {
    throw new TypeError(`session-plugin: '${field}' must be ${rule}.`);
  }
}

/**
 * Checks cookie attributes that serializeCookie refuses, prefix requirements,
 * and lifetime bounds. Shared by option resolution and direct service
 * configuration so both report their own field names.
 */
function checkCookieOptions(config: CookieValidation): void {
  const { name, path, domain, secure, sameSite, fields, lifetimes } = config;
  checkSerializedCookie(
    fields.name,
    'a valid cookie name (a token without whitespace, control characters or delimiters)',
    () => void serializeCookie(name, ''),
  );
  if (domain !== undefined) {
    checkSerializedCookie(
      fields.domain,
      'a valid cookie domain (text without delimiters or control characters)',
      () => void serializeCookie('session', '', { domain }),
    );
  }
  checkSerializedCookie(
    fields.path,
    'a valid cookie path (a path without control characters or semicolons)',
    () => void serializeCookie('session', '', { path }),
  );
  const lowerName = name.toLowerCase();
  const secureCookie = secure !== false || sameSite === 'none';
  if (lowerName.startsWith('__host-') && (path !== '/' || domain !== undefined || !secureCookie)) {
    throw new TypeError(
      `session-plugin: '${fields.name}' with the __Host- prefix requires path '/', no domain, and a secure cookie.`,
    );
  }
  if (lowerName.startsWith('__secure-') && !secureCookie) {
    throw new TypeError(
      `session-plugin: '${fields.name}' with the __Secure- prefix requires a secure cookie.`,
    );
  }
  for (const [field, milliseconds] of lifetimes) {
    if (milliseconds > Number.MAX_SAFE_INTEGER) {
      throw new TypeError(
        `session-plugin: '${field}' must not exceed Number.MAX_SAFE_INTEGER milliseconds.`,
      );
    }
  }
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
 * @throws {TypeError} If a numeric option is not positive or too large, a cookie attribute is
 *   invalid or violates its prefix rule, `cookie.secure` is invalid, `cookie.secure: 'auto'`
 *   conflicts with `cookie.sameSite: 'none'`, or `storeCommit` or `restoreRevocationCheck` is
 *   invalid or set without `store`
 * @since 0.2.0
 */
export function resolveSessionConfig(options: SessionPluginOptions = {}): ResolvedSessionConfig {
  options = checks.required.object('options', options);
  const maxAgeSeconds = options.maxAge;
  if (maxAgeSeconds !== undefined) requirePositive(maxAgeSeconds, 'maxAge');
  const maxAge = maxAgeSeconds ?? DEFAULT_MAX_AGE_SECONDS;
  const maxCookieBytes = checks.number('maxCookieBytes', options.maxCookieBytes, {
    min: 1,
    integer: true,
  });
  const idleTimeoutMs = options.idleTimeoutMs;
  if (idleTimeoutMs !== undefined) requirePositive(idleTimeoutMs, 'idleTimeoutMs');
  const rememberMaxAge = options.rememberMaxAge;
  if (rememberMaxAge !== undefined) {
    requirePositive(rememberMaxAge, 'rememberMaxAge');
    if (rememberMaxAge < maxAge) {
      throw new TypeError("session-plugin: 'rememberMaxAge' must be at least 'maxAge'.");
    }
  }

  const cookie = checks.object('cookie', options.cookie) ?? {};
  const cookieSecure = resolveCookieSecure(cookie.secure);
  const cookieSameSite =
    checks.oneOf('cookie.sameSite', cookie.sameSite, ['strict', 'lax', 'none']) ?? 'lax';
  if (cookieSecure === 'auto' && cookieSameSite === 'none') {
    throw new TypeError(
      "SessionPlugin options 'cookie.secure' and 'cookie.sameSite' conflict: 'auto' cannot use 'none'.",
    );
  }

  const storeCommit = storeCommitChecks.oneOf('storeCommit', options.storeCommit, [
    'changes',
    'snapshot',
  ]);
  const restoreRevocationCheck = restoreRevocationChecks.boolean(
    'restoreRevocationCheck',
    options.restoreRevocationCheck,
  );
  if (storeCommit !== undefined) requireStore(options, 'storeCommit');
  if (restoreRevocationCheck !== undefined) requireStore(options, 'restoreRevocationCheck');
  const cookieDomain = checks.text('cookie.domain', cookie.domain);
  const cookieName = checks.text('cookie.name', cookie.name) ?? DEFAULT_COOKIE_NAME;
  const cookiePath = checks.path('cookie.path', cookie.path) ?? '/';
  const lifetimes: [string, number][] = [['maxAge', maxAge * 1000]];
  if (rememberMaxAge !== undefined) lifetimes.push(['rememberMaxAge', rememberMaxAge * 1000]);
  checkCookieOptions({
    name: cookieName,
    path: cookiePath,
    domain: cookieDomain,
    secure: cookieSecure,
    sameSite: cookieSameSite,
    fields: { name: 'cookie.name', path: 'cookie.path', domain: 'cookie.domain' },
    lifetimes,
  });

  return {
    mode: checks.oneOf('mode', options.mode, ['encrypt', 'sign']) ?? 'encrypt',
    cookieName,
    cookiePath,
    cookieSameSite,
    cookieSecure,
    cookieHttpOnly: checks.boolean('cookie.httpOnly', cookie.httpOnly) ?? true,
    maxAgeSeconds: maxAge,
    maxAgeMs: maxAge * 1000,
    longestLifetimeMs: (rememberMaxAge ?? maxAge) * 1000,
    rolling: checks.boolean('rolling', options.rolling) ?? false,
    maxCookieBytes: maxCookieBytes ?? DEFAULT_MAX_COOKIE_BYTES,
    tenantBinding: checks.boolean('tenantBinding', options.tenantBinding) ?? true,
    storeCommit: storeCommit ?? 'changes',
    restoreRevocationCheck: restoreRevocationCheck ?? false,
    ...(cookieDomain === undefined ? {} : { cookieDomain }),
    ...(idleTimeoutMs === undefined ? {} : { idleTimeoutMs }),
    ...(rememberMaxAge === undefined ? {} : { rememberMaxAgeMs: rememberMaxAge * 1000 }),
  };
}

/** Reads configuration supplied directly to SessionService. @since 0.15.0 */
export function checkResolvedSessionConfig(config: ResolvedSessionConfig): ResolvedSessionConfig {
  const read = checks.required;
  const checked = read.object('config', config);
  const cookieSecure = resolveCookieSecure(checked.cookieSecure, 'cookieSecure');
  const cookieSameSite = read.oneOf('cookieSameSite', checked.cookieSameSite, [
    'strict',
    'lax',
    'none',
  ]);
  if (cookieSecure === 'auto' && cookieSameSite === 'none') {
    throw new TypeError(
      "session-plugin: 'cookieSecure' can be 'auto' with 'cookieSameSite' set to 'strict' or 'lax'.",
    );
  }
  const cookieDomain = checks.text('cookieDomain', checked.cookieDomain);
  const idleTimeoutMs = checks.number('idleTimeoutMs', checked.idleTimeoutMs, {
    min: Number.MIN_VALUE,
  });
  const rememberMaxAgeMs = checks.number('rememberMaxAgeMs', checked.rememberMaxAgeMs, {
    min: Number.MIN_VALUE,
  });
  const positive = { min: Number.MIN_VALUE };
  const cookieName = read.text('cookieName', checked.cookieName);
  const cookiePath = read.path('cookiePath', checked.cookiePath);
  const maxAgeSeconds = read.number('maxAgeSeconds', checked.maxAgeSeconds, positive);
  const maxAgeMs = read.number('maxAgeMs', checked.maxAgeMs, positive);
  const longestLifetimeMs = read.number('longestLifetimeMs', checked.longestLifetimeMs, positive);
  const lifetimes: [string, number][] = [
    ['maxAgeSeconds', maxAgeSeconds * 1000],
    ['maxAgeMs', maxAgeMs],
    ['longestLifetimeMs', longestLifetimeMs],
  ];
  if (rememberMaxAgeMs !== undefined) lifetimes.push(['rememberMaxAgeMs', rememberMaxAgeMs]);
  checkCookieOptions({
    name: cookieName,
    path: cookiePath,
    domain: cookieDomain,
    secure: cookieSecure,
    sameSite: cookieSameSite,
    fields: { name: 'cookieName', path: 'cookiePath', domain: 'cookieDomain' },
    lifetimes,
  });
  return {
    mode: read.oneOf('mode', checked.mode, ['encrypt', 'sign']),
    cookieName,
    cookiePath,
    cookieSameSite,
    cookieSecure,
    cookieHttpOnly: read.boolean('cookieHttpOnly', checked.cookieHttpOnly),
    maxAgeSeconds,
    maxAgeMs,
    longestLifetimeMs,
    rolling: read.boolean('rolling', checked.rolling),
    maxCookieBytes: read.number('maxCookieBytes', checked.maxCookieBytes, {
      min: 1,
      integer: true,
    }),
    tenantBinding: read.boolean('tenantBinding', checked.tenantBinding),
    storeCommit: read.oneOf('storeCommit', checked.storeCommit, ['changes', 'snapshot']),
    restoreRevocationCheck: read.boolean('restoreRevocationCheck', checked.restoreRevocationCheck),
    ...(cookieDomain === undefined ? {} : { cookieDomain }),
    ...(idleTimeoutMs === undefined ? {} : { idleTimeoutMs }),
    ...(rememberMaxAgeMs === undefined ? {} : { rememberMaxAgeMs }),
  };
}

function resolveCookieSecure(value: unknown, name = 'cookie.secure'): boolean | 'auto' {
  if (value === 'auto') return value;
  if (value === undefined || typeof value === 'boolean') return value ?? true;
  throw new TypeError(`SessionPlugin option '${name}' must be a boolean or 'auto'.`);
}

/** Fully-defaulted form-CSRF configuration. */
export interface ResolvedCsrfConfig {
  readonly fieldName: string;
  readonly headerName: string;
  readonly ignoreMethods: ReadonlySet<string>;
  readonly exemptBearer: boolean;
  /** Paths exempt from verification. @since 0.15.0 */
  readonly exclude?: CsrfFormOptions['exclude'];
  /** The checked sign-in page. @since 0.15.0 */
  readonly signInPage?: string;
}

/**
 * Resolves form-CSRF options into a fully-defaulted config.
 *
 * @param options - The caller's CSRF options
 * @returns The resolved configuration, with methods upper-cased for comparison
 * @throws {TypeError} If an option has the wrong shape, `signInPage` is not a
 *   same-origin absolute path, or `headerName` is not a usable HTTP header name
 * @since 0.2.0
 */
export function resolveCsrfConfig(options: CsrfFormOptions = {}): ResolvedCsrfConfig {
  const checked = checks.required.object('csrf', options);
  const methods =
    checks.textList('csrf.ignoreMethods', checked.ignoreMethods) ?? DEFAULT_IGNORE_METHODS;
  // Copies: the check resets `lastIndex`, and the application's own expression
  // may be frozen or in use elsewhere.
  const exclude = checks
    .pathPatterns('csrf.exclude', checked.exclude)
    ?.map((entry) => (typeof entry === 'string' ? entry : new RegExp(entry)));
  const signInPage = checked.signInPage;
  if (signInPage !== undefined && parsePagePath(signInPage) === undefined) {
    throw new TypeError("session-plugin: 'csrf.signInPage' must be a same-origin absolute path.");
  }
  const headerName = checks.text('csrf.headerName', checked.headerName) ?? DEFAULT_CSRF_HEADER;
  if (!HEADER_NAME_TOKEN.test(headerName)) {
    throw new TypeError(
      "session-plugin: 'csrf.headerName' must be an HTTP header name (token characters only).",
    );
  }
  return {
    fieldName: checks.text('csrf.fieldName', checked.fieldName) ?? DEFAULT_CSRF_FIELD,
    headerName,
    ignoreMethods: new Set(methods.map((m) => m.toUpperCase())),
    exemptBearer: csrfExemptBearer.boolean('csrf.exemptBearer', checked.exemptBearer) ?? true,
    ...(exclude === undefined ? {} : { exclude }),
    ...(signInPage === undefined ? {} : { signInPage }),
  };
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
    throw new TypeError(`SessionPlugin option '${name}' must be a positive finite number.`);
  }
}
