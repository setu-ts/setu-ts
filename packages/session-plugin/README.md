# @setu-ts/session-plugin

Cookie-backed sessions and session-backed form CSRF for
[Setu-TS](https://github.com/setu-ts/setu-ts).

Registers an `ISessionService` under `CAPABILITIES.SESSION`. The default is a self-contained
encrypted cookie — AES-256-GCM under a key derived by HKDF-SHA256, entirely through `runtime.subtle`
— so there is **no npm dependency** and it runs on Node, Deno, Bun, and Cloudflare Workers alike.

## Installation

```bash
npm install @setu-ts/session-plugin
# Deno: deno add npm:@setu-ts/session-plugin
```

## Quick start

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { getSession, SessionPlugin } from '@setu-ts/session-plugin';

const app = createApplication({
  plugins: [
    RuntimePlugin(),
    SessionPlugin({ secret: mySecret, csrf: {} }),
  ],
});

app.router.get('/me', (ctx) => {
  const session = getSession(ctx);
  return ctx.response.json({ userId: session.get<string>('userId') ?? null });
});

await app.start({ port: 3000 });
```

You never write a `Set-Cookie` yourself. The middleware loads the session before your handler and
commits it afterwards — by default only when it actually changed, so a pure read does not rewrite
the cookie or defeat downstream caching. (`rolling` and `idleTimeoutMs` deliberately opt out of
that: both need every response to carry a refreshed cookie.)

## Choosing a strategy

|                      | Cookie (default)               | Store (`store: …`)                      |
| -------------------- | ------------------------------ | --------------------------------------- |
| Where the payload is | In the cookie                  | Server-side; cookie holds an opaque id  |
| Infrastructure       | None                           | A cache, or your own `ISessionStore`    |
| Immediate revocation | **No** — valid until `Max-Age` | **Yes** — on a store that keeps markers |
| Mass invalidation    | Rotate the secret              | Clear the store                         |
| Size limit           | ~4 KB (browser cookie limit)   | Effectively none                        |
| Cloudflare Workers   | Yes                            | Only with a Workers-compatible store    |

The cookie strategy's trade-off is real and worth stating plainly: a stolen cookie stays valid until
it expires, because nothing server-side is consulted. If you need to log a specific user out right
now, use a store.

**Ending every session of one user** — after a password change, or from a "sign out everywhere"
button — needs neither strategy's revocation. `@setu-ts/auth-plugin`'s `signIn.sessionStamp` records
a digest of a stamp kept on your user record and compares it on every request, so bumping the stamp
ends all of that user's sessions on the cookie strategy too. See the auth plugin's
[Ending every session of a user](https://setu-ts.dev/docs/auth-sign-in/#ending-every-session-of-a-user).

### Revocation under concurrency

On the store strategy, a sign-out holds against every request that was already in flight.

**What signs out.** `destroy()`, and a `clear()`, `regenerate()` or `setPersistence()` that leaves
no key of your own in a stored session.

**How it holds.** A sign-out writes a marker, `revoked:<id>`, and deletes the row. A regeneration
writes `superseded:<old id>` and a link, `successor:<old id>`, that names the new id.

- A commit writes its row, then reads the markers. When it finds one it deletes its own write and
  sends no cookie.
- A regeneration that finishes after a sign-out is refused too, also when the sign-out happened
  under the id another regeneration had given the session.
- A sign-out follows the link, so it also ends a session that was regenerated while it ran.
- A sign-out by `destroy()` or `clear()` with a cookie that a regeneration has already replaced ends
  the renewed session, until that cookie expires. The request must commit its session, or throw
  after `clear()` and `regenerate()`: one that form CSRF refuses or exempts does not.
- Links are followed for at most 16 regenerations. An older cookie does not end the current session,
  and a request that more than 16 regenerations overtook is refused when it regenerates.

Markers and links expire one second after `maxAge`. A commit whose request loaded the session
`maxAge` or more ago is refused; one that passes that limit while it writes ends the session, or for
a regeneration only its new one. With `rememberMaxAge` set, both limits use it instead. A sign-out
without a stored session writes nothing.

**Parallel copies are not ended.** When requests regenerate one session at once (a double-clicked
sign-in), each gets its own session. A sign-out ends one of them. The others stay valid until they
expire, and their cookies can reach the browser after the sign-out. With three or more, one that
regenerates after the sign-out can stay valid too. With `rolling: true`, a session in use can also
outlive the link from its old id. To end all of a user's sessions, set `signIn.sessionStamp` in
`@setu-ts/auth-plugin` and change the stamp on the user record.

**When the store fails during a sign-out.** The sign-out throws and sends no cookie, so the browser
keeps its own and the user can try again. Its remaining steps are still attempted:

- The session ends when the store accepts either the delete or a write that overwrites the row.
- A session a regeneration had moved to ends too, when the store can read the link to it.
- When the store refuses the marker, a request already in flight can still keep the session.
- When it refuses both the delete and the overwrite, the session stays valid until a sign-out
  succeeds or its row expires. With `restoreRevocationCheck: true` a stored marker ends it too.

A regeneration whose delete fails throws too, and ends only the old id, when the store accepts the
overwrite. When a read fails before the renewal starts, the old session stays valid, unless the
request is a sign-out. A request whose session cannot be loaded fails before its handler runs, so
its session stays valid. The steps run one after another: when the store stops answering after the
load, a sign-out waits for its timeout several times.

A regeneration that fails can also replace the link an earlier one wrote. A sign-out with the old
cookie then misses the session the earlier one moved to; one with that session's own cookie ends it.

**The one window.** A request that _starts_ during a racing commit, between that commit's write and
its marker check, can restore the row for one store round trip. Set `restoreRevocationCheck: true`
to close it: every store-held restore then reads both markers beside the row (two extra keys per
restore, twice for a request authenticated by `auth-plugin`'s session strategy). Use it where no
request after a sign-out may be served signed in (a bank, an admin console). It also covers a
session write the store applies only after a sign-out has finished. It does not end parallel copies:
set `signIn.sessionStamp` for those.

**Where the guarantee holds.** The store must be linearizable (a read sees every write that finished
before it) and must not evict a live key:

| Store                                               | Holds?                                                                                                         |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `store: 'memory'`                                   | Yes (one process)                                                                                              |
| `store: 'cache'` over Redis with `noeviction`       | Yes                                                                                                            |
| `store: 'cache'` over Redis with an evicting policy | No: `volatile-*` and `allkeys-*` policies evict markers; use `noeviction` or a dedicated instance for sessions |
| `store: 'cache'` over cache-plugin's memory cache   | No: it evicts the oldest entry at `maxSize` (default 1000), markers and live sessions alike. Development only  |
| Cloudflare `KvSessionStore` (Workers KV)            | No: KV is eventually consistent, so a marker may be invisible elsewhere for seconds                            |
| Cloudflare `DurableObjectSessionStore`              | Yes                                                                                                            |
| Your own `ISessionStore`                            | When it is linearizable and does not evict                                                                     |

Since 0.15.0 a commit whose row is gone is refused in most cases even when the store lost the
marker, but only the stores marked Yes give the full guarantee. Your own store sees ids of the form
`revoked:<uuid>`, `superseded:<uuid>` and `successor:<uuid>` beside session ids, holding the payload
`{ "__setu_marker": "revoked" }` (or `"superseded"`, with `"next": "<new id>"` when a regeneration
replaced the id), or `{ "__setu_marker": "successor", "next": "<new id>" }` for a link. A session id
whose delete failed holds `"revoked"` or `"superseded"` too, without `next`, so do not use
`__setu_marker` as a session key. The cookie strategy has no row to revoke; `signIn.sessionStamp`
(above) is its answer.

A connection failure of `read`, `write` or `destroy` in your own `ISessionStore` is recognised by
`toBackendFault`. A failure known to come before anything was sent, such as a refused connection,
throws `BackendUnavailableError` (`503`). Any other lost connection or timeout, `ETIMEDOUT`
included, may follow a call that was applied and throws `BackendOutcomeUnknownError` (`504`); a
stopped Redis behind ioredis is usually this one. The original error is the `cause`. Clients see
these statuses when `errorHandler` is registered. An error that carries its own HTTP status, and one
that is not recognised, is thrown unchanged. The plugin sets no time limit on the call, so set one
in your driver.

`store: 'cache'` on Redis answers `503` for every connection failure, lost and timed-out ones
included. Errors from `isHealthy` and `close` are unchanged.

### Concurrent requests

A store commit to a restored session writes this request's changes, not its whole payload
(`storeCommit: 'changes'`, the default): it reads the current row, applies every key this request
set or deleted (or its whole payload after `clear()`), and writes that. A key a concurrent request
wrote survives, and a key it deleted stays deleted; a missing row refuses the commit (since 0.15.0
also with `'snapshot'`, and for a `regenerate()` that no other `regenerate()` overtook). It is not a
transaction: concurrent changes to one key keep the last writer's, and two commits that interleave
between one's read and its write can still lose a key (one store round trip, where a whole-payload
commit loses it for the whole request). A commit that moves the session to a new id (`regenerate()`,
or `setPersistence`) writes its whole payload and refuses later commits that keep the old id, so a
key a concurrent request wrote there is not carried over. `storeCommit: 'snapshot'` writes the
request's whole payload, for an application whose keys must change together. The cookie strategy
always writes the whole payload, so overlapping requests that each change it keep only the last
response's cookie. Keep state that must be updated concurrently out of the session (for example, in
a database with an explicit concurrency strategy).

```typescript
SessionPlugin({ secret, store: 'memory' }); // single process, dev
SessionPlugin({ secret, store: 'cache' }); // over CAPABILITIES.CACHE
SessionPlugin({ secret, store: myOwnStore }); // any ISessionStore
```

**Anonymous sessions stay in the cookie**. On the store strategy, a session holding only the
reserved keys — the form-CSRF token and the tenant binding — is sealed into the cookie and writes no
store row, so a public page rendering a form does not add a row per visitor. The first write of any
other key (signing in) moves the session into the store, and signing out deletes the row again, so a
copy of the signed-in cookie restores nothing. A sign-out is `destroy()`, or a `clear()`,
`regenerate()` or `setPersistence()` that leaves only reserved keys. Deleting the last key with
`delete()` is not one: the session stays in the store, empty. Promotion to the store rotates the
session id, so a copied anonymous cookie can never read the signed-in row. The reserved keys need no
revocation, and the cookie is sealed under the same keys as every other one; under `mode: 'sign'`
the browser can read its own CSRF token, which the form already shows it. Pending sign-in state from
`auth-plugin` (state, nonce, PKCE verifier) is not a reserved key and still goes to the store.

> **`store: 'cache'` shares a blast radius.** Sessions live in the same cache as your application
> data, so a `cache.clear()` from anywhere logs everybody out. Keys are namespaced (`session:` by
> default) so they are identifiable, but a dedicated cache instance is the production
> recommendation.

## Protection modes

```typescript
SessionPlugin({ secret, mode: 'encrypt' }); // default
SessionPlugin({ secret, mode: 'sign', store: 'cache' });
```

- **`'encrypt'`** (default) — AES-256-GCM. The payload is unreadable by the client, and the
  authentication tag means a tampered cookie yields an _empty_ session rather than
  attacker-controlled data.
- **`'sign'`** — HMAC-SHA256 over a readable base64url payload. Integrity only: **anyone holding the
  cookie can read its contents.** Use it with a store, where the cookie carries nothing but an
  opaque id. Do not use it with the cookie strategy for anything you would not put in a URL.

The cookie's base64url segments decode canonically — the alphabet `A-Z a-z 0-9 - _`, no `+`, `/` or
`=` padding, and the spare bits of the last character zero, exactly the encoding the plugin writes.
A segment spelled any other way decodes to the same bytes but is refused like a tampered cookie: the
request gets an empty session, never the value the spelling opens to. The decoder is internal; the
rule is a behaviour, not an export.

## Secret rotation

`secret` takes a list. Index 0 seals new cookies; every entry can still open existing ones, so
rotating does not log everybody out.

```typescript
SessionPlugin({ secret: [newSecret, oldSecret] });
```

Deploy with both, wait longer than `maxAge`, then drop the old one. Each key is addressed by a short
non-secret `kid` carried in the cookie, so opening is a direct lookup rather than a trial over every
key. A comma-separated `SESSION_SECRET` environment variable works the same way.

## Where the secret comes from

Resolved once at startup, in this order:

1. the `secret` option, when given;
2. `CAPABILITIES.SECRETS` (the secrets plugin), under `secretName` — default `SESSION_SECRET`;
3. the same name in configuration through `CAPABILITIES.CONFIG`;
4. the same name in the runtime environment.

The managed, configuration and environment values can hold a comma-separated list. Each entry is
trimmed and empty entries are skipped. The first key seals new cookies and every key can open an
existing cookie. The explicit `secret` option preserves each string exactly.

A missing or under-32-character secret throws `SessionSecretMissingError` during `register()`. That
is deliberate: without the right secret every session is unreadable, and finding out at boot beats
finding out from production traffic.

## Expiry

Cookie `secure` defaults to `true`. Set `cookie: { secure: 'auto' }` when the same deployment serves
local HTTP and proxied HTTPS: it emits `Secure` exactly when `requestOriginOf(ctx).protocol` is
`https`, including on cookie deletion. Register IP security with `trustProxy: true` and your
`trustedProxies` so TLS termination is reflected in that origin. Without IP security it follows
`ctx.request.url`. `false` remains available for local HTTP. `'auto'` with `sameSite: 'none'` throws
at construction because `SameSite=None` forces `Secure` regardless. See
[deployment behind a reverse proxy](https://github.com/setu-ts/setu-ts/blob/main/docs/deployment.md#behind-a-reverse-proxy).

`maxAge` (default `7200` seconds) is enforced from a stamp **inside** the payload, not from the
cookie's `Max-Age` — that attribute is client-controlled, so a server that trusts it has no expiry
at all.

```typescript
SessionPlugin({ secret, maxAge: 3600, rolling: true, idleTimeoutMs: 900_000 });
```

- `rolling: false` (default) — absolute expiry from creation.
- `rolling: true` — every response extends the expiry, so an active user is not logged out
  mid-session.
- `idleTimeoutMs` — expire after this long with no requests, independently of `maxAge`. Any request
  refreshes it, a read-only one included, so setting it re-issues the cookie on every response (and
  rewrites the stored entry on the store strategy) to advance the activity stamp. It does not extend
  absolute expiry — that is `rolling`'s job, and the two compose.

### Remember me

A session can choose its cookie lifetime with `session.setPersistence(mode)`, which `auth-plugin`'s
`signIn({ remember })` calls for you:

- `'remember'` — a persistent cookie: its `Max-Age` and the session's server-side expiry are
  `rememberMaxAge` (seconds, at least `maxAge`). Without `rememberMaxAge` it throws `TypeError`.
- `'browser'` — a cookie without `Max-Age`, which the browser drops when it closes; the server still
  ends the session after `maxAge`.

The choice is sealed into the payload, survives `regenerate()`, and `rolling` extends by the chosen
lifetime. The commit that saves a choice also gives the session a new id, keeping its data and CSRF
token. On the store strategy that refuses the commit of a request that loaded the session earlier
and keeps its id, so it cannot restore the old lifetime (an earlier request that regenerates writes
its own new id and is not refused); on the cookie strategy the last response's cookie wins, as for
any payload. A request that throws saves nothing and keeps the old id. A session that never chooses
keeps the `maxAge` cookie. `clear()` forgets the choice, so the next sign-in on that session starts
again from `maxAge`. With `rememberMaxAge` set, sign-out markers live that long (one store row per
sign-out, two per regeneration), so a sign-out still reaches every request on a remembered session.

```typescript
import { SessionPlugin, getSession } from '@setu-ts/session-plugin';
import type { IRequestContext } from '@setu-ts/common';

declare const ctx: IRequestContext;

SessionPlugin({ secret: 's'.repeat(32), maxAge: 7200, rememberMaxAge: 30 * 24 * 3600 });
getSession(ctx).setPersistence!('remember'); // SessionPlugin implements the optional member
```

## Session fixation

Call `regenerate()` immediately after any privilege change, above all after login. It clears the
form-CSRF token while preserving other data, including the tenant binding. Fetch a fresh token with
`getCsrfToken` after sign-in or MFA promotion before submitting another form:

```typescript
app.router.post('/login', async (ctx) => {
  const session = getSession(ctx);
  session.set('userId', user.id);
  session.regenerate(); // new id; drops the form-CSRF token, keeps other data
  return ctx.response.json({ ok: true });
});
```

Otherwise a session id an attacker planted before authentication carries into the authenticated
session. On the store strategy the superseded entry is deleted, so this is a real revocation rather
than a rename.

When `csrf` is enabled, this `POST` is itself an unsafe method and needs the form token before it
can run — a bare `POST /login` is refused `403` before it can mint a session. See the sequence in
[Form CSRF](#form-csrf): a safe request first, then the mutation carrying the token.

### Start again with `clear()` and `regenerate()`

When you set new values after `clear()`, also call `regenerate()`. `clear()` keeps the session id,
so requests that are already running can still save to the same session. This matters with and
without tenants.

```typescript
app.router.post('/start-again', (ctx) => {
  const session = getSession(ctx);
  session.clear();
  session.regenerate(); // new id: with a `store`, a save to the old one is refused
  session.set('step', 1);
  return ctx.response.json({ ok: true });
});
```

This is not a sign-out: a value is left. With a `store`, a running request that itself calls
`regenerate()` or `setPersistence()` keeps its own separate session. The cookie strategy has no
stored session: the last response's cookie wins.

## Tenant binding

When the application is multi-tenant, a session should stay bound to the tenant it was minted under.
`tenantBinding` (default `true`) does that:

- **Seal.** When a tenant is resolved for the request, the session holds application data and it
  carries no binding yet, the tenant id is written into the session on commit. A sign-in and any
  value you or a plugin store count as application data. An empty session, or one holding only the
  form-CSRF token, is not tied to a tenant, so a visitor can open several tenants' public pages. A
  session is sealed exactly once: a bound session is never re-bound, even if a later request
  resolves a different tenant or its last value is deleted.
- **Compare.** On a later request, the session's tenant is compared with the tenant resolved for
  that request. A mismatch is refused with `403` (`Tenant Mismatch`) before the handler runs.
- **Parallel requests.** With a `store`, a request that finds at commit that another request has
  tied the session to a different tenant does not save its changes and sends no session cookie. A
  sign-out still ends the session, and so does a `regenerate()`, `setPersistence()` or `clear()` in
  a request refused this way. A request without a tenant that loaded a session tied to none keeps
  the tenant another request tied it to meanwhile, also when it calls `regenerate()` itself, unless
  it signs out. Two saves in the same instant can still cross.

The compare runs on **whichever side sees the tenant second**, so the middleware priority the tenant
resolver runs at does not matter: when the tenant is resolved before the session loads (the shipped
resolvers, at the default priority 40) the session middleware compares; when the tenant is resolved
after the session loads (a custom resolver that needs the authenticated principal, at a priority
above 300) the tenant middleware compares the session it finds in `ctx.state`. Both call sites share
one implementation and answer the identical `403`.

One case stays at commit: a tenant written by application code **inside** a handler is seen by
neither middleware before the handler runs. On an unbound session the seal records it and the NEXT
request compares (with a `store`, that commit is refused if another request tied the session to a
different tenant meanwhile); on a bound session it is not re-sealed, so the next request under the
handler's tenant is refused. No middleware can precede the handler's own write, so this is
documented rather than fixed.

When either the session or the request carries no tenant, nothing is compared, so an application
without tenancy is inert. A cookie whose session is gone has no binding to compare either: a
sign-out with a cookie that a `regenerate()` replaced ends the renewed session whatever the
request's tenant. `false` restores the previous behaviour (no seal, no compare).

```typescript
SessionPlugin({ secret, tenantBinding: true }); // default: tie a session with data to its tenant
SessionPlugin({ secret, tenantBinding: false }); // opt out: no seal, no compare
```

## Form CSRF

This is the **synchronizer-token** strategy, and it is a _different mechanism_ from
`http-security-plugin`'s `csrfMiddleware`, not the same feature configured differently:

|                                        | `http-security-plugin`             | this package                 |
| -------------------------------------- | ---------------------------------- | ---------------------------- |
| Mechanism                              | Stateless `Origin`/`Referer` check | Signed token in session data |
| Needs a session                        | No                                 | Yes                          |
| Works for a plain `<Form>` post        | Yes                                | Yes                          |
| Works when `Origin` is absent/stripped | No                                 | Yes                          |
| Per-session token to embed             | No                                 | Yes                          |

A progressive-enhancement `<Form>` post cannot set a custom header, which is why the stateless
middleware's `customHeader` option cannot be driven by one. **Running both together is the intended
arrangement** — the cheap stateless check at priority 270, the token check at 325, after
authentication (300).

```typescript
SessionPlugin({ secret, csrf: {} });
```

Render the token into a hidden field:

```typescript
import { csrfTokenField } from '@setu-ts/session-plugin';

app.router.get('/login', (ctx) => {
  return ctx.response.html(
    `<form method="post">${csrfTokenField(ctx)}<button>Sign in</button></form>`,
  );
});
```

`csrfTokenField` mints the session token on its first call and returns the complete trusted hidden
input. The field name follows your `SessionPlugin` configuration: the form-CSRF middleware publishes
its resolved config, and the helper reads it, so a form rendered by the helper names the field the
verifier checks — a customized `csrf.fieldName` needs NO extra step. An explicit
`csrfTokenField(ctx, { fieldName: 'authenticity_token' })` is an override, for a standalone
`csrfFormMiddleware` on a different name or a custom renderer; with no published config and no
argument (a request the middleware never saw, such as a React Router action), the shared `'_csrf'`
default applies.

Hono's `html` tag escapes interpolated strings. When using it or the view plugin's Hono-backed
engines, mark this helper's generated markup as raw at the application rendering boundary:

```typescript
import { html } from 'hono/html';
import type { IRequestContext } from '@setu-ts/common';
import { csrfTokenField } from '@setu-ts/session-plugin';
import { raw } from '@setu-ts/view-plugin';

// UNCHECKED-EXEMPT: LoginForm takes IRequestContext, so the gate never renders
// it, and raw() wraps csrfTokenField(ctx) — trusted markup that escapes the
// configured field name itself.
const LoginForm = (ctx: IRequestContext) =>
  html`
    <form method="post">${raw(csrfTokenField(ctx))}<button>Sign in</button></form>
  `;
```

The `raw()` call is appropriate only because `csrfTokenField` generates this fixed markup and
escapes the configured field name; do not use it for application-provided form content.

<!-- version:history -->

Options: `fieldName` (default `_csrf`), `headerName` (defaults to `x-csrf-token`, so a `fetch` post
can present the token in that header without further configuration; an explicit name still wins, and
the header is read FIRST, so a client that sends it triggers no body parse at all — including for
`multipart/form-data`, whose FIELD carries the token too since 0.6.0, while a token arriving as a
multipart FILE part is refused (a client chooses freely whether a part carries a `filename`, so a
non-string value never reaches the comparison)), `ignoreMethods` (default `GET`/`HEAD`/`OPTIONS`),
`exclude` (exact paths or regular expressions that skip form CSRF), `exemptBearer` (default `true`)
and `signInPage` (below). `exclude` is only for a surface no browser session ever reaches — a
separately mounted machine surface such as Connect/gRPC, or an unauthenticated machine endpoint such
as a webhook receiver — never use it for an application form route.

**A form sent after the session ended** is answered `403`. With `signInPage: '/login'` (0.15.0) the
browser goes to that page instead, with `303`:

```typescript
import { SessionPlugin } from '@setu-ts/session-plugin';

declare const secret: string;
export const sessions = SessionPlugin({ secret, csrf: { signInPage: '/login' } });
```

It applies when a browser sent the form, with or without React Router's client, and its session
expired or was ended, for example by a password reset. A visitor who has opened another page since,
and so has a new anonymous session, is sent there too. What the visitor typed is lost. A wrong token
in a session that holds application data, a `fetch` call and an API client's JSON request keep the
`403`. If the sign-in page only reloads when you submit it, the browser keeps no session cookie: it
blocks cookies, or the site is on plain HTTP while `cookie.secure` is `true`. When the form posts to
the sign-in page's own address, the plugin logs one `warn` that says so. The value is a same-origin
absolute path of at most 256 characters; anything else is refused when the plugin is built. The
redirect shows that the session was missing, which the `403` hides.

<!-- version:history -->

**A header-authenticated API beside forms needs no exclusion**. Header credentials, including
`Authorization: Bearer <token>` and `X-API-Key`, skip form CSRF when a header-credential strategy
authenticated the request AND it restored no session — the session is new — so a JWT- or
API-token-authenticated JSON route in the same application reaches its guard rather than answering
`403`. That is safe because a browser never attaches these credentials by itself, and a page on
another origin cannot add an `Authorization` or `X-API-Key` header without a CORS preflight your
server approves. The exemption is decided by the credential that authenticated the request AND the
session it restored, not by the header's presence: the form check runs at 325, after authentication
(300), and reads the credential source recorded and the session `session-plugin` parks. A request
carrying a valid session cookie must present a CSRF token even with a valid bearer token, because
the handler would otherwise act on that browser's session — an origin CORS lets send credentials can
send its own valid bearer token beside the victim's cookie, authenticating as the attacker while the
session middleware restored the victim's session. A non-browser API client sends no session cookie,
so its new session keeps the exemption; a junk bearer header beside a session cookie is still
verified, and an unauthenticated bearer header is verified too (it fails closed when the session or
the credential source is missing). `Basic` credentials are NOT exempt, because browsers re-send
cached Basic credentials automatically. Any present non-Bearer `Authorization` prevents exemption,
even beside an authenticated `X-API-Key`. `exemptBearer: false` verifies every unsafe request, the
behaviour before 0.10.0. A request the bearer rule exempts also gets no browser session: whatever
its handler writes to the session is not committed and no `Set-Cookie` is sent, so it cannot plant a
session in a browser whose cookie no longer restores. **This holds even on a path listed in
`csrf.exclude`**: the header-credential rule is checked first, so a bearer-to-cookie or
API-key-to-cookie exchange login route with a new session issues no cookie and logs nothing. For
such a route set `exemptBearer: false`, which permits the exchange session to commit.

API-key validators must return `null` for malformed or unknown keys. A thrown validation error now
becomes 503 with `errorHandler()` instead of an anonymous 401. Check key format and return `null`
before querying. The logged error names only the validator failure's class, never its text, so a
driver error that echoes the key does not write it to the error log; log the fault inside `validate`
if you need its text.

<!-- version:history -->

**An endpoint with its own browser protection can opt out in-process** (0.13.0). Middleware that
runs before form CSRF (priority 325) may set `ctx.state.set(CSRF_EXEMPT_STATE_KEY, true)` (from
`@setu-ts/common`) for a request it owns. Only the boolean `true` exempts. Like the bearer rule, the
exempted request commits no session and sends no `Set-Cookie`. `McpPlugin` uses it for `POST` on its
own path, which checks `Origin` against `allowedOrigins` itself, so an MCP client's first anonymous
call gets the `401` discovery challenge instead of a CSRF `403`. Set it only for an exact route that
enforces its own cross-site rule, never from anything the request carries.

### What `SameSite` does not separate

`cookie.sameSite` defaults to `'lax'`, which is a real defence and a commonly misread one. It is
evaluated against the **site** — scheme plus registrable domain — and **a port is not part of a
site**. So `http://127.0.0.1:5300` and `http://127.0.0.1:5301` are same-site, and the session cookie
rides a subresource request between them exactly as it would within one application. `localhost` and
`127.0.0.1` ARE different sites; two ports on either are not.

That matters because `ignoreMethods` exempts `GET`/`HEAD`/`OPTIONS` from form CSRF, which is right:
the web's rule is that those methods are safe (RFC 9110), so a token on them is not standard
practice. The two rules are individually correct and meet at one assumption — **that your GET
handlers have no side effects.** A GET that mutates is reachable from any co-hosted application,
with the session cookie attached, through nothing more than an `<img>` tag; neither `SameSite=Lax`
nor form CSRF stands between them, and measured, such a request lands.

This is the ordinary shape of a development machine, of a shared corporate domain, and of any
deployment where a second service answers on another port of the same name. Two things follow:

- Keep every `GET` free of side effects. If one must mutate, make it a `POST` so form CSRF covers
  it, rather than adding it to a token check.
- Do not read "`SameSite=Lax` by default" as isolation from another port — and do not reach for a
  cookie prefix to get it. **Cookies are not scoped by port at all** (RFC 6265 §8.5), so a service
  on another port of the same host receives the cookie whatever attributes it carries. `__Host-` is
  still worth setting for what it DOES do — it requires `Secure`, forbids `Domain`, and pins
  `Path=/`, which stops a sibling SUBDOMAIN from setting or reading the cookie — but that is a
  subdomain boundary, not a port one, and `__Secure-` is weaker still. Real separation at the host
  level means a distinct hostname or registrable domain; short of that, only application-level
  authorization on each request, or running the two services where they cannot share a host name,
  keeps them apart.

### The sequence: safe request, then mutation

`csrfFormMiddleware` verifies every method outside `ignoreMethods` — including the endpoint that
establishes the session — and that is the right design: an exemption for `/login` would be a hole.
The consequence is that the token must be minted by a **safe** request before the mutation that
needs it:

1. A safe request (the `GET /login` above) creates the session and mints the token via
   `getCsrfToken(ctx)`; the token is committed with that response's cookie.
2. The mutation presents the cookie **and** the token — in the form field for a `<Form>` post, or in
   the `x-csrf-token` header for a `fetch` post.

A bare `POST /login` with no prior request is refused `403` by design: the token lives in the
session that does not exist yet. This is correct CSRF practice for a rendered form, and it is the
sequence an API client must follow when `csrf` is enabled.

To validate inside a handler or a React Router action instead of via middleware, call the same
function the middleware uses:

```typescript
import { verifyCsrfToken } from '@setu-ts/session-plugin';

await verifyCsrfToken(ctx); // throws CsrfTokenMismatchError
```

## React Router

The session reaches loaders and actions through the SSR plugin's existing `populateLoadContext` hook
— no plugin imports another:

```typescript
ReactRouterPlugin({
  serverBuildPath: new URL('./build/server/index.js', import.meta.url).href,
  populateLoadContext: (ctx, context) => {
    context.set(sessionContext, getSession(ctx));
  },
});
```

`getSession(ctx)` is the single accessor, so a loader and a handler see the identical session
object.

## Caching

A shared cache (a CDN, a reverse proxy, `cacheMiddleware`) must never store a page tied to one
visitor. The session middleware marks such a response `Cache-Control: private, no-store` with
`Vary: Cookie` when any of these holds:

- the request restored a session holding application data (a signed-in visitor, or one carrying
  application keys): `Cache-Control: private, no-store` is set before the handler runs, so a session
  read late, an error page, and a cache registered inside the session middleware all see it, and
  `Vary: Cookie` follows at the first application read or after the handler (an error page carries
  the `Cache-Control` alone);
- the response carries the session cookie (a written commit or a destroy): marked at the first
  application write, which also sets `PER_VISITOR_RESPONSE_STATE_KEY` (`@setu-ts/common`) on the
  request, so `cacheMiddleware` inside the session middleware does not store it even when the
  handler then sets `public`;
- a CSRF token was read (`getCsrfToken`, `csrfTokenField`): marked at the read, which also sets
  `PER_VISITOR_RESPONSE_STATE_KEY`, as does a read of a restored session holding application data.

A response that only _read_ the session for an anonymous visitor is the anonymous variant of a page:
it gets `Vary: Cookie` alone, and the read sets `COOKIE_DEPENDENT_RESPONSE_STATE_KEY`
(`@setu-ts/common`), so `cacheMiddleware` keeps it apart from visitors with cookies even when the
handler replaces that `Vary`. What counts as a read:

| Read                                                                   | Counts |
| ---------------------------------------------------------------------- | ------ |
| `get`, `has` or `toJSON()` of an application key                       | Yes    |
| The tenant-binding compare and the CSRF token check (reserved keys)    | No     |
| `fromHeaders` (an auth strategy, a WebSocket handler): a separate view | No     |

A page that touches no session, for a visitor with no session data, is not marked and stays
cacheable. The tenant-mismatch `403` is answered `private, no-store`.

**An application that caches a page deliberately** sets its own `Cache-Control` (a React Router
route's `headers` export, or `ctx.response.header(...)`) after the handler's first session write or
CSRF token read, since either one writes `private, no-store` over an earlier directive that is not
shared-cacheable (`private, max-age=3600` included). The plugin then keeps it, except that no
directive can make a session cookie safe to share:

- a commit that writes application data, regenerates or destroys turns a shared-cacheable directive
  into `private, no-store`;
- on a shared-cacheable response, a commit that would only refresh the expiry (`rolling`,
  `idleTimeoutMs`) or store a new session's reserved keys (a CSRF mint) is skipped, so a public
  asset stays public;
- a public asset fetched by a signed-in visitor keeps the directive its handler sets and gets no
  `Vary: Cookie`. A directive set by an outer middleware (below priority 260) before `next()` is a
  default for every visitor and is replaced by `private, no-store` for a signed-in one before the
  handler runs; set `public` in the handler, or in a middleware inside the session middleware, to
  keep it.

The plugin cannot see who a page was rendered for when it reads `ctx.request.user` rather than the
session: `auth-plugin`'s session strategy restores the principal through `fromHeaders`, which counts
as no read. Such a page with an explicit `public` directive keeps it with no `Vary: Cookie` and no
warning, exactly like a public asset. Never mark a route behind `requireAuth()` `public`.

So a page you mark `public` gets no session cookie for a new visitor's CSRF token or a `rolling`
refresh: a form on such a page fails CSRF on submit. Do not mark a page carrying a form `public`.

When it keeps a shared-cacheable directive on a response that read a CSRF token, or that a signed-in
visitor's request read the session for, it logs one `warn` per route:
`session-plugin: a per-visitor response carries a shared-cacheable Cache-Control set by the application`,
with `{ method, route, signal }`. `route` is the path with each route parameter replaced by its name
(`/orders/:id`), cut to 200 characters; no path value, query, id or cookie is logged. After 1,000
routes one line says further warnings are suppressed.

The recipe: cache the anonymous variant with `public, s-maxage=…` only when no session was restored
(it still carries `Vary: Cookie`, so a CDN keys it apart and `cacheMiddleware` serves it only to
requests carrying no cookie); read the CSRF token in a loader rather than in deferred data; register
`cacheMiddleware` outside the session middleware where possible.

**A missing asset starts no session.** A new session holding only reserved keys is not committed on
a `404` to a request that is not a document navigation (`Sec-Fetch-Dest: document`, or, without
`Sec-Fetch-Dest`, an `Accept` with an explicit positive-quality `text/html` range). Application data
written during the request still commits.

**Other packages reading the token.** The form-CSRF middleware publishes a frozen `ICsrfTokenAccess`
(`@setu-ts/common`) under `CSRF_TOKEN_ACCESS_STATE_KEY`: the configured `headerName` and
`fieldName`, and `tokenForExistingSession()`, which returns the token of a session the request
restored (minting it if absent) and `undefined` otherwise, so it never starts a session. Swagger
UI's token route in `@setu-ts/openapi-plugin` reads it, and `idempotent()` leaves the field out when
it compares forms.

## Middleware priorities

| Priority | Middleware           | Why there                                                                                                                                                                    |
| -------- | -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 260      | `sessionMiddleware`  | After CORS (38) and request size (180), before auth (300)                                                                                                                    |
| 325      | `csrfFormMiddleware` | After the session loads (260) and after authentication (300), before authorization (350): the bearer exemption reads the credential source recorded and the session it parks |

Session sits below authentication so an auth strategy can read it. Anything that reads the session
must run at a priority **above** 260, or `getSession` throws `SessionMiddlewareMissingError`.

## Options

| Option                   | Default          | Notes                                                                                                                                                                                                                                                                                      |
| ------------------------ | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `secret`                 | resolved         | `string` or rotation list; index 0 seals                                                                                                                                                                                                                                                   |
| `secretName`             | `SESSION_SECRET` | Looked up in the secrets manager, configuration, then the environment                                                                                                                                                                                                                      |
| `mode`                   | `'encrypt'`      | `'sign'` exposes its payload                                                                                                                                                                                                                                                               |
| `store`                  | —                | `'memory'`, `'cache'`, or an `ISessionStore`                                                                                                                                                                                                                                               |
| `maxAge`                 | `7200`           | Seconds; also the cookie's `Max-Age`                                                                                                                                                                                                                                                       |
| `rememberMaxAge`         | —                | Seconds, at least `maxAge`: lifetime and `Max-Age` of a session that chose `'remember'`; without it `'remember'` throws                                                                                                                                                                    |
| `rolling`                | `false`          | Re-issue on every response                                                                                                                                                                                                                                                                 |
| `idleTimeoutMs`          | —                | No-request expiry; any request refreshes it, so it commits every response                                                                                                                                                                                                                  |
| `maxCookieBytes`         | `4096`           | Throws `SessionTooLargeError` rather than dropping silently                                                                                                                                                                                                                                |
| `cookie.name`            | `setu_session`   | Renamed from `hono_session`; pin the old name to preserve in-flight sessions                                                                                                                                                                                                               |
| `cookie.path`            | `/`              |                                                                                                                                                                                                                                                                                            |
| `cookie.domain`          | —                | Omitted means a host-only cookie                                                                                                                                                                                                                                                           |
| `cookie.sameSite`        | `'lax'`          | `'none'` forces `Secure`                                                                                                                                                                                                                                                                   |
| `cookie.secure`          | `true`           | `boolean \| 'auto'`; auto follows the trusted protocol and conflicts with `sameSite: 'none'`                                                                                                                                                                                               |
| `cookie.httpOnly`        | `true`           |                                                                                                                                                                                                                                                                                            |
| `csrf`                   | —                | Presence enables form CSRF                                                                                                                                                                                                                                                                 |
| `csrf.exemptBearer`      | `true`           | Only header credentials (Bearer or X-API-Key) with no non-Bearer Authorization that a header-credential strategy authenticated AND that restored no session (a new session) skips form CSRF; a valid session cookie still needs a token even with a valid bearer token; `Basic` never does |
| `csrf.signInPage`        | —                | Page a browser is sent to, with `303`, when it submits a form without a live session (0.15.0)                                                                                                                                                                                              |
| `tenantBinding`          | `true`           | Tie a session that holds application data to its tenant, and refuse it under another                                                                                                                                                                                                       |
| `storeCommit`            | `'changes'`      | Store strategy only: `'changes'` writes this request's changes onto the current row; `'snapshot'` writes its whole payload. A `TypeError` without `store`                                                                                                                                  |
| `restoreRevocationCheck` | `false`          | Store strategy only: read the revocation markers on every store-held restore, closing the one-round-trip window. A `TypeError` without `store`                                                                                                                                             |

Cookie settings that cannot work are refused at start: a name, domain or path a cookie cannot carry,
a `__Host-` name without `Secure`, with a domain or with a path other than `/`, and a `__Secure-`
name without `Secure`. So are a `csrf.headerName` that is not an HTTP header name and a `maxAge` too
large to count in milliseconds.

## Health

The `session` indicator reports `{ strategy, mode, keys, store }` and goes `down` when a configured
store reports unhealthy — the one session failure that is invisible from outside, since cookies keep
arriving while every session reads as absent.

## HTML navigation and cache marking

When classifying a request as HTML navigation from `Accept`, the session middleware requires an
explicit `text/html` range with positive quality. Wildcards alone and malformed ranges do not opt
into HTML cache marking.

## Exports

| Export                          | Kind      |
| ------------------------------- | --------- |
| `csrfFormMiddleware`            | function  |
| `csrfTokenField`                | function  |
| `getCsrfToken`                  | function  |
| `getSession`                    | function  |
| `sessionMiddleware`             | function  |
| `SessionPlugin`                 | function  |
| `verifyCsrfToken`               | function  |
| `CacheSessionStore`             | class     |
| `CsrfTokenMismatchError`        | class     |
| `MemorySessionStore`            | class     |
| `SessionMiddlewareMissingError` | class     |
| `SessionSecretMissingError`     | class     |
| `SessionService`                | class     |
| `SessionTooLargeError`          | class     |
| `CSRF_CONFIG_STATE_KEY`         | const     |
| `CSRF_SESSION_KEY`              | const     |
| `CacheSessionStoreOptions`      | interface |
| `CsrfFormOptions`               | interface |
| `MemorySessionStoreDeps`        | interface |
| `PublishedCsrfConfig`           | interface |
| `SessionCommitPolicy`           | interface |
| `SessionCookieOptions`          | interface |
| `SessionPluginOptions`          | interface |
| `SessionServiceDeps`            | interface |
| `SessionCommitOutcome`          | type      |
| `SessionMode`                   | type      |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.

## Documentation

- [PUBLIC_API.md](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#sessionplugin-setu-tssession-plugin)
- [ARCHITECTURE.md](https://github.com/setu-ts/setu-ts/blob/main/ARCHITECTURE.md)

## License

MIT

## Readiness and dependency outages

A cache-backed session inherits `CacheStoreUnavailableError` from Redis cache operations. With
`errorHandler`, an outage answers 503 with value-free cache detail; the original driver failure
stays in `cause`. A connection failure in your own `ISessionStore` answers `503` when it was refused
and `504` when the call may have been applied. Cookie-only sessions are unchanged.

A Redis that stops answering holds every request with a session cookie, public pages included, until
the cache's `commandTimeoutMs` ends the call: 15 seconds by default. Lower it on the `CachePlugin`
that holds the sessions, for example to 2 seconds:

```typescript
import { CachePlugin } from '@setu-ts/cache-plugin';

export const cache = CachePlugin({
  store: 'redis',
  options: { url: 'redis://localhost:6379', commandTimeoutMs: 2_000 },
});
```

The `503` has no `Retry-After` of its own. To send one, set it in the error handler:

```typescript
import { errorHandler } from '@setu-ts/exceptions';

export const errors = errorHandler({
  respond(error, ctx) {
    if (error.statusCode === 503) ctx.response.header('Retry-After', '5');
    return undefined; // the configured format writes the body
  },
});
```
