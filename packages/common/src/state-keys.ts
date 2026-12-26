/**
 * Cross-package `ctx.state` keys, and the convention every key in the
 * framework follows.
 *
 * **The convention:** `<owner-package>:<kebab-key>` — the name of the package
 * that WRITES the key (without the `@setu-ts/` scope), a single colon, and a
 * kebab-case key. Exactly one colon; both halves lowercase. It is
 * self-attributing (a reader of an unfamiliar key can find the package that
 * put it there) and mechanically checkable, which is what lets
 * `test/state-key-convention.test.ts` refuse a new key that does not follow
 * it.
 *
 * **Every key goes through a constant, never a string literal** — the same
 * rule as capability tokens (AI_GUIDELINES §11.2). A key shared by two
 * packages lives HERE, because no plugin may import another (§2.2) and
 * `common` is the only module both sides can read; a key one package both
 * writes and reads stays in that package.
 *
 * | Key                       | Owner                  | Value                                      |
 * | ------------------------- | ---------------------- | ------------------------------------------ |
 * | client IP                 | `http-security-plugin` | `http-security-plugin:client-ip`           |
 * | error responder           | `exceptions`           | `exceptions:error-responder`               |
 * | validated value           | `validation-plugin`    | `validation-plugin:validated-<target>`     |
 * | telemetry span            | `telemetry-plugin`     | `telemetry-plugin:span`                    |
 * | session                   | `session-plugin`       | `session-plugin:session`                   |
 * | tenant binding on         | `session-plugin`       | `session-plugin:tenant-binding`            |
 * | uploads                   | `storage-plugin`       | `storage-plugin:uploads`                   |
 * | tenant cache prefix       | `multi-tenancy-plugin` | `multi-tenancy-plugin:cache-prefix`        |
 * | credential source         | `auth-plugin`          | `auth-plugin:credential-source`            |
 * | authentication failure    | `auth-plugin`          | `auth-plugin:authentication-failure`       |
 * | CSRF token access         | `session-plugin`       | `session-plugin:csrf-token-access`         |
 * | per-visitor response      | `session-plugin`       | `session-plugin:per-visitor-response`      |
 * | cookie-dependent response | `session-plugin`       | `session-plugin:cookie-dependent-response` |
 * | access decided            | `auth-plugin`          | `auth-plugin:access-decided`               |
 * | CSP nonce                 | `http-security-plugin` | `http-security-plugin:csp-nonce`           |
 * | page data request         | `react-router-plugin`  | `react-router-plugin:page-data-request`    |
 *
 * @module
 */
import type { IRequestContext } from './http.ts';

/**
 * The `ctx.state` key under which `http-security-plugin`'s
 * `ipSecurityMiddleware` publishes the resolved client IP, and from which
 * `auth-plugin`'s `rateLimitMiddleware` reads it back.
 *
 * Exported from `common` so the two packages agree on the value byte-for-byte
 * instead of each hardcoding the literal — the `validatedStateKey` precedent.
 * Before this constant existed both sides spelled `'clientIp'` inline, where a
 * typo on one side is a silent miss rather than a compile error.
 *
 * @example
 * ```typescript
 * const ip = ctx.state.get(CLIENT_IP_STATE_KEY) as string | undefined;
 * ```
 * @since 0.1.0
 */
export const CLIENT_IP_STATE_KEY = 'http-security-plugin:client-ip';

/**
 * The trusted public `{ protocol, host }` published by IP security and read by
 * `requestOriginOf`, session cookies, CSRF and the React Router bridge.
 * @since 0.10.0
 */
export const REQUEST_ORIGIN_STATE_KEY = 'http-security-plugin:request-origin';

/**
 * The `ctx.state` key under which `session-plugin`'s middleware parks the
 * live {@linkcode ISession} for the request, and from which
 * `multi-tenancy-plugin`'s tenant middleware reads it back for the
 * tenant-binding compare that runs on whichever side sees the tenant second
 * (M101c, V8-7).
 *
 * Exported from `common` so the two packages agree on the value byte-for-byte
 * instead of each hardcoding the literal — the `validatedStateKey` precedent.
 *
 * @example
 * ```typescript
 * const session = ctx.state.get(SESSION_STATE_KEY) as ISession | undefined;
 * ```
 * @since 0.9.0
 */
export const SESSION_STATE_KEY = 'session-plugin:session';

/**
 * The `ctx.state` key under which `session-plugin`'s middleware publishes
 * whether tenant binding is ON for this request (`true`) — set beside
 * {@linkcode SESSION_STATE_KEY} only when `SessionPlugin({ tenantBinding })`
 * is enabled, which is the default.
 *
 * `multi-tenancy-plugin`'s tenant-side compare reads it and compares only when
 * it is `true`, so `tenantBinding: false` means "no compare" on BOTH compare
 * sites and in every middleware order (M101c, V8-7). Without it the tenant side
 * could not see the session plugin's option, and a session sealed before the
 * option was turned off would still be refused when the tenant is resolved
 * after the session loads — while the same request passed at the default
 * resolver priority.
 *
 * @example
 * ```typescript
 * const bindingOn = ctx.state.get(SESSION_TENANT_BINDING_STATE_KEY) === true;
 * ```
 * @since 0.9.0
 */
