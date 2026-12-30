# Auth: tokens, identity providers and resource servers

How `@setu-ts/auth-plugin` accepts tokens it did not issue, acts as an OAuth resource server,
rotates refresh tokens, and signs values and links. The
[package README](../packages/auth-plugin/README.md) covers installation and issuing tokens.

## Accepting tokens from an identity provider

`jwt` verifies tokens **this application issued**, against one key it holds. `issuers` verifies
tokens **an outside identity provider issued**, against the provider's published key set, which
rotates. The two coexist: a self-issued token is recognized by the JWT strategy first, and a token
whose `iss` names a configured provider is recognized by the issuer strategy next.

```typescript
import { AuthPlugin } from '@setu-ts/auth-plugin';

AuthPlugin({
  issuers: [
    {
      name: 'keycloak',
      issuer: 'https://id.example.com/realms/acme',
      audience: 'orders-api',
      keys: { discovery: true },
      toPrincipal: (claims) =>
        typeof claims.sub === 'string'
          ? {
              // Namespaced: `sub` is unique only within its issuer.
              id: `${claims.iss}|${claims.sub}`,
              roles: Array.isArray(claims.roles) ? claims.roles.map(String) : [],
            }
          : null,
    },
  ],
});
```

- **Routing.** A token's `iss` is read without trusting the token, only to choose the configured
  entry whose `issuer` equals it exactly. A token from an unconfigured issuer leaves the chain to
  continue; nothing else from an unverified token is used.
- **Keys.** `keys` is `{ jwksUri }` or `{ discovery: true }`, which reads `jwks_uri` from
  `<issuer>/.well-known/openid-configuration` and requires that document's `issuer` to match. Both
  URLs must be `https` (or `http` on `localhost`, `127.0.0.1` or `[::1]`, never a `*.localhost`
  subdomain, because the server fetches them and its resolver may not map such a name to loopback)
  and written in printable ASCII — punycode an IDN host, percent-encode a non-ASCII path. Keys are
  filtered by `kty`, `crv`, `use`, `alg`, `key_ops` and `kid`, so an encryption key in the same set
  is never used to verify a signature. RSA keys under 2048 bits are left out, with one `warn` that
  gives their number, so a token signed with one is refused.
- **Algorithms.** RS256, PS256, ES256, ES384 and EdDSA (also spelled `Ed25519`), narrowed per issuer
  with `algorithms`. `none` and every `HS*` algorithm are refused before any key is looked up, so a
  token signed with HMAC using the provider's public key as the secret cannot pass.
- **Claims.** `iss` exact, `aud` (a string or an array) must contain ANY configured `audience`
  value, `exp` required; `exp`, `nbf` and a future `iat` allow `clockToleranceSec` (default 30, at
  most 300). Expiry is refused at `now >= exp + clockToleranceSec`; not-before is refused while
  `now + clockToleranceSec < nbf`. A present but malformed RFC 8693 `act` claim refuses the token
  (`act-malformed`), never ignored. `toPrincipal` receives the full verified claims and decides
  where roles live — the plugin never guesses. **Namespace the id whenever this issuer is not the
  only identity source** — `sub` is unique only within its issuer, and a self-issued `jwt`, another
  issuer, an API key, a session or a custom strategy can each produce the same id.
  ``{ id: `${claims.iss}|${claims.sub}` }`` (as in the example) separates an outside `sub` from the
  other sources only if none of them can produce an id of that form — a self-issued `sub` or a
  user-chosen username could — so namespace every source (for example ``{ id: `local|${id}` }``) or
  keep the other sources' ids free of the separator.
- **Rotation.** The key set is cached for `keySet.ttlMs` (default 10 minutes). A token naming an
  unknown `kid` triggers at most one refetch per `keySet.minRefreshIntervalMs` (default 60 s), and
  concurrent refetches share one request, so unknown `kid`s cannot turn requests into outbound
  fetches. On Cloudflare Workers requests do not wait for each other's fetches: while no usable set
  is held, each overlapping request fetches for itself until one attempt finishes. Pass `waitUntil`
  to `RuntimePlugin` there, as generated projects do, so that a refresh can finish after its
  request. If fetching fails the last good set stays usable for `keySet.maxStaleMs` (default 24 h)
  after it was last confirmed, then is dropped — a key the provider removed cannot authenticate
  indefinitely while its endpoint is unreachable. With `discovery: true` the discovery document is
  held for the same time, so after its last good read keys can be used for up to twice
  `keySet.maxStaleMs`, 48 h by default. While no usable set is held, a failed fetch is tried again
  after 1 s, then 2 s, 4 s and so on, up to `keySet.minRefreshIntervalMs`. Each fetch is bounded by
  `keySet.fetchTimeoutMs` (default 5 s), 64 KiB and 64 keys, and does not follow redirects. `ttlMs`
  and `minRefreshIntervalMs` may not exceed `maxStaleMs`. Fetches in flight are aborted when the
  application begins stopping, except on Workers, where each ends at its own timeout at the latest.
