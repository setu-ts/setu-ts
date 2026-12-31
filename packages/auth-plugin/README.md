# Auth Plugin

Authentication and authorization plugin for Setu-TS: JWT and API-key authentication, local
credential verification, RBAC authorization with role hierarchy, and short-circuiting route guards.

JWT signing and verification (HS256/RS256) run through Web Crypto via `IRuntimeServices`, and
password hashing uses the runtime's own scrypt (`node:crypto`) or PBKDF2 (Web Crypto). **No npm
package is involved in issuing or verifying a token, or in hashing a password**, and every one of
those paths is cross-runtime (Deno / Node 20+ / Bun).

The package declares two optional drivers, which npm therefore installs alongside it:
`RedisRateLimitStore` lazy-loads `ioredis`, and a `saml` sign-in provider lazy-loads
`@node-saml/node-saml` (which needs the `nodejs_compat` flag on Cloudflare Workers). Nothing imports
either unless you construct that store or configure that provider — the defaults need no driver. See
[Optional npm drivers](https://setu-ts.dev/docs/plugins/#optional-npm-drivers) for what that means
on npm versus Deno.

Authentication, authorization diagnostics and authorization policies register on every boot. JWT
registers only when the `jwt` option is set, RBAC authorization only when the optional `rbac`
configuration is supplied, the auth-session service only when `signIn` is set, and signed values and
account flows only when `signedValues` and `accounts` are set:

| Service                   | Token                                    | Interface                         | Registered                 |
| ------------------------- | ---------------------------------------- | --------------------------------- | -------------------------- |
| JWT sign/verify/decode    | `CAPABILITIES.JWT`                       | `IJwtService`                     | When `jwt` is set          |
| Authentication            | `CAPABILITIES.AUTH`                      | `IAuthService`                    | Always                     |
| Authorization diagnostics | `CAPABILITIES.AUTHORIZATION_DIAGNOSTICS` | `IAuthorizationDiagnosticsSource` | Always                     |
| Authorization (RBAC)      | `CAPABILITIES.AUTHORIZATION`             | `IAuthorizationService`           | When `rbac` is set         |
| Authorization policies    | `CAPABILITIES.AUTHORIZATION_POLICIES`    | `IAuthorizationPolicyService`     | Always                     |
| Auth session              | `CAPABILITIES.AUTH_SESSION`              | `IAuthSessionService`             | When `signIn` is set       |
| Signed values             | `CAPABILITIES.SIGNED_VALUES`             | `ISignedValues`                   | When `signedValues` is set |
| Account flows             | `CAPABILITIES.ACCOUNT_FLOWS`             | `IAccountFlows`                   | When `accounts` is set     |

The authentication capability is named `CAPABILITIES.AUTH` (value `'authentication'`) — there is no
`CAPABILITIES.AUTHENTICATION` member.

Without `rbac`, the four authorization guards answer **`501 Not Implemented`** rather than throwing
— see [Guards](#guards). A configured policy that the caller fails answers
`403 Insufficient privileges`; it never names the required role or permission.

> **Refresh tokens and rate limiting ship in this package.** `IJwtService` itself exposes only
> `sign` / `verify` / `decode`, but do not hand-roll a refresh token as `sign({ expiresIn: '7d' })`
> — that has no rotation and no replay rejection. Use `RefreshTokenService` and
> `rateLimitMiddleware`, covered in
> [Refresh Tokens](https://setu-ts.dev/docs/auth-tokens/#refresh-tokens) and
> [Rate Limiting](https://setu-ts.dev/docs/auth-limits-events/#rate-limiting).

With `jwt: {}`, registration resolves the key named `jwt.secretName` (`JWT_SECRET` by default) from
the explicit `jwt.secret` option, then the secrets manager, then configuration, then the runtime
environment. `jwt.secret` takes one HS256 key or a rotation list: the first key signs and every key
verifies. A key is at least 32 UTF-8 bytes for a string or 32 raw bytes for a byte array (RFC 7518
§3.2). A value found under the name is split on commas into a rotation list, with spaces around a
part ignored; a key passed in code is never split. Missing, short or wrongly typed keys throw
`AuthPluginConfigurationError` during registration. To rotate, add the new key second on every
instance, then move it first, wait out the longest token lifetime, and remove the old key. RS256
keys skip secret lookup. Configure `jwt` explicitly to enable self-issued tokens; RBAC alone
supplies no passive authentication strategy.

RS256 keys are read, compared and tried while the application starts. A key that cannot be read, one
under 2048 bits, or a public key that does not belong to the private one stops the start with
`AuthPluginConfigurationError`, naming the option.

Sign-in and MFA promotion regenerate the session and clear its form-CSRF token. Fetch a fresh token
after either transition before posting another form.

## Installation

```bash
deno add npm:@setu-ts/auth-plugin
```

## Usage

```typescript
import { AuthPlugin } from '@setu-ts/auth-plugin';

app.register(
  AuthPlugin({
    jwt: {
      // No `secret`: the HS256 key is looked up under `secretName`, by default JWT_SECRET.
      audience: 'my-app-users', // written as `aud`, and enforced on verify
      issuer: 'my-app', // written as `iss`, and enforced on verify
    },
    apiKey: {
      header: 'X-API-Key',
      validate: (key) => apiKeyService.validate(key), // (key) => Promise<IPrincipal | null>
    },
    local: {
      // (identifier, secret) => Promise<IPrincipal | null>
      verify: (identifier, secret) => userService.checkPassword(identifier, secret),
    },
    rbac: {
      roles: {
        admin: { permissions: ['*'], inherits: ['manager'] },
        manager: { permissions: ['users:read', 'users:write'], inherits: ['user'] },
        user: { permissions: ['profile:read', 'profile:write'] },
      },
    },
  }),
);

// AuthPlugin registers passive authentication globally at priority 300.
```

## Login (Issue Token)

`IAuthService.verifyCredentials({ identifier, secret })` resolves to an `IPrincipal | null`; mint a
JWT with the separate `IJwtService` resolved from `'jwt'`.

```typescript
import { CAPABILITIES } from '@setu-ts/common';
import type { IAuthService, IJwtService } from '@setu-ts/common';

app.router.post('/auth/login', async (ctx) => {
  const auth = ctx.services.get<IAuthService>(CAPABILITIES.AUTH);
  const jwt = ctx.services.get<IJwtService>('jwt');
  const { username, password } = await ctx.request.json<{ username: string; password: string }>();

  // Pass the request: under multi-tenancy, local.verify scopes the lookup by request.tenant.
  const principal = await auth.verifyCredentials(
    { identifier: username, secret: password },
    ctx.request,
  );
  if (!principal) {
    return ctx.response.status(401).json({ error: 'Invalid credentials' });
  }

  const accessToken = await jwt.sign(
    { sub: principal.id, roles: principal.roles },
    { expiresIn: '1h' }, // `jwt.audience` and `jwt.issuer` are written too
  );
  return ctx.response.json({ accessToken });
});
```

- **Lifetime.** Without `expiresIn`, and without an `exp` in the payload, a token ends after 15
  minutes. `expiresIn` is a duration of at least one second, such as `'15m'` or `'7d'`, or `'never'`
  (since 0.15.0) for a token that does not end; then only a new key ends it. Anything else throws
  `TypeError`, and so does `expiresIn` beside an `exp` in the payload.
- **Claims.** `sign` throws `TypeError` when `sub`, `iss`, `jti` or `aud` is present but is not
  non-empty text (`aud` may also be a list of it), or when `exp`, `nbf` or `iat` is not a finite
  number. `iat` is always the time of signing.
- **Audience and issuer.** `audience` and `issuer` in the options replace the plugin's own for one
  token. `verify` checks the plugin's own.
- **Verifying.** `verify` refuses a token with a `crit` header, a payload that is not an object, or
  a time claim that is not a number. It accepts a token without `exp`.

## JWT time boundaries

The first-party `JwtService.verify` (the `IJwtService` registered under `'jwt'`) reads time as
fractional seconds, `runtime.now() / 1000`, with no clock tolerance. It rejects with `Token expired`
once `now >= exp`, and with `Token not yet valid` while `now < nbf`. At `nbf` the token passes the
not-before check; at `exp` it fails the expiry check. Previously, a token could be accepted for up
to one second after `exp`; clients must refresh before `exp`.

The outside-issuer verifier configured through `issuers` also uses fractional seconds, but applies
`clockToleranceSec`: it rejects as expired once `now >= exp + clockToleranceSec` (previously `>`),
and as not yet valid while `now + clockToleranceSec < nbf` (unchanged). The tolerance defaults to 30
seconds and is at most 300 seconds.

## Canonical base64url

Every token this plugin reads decodes its base64url segments canonically: a signed value (the `sv1.`
tokens behind signed URLs, password reset and email verification links), every JWT segment
verification reads — header, payload and signature, the first-party `JwtService` and the
outside-issuer verifier alike — a refresh token's payload, and the base64url fields of a passkey
ceremony (`clientDataJSON`, `attestationObject`, `authenticatorData` and `signature`). Canonical
means exactly the text the encoder writes: the alphabet `A-Z a-z 0-9 - _`, no `+`, `/` or `=`
padding, and the spare bits of the last character zero. `atob` ignores spare bits, so one RSA
signature — a 256-byte value, sixteen base64url spellings — can have fifteen spellings that decode
to the same bytes; under the canonical rule a token verifies under exactly one spelling, and any
other spelling of the same bytes gets the same answer as a tampered token — `signed.verify` reports
`malformed`, a reset link answers `invalid`, JWT verification rejects. `JwtService.decode()`
(`IJwtService.decode`) reads only the payload segment and answers `null` for a non-canonical
payload, even though it verifies nothing; a non-canonical header or signature does not change its
answer. So the multi-tenancy `JwtResolver`, which reads the tenant from the payload it decodes,
resolves NO tenant for a token whose payload segment carries padding. Verification reads every JWT
segment canonically. The decoder is internal, not an export: the rule is a behaviour. Tokens this
plugin minted are canonical and keep verifying; an outside issuer that pads its signatures must
stop.

## Strategies

<!-- version:history -->

- **JwtStrategy** — passive bearer-token authentication. `jwt.header: 'cookie'` (any case) is
  refused with `AuthPluginConfigurationError`, for both JWT and issuer strategies. Extracts
  `Authorization: Bearer <token>`, calls `IJwtService.verify`, and maps the claims to an
  `IPrincipal`. A token whose `sub` is missing, not a string or empty is refused (RFC 9068 §2.2
  requires it), so no two callers can share a principal id. With `jwt.tenantClaim`, the token is
  also bound to the request's tenant (see
  [Binding tokens to the tenant](https://setu-ts.dev/docs/auth-tokens/#binding-tokens-to-the-tenant)).
- **IssuerStrategy** — passive bearer-token authentication for tokens an **outside identity
  provider** issued (Auth0, Entra ID, Google, Keycloak, Cognito). Configured by the `issuers`
  option, runs immediately after the JWT strategy, reads the same header and scheme, and verifies
  against the provider's published key set. See
  [Accepting tokens from an identity provider](https://setu-ts.dev/docs/auth-tokens/#accepting-tokens-from-an-identity-provider).
- **ApiKeyStrategy** — passive API-key authentication. Reads the key from a configurable header
  (default `X-API-Key`) and calls the app-supplied `apiKey.validate(key, request)` callback.
  `cookie` in any case is refused with `AuthPluginConfigurationError` at registration: cookies are
  ambient credentials. Since 0.13.0, a thrown validator failure, and since 0.15.0 no answer within
  five seconds, becomes `AuthenticationUnavailableError`, retaining the cause with the fixed detail
  `Authentication is temporarily unavailable.` Register `errorHandler()` to answer 503; its log
  names only the validator failure's class, and the original cause stays on `error.cause`. The
  response contains only the fixed detail. This applies to public routes too, only when the API-key
  header is present. Return `null` for an invalid key; a request without the header never calls the
  validator. A validator that throws for a malformed or unknown key now yields 503 instead of 401.
  Check key format and return `null` before querying. The logged error names only the validator
  failure's class, never its text, so a driver error that echoes the key does not write it to the
  log; log the fault inside `validate` if you need its text. An authenticated X-API-Key request with
  a new session commits no session and sends no `Set-Cookie`, even on a `csrf.exclude`d path. An
  API-key-to-cookie exchange route needs `csrf.exemptBearer: false`, as a bearer exchange route
  already does.
- **SessionStrategy** — passive cookie-session authentication. Reads the session cookie through
  `ISessionService.fromHeaders` and maps the opened `SessionView` to an `IPrincipal` through the
  required `session.toPrincipal` callback; it returns `null` when no session opened or the session
  carries no identity, so the chain continues. A `toPrincipal` that throws has decided nothing (see
  [When a check cannot answer](#when-a-check-cannot-answer)). Configured by the `session` option and
  never barrel-exported, like the other two; it requires `SessionPlugin` to be registered, or
  `register()` throws naming both plugins. `toPrincipal` is synchronous and reads only the session,
  so this strategy cannot re-check the account on each request; for a deactivation or a "sign out
  everywhere" to take effect before the session ends, use `signIn: { providers: [] }` with
  `refreshPrincipal` and `sessionStamp` instead (see
  [Ending every session of a user](https://setu-ts.dev/docs/auth-sign-in/#ending-every-session-of-a-user)).
- **LocalStrategy** — explicit credentials verification. Not passive; reached only via
  `IAuthService.verifyCredentials` from a login handler.

Passive strategies run in a fixed order during `IAuthService.authenticate` — **jwt → issuers →
api-key → session → caller-supplied, in declaration order** — and the first non-null principal wins,
with `null` returned when none match. A request carrying both a bearer header and a session cookie
is therefore authenticated by the JWT, because the explicit credential runs first. Caller-supplied
strategies come from the `strategies` option and run last; a `name` colliding with any other
strategy in the assembled chain makes `register()` throw, because a strategy's `name` is its only
identity.

Every strategy resolves to an `IPrincipal`:

| Field         | Type                                | Meaning                                               |
| ------------- | ----------------------------------- | ----------------------------------------------------- |
| `id`          | `string`                            | Stable subject identifier (required); non-empty text. |
| `roles`       | `readonly string[]`                 | Role names held by the principal.                     |
| `permissions` | `readonly string[]`                 | Permission names held by the principal.               |
| `claims`      | `Readonly<Record<string, unknown>>` | Additional claims from the credential.                |

A callback that answers with anything else throws the exported `InvalidPrincipalError`: an `id` that
is missing, empty or not text, or `roles`, `permissions` or `scopes` that are not lists of text.
Turn a numeric key into text with `String(user.id)`, and answer `null` for "no user". While a
request is authenticated the error is logged with the callback and the field, never the value, the
request has no user, and a route that needs one answers `500`. `signIn()`, `verifyCredentials()` and
`RefreshTokenService` throw it to the caller.

### When a check cannot answer

<!-- version:history -->

A check that fails says nothing about the caller. Since 0.15.0 such a request has no user, and:

- a public route answers as usual;
- a route that needs a user answers `503` with the detail
  `Authentication is temporarily unavailable.`, never `401` and never a redirect to the sign-in
  page, so a client keeps its credential;
- the session keeps its record, and another valid credential on the same request still counts;
- the log gets one `warn` a minute for each source, with the class of the error only. An issuer's
  keys are logged once for each change of reason, with a reason code.

This covers the access-token revocation store, an issuer's keys and `toPrincipal`,
`session.toPrincipal`, `signIn.refreshPrincipal`, the session stamp and the session store. Each
callback and store read has five seconds; keys have their own `keySet.fetchTimeoutMs`. So let a
database error leave these callbacks, and answer `null` only for "no user". An API-key validator
that throws or takes longer than five seconds answers `503` on public routes too, as described
above.

`SessionPlugin` reads the session store before authentication runs. While that store is down, a
request with a stored session therefore fails on every route, public ones included: with
`errorHandler`, `503` or `504` for a recognised connection failure, otherwise the store's own error.

A strategy of your own that throws ends the chain, is logged, and leaves a guarded route at `401`.
To report an outage it throws `AuthenticationUnavailableError`, which answers `503` on public routes
too, like a failed API-key validator. WebSocket guards and GraphQL resolvers see a request without a
user and refuse it in their own way.

`RefreshTokenService`, the account flows, `local.verify`, passkey `userName`, the rate limiter's
`keyGenerator`, quota `limit`, and the passkey, TOTP, quota and rate-limit stores call your code
outside these checks. When it cannot be reached, the call answers `503` or `504` with
`errorHandler`; see [Refresh Tokens](https://setu-ts.dev/docs/auth-tokens/#refresh-tokens) for which
(`requestPasswordReset` has already answered and only logs it). The five seconds do not cover these
calls or a strategy of your own. Give a slow lookup there its own limit.

Middleware that writes its own `401` asks `authenticationFailureInit` first:

```typescript
import { authenticationFailureInit, respondWithError, usablePrincipal } from '@setu-ts/common';
import type { MiddlewareFunction } from '@setu-ts/common';

export const membersOnly: MiddlewareFunction = async (ctx, next) => {
  if (usablePrincipal(ctx.request.user) === undefined) {
    // 503 or 500 when nobody could tell who the caller is.
    const failure = authenticationFailureInit(ctx);
    respondWithError(ctx, failure ?? { status: 401, title: 'Unauthorized' });
    return;
  }
  await next();
};
```

## RBAC

`IAuthorizationService` (the `'authorization'` service) resolves a transitive role hierarchy before
checking. A principal with `admin` satisfies `requireRole('user')` when `admin` inherits `user`
(directly or transitively). Hierarchy resolution is cycle-safe (a self/cyclic `inherits` is
ignored). A role that inherits one that is not configured stops the start with
`AuthPluginConfigurationError`, naming both. The wildcard permission `'*'` — held directly by the
principal or granted by any of its (direct or inherited) roles — satisfies every
`hasPermission`/`hasAllPermissions` check.

```typescript
import type { IAuthorizationService } from '@setu-ts/common';

const authz = ctx.services.get<IAuthorizationService>('authorization');
authz.hasRole(principal, 'user'); // true when principal is admin and admin inherits user
authz.hasPermission(principal, 'users:write');
authz.hasAnyRole(principal, ['admin', 'manager']);
authz.hasAllPermissions(principal, ['users:read', 'users:write']);
```

### Scoped tokens are confined

A principal whose `scopes` is an array — a bearer token carrying a `scope` or `scp` claim, such as
an agent token minted with `scope: 'envelopes:read'` — fails every role and permission check, and
every scoped-RBAC check (`requireScopedRole`, `requireScopedPermission`), whatever roles or grants
its subject holds. Decorated `@Roles`/`@Permissions` routes and direct `hasRole` calls give the same
answer, because the cap lives in the authorization services. Such a token reaches only routes
guarded by `requireScopes`, so issuing a narrow token cannot widen it to its subject's whole role. A
session principal and a token with no scope claim are unaffected. Authorization diagnostics record
the refusal as `token-confined`. A `scope` or `scp` claim that is present but malformed (a
JSON-array `scope`, a number, an `scp` array with a non-string entry) counts as an empty scope list:
the token is confined and satisfies no `requireScopes`, rather than passing as an unscoped token.

<!-- version:history -->

This is the default from 0.13.0 (`confineScopedTokens: true`). An application whose identity
provider stamps every access token with scopes such as `openid profile`, and that authorizes those
tokens by role, either moves the routes to `requireScopes`, signs browsers in with a session, or
sets `confineScopedTokens: false` to restore the 0.12 behaviour. `requirePolicy` is not capped: a
policy receives the principal and can read `principal.scopes` itself.

## Authorization Policies

Roles answer "does this principal hold this role, anywhere". A **policy** answers "may this
principal do this, to this target" — asynchronously, with the target as an argument. Attribute rules
("the author of this post", "an approver of this amount") are written as policies; there is no
attribute engine. AuthPlugin always registers an `IAuthorizationPolicyService` under
`CAPABILITIES.AUTHORIZATION_POLICIES`, independent of `rbac`.

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { AuthPlugin, definePolicy, requirePolicy } from '@setu-ts/auth-plugin';

interface Post {
  readonly authorId: string;
}

const posts = new Map<string, Post>();

const postPolicy = definePolicy({
  name: 'post',
  abilities: {
    update: (principal, post: Post | undefined) => post?.authorId === principal.id,
    read: { anonymous: true, check: () => true },
  },
  before: (principal) => (principal.roles?.includes('admin') === true ? true : undefined),
});

const app = createApplication({
  plugins: [
    RuntimePlugin(),
    AuthPlugin({ jwt: {}, policies: [postPolicy] }), // JWT_SECRET from secrets, config or env
  ],
});

app.router.patch('/posts/:id', {
  middleware: [requirePolicy(postPolicy, 'update', (ctx) => posts.get(ctx.params.id ?? ''))],
  handler: (ctx) => ctx.response.json({ ok: true }),
});
```

The rules are fixed: only a literal `true` allows; a throwing or rejecting check denies and is
logged once (never the target); an anonymous request is refused `401` before a check runs unless the
ability is declared `{ anonymous: true, check }`; for a signed-in principal `before` runs first —
`true` allows, `undefined` falls through, anything else denies; a denied signed-in principal gets
`403` with the same body `requireRole` writes; with no policy service the guard answers `501`. A
guard naming a policy or ability that is not registered makes `app.start()` fail, naming the route —
except on a route added after `start()` or a guard added as global middleware, where it fails closed
per request.

Inside a handler, `can(principal, policy, ability, target)` resolves a boolean and `authorize(...)`
rejects a denial with `AuthorizationDeniedError`, which `errorHandler` answers with the guard's own
`401`/`403` body, or with `503` when nobody could tell who the caller is and the target carries the
request as `context`. An unknown policy or ability rejects both with `UnknownPolicyError`.
Class-form policies and the `@RequirePolicy` decorator live in `@setu-ts/decorator-plugin`. The full
guide is [Authorization](https://github.com/setu-ts/setu-ts/blob/main/docs/authorization.md).

## Scoped Roles

A role held **in a scope** — one tenant, organisation, team or region — rather than everywhere.
`scopedRbac` (requires `rbac`) defines one built-in policy, `scoped-rbac`, on the policy evaluator:
every catalogue permission and role is checkable, and the target is the scope.

```typescript
import { scopeFromParam } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { AuthPlugin, requireScopedPermission, requireScopedRole } from '@setu-ts/auth-plugin';

const app = createApplication({
  plugins: [
    RuntimePlugin(),
    AuthPlugin({
      jwt: {}, // JWT_SECRET from secrets, config or env
      rbac: {
        roles: {
          approver: { permissions: ['invoices:approve'] },
          'org-admin': { permissions: [] },
        },
      },
      scopedRbac: {
        sources: [
          {
            kind: 'static',
            grants: [{ subject: 'ann', role: 'approver', scope: { type: 'tenant', id: 'acme' } }],
          },
        ],
        // A child tenant inherits its parent's grants.
        inheritsFrom: (scope) => (scope.id === 'acme-eu' ? [{ type: 'tenant', id: 'acme' }] : []),
      },
    }),
  ],
});

// Default scope: the resolved request tenant (`MultiTenancyPlugin`).
app.router.post('/invoices/:id/approve', {
  middleware: [requireScopedPermission('invoices:approve')],
  handler: (ctx) => ctx.response.json({ ok: true }),
});

app.router.get('/orgs/:orgId', {
  middleware: [requireScopedRole('org-admin', { scope: scopeFromParam('orgId', 'organisation') })],
  handler: (ctx) => ctx.response.json({ ok: true }),
});
```

<!-- version:history -->

Several roles are any-of, several permissions all-of. A guard naming a permission or role outside
the catalogue fails `app.start()`. Grant sources (`static`, `claims`, `custom` — including
`createDatabaseGrantSource` from `@setu-ts/database-plugin`) are unioned, and **one failing source
denies the whole check**. A route scope naming another tenant than the resolved request tenant
denies. `grantableIn` limits where a role may be granted; `customRoles` lets a tenant define roles
that bundle catalogue permissions; `timing` is `'request'` (default — a revocation applies on the
next request), `{ kind: 'cache', ttlMs, maxEntries }` (within `ttlMs`) or `'sign-in'` (stored in the
auth session — until sign-out); a `custom` source sees only the principal's id and `iss`, so its
answer is safe to share, while a `claims` source is mapped from the credential on every check and
never cached, since two tokens for one principal can carry different claims. **Only grants decide a
scoped check:** the `roles` and `permissions` a principal carries itself (a JWT `roles` claim, a
`'*'` permission) count in no scope unless `principalAuthorityIsGlobal: true`, which makes each one
global — the behaviour before 0.10.0. The unscoped `requireRole`/`requirePermission` guards read the
principal either way. A direct `policies.can(...)` call made while serving a request passes the
request as the target's `context`, or the tenant comparison is skipped. Every bound
(`sourceTimeoutMs`, `maxGrantsPerPrincipal`, `maxScopeDepth`, `maxScopeNodes`, `maxCustomRoles`,
`maxPermissionsPerRole`) refuses an out-of-range value at construction, and exceeding one denies.
Define static grant roles in `rbac` or through `customRoles` for a specific scope. At startup, the
application logger warns about static grants that refer to a role outside the catalogue and cannot
use a custom role.

The decorator form is `@ScopedRoles`/`@ScopedPermissions` in `@setu-ts/decorator-plugin`. Full
guide:
[Scoped Roles](https://github.com/setu-ts/setu-ts/blob/main/docs/authorization.md#scoped-roles).

<!-- version:history -->

**A grant source that cannot answer is an outage, not a refusal (0.14.0).** When a scoped grant
source times out, fails, or exceeds its grant limit, the scoped guards (`requireScopedRole`,
`requireScopedPermission`) answer `503` `Service Unavailable`
(`Authorization grants could not be resolved.`) instead of `403`: a client sees `503` where it saw
`403` during a grant-store outage. Access is never granted on any of them, and the reason is still
reported at `error`. Application-code failures (`resolver-*`, `custom-roles-*`, `evaluation-failed`)
keep answering `403` — they are application code, not a backend. An application's own `can()` call
still returns `false` (its documented boolean); a caller that needs the distinction reads the
decision explanation. The way out for an app that wants `403` on a source outage is to catch in its
grant source and return `[]`.

## Guards

Guards are free `MiddlewareFunction` factories (imported from the plugin, not methods on
`IAuthService`). The authorization guards resolve `IAuthorizationService` from `'authorization'`,
return **401** when no principal is attached and **403** when the check fails, and short-circuit
(they do **not** call `next()`). `authMiddleware` calls `next()` unless a strategy throws
`AuthenticationUnavailableError`, as the API-key strategy does when its validator fails, so an
unauthenticated request still reaches the guard. When the request has no user because a check
failed, the guard answers `503` or `500` instead of `401` (see
[When a check cannot answer](#when-a-check-cannot-answer)).

```typescript
import {
  publicRoute,
  requireAllPermissions,
  requireAnyRole,
  requireAuth,
  requirePermission,
  requireRole,
  requireScopes,
} from '@setu-ts/auth-plugin';

app.router.get('/profile', { middleware: [requireAuth()], handler });
app.router.delete('/users/:id', { middleware: [requireAuth(), requireRole('admin')], handler });
app.router.post('/users', {
  middleware: [requireAuth(), requirePermission('users:write')],
  handler,
});
app.router.get('/reports', {
  middleware: [requireAuth(), requireAnyRole(['admin', 'manager'])],
  handler,
});
app.router.post('/bulk', {
  middleware: [requireAuth(), requireAllPermissions(['users:read', 'users:write'])],
  handler,
});
app.router.get('/tools', { middleware: [requireScopes('tools:read', 'tools:list')], handler });
app.router.get('/health', { middleware: [publicRoute()], handler });
```

> `publicRoute` is used instead of `public` because `public` is a reserved word.

**Names are checked early.** Building a guard throws `AuthPluginConfigurationError` for a blank
name, an empty list, a text where a list is expected (`requireAnyRole('admin')`) and an option
`requireAuth` does not have. While the application starts, a name in `requireAuth({ strategies })`
that no strategy has stops the start, and one `warn` lists the role and permission names that guards
check but `rbac` does not define. Role and permission names are only warned about, because a token
or a session may carry names that `rbac` does not list. Both checks at the start read the routes'
own middleware, not a guard added with `app.middleware.add`.

### Sending a browser to the sign-in page

`requireAuth({ signInPage })` answers an unauthenticated **page navigation** with a `302` to the
sign-in page, carrying the requested path and query as `returnTo`. Every other unauthenticated
request — `fetch()`, an API client, a form `POST` — keeps the `401`.

```typescript
import { requireAuth } from '@setu-ts/auth-plugin';

const signedIn = requireAuth({ signInPage: '/login' });
app.router.get('/account', { middleware: [signedIn], handler });
// GET /account from a browser tab → 302 Location: /login?returnTo=%2Faccount
// GET /account from fetch() or curl → 401
```

A request is a navigation when it is a `GET` or `HEAD`, is not `X-Requested-With: XMLHttpRequest`,
and carries `Sec-Fetch-Mode: navigate` — or, from a client that sends no `Sec-Fetch-Mode`, an
`Accept` naming `text/html` or `application/xhtml+xml` with positive quality. A bare `*/*` is not
enough: `curl` and most HTTP clients send it. A `GET` for the data of a React Router page counts too
(0.15.0): a click on a link to `/reports` leads to the sign-in page, with `/reports` as `returnTo`.
A `POST` is never redirected, because the redirect would turn it into a `GET` and drop its body.

- **`signInPage`** must be a same-origin absolute path (`safeReturnTo` keeps it unchanged); anything
  else throws `AuthPluginConfigurationError` when the guard is built. Its own query and fragment are
  kept, and `returnTo` is added beside them.
- **`returnTo`** is the requested path and query passed through `safeReturnTo`, so a path longer
  than 256 bytes becomes `/`. Your login handler should apply `safeReturnTo` again before it
  redirects back: the query string is the client's to change.
- **Caching.** Both unauthenticated answers append `Accept`, `Sec-Fetch-Mode` and `X-Requested-With`
  to `Vary`, keeping any `Vary` already set (CORS appends `Origin`), so a shared cache cannot serve
  a browser's redirect to an API client.
- **No loop.** A request for the sign-in page's own path answers `401`, so a sign-in page placed
  behind the guard by mistake cannot redirect to itself.
- **Role and permission guards stay `401`.** List `requireAuth({ signInPage })` first:
  `[requireAuth({ signInPage: '/login' }), requireRole('admin')]`. A decorated controller takes the
  guard through `@UseGuards(requireAuth({ signInPage: '/login' }))`; `@RequirePolicy` answers its
  own `401`.

### Guards without `rbac`

`rbac` is optional, and a JWT-only registration provides no authorization service. In that
composition the four authorization guards — `requireRole`, `requirePermission`, `requireAnyRole`,
`requireAllPermissions` — answer **`501`** with the detail `Authorization is not configured`,
short-circuiting before the handler. `requireAuth()` and `publicRoute()` resolve nothing and are
unaffected.

The guards answer through the error-responder seam, so the **status and the detail text are the
invariant** while the body's shape is whatever the application configured. With no `errorHandler`
registered you get the framework-default fallback; with one, its format:

```jsonc
// no errorHandler
{ "error": "Not Implemented", "detail": "Authorization is not configured" }
// errorHandler()
{ "statusCode": 501, "message": "Not Implemented", "details": { "detail": "Authorization is not configured" } }
// errorHandler({ format: 'rfc9457' })
{ "type": "about:blank", "title": "Not Implemented", "status": 501, "detail": "Authorization is not configured", "instance": "/reports" }
```

`501` rather than `403` because nothing is wrong with the caller: the deployment cannot evaluate the
policy at all, and the condition is permanent for that deployment. A principal that genuinely fails
a policy check still gets `403`. The guards fail **closed** either way — supply `rbac` to make them
evaluate.

### Using an API key in Swagger UI

Name the key's header in a security scheme, and
[`@setu-ts/openapi-plugin`](https://github.com/setu-ts/setu-ts/tree/main/packages/openapi-plugin)
marks every route behind a guard that requires authentication with it:

```typescript
import { OpenApiPlugin } from '@setu-ts/openapi-plugin';

OpenApiPlugin({
  title: 'Orders',
  version: '1.0.0',
  securitySchemes: { apiKey: { type: 'apiKey', in: 'header', name: 'X-API-Key' } },
  deriveSecurity: { scheme: 'apiKey' },
});
```

The Swagger UI page then has an **Authorize** button that takes the key once for all of them. If you
set `apiKey.header`, use that name. Add `headerParameter: true` to `deriveSecurity` for an editable
field on each operation as well.
[Guards and OpenAPI](https://setu-ts.dev/docs/auth-limits-events/#guards-and-openapi) says what each
guard documents.

## Password Hashing

`PasswordHasher` is an exported utility for provisioning passwords and verifying them inside a
`local.verify` callback. It draws a random 16-byte salt, derives a 32-byte key and compares with a
fixed-time check.

- **New hashes use scrypt** with `N` 16,384, `r` 8 and `p` 5, one of the settings OWASP recommends.
  It needs `node:crypto`, which a Cloudflare Worker has with the `nodejs_compat` flag.
- **`algorithm: 'pbkdf2'`** writes PBKDF2-SHA256 hashes instead, at `iterations` (100,000 to
  10,000,000, default 600,000). `iterations` is refused without it. A deployed Worker is reported to
  refuse counts above 100,000: pass `iterations: 100_000` there.
- **`verify` reads the algorithm and its numbers from each stored hash**, so older hashes keep
  working. `needsRehash(stored)` reports a hash of the other algorithm or of a lower cost, so it can
  be replaced the next time its password is known.

Allow 100 characters for a stored hash: a scrypt hash takes 83, and a PBKDF2 hash 80 to 82.

Passwords are normalized to Unicode NFC, so the same password typed on two devices matches. `hash`
throws `TypeError` for an empty password, and `verify` answers `false` for one.
`verify(null, password)` does the full work and answers `false`, so pass `user?.passwordHash`
without checking for the user first: a login for an unknown user then takes as long as one with a
wrong password. That needs every stored hash to be of the configured algorithm and cost, so replace
older ones on login. A stored value that is not a whole hash, one cut short by a narrow column
included, throws `MalformedPasswordHashError`.

```typescript
import { PasswordHasher } from '@setu-ts/auth-plugin';

const hasher = new PasswordHasher(runtime); // IRuntimeServices resolved from the 'runtime' token
const stored = await hasher.hash('correct horse battery staple');
const ok = await hasher.verify(stored, 'correct horse battery staple'); // true

// On a successful sign-in, replace a hash of another algorithm or a lower cost:
if (ok && hasher.needsRehash(stored)) {
  const upgraded = await hasher.hash('correct horse battery staple');
  // …persist `upgraded` in place of `stored`
}
```

A hash costs about 100 ms and 16 MB of memory on Node, so keep a sign-in route behind
`rateLimitMiddleware`. On Workers that is CPU time, above the 10 ms of the free plan. scrypt runs in
local workerd; it is not verified against a deployed Worker.

## Options

<!-- version:history -->

| Option                           | Type                                                            | Default             | Description                                                                                                                                                                                                                                                                  |
| -------------------------------- | --------------------------------------------------------------- | ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `jwt`                            | `JwtOptions`                                                    | -                   | Optional JWT service and passive bearer strategy.                                                                                                                                                                                                                            |
| `jwt.secret`                     | `string \| Uint8Array \| readonly (string \| Uint8Array)[]`     | -                   | One HS256 key or a rotation list: the first entry signs, every entry verifies; each at least 32 UTF-8 or raw bytes. A key passed here is never split on commas. Omitted resolves `jwt.secretName` from secrets, config, then environment, splitting a found value on commas. |
| `jwt.secretName`                 | `string`                                                        | `'JWT_SECRET'`      | Name looked up in secrets, then config, then the environment when `jwt.secret` is omitted. Since 0.15.0.                                                                                                                                                                     |
| `jwt.privateKey`                 | `string` (PEM)                                                  | -                   | RS256 private key, at least 2048 bits; line breaks may be typed as `\n`. Required for RS256.                                                                                                                                                                                 |
| `jwt.publicKey`                  | `string` (PEM)                                                  | -                   | RS256 public key that belongs to `privateKey`. Required for RS256.                                                                                                                                                                                                           |
| `jwt.algorithm`                  | `'HS256' \| 'RS256'`                                            | inferred            | Inferred from which key material is provided.                                                                                                                                                                                                                                |
| `jwt.audience`                   | `string`                                                        | -                   | Written as `aud` by `sign` and enforced on verify. A blank value is refused; leave it out for no audience.                                                                                                                                                                   |
| `jwt.issuer`                     | `string`                                                        | -                   | Written as `iss` by `sign` and enforced on verify. A blank value is refused; leave it out for no issuer.                                                                                                                                                                     |
| `jwt.header`                     | `string`                                                        | `'authorization'`   | Header name for bearer extraction.                                                                                                                                                                                                                                           |
| `jwt.scheme`                     | `string`                                                        | `'bearer'`          | Token scheme prefix.                                                                                                                                                                                                                                                         |
| `jwt.accessTokenRevocationStore` | `IAccessTokenRevocationStore`                                   | -                   | Shared store that rejects revoked typed access tokens.                                                                                                                                                                                                                       |
| `jwt.tenantClaim`                | `string`                                                        | -                   | Claim that binds a token to the request's tenant. See [Binding tokens to the tenant](https://setu-ts.dev/docs/auth-tokens/#binding-tokens-to-the-tenant).                                                                                                                    |
| `confineScopedTokens`            | `boolean`                                                       | `true`              | Refuse a principal carrying OAuth scopes at every role, permission and scoped-RBAC check. See [Scoped tokens are confined](#scoped-tokens-are-confined).                                                                                                                     |
| `apiKey.header`                  | `string`                                                        | `'X-API-Key'`       | Header holding the API key; Cookie in any case is refused with AuthPluginConfigurationError.                                                                                                                                                                                 |
| `apiKey.validate`                | `(key, request?) => Promise<IPrincipal \| null>`                | -                   | App-supplied API-key lookup. `request` (0.13.0) lets a multi-tenant application bind the key to `request.tenant`.                                                                                                                                                            |
| `local.verify`                   | `(identifier, secret, request?) => Promise<IPrincipal \| null>` | -                   | App-supplied credential check. `request` is the one passed to `verifyCredentials`; scope the user lookup by `request?.tenant?.id` under multi-tenancy.                                                                                                                       |
| `rbac.roles`                     | `Record<string, RoleDefinition>`                                | -                   | Role → permissions + `inherits` hierarchy. Every inherited role must be configured.                                                                                                                                                                                          |
| `policies`                       | `readonly PolicyDefinition[]`                                   | `[]`                | Authorization policies from `definePolicy`, checked when `AuthPlugin(...)` is called (malformed or duplicate names refuse). The policy service is registered whether or not this is set. See [Authorization Policies](#authorization-policies).                              |
| `scopedRbac`                     | `ScopedRbacOptions`                                             | -                   | Scoped RBAC: grant sources, scope inheritance, custom roles, timing and bounds. Requires `rbac`.                                                                                                                                                                             |
| `session.toPrincipal`            | `(view: SessionView) => IPrincipal \| null`                     | -                   | Maps the opened session to its principal; `null` continues the chain. Requires `SessionPlugin`.                                                                                                                                                                              |
| `strategies`                     | `readonly IAuthStrategy[]`                                      | -                   | Caller-supplied strategies, appended after every built-in in declaration order.                                                                                                                                                                                              |
| `middleware`                     | `false \| AuthMiddlewareOption`                                 | `{ priority: 300 }` | Move, exclude paths from, or disable the global authentication middleware.                                                                                                                                                                                                   |
| `issuers`                        | `readonly TrustedIssuer[]`                                      | -                   | Outside identity providers whose access tokens are accepted.                                                                                                                                                                                                                 |
| `resourceServer`                 | `ResourceServerOptions`                                         | -                   | RFC 9728 protected-resource metadata and the `resource_metadata` challenge parameter.                                                                                                                                                                                        |
| `http`                           | `IAuthHttp`                                                     | `fetch`-based       | Outbound HTTP for issuer key sets, discovery documents, and the sign-in token exchange.                                                                                                                                                                                      |
| `signIn`                         | `SignInConfig`                                                  | -                   | Sign-in with outside providers; registers `IAuthSessionService`. Requires `SessionPlugin`.                                                                                                                                                                                   |

At least one passive strategy must be configured through `jwt`, `issuers`, `apiKey`, `session`, or
`strategies`; `local` alone is a login verifier and cannot authenticate a later request. For
backend-backed strategies on public operational routes, exclusions can be explicit:

```typescript
import { AuthPlugin, DEFAULT_RATE_LIMIT_EXCLUDED_PATHS } from '@setu-ts/auth-plugin';

AuthPlugin({
  apiKey: { validate: async () => null },
  middleware: { exclude: DEFAULT_RATE_LIMIT_EXCLUDED_PATHS },
});
```

Pass `middleware: false` only when attaching `authMiddleware()` at route level yourself. Existing
applications that added a global copy should remove it; two copies remain correct but run the
strategy chain twice.

When `jwt` is supplied without RS256 keys, registration resolves `jwt.secretName` from the
configured sources. An HS256 key that is missing, under 32 bytes, or neither text nor a `Uint8Array`
throws `AuthPluginConfigurationError` at registration, and so does a short or wrongly typed entry of
a `jwt.secret` list.

## Guides

The topics below each have a page of their own on the website.

- [Auth: signing users in](https://setu-ts.dev/docs/auth-sign-in/) — sign-in with sessions and
  providers, SAML, multi-factor, passkeys, password reset and email verification
- [Auth: tokens, identity providers and resource servers](https://setu-ts.dev/docs/auth-tokens/) —
  tokens from an identity provider, resource-server checks, refresh tokens, signed values and links
- [Auth: rate limits, quotas, diagnostics and events](https://setu-ts.dev/docs/auth-limits-events/)
  — rate limiting, weighted quotas, diagnostics, guards in the OpenAPI document and authentication
  events

## License

MIT

## Exports

| Export                              | Kind      |
| ----------------------------------- | --------- |
| `authMiddleware`                    | function  |
| `AuthPlugin`                        | function  |
| `createQuota`                       | function  |
| `defaultRateLimitKey`               | function  |
| `definePolicy`                      | function  |
| `publicRoute`                       | function  |
| `rateLimitMiddleware`               | function  |
| `requireAllPermissions`             | function  |
| `requireAnyRole`                    | function  |
| `requireAuth`                       | function  |
| `requireMfa`                        | function  |
| `requirePermission`                 | function  |
| `requirePolicy`                     | function  |
| `requireRole`                       | function  |
| `requireScopedPermission`           | function  |
| `requireScopedRole`                 | function  |
| `requireScopes`                     | function  |
| `requireSignedUrl`                  | function  |
| `respondQuotaExceeded`              | function  |
| `safeReturnTo`                      | function  |
| `AccountFlowConfigurationError`     | class     |
| `AuthenticationUnavailableError`    | class     |
| `AuthorizationDeniedError`          | class     |
| `AuthPluginConfigurationError`      | class     |
| `GrantResolutionError`              | class     |
| `InvalidPrincipalError`             | class     |
| `MalformedPasswordHashError`        | class     |
| `MemoryAccessTokenRevocationStore`  | class     |
| `MemoryPasskeyStore`                | class     |
| `MemoryQuotaStore`                  | class     |
| `MemoryRateLimitStore`              | class     |
| `MemoryRefreshTokenStore`           | class     |
| `MemorySamlRequestStore`            | class     |
| `MemoryTotpStore`                   | class     |
| `PasswordHasher`                    | class     |
| `QuotaExceededError`                | class     |
| `QuotaStoreUnavailableError`        | class     |
| `RateLimitStoreUnavailableError`    | class     |
| `RedisQuotaStore`                   | class     |
| `RedisRateLimitStore`               | class     |
| `RedisRefreshTokenStore`            | class     |
| `RefreshTokenService`               | class     |
| `RefreshTokenStoreUnavailableError` | class     |
| `SamlRuntimeLoadError`              | class     |
| `TotpService`                       | class     |
| `UnknownPolicyError`                | class     |
| `DEFAULT_MAX_PENDING_SAML_REQUESTS` | const     |
| `DEFAULT_RATE_LIMIT_EXCLUDED_PATHS` | const     |
| `DEFAULT_RATE_LIMIT_KEY_PREFIX`     | const     |
| `AccountDirectory`                  | interface |
| `AccountFlowOptions`                | interface |
| `AccountFlowsOptions`               | interface |
| `AccountMailOptions`                | interface |
| `AccountRecord`                     | interface |
| `AccountScope`                      | interface |
| `ApiKeyOptions`                     | interface |
| `AuthEventOptions`                  | interface |
| `AuthMiddlewareOption`              | interface |
| `AuthorizationDiagnosticsOptions`   | interface |
| `AuthPluginOptions`                 | interface |
| `IAccessTokenRevocationStore`       | interface |
| `IAuthHttp`                         | interface |
| `IAuthorizationDiagnosticsSource`   | interface |
| `IAuthorizationPolicyService`       | interface |
| `IAuthorizationService`             | interface |
| `IAuthService`                      | interface |
| `IAuthStrategy`                     | interface |
| `IJwtService`                       | interface |
| `IPasskeyStore`                     | interface |
| `IPrincipal`                        | interface |
| `IQuota`                            | interface |
| `IQuotaRedisClient`                 | interface |
| `IQuotaStore`                       | interface |
| `IRefreshTokenRedisClient`          | interface |
| `ISamlRequestStore`                 | interface |
| `ITotpStore`                        | interface |
| `JwtOptions`                        | interface |
| `JwtSignOptions`                    | interface |
| `LocalOptions`                      | interface |
| `MemorySamlRequestStoreOptions`     | interface |
| `MfaOptions`                        | interface |
| `OAuth2Provider`                    | interface |
| `OidcProvider`                      | interface |
| `PasskeyOptions`                    | interface |
| `PasskeyRegistrationContext`        | interface |
| `PasskeySaveOptions`                | interface |
| `PasswordHasherOptions`             | interface |
| `ProviderTokens`                    | interface |
| `RateLimitOptions`                  | interface |
| `RateLimitResult`                   | interface |
| `RateLimitStore`                    | interface |
| `RbacConfig`                        | interface |
| `RedisRefreshTokenStoreOptions`     | interface |
| `RefreshTokenOptions`               | interface |
| `RefreshTokenRecord`                | interface |
| `RefreshTokenStore`                 | interface |
| `RequireAuthOptions`                | interface |
| `RequireSignedUrlOptions`           | interface |
| `ReserveAttemptResult`              | interface |
| `ResourceServerOptions`             | interface |
| `RoleDefinition`                    | interface |
| `SamlModule`                        | interface |
| `SamlPendingRequest`                | interface |
| `SamlProfile`                       | interface |
| `SamlProvider`                      | interface |
| `ScopedGuardOptions`                | interface |
| `ScopedRbacOptions`                 | interface |
| `ScopedRoleLimit`                   | interface |
| `SessionAuthOptions`                | interface |
| `SignedValuesOptions`               | interface |
| `SignInConfig`                      | interface |
| `SignInProviderBase`                | interface |
| `StaticGrant`                       | interface |
| `StoredPasskey`                     | interface |
| `TokenPair`                         | interface |
| `TotpEnrolment`                     | interface |
| `TotpServiceOptions`                | interface |
| `TrustedIssuer`                     | interface |
| `ClaimsGrantMapper`                 | type      |
| `ConfirmEnrolmentResult`            | type      |
| `DisableResult`                     | type      |
| `GrantResolutionReason`             | type      |
| `GrantSourceConfig`                 | type      |
| `IRefreshTokenRotation`             | type      |
| `IssuerAlgorithm`                   | type      |
| `IssuerKeySource`                   | type      |
| `PasskeySaveResult`                 | type      |
| `PolicyDenial`                      | type      |
| `QuotaOptions`                      | type      |
| `QuotaReservation`                  | type      |
| `QuotaUsage`                        | type      |
| `RecoveryCodesResult`               | type      |
| `RecoveryVerifyResult`              | type      |
| `RefreshPrincipal`                  | type      |
| `ScopedRbacTiming`                  | type      |
| `SessionStamp`                      | type      |
| `SignInProvider`                    | type      |
| `TokenEndpointAuth`                 | type      |
| `TotpCompleteSignInResult`          | type      |
| `TotpProofResult`                   | type      |
| `TotpVerifyResult`                  | type      |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.

## Full API

Every export and option is documented in
[PUBLIC_API.md](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#authplugin-setu-tsauth-plugin).