export const SESSION_TENANT_BINDING_STATE_KEY = 'session-plugin:tenant-binding';

/**
 * The `ctx.state` key under which `auth-plugin`'s authentication middleware records the
 * `credential` of the strategy that authenticated the request (`'header'` | `'cookie'`); unset when
 * nothing authenticated it. `session-plugin`'s form CSRF reads it: only a request authenticated by a
 * `'header'` strategy is exempt, so a junk bearer header beside a session cookie stays verified.
 *
 * Exported from `common` so the two packages agree on the value byte-for-byte instead of each
 * hardcoding the literal — the `validatedStateKey` precedent.
 *
 * @example
 * ```typescript
 * const source = ctx.state.get(CREDENTIAL_SOURCE_STATE_KEY) as 'header' | 'cookie' | undefined;
 * ```
 * @since 0.10.0
 */
export const CREDENTIAL_SOURCE_STATE_KEY = 'auth-plugin:credential-source';

/**
 * The `ctx.state` key under which `auth-plugin` records that a request has no user because the
 * check itself failed, as an {@linkcode AuthenticationFailure}. Unset when the check gave an answer.
 *
 * `respondWithAuthorizationFailure` reads it: a route that needs a user then answers `503` or `500`
 * instead of `401`, so a client keeps a credential nobody could check. Public routes ignore it.
 * Middleware that writes its own `401` reads it too.
 *
 * @since 0.15.0
 */
export const AUTHENTICATION_FAILURE_STATE_KEY = 'auth-plugin:authentication-failure';

/**
 * Why a request could not be authenticated, stored under
 * {@linkcode AUTHENTICATION_FAILURE_STATE_KEY}.
 *
 * - `'unavailable'`: a store or provider the check needs did not answer.
 * - `'misconfigured'`: an application callback answered with a user that cannot be used.
 *
 * @since 0.15.0
 */
export type AuthenticationFailure = 'unavailable' | 'misconfigured';

/**
 * Required OAuth scopes recorded by auth-plugin's requireScopes and mcp-plugin's
 * pre-SDK access gate after a refusal. Auth-plugin's bearer-challenge is the
 * reader; it validates tokens again before writing WWW-Authenticate.
 * @since 0.12.0
 */
export const REQUIRED_SCOPES_STATE_KEY = 'auth-plugin:required-scopes';

/**
 * In-process form-CSRF exemption. Only boolean true exempts verification and
 * suppresses session commit. Set only for endpoints with their own protection.
 * @since 0.13.0
 */
export const CSRF_EXEMPT_STATE_KEY = 'session-plugin:csrf-exempt';

/**
 * The per-request Content-Security-Policy nonce, published by
 * `http-security-plugin`'s security-headers middleware as a `CspNonceSlot`
 * and read through `cspNonceOf(ctx)` by React Router, Swagger UI, GraphiQL and
 * server-rendered views. Absent when no nonce is configured.
 * @since 0.14.0
 */
export const CSP_NONCE_STATE_KEY = 'http-security-plugin:csp-nonce';

/**
 * The request header the tenant was read from, as a `readonly string[]` with its name in lower
 * case. `multi-tenancy-plugin`'s tenant middleware publishes it when the whole value of the header
 * was the tenant id. A response cache that holds the tenant in its key may then store a response
 * whose `Vary` names it. Nothing is published for a header that merely contains the tenant, such as
 * a token, or for a resolver that declares several headers.
 * @since 0.15.0
 */
export const TENANT_HEADERS_STATE_KEY = 'multi-tenancy-plugin:tenant-headers';

/**
 * The page a React Router data request is for, published by
 * `react-router-plugin` and read through {@linkcode pageDataRequestOf}.
 *
 * React Router's client loads the data of `/reports` from `/reports.data`.
 *
 * @since 0.15.0
 */
export interface PageDataRequest {
  /** The path and query of the page, without `.data` and React Router's `_routes`. */
  readonly path: string;
  /** The pattern of the route that serves the application's pages. */
  readonly route: string;
}

/**
 * The `ctx.state` key of a {@linkcode PageDataRequest}. Read it through
 * {@linkcode pageDataRequestOf}, which also checks the matched route.
 *
 * @since 0.15.0
 */
export const PAGE_DATA_REQUEST_STATE_KEY = 'react-router-plugin:page-data-request';

/**
 * The page this request loads data for, or `undefined` when it is no page-data
 * request. A request for an application route that itself ends in `.data` is none.
 *
 * @param ctx - The request context, after routing
 * @returns The page's path and the route that serves pages
 * @example
 * ```typescript
 * const page = pageDataRequestOf(ctx)?.path ?? new URL(ctx.request.url).pathname;
 * ```
 * @since 0.15.0
 */
export function pageDataRequestOf(ctx: IRequestContext): PageDataRequest | undefined {
  const request = ctx.state.get(PAGE_DATA_REQUEST_STATE_KEY) as PageDataRequest | undefined;
  return request !== undefined && request.route === ctx.route ? request : undefined;
}
