# Auth: rate limits, quotas, diagnostics and events

Abuse controls and observability in `@setu-ts/auth-plugin`: rate limiting, weighted quotas,
authorization diagnostics, how guards reach the OpenAPI document, and authentication events. The
[package README](../packages/auth-plugin/README.md) covers installation and the options table.

## Rate Limiting

`rateLimitMiddleware(options)` is a standalone fixed-window limiter, independent of `AuthPlugin` and
registered under no capability token. Over-limit requests are short-circuited with **429**
(`Retry-After` always set; the draft-11 `RateLimit` and `RateLimit-Policy` fields set unless
`standardHeaders: false`). Both fields are Structured Field Lists (RFC 9651), and each limiter
appends one member:

```
RateLimit-Policy: "default";q=100;w=60
RateLimit: "default";r=99;t=60
```

`q` is the quota (0 to 999999999999999), `w` the window in whole seconds (rounded up), `r` the
remaining budget, and `t` the non-negative delta-seconds until reset. `t` and `Retry-After` are
capped at 999999999999999 (the RFC 9651 sf-integer maximum). Give two stacked limiters distinct
`policyName`s — both append to the same two lists, so a shared name makes their budgets
indistinguishable (`RateLimit-Policy: "a";q=10;w=60, "b";q=5;w=60`).

Each counter key is `p:<length of policyName>:<policyName>|w:<windowMs>|<keyGenerator(ctx)>` — for
the default policy name and a 60 s window, `p:7:default|w:60000|anonymous`. Limiters sharing one
`store` count separately unless they have the same `policyName` AND the same `windowMs`, in which
case they share one budget on purpose.

The factory validates its options once and throws before any request: `max` must be an integer from
0 to 999999999999999 (`RangeError`), `windowMs` a positive integer number of milliseconds
(`RangeError`), `policyName` a non-empty printable-ASCII string (`TypeError`), and `ipv6Prefix` an
integer from 32 to 128 (`RangeError`). `ipv6Prefix` beside a `keyGenerator` is refused with
`TypeError`, because only the default key reads it. Since 0.15.0 `null` as `policyName` or `exclude`
and a `store` without `increment` throw `TypeError` too.

A store result whose `count` is not a non-negative whole number, or whose `resetTime` is not finite,
answers 429 for a full window (fail closed): the limiter refuses rather than serves when it cannot
read its own counter.

The default store is in-memory (single-process); use `RedisRateLimitStore` for multi-instance
deployments (pass an ioredis-compatible `client`, or `ioredis` is lazily imported on first use).
`RedisRateLimitStore` re-arms a key it finds without an expiry, so a lost `PEXPIRE` cannot leave a
counter that answers 429 for ever.

When your own store or `keyGenerator` fails, the request fails too. A failure known to come before
anything was sent, such as a refused connection, throws `BackendUnavailableError` (`503`). Any other
lost connection or timeout throws `BackendOutcomeUnknownError` (`504`), because the call may have
been applied. The original error is the `cause`. Clients see these statuses when `errorHandler` is
registered. An error that carries its own HTTP status, and one that is not recognised, is thrown
unchanged. A `TimeoutError` from `AbortSignal.timeout()` is not recognised. The limiter sets no time
limit on the call, so set one in your driver.

The 429 body uses `@setu-ts/common`'s error-responder seam, so it follows the application's
configured error format. Under the Problem Details formats (`rfc9457`, `rfc7807`) it identifies
itself as the registered `quota-exceeded` problem:

```json
{
  "type": "https://iana.org/assignments/http-problem-types#quota-exceeded",
  "title": "Quota Exceeded",
  "status": 429,
  "detail": "Rate limit exceeded",
  "instance": "/orders",
  "violated-policies": ["default"]
}
```