- **Health.** The `auth` indicator stays `up`; `data.current` is true only when every issuer's key
  set is current. `data.issuers` carries `stale`, `expired` and `unfetched` states. Shared issuer
  faults do not withdraw this replica from `/ready`. It reads cached state and performs no I/O, so
  it reports `unfetched` until the first token from that issuer arrives.
- **An issuer that cannot be asked.** While its keys are unavailable, or when `toPrincipal` throws
  or takes longer than five seconds, the request has no user: a public route answers normally, and a
  route that needs a user answers `503`, not `401` (see
  [When a check cannot answer](../packages/auth-plugin/README.md#when-a-check-cannot-answer)).
  `toPrincipal` returning `null` stays a refusal.
- **Refused tokens** return no principal and are logged at `debug` with a fixed reason code, never
  the token. A key-set refresh failure — a provider the operator cannot reach — is the exception: it
  logs `auth-plugin: issuer '<name>' key-set refresh failed (<reason>)` at `warn` once per change of
  reason per issuer, and repeats at `debug`; a successful refresh resets it. Both lines carry the
  fixed reason code, never the token.

**Give the API its own audience.** RFC 9068 access-token type (`typ: at+jwt`) is opt-in per issuer
with `requireAccessTokenType: true`: the verifier then refuses, before key lookup, a JOSE header
`typ` other than `at+jwt` or `application/at+jwt` (ASCII-case-insensitive), reporting the fixed
reason `typ-mismatch`. It is off by default because Entra, Keycloak and others do not stamp it, so a
provider's **ID token** whose `aud` equals a configured audience could still verify as an access
token.

That happens when an API reuses a sign-in client's id as its audience; configure a distinct resource
identifier for the API instead, or turn the check on. A token carrying Keycloak's `typ: "ID"` claim
is refused either way, but other providers do not mark their ID tokens. **Multi-tenant Entra ID**
(`common`/`organizations`) is not supported, because its discovery document carries a `{tenantid}`
issuer template that cannot equal a configured issuer; a single-tenant Entra issuer works.

## Acting as a resource server

An API or an MCP server can accept access tokens issued by an outside authorization server.
Configure `issuers` to verify them and `resourceServer` to publish RFC 9728 protected-resource
metadata and put the metadata URL in every Bearer challenge:

```typescript
import { AuthPlugin } from '@setu-ts/auth-plugin';

AuthPlugin({
  issuers: [
    {
      name: 'workforce',
      issuer: 'https://id.example.com',
      audience: ['api://orders', 'https://api.example.com'], // any match is accepted
      keys: { discovery: true },
      requireAccessTokenType: true,
      toPrincipal: (claims) =>
        typeof claims.sub === 'string' ? { id: `workforce|${claims.sub}` } : null,
    },
  ],
  resourceServer: {
    resource: 'https://api.example.com',
    authorizationServers: ['https://id.example.com'],
    scopesSupported: ['orders:read', 'orders:write'],
    resourceName: 'Orders API',
  },
});
```

`resource` is published verbatim and used to derive the metadata path:
`/.well-known/oauth-protected-resource` followed by the resource's path with a trailing `/` removed,
so `https://api.example.com` serves `/.well-known/oauth-protected-resource` and
`https://api.example.com/mcp` serves `/.well-known/oauth-protected-resource/mcp`. The document
carries `resource`, `authorization_servers` (defaulting to the distinct `issuer` values of
`issuers`), `scopes_supported`, `resource_name` and `bearer_methods_supported: ['header']`, omitting
any absent or empty member. `GET` on that path is unguarded, answers `200` `application/json` with
`Cache-Control: public, max-age=300` and `Access-Control-Allow-Origin: *`, and is fetched before a
client has a token.

`resource` and every `authorizationServers` entry must be `https`, or `http` on a localhost name:
`localhost`, any subdomain of it (`http://acme.localhost:3000`, RFC 6761 §6.3), `127.0.0.1` or
`[::1]`. The same rule applies to every URL the plugin only compares or hands to a browser: sign-in
`redirectUri`, `postLogoutRedirectUri` and `authorizationEndpoint`, SAML `acsUrl` and `idp.ssoUrl`,
and passkey origins. A URL the server fetches itself — a JWKS URL, a discovery issuer, a token or
userinfo endpoint — accepts `http` only on `localhost`, `127.0.0.1` or `[::1]`, because the host's
resolver need not map `acme.localhost` to loopback.

With a bearer strategy (`jwt` or `issuers`) or `resourceServer` configured, the plugin adds a
`WWW-Authenticate` header to a refused request: a `401` gets `Bearer` — with `error="invalid_token"`
when a credential was sent in the header and scheme the bearer strategies read
(`Authorization: Bearer`, or the configured `jwt.header`/`jwt.scheme`), bare otherwise — and a scope
`403` gets `Bearer error="insufficient_scope", scope="<required scopes>"`.
`resource_metadata="<url>"` is appended to both when `resourceServer` is configured. An
application-set header is left alone, an unrelated status (including the sign-in redirect) is
untouched, and nothing from the request is echoed into the header.

<!-- version:history -->

**The challenge is written only where a bearer applies (0.14.0).** A `401` to a request that carried
the configured API-key header and no bearer credential gets no `WWW-Authenticate` header — the
challenge names a credential the route does not take, and RFC 9110 §11.6.1 asks for one applicable
to the resource.

`requireAuth({ strategies: ['api-key'] })` makes a route accept only API keys and send no Bearer
challenge: `RequireAuthOptions.strategies` is the names of the strategies whose principal the route
accepts (built-in names `jwt`, `issuers`, `api-key`, `session`, `auth-session`, or a caller-supplied
strategy's `name`); unset means any, as today, an empty list is refused when the guard is built, and
a principal authenticated by a strategy that is not listed is treated as unauthenticated (`401`
`authentication-required`, beside the `credentials` check).

Since 0.15.0, a name that no configured strategy has stops the start with
`AuthPluginConfigurationError`, naming the route. The check needs the plugin's own authentication
service, so with a replaced `IAuthService` such a route refuses every request with `401`. The
recorded strategy applies only while `ctx.request.user` is the principal the plugin recorded:
application middleware that replaces the principal (an impersonation middleware, a test double)
leaves the stale name behind, and the swapped principal is refused with `401` — the strategy is
unknown for it. A custom `IAuthService` that lacks `authenticateWithSource` records no strategy, so
every request on a `strategies` route is refused with `401`.

<!-- version:history -->

**Per-host resource (0.14.0).** `resourceServer.resourceHosts` is a predicate over the request's
`RequestOrigin` (`{ protocol, host, origin }`). When set, a request whose origin differs from
`resource`'s and for which the predicate returns `true` is served a metadata document naming the
substituted resource (`resource` with its origin replaced by the request's) and a challenge whose
`resource_metadata` points at the request's host (path unchanged, so the route registration is
unchanged), and a token whose `aud` is that substituted resource is accepted on that host's requests
only — a token for one tenant host is refused on every other host.

The predicate is called before the per-origin cache on every challenge and metadata request for a
non-base host, and on every bearer request to one when `issuers` is configured, so a host the
application stops accepting is refused on its next request; the bounded LRU (1,000 entries) holds
only the built document, never the predicate's answer.

A throw, or a result other than `true` (a Promise from an async lookup, any non-boolean), is treated
as `false` and warned once; a substituted URL that fails the `resource` URL check (https, or http on
a localhost name) falls back to the fixed value, warned once per origin, the warned set evicting
like the cache. Omit the predicate to keep the fixed value for every request.

### Requiring OAuth scopes

`requireScopes` enforces OAuth 2.0 scopes from the token's `scope` (space-delimited) or `scp`
(string or array) claim. It is ALL-of: every listed scope is required, and an anonymous request is
`401` while a signed-in principal missing one is `403` with the challenge above. These are OAuth
scopes, **not** the tenant or organisation grants `scopedRbac`'s `requireScopedRole` calls "scopes".

```typescript
import { requireScopes } from '@setu-ts/auth-plugin';

app.router.get('/orders', {
  middleware: [requireScopes('orders:read')],
  handler,
});
```

Each scope must be an RFC 6749 §3.3 `scope-token` (no space, `"` or `\`) and may be listed only
once; a bad or duplicate scope throws `AuthPluginConfigurationError` when the guard is built, not
when a request arrives. The guard brands `{ authenticated: true, scopes }`, so
`@setu-ts/openapi-plugin`'s `deriveSecurity` documents the scopes.

**The audience list is the "issued for me" check.** A token is accepted when its `aud` contains any
configured audience, so list what the authorization server stamps for this resource. It need not be
the resource URL: Entra stamps `api://<guid>` or an application id, Auth0 an API identifier.
Configuring `resourceServer` does **not** require `resource` to appear among the audiences.

`requireAccessTokenType: true` opts into RFC 9068: a JOSE header `typ` other than `at+jwt` or
`application/at+jwt` is refused before key lookup with the reason `typ-mismatch`. It defaults to
`false` because Entra, Keycloak and others do not stamp it.

### Refusing or requiring delegated tokens

When a token carries an RFC 8693 `act` claim, `principal.actor` is `{ id, claims }` — the id is the
claim's non-empty `sub`, else its `client_id`, and `claims` are the claim's members except a nested
`act`, which is never read. A route can then require a direct user or a delegated one:

```typescript
import { requireAuth } from '@setu-ts/auth-plugin';

const directOnly = requireAuth({ delegation: 'forbid' });
app.router.post('/billing', { middleware: [directOnly], handler });
```

`delegation` is `'allow'` (the default), `'forbid'` or `'require'`; a refusal is `403`. A present
but malformed `act` — not an object, or an object with no usable `sub`/`client_id` — refuses the
token itself (`401`), so an unidentifiable delegation cannot pass as a direct user.

`RefreshTokenService` keeps a delegated principal delegated: the access token it mints, and every
rotation, carries the actor back as the `act` claim (a rotation takes `actor` and `scopes` from the
stored principal, whatever `resolvePrincipal` returns), so exchanging a delegated token for a
self-issued one does not turn the agent into the user. The principal's OAuth scopes travel the same
way, as the `scope` claim, so `requireScopes` still admits the exchanged token; a value that is not
a scope token is dropped rather than split.

### Restricting a route to one credential

With `jwt`, `issuers` or `apiKey` configured, the global authentication middleware accepts a bearer
credential on every route. `credentials` limits a route to the credential its callers should use:

```typescript
import { requireAuth } from '@setu-ts/auth-plugin';

// Browser pages and form posts: a session only.
app.router.post('/api/envelopes', { middleware: [requireAuth({ credentials: 'cookie' })], handler });
// Agent and API routes: a header credential only.
app.router.post('/api/agent/run', { middleware: [requireAuth({ credentials: 'header' })], handler });
```

`credentials` is `'any'` (the default), `'cookie'` or `'header'`; any other value throws when the
guard is built. A request authenticated by the other kind is treated as signed out: `401`, or the
`signInPage` redirect for a browser navigation. The kind is the one the plugin's own authentication
recorded. Header strategies run before session strategies, so a request carrying both a bearer token
and a session cookie counts as `'header'`, and a `'cookie'` route refuses it. When the plugin
recorded nothing — a replaced `IAuthService`, or application middleware that set the principal —
both `'cookie'` and `'header'` refuse.

A strategy you pass in `strategies` counts only if it declares `credential: 'header'` or `'cookie'`;
one that declares neither satisfies only `'any'`. Middleware that swaps the principal must also set
`CREDENTIAL_SOURCE_STATE_KEY`, or the route uses `'any'`. The recorded strategy applies only to the
principal the plugin recorded, and its key is internal, so a principal swapped after
`authMiddleware()` is refused with `401` on a `requireAuth({ strategies })` route; on any other
route the strategy check does not refuse it, and a route's `credentials` and `delegation` options,
where set, still apply to it. `delegation` is checked after the credential.

### Binding tokens to the tenant

Under multi-tenancy, a token issued for one tenant must not act on another tenant's host. Name the
claim that carries the tenant id, per source:

```typescript
import { AuthPlugin } from '@setu-ts/auth-plugin';

AuthPlugin({
  jwt: { tenantClaim: 'tenant' },
  issuers: [
    {
      name: 'entra',
      issuer: 'https://login.microsoftonline.com/organizations/v2.0',
      audience: 'api://orders',
      keys: { discovery: true },
      tenantClaim: 'tid',
      toPrincipal: (claims) =>
        typeof claims.sub === 'string' ? { id: `entra|${claims.sub}` } : null,
    },
  ],
});
```

The tenant must be resolved before authentication (priority 300): the multi-tenancy plugin's
built-in resolvers run at 40, but a resolver that derives the tenant from the signed-in principal
runs after authentication and cannot be combined with `tenantClaim`. With `tenantClaim` set and a
tenant resolved for the request (`request.tenant`), the token is refused unless that claim, read
from the verified token, equals the tenant's id. The claim is non-empty text, or a whole number from
zero up, which is compared as its decimal text: `42` is the tenant `'42'`. Any other value refuses
the token on a tenant's request.

On a request with no tenant, a token without the claim is accepted and a token carrying it is
refused, so a tenant's token never acts on a platform route. An issuer token refused this way is
reported as `tenant-mismatch`, without the tenant id. There is no default claim name, because
providers differ (`tid`, `org_id`); without `tenantClaim` nothing is compared.

`tenantClaim` binds **bearer tokens only**: it verifies the tenant when the JWT or issuer strategy
is what authenticated the request. An API key, a custom strategy or a session is not compared
against it. A session is sealed to the tenant that created it by the session plugin's tenant
binding, which is on by default (`tenantBinding: false` turns it off) and compares only when both
the session and the request carry a tenant. An API key's `validate(key, request)` receives the
request and must bind the key to `request.tenant` itself; a custom strategy must do the same in its
`authenticate(request)`.

This matters most with the multi-tenancy plugin's `jwt` resolver, which reads the tenant from an
**unverified** bearer token: a forged bearer can choose the tenant while a valid API key
authenticates the request, and nothing verifies that tenant. With that resolver, either accept only
bearer tokens on tenant routes (`requireAuth({ credentials: 'header' })` does not distinguish an API
key from a bearer, so do not configure `apiKey` beside it), or bind every other credential to the
tenant yourself.

## Refresh Tokens

`RefreshTokenService` is an app-instantiated service (like `PasswordHasher`) — it is not an
`AuthPlugin` option and registers nothing. It mints typed access + refresh pairs with distinct
random `jti`s, **rotates** on every `refresh`, and **revokes** on logout. A refresh token is a
signed JWT with `type: 'refresh'`, which bearer authentication refuses. A replayed refresh token
revokes its complete descendant family. `refresh()`/`revoke()` never throw on a bad token — invalid,
expired, or tampered input yields `null`/`false`.

Refresh in one place across tabs. If two tabs use the same refresh token at once, rotation
invalidates the token family and the user must sign in again.

To make logout invalidate the paired access credential before its normal expiry, construct one
`IAccessTokenRevocationStore` and pass that same instance to both `AuthPlugin` and
`RefreshTokenService`. `MemoryAccessTokenRevocationStore` is single-process; a multi-instance
application supplies a shared implementation. Access tokens always end, so revocation entries are
bounded. `RefreshTokenStore` implementations must persist family lineage and make
`rotate(jti, successor)` and `revokeFamily(jti)` linearizable per family; the shipped
`MemoryRefreshTokenStore` does both with lazy expiry on `get()` and amortised expiry sweeps on
`save()` and `rotate()`. Sweeps remove only expired records; unexpired revoked records remain
available for rotation reuse detection. No background timer is required. `MemoryRefreshTokenStore`
is likewise single-process and for development: a second instance does not see its records and a
restart loses them, so a deployment uses `RedisRefreshTokenStore` (below) or another shared store.
It keeps every rotated record until it expires — the refresh lifetime, 7 days by default — so its
heap grows with the refresh rate.

This is what `RefreshTokenService` throws when your own store, revocation store, `resolvePrincipal`
or session-stamp reader fails. A failure known to come before anything was sent, such as a refused
connection, throws `BackendUnavailableError` (`503`). Any other lost connection or timeout throws
`BackendOutcomeUnknownError` (`504`), because the call may have been applied. The original error is
the `cause`. Clients see these statuses when `errorHandler` is registered. An error that carries its
own HTTP status, and one that is not recognised, is thrown unchanged. A `TimeoutError` from
`AbortSignal.timeout()` is not recognised. The service sets no time limit on these calls, so set one
in your driver. The status describes the call that failed: a method that makes several calls may
already have applied the earlier ones. A `504` from `refresh()` can mean the presented token was
already rotated: the rotation was applied and its answer lost, so the token is spent and every later
refresh with it answers `null`.

`RedisRefreshTokenStore` (since 0.15.0) keeps one Redis hash per sign-in, holding the current and
the previous token record, so its size does not grow with refreshes and each operation is one atomic
script on one key:

```typescript
import { RedisRefreshTokenStore } from '@setu-ts/auth-plugin';
import type { IRefreshTokenRedisClient } from '@setu-ts/auth-plugin';
import { CAPABILITIES } from '@setu-ts/common';
import type { IApplication } from '@setu-ts/common';

declare const app: IApplication;
// With ioredis: new Redis(process.env.REDIS_URL!, { commandTimeout: 2_000 })
declare const redis: IRefreshTokenRedisClient;

const store = new RedisRefreshTokenStore({
  client: redis,
  namespace: 'shop',
  runtime: app.services.get(CAPABILITIES.RUNTIME),
});
```

- A node-redis client is passed through `fromNodeRedis` from `@setu-ts/common`. The application
  bounds the client's commands and closes it; the store does neither.
- A failed command throws `RefreshTokenStoreUnavailableError`, which `errorHandler` answers with
  a 503. The client may try again. If Redis had already rotated the token when the command failed,
  as after a timeout, the retry counts as reuse and ends that sign-in.
- The principal must survive JSON. A `Date`, a `Map`, or a member that only the class's `toJSON()`
  adds throws a `TypeError` naming the member, before anything is consumed. So does a class getter
  for `id`, `roles`, `permissions`, `scopes`, `actor` or `claims` that JSON leaves out; any other
  getter of the principal's class that JSON leaves out is dropped without an error. Records are not
  encrypted.
- A failover to a Redis replica can lose the last writes. A lost revocation reopens the family until
  a consumed token is presented again. After a lost rotation the client's newest token counts as
  reuse: the family is revoked and the newest access token lives to its own `exp`.

With any store, a client that never received the answer to a refresh and sends the old token again
is treated as reuse, so that sign-in ends.

`sessionStamp` (`RefreshTokenOptions.sessionStamp` — pass the same function you give
`signIn.sessionStamp`) records a digest of the user's stamp when a pair is issued; a refresh after
the stamp changed refuses and revokes the whole family, as a `null` from `resolvePrincipal` does. A
reader that throws rejects `refresh()` as a throwing resolver does, and revokes nothing. Enabling it
on a running service ends families issued before, for users whose stamp is not `null`. A custom
`RefreshTokenStore` must keep the record's `stamp` field: a store that drops it makes every refresh
of a user with a stamp refuse. A password reset through `IAccountFlows` changes the stamp, so it
also ends refresh tokens issued by a `RefreshTokenService` given `sessionStamp`; one without it
keeps refreshing.

```typescript
import {
  AuthPlugin,
  MemoryAccessTokenRevocationStore,
  MemoryRefreshTokenStore,
  RefreshTokenService,
} from '@setu-ts/auth-plugin';
import { CAPABILITIES, type IJwtService, type IRuntimeServices } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { createRuntimeServices, RuntimePlugin } from '@setu-ts/runtime';

const accessTokenRevocations = new MemoryAccessTokenRevocationStore(createRuntimeServices());
const app = createApplication({
  plugins: [
    RuntimePlugin(),
    AuthPlugin({
      jwt: { secret: config.get('JWT_SECRET'), accessTokenRevocationStore: accessTokenRevocations },
    }),
  ],
});
await app.start();
const jwt = app.services.get<IJwtService>(CAPABILITIES.JWT);
const runtime = app.services.get<IRuntimeServices>(CAPABILITIES.RUNTIME);

declare const users: {
  findById(id: string): Promise<{ id: string; disabled: boolean; roles: string[] } | null>;
  stamp(id: string): Promise<string | null>;
};

const refresh = new RefreshTokenService({
  jwt,
  store: new MemoryRefreshTokenStore(runtime),
  runtime,
  accessToken: { expiresIn: '15m' },
  refreshTokenExpiresIn: '30d',
  resolvePrincipal: async (stored) => {
    const user = await users.findById(stored.id);
    return user === null || user.disabled ? null : { ...stored, roles: user.roles };
  },
  accessTokenRevocationStore: accessTokenRevocations,
  sessionStamp: (principal) => users.stamp(principal.id), // ends the family on a password reset
});

const pair = await refresh.issue(principal); // { accessToken, refreshToken }
const next = await refresh.refresh(pair.refreshToken); // new pair; old token now rejected
await refresh.revoke(next!.refreshToken); // logout
```

<!-- version:history -->

| Option                       | Type                          | Default        | Description                                                                                                                                                |
| ---------------------------- | ----------------------------- | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `jwt`                        | `IJwtService`                 | -              | Signs/verifies both tokens.                                                                                                                                |
| `store`                      | `RefreshTokenStore`           | -              | Rotation/revocation backend.                                                                                                                               |
| `runtime`                    | `IRuntimeServices`            | -              | `randomBytes` (jti) + `now()` (expiry).                                                                                                                    |
| `accessToken.expiresIn`      | `string`                      | `'15m'`        | Access-token lifetime, at least one second. Before 0.15.0 there was no default, and a token without one never expired.                                     |
| `accessToken.audience`       | `string`                      | `jwt.audience` | `aud` of the access token. The refresh token always carries `jwt.audience`. Blank values are refused.                                                      |
| `accessToken.issuer`         | `string`                      | `jwt.issuer`   | `iss` of the access token. The refresh token always carries `jwt.issuer`. Blank values are refused.                                                        |
| `refreshTokenExpiresIn`      | `string`                      | `'7d'`         | Refresh-token lifetime (JWT `exp` AND record).                                                                                                             |
| `resolvePrincipal`           | `RefreshPrincipal`            | -              | Required. Re-reads the user at each refresh; decides the roles, permissions and claims to mint.                                                            |
| `refreshTokenFamilyMaxAge`   | `string`                      | `'30d'`        | Absolute lifetime of one sign-in's token family; fixed at `issue()`.                                                                                       |
| `accessTokenRevocationStore` | `IAccessTokenRevocationStore` | -              | Shared access-token invalidation store.                                                                                                                    |
| `sessionStamp`               | `SessionStamp`                | -              | Since 0.14.0. Records the stamp's digest at `issue()`; a refresh after it changed revokes the family. A custom store must keep `RefreshTokenRecord.stamp`. |

Every `refresh()` re-reads the user through `resolvePrincipal` with the principal the presented
token was minted for, and mints its roles, permissions and claims — so the new access token carries
the user's **current** roles and permissions, not the issue-time snapshot. Custom `claims` are
top-level members of the access token (since 0.15.0), so `jwt.tenantClaim`, `requireMfa()` (`amr`)
and any other verifier find them where they look. The names the service writes itself are dropped
from them without an error: `sub`, `roles`, `permissions`, `act`, `scope`, `scp`, `type`, `jti`,
`iat`, `exp`, `nbf`, `aud` and `iss`. A resolver that rebuilds `claims` must copy `amr`, or a route
behind `requireMfa()` refuses the token after the first refresh. A returned principal whose `id`
differs from the stored one, or `null` (a disabled or deleted user, a changed session stamp),
refuses the refresh: `refresh()` returns `null` and the whole token family is revoked, together with
its paired access tokens when `accessTokenRevocationStore` is set. A resolver that throws makes
`refresh()` reject and revokes nothing: a recognised outage becomes the `503` or `504` error
[described above](#refresh-tokens), any other error is unchanged. So does one that answers with a
user that cannot be used, such as one with an empty `id`: the error is `InvalidPrincipalError`.

With `accessTokenRevocationStore`, a refresh revokes the paired access token first and rotates
second. When that revocation fails, `refresh()` rejects and the refresh token is still good, so the
client can try again. Revoking a family tries every one of its access tokens and then throws the
first failure, if there was one.

The family end is `refreshTokenFamilyMaxAge` (`'30d'`) fixed at `issue()` — rotation never extends
it, and each successor's store record and JWT expire at the earlier of `refreshTokenExpiresIn` from
now and the family end; a family past its end (or with less than 1 s left) refuses and is revoked,
and a family max age under 1 s throws `TypeError` at construction. `(stored) => stored` keeps the
issue-time snapshot behaviour.

<!-- version:history -->

A custom store must persist `familyExpiresAt` — a record without a finite value refuses to refresh,
so a refresh token stored before 0.14.0 is refused once and its user signs in again. It must return
`accessTokenJti` as the text and `accessTokenExpiresAt` as the number it was given: with an
access-token revocation store, any other value makes `refresh()` reject, and `revoke()` too, except
for a wrong id of an access token that has expired. A record without one of the two leaves that
access token valid until it expires. `rotate()` answers with a `rotated` of `true` or `false`;
anything else makes `refresh()` reject. A resolver that rebuilds the principal decides the roles,
permissions and claims that are minted; the token's OAuth `scopes` and delegation `actor` always
come from the stored principal, so a resolver cannot widen a scope-confined token or turn a
delegated one into the user.

## Signed values and signed links

`AuthPlugin({ signedValues: {} })` registers `ISignedValues` under `CAPABILITIES.SIGNED_VALUES`. It
signs a JSON value for a named purpose with an expiry; a value signed for one purpose never verifies
for another. The token is `sv1.<kid>.<payload>.<mac>`, which no JWT verifier parses, so it is never
accepted as an access token. Values are signed, not encrypted: whoever holds one can read it.

Do not sign purpose tokens (a reset link, an invitation) with the JWT service: `JwtStrategy` accepts
any JWT it can verify whose `type` is not `'refresh'` as a Bearer credential.

The signing secret is `signedValues.secret` when set; otherwise it is read under `secretName`
(default `SIGNING_SECRET`) from the secrets manager, then configuration, then the environment, in
that order. It is at least 32 bytes and must differ from the JWT secret. For rotation, pass `secret`
an array, or store a comma-separated value under `secretName`; the first entry signs (a literal
`secret` string is one secret, commas included).

```typescript
import { CAPABILITIES } from '@setu-ts/common';
import type { IRequestContext } from '@setu-ts/common';

declare const ctx: IRequestContext;

const signed = ctx.services.get(CAPABILITIES.SIGNED_VALUES);
const token = await signed.sign('team-invite', { team: 't1' }, { expiresIn: '2d' });
const result = await signed.verify<{ team: string }>('team-invite', token);
if (result.ok) console.log(result.value.team, new Date(result.expiresAt));
else console.log(result.reason); // 'malformed' | 'invalid' | 'expired'
```

`bind` ties a value to text it does not carry: `verify` succeeds only with the same text, so binding
state that must still hold at redemption (a version, an address) refuses the value while it differs.
Restoring the old text makes the value verify again until it expires, so bind a version the
application never reuses to end a value for good.

**Signed links.** `signUrl` signs a route: the normalized path (`/a/../b` and `/b` are one path) and
every query parameter, in order. Any other change, an added parameter included, refuses it. A raw
space, control character or `#` in the target is refused: percent-encode it. `requireSignedUrl()`
answers `403 Invalid Signature` for an altered, unsigned or expired link and does not run the
handler. Pass `origin` to `signUrl` and `absolute: true` to the guard to bind the host too; relative
links stay valid behind a proxy that rewrites the host.

The HTTP method is signed too: a link is for `GET` unless you pass `method` (a `HEAD` request is
checked as `GET`; signing a link for `HEAD` is refused), so a download link can never reach a
`DELETE` route behind the same guard. Sign one link per method: a page whose form posts back to its
own signed URL needs a second link signed for `POST`. Under multi-tenancy pass `tenant` to
`signUrl`: the guard binds the request's resolved tenant, so a link signed for one tenant, or for
none, is refused for any other.

```typescript
import { CAPABILITIES } from '@setu-ts/common';
import type { IRouterApi } from '@setu-ts/common';
import { requireAuth, requireSignedUrl } from '@setu-ts/auth-plugin';

declare const downloads: { canRead(userId: string, id: string): Promise<boolean> };

export function registerDownloads(router: IRouterApi): void {
  router.get('/downloads/:id', {
    middleware: [requireSignedUrl()],
    handler: (ctx) => ctx.response.json({ id: ctx.params['id'] }),
  });
  // The link grants access on its own, so sign only for a caller who may read the file.
  router.post('/downloads/:id/link', {
    middleware: [requireAuth()],
    handler: async (ctx) => {
      const id = ctx.params['id']!;
      if (!(await downloads.canRead(ctx.request.user!.id, id))) return ctx.response.status(404).json({});
      const signed = ctx.services.get(CAPABILITIES.SIGNED_VALUES);
      const url = await signed.signUrl(`/downloads/${id}`, { expiresIn: '10m' });
      return ctx.response.json({ url });
    },
  });
}
```

## Signing a named route

After startup, call `ISignedValues.signRoute(name, params, options)` through
`CAPABILITIES.SIGNED_VALUES`. This builds the path and query from the registered route and binds the
signature to its HTTP method. A supplied method must match the registered method. A named HEAD route
throws `TypeError`. Name and sign the GET route for a link that also verifies on HEAD. The URL is
absolute when you provide `origin`. With header or media-type versioning, another version of the
same method and path can verify with the same bindings.