The default `'default'` format is unchanged. The operational paths `/live`, `/ready`, `/health`,
`/metrics`, `/openapi.json`, and `/docs` are exempt by default through
`DEFAULT_RATE_LIMIT_EXCLUDED_PATHS`; an `exclude` list replaces the defaults, so spread the constant
to extend them. `RedisRateLimitStore` prefixes its keys with `'setu:ratelimit:'` by default; set
`keyPrefix` per application when several share Redis, or `''` for no store prefix (the middleware's
`p:<length>:<policyName>|w:<windowMs>|` namespace is still applied).

`RedisRateLimitStore` is constructed by the application, so no plugin wires its connection errors.
Pass `connectionErrorReporter` (built with `createConnectionErrorReporter` from `@setu-ts/common`
over your logger) and the `'error'` events of the client it builds are logged — first error at
`warn`, repeats at `debug`, recovery at `info` — rather than printed by `ioredis` to `console.error`
on every reconnect attempt. An injected `client` gets the same listener until you call
`disconnect()`, which closes that client too if the store has used it.

To back the store with node-redis, pass
`new RedisRateLimitStore({ client: fromNodeRedis(createClient({ url })) })` (`fromNodeRedis` from
`@setu-ts/common`, `createClient` from `redis`). See
[Using node-redis](https://github.com/setu-ts/setu-ts/blob/main/packages/common/README.md#using-node-redis-0110).

The default key resolves in this order: the authenticated principal, the client IP published by
`ipSecurityMiddleware` (see `http-security-plugin`), `IRequest.ip`, and only then one global
`'anonymous'` bucket — shared by every caller for whom none of the three resolved.

An IPv4 caller is counted per address. An IPv6 caller is counted per network, `/64` unless
`ipv6Prefix` (since 0.15.0) says otherwise, because one subscriber usually holds a whole `/64`. An
IPv4 address written as IPv6 (`::ffff:192.0.2.1`, or the NAT64 form `64:ff9b::192.0.2.1`) counts as
the IPv4 address. A 6to4 address (`2002::/16`) is grouped by `/48` at the longest. To keep this
grouping in a `keyGenerator` of your own, call `defaultRateLimitKey(ctx, ipv6Prefix)` inside it.

<!-- assert:js -->

| Expression                                                                                                             | Value                    |
| ---------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| `(await import('@setu-ts/auth-plugin')).defaultRateLimitKey({ request: { user: { id: 'u1' } }, state: new Map() })`    | `"user:u1"`              |
| `(await import('@setu-ts/auth-plugin')).defaultRateLimitKey({ request: { ip: '203.0.113.7' }, state: new Map() })`     | `"ip:203.0.113.7"`       |
| `(await import('@setu-ts/auth-plugin')).defaultRateLimitKey({ request: { ip: '2001:db8:1:2::7' }, state: new Map() })` | `"ip:2001:db8:1:2::/64"` |
| `(await import('@setu-ts/auth-plugin')).defaultRateLimitKey({ request: {}, state: new Map() })`                        | `"anonymous"`            |

Node, Deno and Bun populate `IRequest.ip` with the socket peer, so an unauthenticated caller uses
`ip:<peer>` even without IP security middleware. Workers and plain fetch calls have no peer and
still use the shared bucket unless a trusted header or custom key resolves a client.

To make it per client behind a proxy, register `ipSecurityMiddleware` with `trustProxy` **and** the
constraint that matches your deployment — or pass your own `keyGenerator`. `trustProxy` on its own
takes the forwarded header's **leftmost** entry, which is safe only behind a proxy that OVERWRITES
that header. The standard nginx idiom **appends**, and there the leftmost entry is supplied by the
caller: a client rotating forged `X-Forwarded-For` values would get a fresh bucket per request,
which is a weaker position than the shared `'anonymous'` one it replaced. Supply `trustedProxies`
(your proxies' addresses or CIDR blocks) or `proxyHops` so the header is walked right to left and
the first entry your infrastructure did not add is the client.

```typescript
import {
  DEFAULT_RATE_LIMIT_EXCLUDED_PATHS,
  rateLimitMiddleware,
  RedisRateLimitStore,
} from '@setu-ts/auth-plugin';

// Keyed by the signed-in user, else the client address (IPv6 by /64 network),
// else one shared 'anonymous' bucket — see the key-resolution order above.
app.middleware.add(
  rateLimitMiddleware({
    windowMs: 60_000,
    max: 100,
    exclude: [...DEFAULT_RATE_LIMIT_EXCLUDED_PATHS, /^\/internal\//],
  }),
);

// Redis-backed, keyed the same way: signed-in user, else client address
// (IPv6 by /64 network), else one shared bucket.
rateLimitMiddleware({
  windowMs: 60_000,
  max: 5,
  store: new RedisRateLimitStore({
    url: 'redis://localhost:6379',
    runtime,
    keyPrefix: 'orders-api:rl:',
  }),
});
```

| Option            | Type                                 | Default                                               | Description                                                                                                      |
| ----------------- | ------------------------------------ | ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `windowMs`        | `number`                             | -                                                     | Window length in ms; a positive integer.                                                                         |
| `max`             | `number`                             | -                                                     | Max requests per window per key; 0 to 999999999999999.                                                           |
| `store`           | `RateLimitStore`                     | `MemoryRateLimitStore`                                | Counter backend.                                                                                                 |
| `keyGenerator`    | `(ctx) => string \| Promise<string>` | principal → client IP → `IRequest.ip` → `'anonymous'` | Caller identity for the counter. Any answer but a non-empty string throws `TypeError` before the store is asked. |
| `ipv6Prefix`      | `number`                             | `64`                                                  | Since 0.15.0. Length of the IPv6 network the default key counts, 32 to 128.                                      |
| `message`         | `string`                             | `'Rate limit exceeded'`                               | 429 body message; an empty string is allowed.                                                                    |
| `standardHeaders` | `boolean`                            | `true`                                                | Emit the draft-11 `RateLimit` and `RateLimit-Policy` fields.                                                     |
| `policyName`      | `string`                             | `'default'`                                           | Policy name in both fields and `violated-policies`; use distinct names.                                          |
| `exclude`         | `readonly PathPattern[]`             | six operational paths                                 | Paths skipped entirely; strings match exactly and regexps test the path.                                         |

`MemoryRateLimitStore` reclaims expired windows on `increment()` with a doubling-threshold sweep
starting at 1,024 entries. Each key retains its own window duration; live windows are never evicted
for a hard cap, so active rate limits survive cleanup.

### Limit sign-in attempts for one account

A limit per address slows one client down. It does not slow down many clients that try passwords for
the same account. Put two limiters on the login route: the first counts the address, the second the
email that was sent.

```typescript
import { defaultRateLimitKey, rateLimitMiddleware } from '@setu-ts/auth-plugin';
import type { RateLimitStore } from '@setu-ts/auth-plugin';
import type { IRequestContext, IRouterApi } from '@setu-ts/common';
import { requestSizeMiddleware } from '@setu-ts/http-security-plugin';

/**
 * The login route, with and without a trailing slash: the router serves both.
 * Pass it to `AuthPlugin({ middleware: { exclude: [LOGIN_ROUTE] } })`.
 */
export const LOGIN_ROUTE = /^\/login\/?$/;

/** The email that was sent, in the form the counter uses, or the caller's address without one. */
async function emailKey(ctx: IRequestContext): Promise<string> {
  const body = await ctx.request.json<{ email?: unknown } | null>();
  const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
  return email === '' ? defaultRateLimitKey(ctx) : `email:${email.slice(0, 254)}`;
}

export function registerLogin(router: IRouterApi, store: RateLimitStore): void {
  const windowMs = 15 * 60_000;
  router.post('/login', {
    middleware: [
      requestSizeMiddleware({ maxBodySize: 4_096 }),
      rateLimitMiddleware({ policyName: 'login-client', windowMs, max: 20, store }),
      rateLimitMiddleware({
        policyName: 'login-email',
        windowMs,
        max: 10,
        store,
        keyGenerator: emailKey,
      }),
    ],
    handler: async (ctx) => {
      const form = await ctx.request.json<{ email?: unknown; password?: unknown } | null>();
      if (typeof form?.email !== 'string' || typeof form.password !== 'string') {
        return ctx.response.status(400).json({ error: 'Send an email and a password' });
      }
      // …check the password and sign the user in
      return ctx.response.json({ email: form.email });
    },
  });
}
```

- **Leave the login route out of global authentication**, as the comment on `LOGIN_ROUTE` says. The
  default key counts a signed-in caller by user, and the first limit must count the address. Use a
  pattern as shown: a string in `exclude` matches one exact path. The route then has no
  `ctx.request.user`, which a login does not need.
- **Behind a proxy, or on Workers, resolve the client's address first**, as described above.
  Otherwise all clients share one budget, and one of them can use it up for everybody.
- **The order matters.** A client over its own limit is refused before the email is counted.
- **Use the same form of the email as your user lookup.** If the lookup ignores case, so must the
  key.
- **The body is read before the request is counted**, so bound it. `requestSizeMiddleware` refuses a
  declared size over the limit; `RuntimePlugin({ maxBodyBytes })` bounds a body that declares none.
- **A limit by email can lock its owner out.** Anybody who knows an address can spend its budget,
  and the owner then waits for the window to end. Never use the email limit without the address
  limit, keep `max` well above what a person mistypes, and offer another way in, such as a password
  reset or a passkey.

## Weighted quotas (M134)

<!-- version:history -->

`createQuota({ name, store, limit, window, runtime })` is a standalone reserve-then-settle quota.
Since 0.13.0, optional `message` sets the 429 Problem `detail`, defaulting to
`The quota for this request is spent.` Empty or non-string values throw `TypeError` at creation and
in `new QuotaExceededError(policyName, retryAfterSeconds, message?)`. The error keeps `detail` and
uses it for its message, HTTP hint and `respondQuotaExceeded` alike. Choose non-negative safe
integer units (tokens or micro-dollars). Since 0.15.0 a `store` or `runtime` that lacks a method the
quota calls throws `TypeError` at creation.

`reserve(key, amount)` atomically admits only within the limit and returns a frozen
`QuotaReservation`; `settle(receipt, actual)` refunds or adds the difference to the original window,
keeping usage between zero and `Number.MAX_SAFE_INTEGER`. `release(receipt)` settles zero.
Settlement is idempotent, including concurrent calls; fabricated and foreign receipts throw
`TypeError`. When the store fails during `settle` or `release`, the receipt stays open (since
0.15.0): call either one again with the same receipt. Every attempt carries the same id and the
store applies an id once, so a retry never charges twice, and the first amount the store applied
stands. A receipt can be tried again for 30 minutes after its first attempt; a later call rejects
with an `Error` that is not `QuotaStoreUnavailableError`, and the window keeps what it counted. A
`RedisQuotaStore` failure throws `QuotaStoreUnavailableError`, which carries a value-free 503 status
hint like `RateLimitStoreUnavailableError`.

`name` matches `[a-z0-9-]+`; keys are non-empty, well-formed Unicode strings of at most 512 UTF-8
bytes. `limit` is a number or an asynchronous per-key callback returning a number or undefined
(unlimited but still recorded). Both stores refuse a reservation that would take the counter above
`Number.MAX_SAFE_INTEGER`, even on an unlimited key, using the normal not-admitted path rather than
a 503. Amounts and resolved limits reject NaN, infinities, negative, fractional and unsafe integers
before storage. Windows are epoch-aligned positive integer milliseconds, `utc-day` or `utc-month`.
Usage expires at the window's end plus one day; settlement after a boundary still charges its old
window.

`usage(key)` reads the current window without charging it. It returns
`{ used, limit, remaining, windowEndsAt }`: `limit` and `remaining` are `undefined` for an unlimited
key, `remaining` never goes below zero, and `windowEndsAt` is the window's end in epoch
milliseconds. It checks the key and resolves the limit exactly as `reserve` does, so a budget meter
built on it cannot disagree with what the quota admits. A custom `IQuotaStore` implements
`read(key, windowId)`, answering `0` for a window it has no counter for, and
`adjust(key, windowId, delta, expireAt, adjustmentId)`, which applies each `adjustmentId` once. It
must remember an id for at least one hour, as the shipped stores do. `reserve` answers with an
`admitted` of `true` or `false`; anything else makes the quota throw a `TypeError`.

When your own store or `limit` callback fails, the quota throws the same `503` and `504` errors as
[the rate limiter](#rate-limiting), and sets no time limit on the call either. A `settle` or
`release` whose answer was lost can be repeated with the same receipt: the settlement id is the
same, so the first amount the store applied stands.

Use `new MemoryQuotaStore(runtime)` for one process, or `new RedisQuotaStore({ client, namespace })`
for a shared budget. `IQuotaRedisClient` requires ioredis-style `eval(script, numkeys, ...args)` and
`quit()`; node-redis can use common's `fromNodeRedis` adapter. The namespace must be non-empty and
well-formed UTF-16. Redis passes caller data through KEYS/ARGV, uses atomic scripts and absolute
expiry, and wraps failures with their original cause. `close()` ends the injected client, so
dedicate that client to the store. The application owns the injected client's `'error'` listener;
the store attaches none.

The store never times out a call itself: the injected client must bound commands. Use ioredis
`new Redis(url, { commandTimeout: 15_000 })` or node-redis through
`fromNodeRedis(createClient({ url }))`, which bounds commands at 15 seconds by default. An unbounded
client lets a stalled Redis hold every request.

`QuotaExceededError` (`name` `'QuotaExceededError'`) carries the policy in `policyName`, whole
`retryAfterSeconds` (at least one), and a 429 status hint. Its constructor throws `TypeError` unless
the policy name is a non-empty string and the retry value is a safe integer of at least 1. Under
`errorHandler({ format: 'rfc9457' })` its body has the IANA quota-exceeded type, title
`Quota Exceeded`, detail `The quota for this request is spent.`, `violated-policies` and
`retry-after` extensions. It carries no usage, tenant or limit. The hint contract has no headers;
call `respondQuotaExceeded(ctx, error)` to include `Retry-After`. The request-rate limiter uses the
same body initializer and preserves its existing bytes and headers.

The [AI guide](https://github.com/setu-ts/setu-ts/blob/main/docs/ai.md) and
[example](https://github.com/setu-ts/setu-ts/tree/main/apps/ai-chat) demonstrate trusted per-tenant
keys, conservative provider-call reservations, settlement and transactional usage records.

## Diagnostics

`AuthPlugin({ authorizationDiagnostics })` opts into minimized authorization-decision explanations
for the local diagnostics connector's `GET /v1/authorization` (`@setu-ts/diagnostics-plugin`). It is
explicit: the option is absent by default, and when supplied `enabled` must be `true`.

| Field            | Type                     | Meaning                                                        |
| ---------------- | ------------------------ | -------------------------------------------------------------- |
| `enabled`        | `boolean`                | Explicit opt-in; must be `true` (`false` throws).              |
| `roles`          | `Record<string, string>` | Exact role name → approved display alias. At most 128 entries. |
| `permissions`    | `Record<string, string>` | Exact permission name → approved display alias. At most 128.   |
| `policyRevision` | `string`                 | Approved alias for the policy revision; only when configured.  |

Only the exact role and permission names in the allowlists are observed, each under its approved
alias; a decision whose requested rules are not all approved is dropped before buffering and counted
as `droppedUnapproved`. A recorded decision names its rules only by their approved aliases; raw role
and permission names, request bodies, headers and claim values are never captured.
`setu devtool enable` writes this option for you; this section is for the reader who configures it
by hand. Enable only on an approved development dataset.

```typescript
import { AuthPlugin } from '@setu-ts/auth-plugin';

AuthPlugin({
  authorizationDiagnostics: {
    enabled: true,
    roles: { admin: 'Administrator' },
    permissions: { 'users:write': 'Modify users' },
    policyRevision: 'rev-2026-01',
  },
});
```

## Guards and OpenAPI

Every guard this package returns is branded with `RouteSecurityMetadata` from `@setu-ts/common`, so
[`@setu-ts/openapi-plugin`](https://github.com/setu-ts/setu-ts/tree/main/packages/openapi-plugin)
can document which operations require authentication. When derivation is on, a route carrying
`requireAuth()` is documented as protected, and a route marked with `publicRoute()` has
`security: []` unless a guard also protects it.

The starters declare `bearerAuth` and enable derivation for token-only auth using the default
`Authorization: Bearer` header when neither the app nor its named documents set security options. In
projects with their own plugin list, [`setu add`](./cli-add.md#document-bearer-sign-in) can write
those options. For manual wiring, declare the scheme in `securitySchemes` and name it in
`deriveSecurity: { scheme: 'bearerAuth' }`.

The brand is symbol-keyed and non-enumerable — guard behaviour is unchanged — and it carries
authentication presence, plus the OAuth scopes a `requireScopes` guard requires. Since 0.15.0 it
also carries the role, permission and strategy names a guard checks. `AuthPlugin` compares them with
its configuration while the application starts (see
[Guards](../packages/auth-plugin/README.md#guards)); no document shows them. An OpenAPI security
requirement names a scheme, not a role, so `requireRole('admin')` documents that authentication is
required and nothing about the role; scopes are merged, sorted and de-duplicated into the derived
requirement's scope list.

The brand also says which errors a guard answers, which `OpenApiPlugin` documents by default
(`deriveErrorResponses`). Every authentication or authorization guard documents `401`;
`publicRoute()` documents none. Those that can refuse a signed-in caller — `requireRole`,
`requireAnyRole`, `requirePermission`, `requireAllPermissions`, `requireScopes`, `requireMfa`,
`requirePolicy`, the scoped guards, and `requireAuth({ delegation: 'forbid' })` or `'require'` —
carry `forbids: true` and document `403` too; `requireAuth()` alone documents no `403`.
`rateLimitMiddleware` carries a rate-limit brand, so a route-level limiter documents its `429` with
`Retry-After` (and `RateLimit`/`RateLimit-Policy` unless `standardHeaders: false`). An app-wide
limiter is invisible to the generator, and so are quota refusals, which happen in handler code;
declare their `429` on the routes:

```typescript
app.router.post('/chat', {
  schema: {
    response: {
      200: { description: 'The reply' },
      429: { description: 'Quota spent', headers: { 'Retry-After': { required: true } } },
    },
  },
  handler,
});
```

## Authentication events

With `signIn` configured, the plugin registers an `IAuthEventSource` under
`CAPABILITIES.AUTH_EVENTS` and delivers one `AuthenticationEvent` for every sign-in completion,
refusal and sign-out — with three exceptions: a `signOut` with no usable session record or no
nameable method reports nothing (also when its cookie named a session that a `regenerate()` had
replaced, although the commit may still end the renewed one), `verifyCredentials` reports a refusal
only when auth-plugin's own `local.verify` is configured, and a sign-in held for a second factor is
reported when that factor completes.

Delivery is detached from the response, so a listener that never settles cannot hang a sign-in. Each
listener function has its own queue and gets one event at a time, so a slow listener delays only its
own events. A listener that throws or rejects logs one fixed `warn`, never changes the outcome, and
gets the next event as usual.

- **Order.** Sign-ins and sign-outs are delivered before waiting failures. After ten in a row one
  waiting failure goes next, so neither kind can hide the other. Each kind keeps its own order.
- **Time.** `event.occurredAt` is when it happened, in epoch milliseconds. A listener can run later,
  so store this value.
- **Slow listeners.** A call still running after `listenerTimeoutMs` is reported at `warn`, at most
  once a minute, and is not cancelled. The next event waits for it; nothing is skipped.
- **Drops.** While the application runs, an event is dropped for a listener only when `maxPending`
  events of its kind already wait there, or on Workers when its request has ended (after 25 s). A
  `warn` gives the count, at most once a minute per kind.
- **Shutdown.** The application waits for the listeners in `onStopping` and again in `onShutdown`,
  after the last request, each for at most `drainTimeoutMs`. What is left then is discarded with one
  `warn` giving the count.

```typescript
AuthPlugin({
  jwt: { secret: config.get('JWT_SECRET') },
  signIn: {
    providers: [],
    events: { maxPending: 10_000, listenerTimeoutMs: 5_000, drainTimeoutMs: 5_000 }, // the defaults
  },
});
```

On Cloudflare Workers, a request's leftover work ends about 30 s after its response. An event not
delivered 25 s after it happened is therefore dropped and counted, and a call still running then
gives up its turn, unreported if it has not yet run for `listenerTimeoutMs`; only there can two
calls of one listener overlap. This needs `waitUntil` passed to `RuntimePlugin`, as the generated
Worker entry does: without it a call can end with its request and leave that listener's queue
waiting.

Any unauthenticated client can produce failed sign-ins, and one account can sign in repeatedly, so a
flood can still fill its own kind's queue. A `rateLimitMiddleware` keyed per client and limited to
the sign-in paths and `POST <basePath>/logout` bounds what one client can add; the plugin installs
those routes, so add the limiter with `app.middleware.add` and scope it by `exclude` or a path
check.

A failure event NEVER carries the submitted identifier or secret. `userId` appears only when the
server knew the identity independently of the submission; `tenantId` when multi-tenancy resolved
one. `reason` is a closed set — the OAuth paths answer `provider-denied`, `state-invalid`,
`exchange-failed`, `profile-unavailable`, `provider-unavailable` and `principal-refused`; the SAML
ACS answers `assertion-invalid`, `state-invalid`, `provider-unavailable` and `principal-refused`;
passkeys answer their own ceremony reasons plus `principal-refused`, `provider-unavailable` and
`pending-missing`; the TOTP verifier answers `invalid-code`, `locked`, `not-enrolled` and
`no-pending`; a refused password answers `invalid-credentials`. `provider-unavailable` (since
0.15.0) says that the sign-in could not be decided, because a provider, a store or one of the
application's own callbacks failed; do not count it against the user.

```typescript
import { CAPABILITIES } from '@setu-ts/common';

const events = app.services.get(CAPABILITIES.AUTH_EVENTS);
const trail: Array<{ type: string; method: string }> = [];
const unsubscribe = events.subscribe(async (event) => {
  // event.method, event.userId?, event.tenantId?, event.reason? — never the
  // submitted credential.
  trail.push({ type: event.type, method: event.method });
});
```

A federated sign-in stores its event method (`oauth` / `saml`) with the session record, so the later
sign-out reports the federation that signed the user in.

## Readiness and dependency outages (M113b)

`RedisRateLimitStore.increment/reset` wrap recognised connection faults in
`RateLimitStoreUnavailableError`, preserving `cause`. With `errorHandler`, clients receive 503 and
`Rate limiting is temporarily unavailable.` Other errors propagate unchanged. The constructor's
`commandTimeoutMs` defaults to 15000, accepts 0–2147483647, and throws `RangeError` for invalid
values including NaN. Zero omits ioredis's bound; an injected client keeps its own settings.
Configure a larger bound when necessary.
