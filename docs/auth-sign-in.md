# Auth: signing users in

How `@setu-ts/auth-plugin` signs a user in: password and outside-provider sign-in, SAML 2.0, TOTP
multi-factor, passkeys, and the password-reset and email-verification flows. The
[package README](../packages/auth-plugin/README.md) covers installation, strategies, RBAC, guards
and the options table.

## Signing a user in

`issuers` accepts a token some other client obtained. `signIn` makes **this application** the
client: it sends the user to an outside provider (Google, Microsoft Entra ID, GitHub, Keycloak) over
the OAuth 2.0 authorization-code flow with PKCE, and comes back with a session the rest of the
application recognises. It requires `SessionPlugin`, and `register()` refuses to start without it.

Configuring `signIn` does three things:

- registers `IAuthSessionService` under `CAPABILITIES.AUTH_SESSION` — the ONE place that records
  "this session is signed in as this principal";
- adds an internal `auth-session` strategy after the `session` strategy, so a signed-in session
  authenticates every later request through the global authentication middleware with no
  hand-written middleware; the principal carries `claims.amr` from the recorded methods (RFC 8176),
  overwriting any `amr` the stored principal held;
- registers, per `oidc`/`oauth2` provider, `GET <basePath>/<name>/login` and
  `GET <basePath>/<name>/callback`, and one `POST <basePath>/logout` (`basePath` defaults to
  `/auth`); a `saml` provider gets its own three routes — see
  [SAML 2.0 single sign-on](#saml-20-single-sign-on).

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { SessionPlugin } from '@setu-ts/session-plugin';
import { AuthPlugin } from '@setu-ts/auth-plugin';

const app = createApplication({
  plugins: [
    RuntimePlugin(),
    SessionPlugin({ store: 'memory' }), // SESSION_SECRET from secrets, config or env
    AuthPlugin({
      signIn: {
        providers: [
          {
            kind: 'oidc',
            name: 'keycloak',
            issuer: 'https://id.example.com/realms/acme',
            clientId: 'web',
            clientSecret: 'from-your-secret-store',
            scopes: ['openid', 'profile', 'email'],
            redirectUri: 'https://app.example.com/auth/keycloak/callback',
            // Namespaced: `sub` is unique only within its issuer.
            toPrincipal: (claims) =>
              typeof claims.sub === 'string' ? { id: `keycloak|${claims.sub}` } : null,
            rpInitiatedLogout: { postLogoutRedirectUri: 'https://app.example.com/' },
          },
          {
            // GitHub issues no ID token: the profile comes from a userinfo endpoint.
            kind: 'oauth2',
            name: 'github',
            clientId: 'Iv1.abc',
            clientSecret: 'from-your-secret-store',
            tokenEndpointAuth: 'client_secret_post',
            scopes: ['read:user'],
            authorizationEndpoint: 'https://github.com/login/oauth/authorize',
            tokenEndpoint: 'https://github.com/login/oauth/access_token',
            userinfoEndpoint: 'https://api.github.com/user',
            redirectUri: 'https://app.example.com/auth/github/callback',
            // GitHub's `id` is a number; the principal's id is text.
            toPrincipal: (profile) =>
              typeof profile.id === 'number' ? { id: `github|${profile.id}` } : null,
          },
        ],
      },
    }),
  ],
});
```

A link to `/auth/keycloak/login?returnTo=/orders` starts a sign-in and lands on `/orders`
afterwards.

- **Login** mints `state` and a PKCE verifier (32 random bytes each, S256 challenge) and, for
  `oidc`, a `nonce`, stores them in the user's OWN session (at most three attempts, ten minutes
  each), and redirects to the provider. PKCE is sent for every provider, confidential clients
  included. `returnTo` is kept only when it is a same-origin path — one leading `/`, no `\`, no
  scheme, no control character, at most 256 bytes with non-ASCII percent-encoded — and otherwise
  becomes `/`; it is stored at login and never read from the callback URL, so the redirect after
  sign-in cannot be steered. When the provider's discovery document cannot be read, login answers
  `503` `provider-unavailable` rather than redirecting to an endpoint it never read, and logs
  `auth-plugin: signIn['<provider>'] provider unavailable (<reason>)` at `warn` on the first or a
  changed reason and at `debug` on a repeat — so a persistent outage cannot flood the log from an
  unauthenticated route.
- **Callback** refuses — `401`, or a redirect to `failureRedirect` with `?error=<code>` — with one
  of four fixed codes: `provider-denied` (the provider reported an error), `state-invalid` (unknown,
  replayed, expired, issued for another provider, or an RFC 9207 `iss` that names another issuer or
  is missing although the provider's discovery document announces it), `exchange-failed` (no code,
  the token endpoint refused it, or the ID token failed verification), and `profile-unavailable`
  (the `oauth2` userinfo endpoint refused, or its answer is not a profile). A fifth code,
  `provider-unavailable`, says that the sign-in could not be decided, and answers `503` instead of
  `401` (see [When a sign-in cannot be decided](#when-a-sign-in-cannot-be-decided)). Nothing the
  provider said reaches a URL, a body or a log line, and every refusal is written in the
  application's configured error format. The attempt is consumed before the code is exchanged, so a
  replayed callback fails, and the provider's `error` is read only after `state` matched. An `oidc`
  ID token is verified by the same verifier as `issuers` — discovery-checked keys, `iss` exact,
  `aud` containing `clientId` and, with several audiences, `azp` equal to `clientId` — its `nonce`
  must match the attempt, and it must have a `sub`. `toPrincipal` returning `null` answers `403`
  `principal-refused`.
- **Sign-in** records the principal with `methods: ['fed']` and **regenerates the session id**, so a
  session id planted before authentication does not survive into the authenticated session. Provider
  tokens are handed to `onTokens` and stored nowhere else.
- **Cookies.** The callback needs the session cookie on the provider's cross-site redirect, a
  top-level `GET`, which `SameSite=Lax` (the session default) and `None` send and `Strict` does not:
  with `sameSite: 'strict'` every callback fails closed as `state-invalid`.

**Signing in without a provider.** `signIn: { providers: [] }` is a password-only sign-in: there are
no provider routes, and `signIn` still supplies the auth-session capability, the per-request
`refreshPrincipal` and `sessionStamp` checks, and the logout route. A password login records its
principal through the same contract, so it authenticates exactly as a federated one does, and
`safeReturnTo` validates the `returnTo` that `requireAuth({ signInPage })` sent:

```typescript
import { CAPABILITIES } from '@setu-ts/common';
import type { IAuthService, IAuthSessionService } from '@setu-ts/common';
import { safeReturnTo } from '@setu-ts/auth-plugin';

app.router.post('/login', async (ctx) => {
  const { username, password } = await ctx.request.json<{ username: string; password: string }>();
  const auth = ctx.services.get<IAuthService>(CAPABILITIES.AUTH);
  // Pass the request: under multi-tenancy, local.verify scopes the lookup by request.tenant.
  const principal = await auth.verifyCredentials(
    { identifier: username, secret: password },
    ctx.request,
  );
  if (!principal) {
    return ctx.response.status(401).json({ error: 'Invalid credentials' });
  }
  const authSession = ctx.services.get<IAuthSessionService>(CAPABILITIES.AUTH_SESSION);
  await authSession.signIn(ctx, principal, { methods: ['pwd'] });
  return ctx.response.redirect(safeReturnTo(ctx.query.returnTo), 303);
});
```

Pass only the fields the session needs, such as `{ id: user.id }`. `signIn` copies a plain object's
own enumerable fields, so keep the user row and its password hash out of the session.

This route reads a JSON body. Under `SessionPlugin({ csrf })` an unsafe request without a valid
token answers `403`, so a JSON client sends the token in the `x-csrf-token` header, and a form posts
it in the `_csrf` field.

`verifyCredentials` calls your `local.verify`. Pass the hasher the stored hash even when there is no
such user: `verify` then does the same work and answers `false`, so both answers take the same time.
`local.verify` has no time limit of its own; give a slow lookup there one. A failure of the callback
is answered like a TOTP store failure: 503 when it is known that nothing was sent, such as a refused
connection, and 504 for any other lost connection or timeout, because the call may have been
applied. See [Multi-Factor Authentication (TOTP)](#multi-factor-authentication-totp).

```typescript
import { AuthPlugin, PasswordHasher } from '@setu-ts/auth-plugin';
import { createRuntimeServices } from '@setu-ts/runtime';

declare const users: {
  findByEmail(email: string): Promise<{ id: string; passwordHash: string } | null>;
  // Saves the new hash only while the stored one is still `from`.
  replacePasswordHash(id: string, from: string, to: string): Promise<void>;
};

const hasher = new PasswordHasher(createRuntimeServices());

AuthPlugin({
  signIn: { providers: [] },
  local: {
    verify: async (email, password) => {
      const user = await users.findByEmail(email);
      const ok = await hasher.verify(user?.passwordHash, password);
      if (user === null || !ok) return null;
      // A hash of another algorithm or a lower cost is replaced now.
      if (hasher.needsRehash(user.passwordHash)) {
        const fresh = await hasher.hash(password);
        await users.replacePasswordHash(user.id, user.passwordHash, fresh);
      }
      return { id: user.id };
    },
  },
});
```

New hashes use scrypt. Allow 100 characters for a stored hash: a scrypt hash takes 83, and a PBKDF2
hash of an earlier version 80 to 82.

The time is the same only when every stored hash has the configured algorithm and cost, so replace
older hashes as shown.
[Limit sign-in attempts for one account](./auth-limits-events.md#limit-sign-in-attempts-for-one-account)
shows the rate limits for this route.

**Logging out.** `POST /auth/logout` ends the local session and redirects to `/` — or, for the one
`oidc` provider that sets `rpInitiatedLogout`, when the session signed in through that provider, to
its advertised end-session endpoint with `client_id` and `post_logout_redirect_uri`. A password
sign-in, a sign-in through another provider, or an anonymous request ends the local session only. It
is a `POST` so form CSRF applies when configured, so the logout form carries the token field;
without it every logout answers `403`:

```typescript
import { csrfTokenField } from '@setu-ts/session-plugin';

app.router.get('/account', (ctx) =>
  ctx.response.html(
    `<form method="post" action="/auth/logout">${csrfTokenField(ctx)}` +
      `<button>Sign out</button></form>`,
  ),
);
```

- **A `form-action` CSP directive must name the provider.** CSP Level 3 applies `form-action` to the
  redirect that follows the form's `POST`, and Chromium enforces it, so under `form-action 'self'`
  the redirect to the provider's end-session endpoint is blocked: the local session ends, but the
  provider's does not. Add the end-session endpoint's origin to `formAction` (for example
  `formAction: "'self' https://login.example.com"`), and the origin of `postLogoutRedirectUri` too
  when it is not this application's own and the provider redirects straight back: that redirect is
  checked as well.
- **What sign-out revokes depends on the session strategy.** With `SessionPlugin({ store })` the
  stored entry is deleted, so a cookie copied before sign-out stops authenticating at once. With the
  default encrypted-cookie strategy nothing server-side exists to delete, and a copied cookie keeps
  authenticating until its `maxAge`. Use the store strategy wherever sign-out must be a revocation.
- **`idTokenHint: true`** stores the ID token at sign-in and sends it as `id_token_hint`, which lets
  a provider end its session without a confirmation page. An ID token routinely runs to kilobytes,
  and past the session cookie's 4096-byte budget the session plugin throws at commit — breaking the
  sign-in, not the logout — so pair it with the store strategy.
- **A stored principal is a snapshot.** Roles revoked after sign-in stay in force until the session
  ends. `signIn.refreshPrincipal(stored)` re-reads it on every request: return the current
  principal, or `null` to make the request anonymous. It runs per request, so it is opt-in; a
  re-read returning another user's `id` is treated as anonymous. One that throws or takes longer
  than five seconds has decided nothing: the request has no user, a route that needs one answers
  `503`, and the session keeps its record. The stale snapshot is never used. The request gets a copy
  of what the re-read returns: the `IPrincipal` fields (`id`, `roles`, `permissions`, `scopes`,
  `actor`, `claims`), each read once even when it is a getter (a throwing getter counts as a
  throwing re-read), plus — for a plain object only — its own enumerable string- and symbol-keyed
  properties (an accessor is copied as the value it returned). Nothing else is kept: not a class
  instance's internals or methods, not non-enumerable extras. The `id` must be text, so turn a
  numeric key into one with `String(user.id)`. An app that needs the original object keeps its own
  reference to it by `id`. The principal given to `IAuthSessionService.signIn` is stored as JSON, so
  give it a plain object.
- **Ending every session of one user** is `signIn.sessionStamp` (else `accounts.sessionStamp`) — see
  below.
- **`IAuthSessionService.current(ctx)` reads the stored snapshot without re-checking it.** Use
  `ctx.request.user` for authorization. A reader fault or `refreshPrincipal` refusal can leave the
  snapshot present while this request is anonymous; a definite stamp mismatch deletes the auth
  record, so subsequent snapshot reads return null. The plugin's passkey registration uses the
  verified read and applies the same mismatch revocation.

### When a sign-in cannot be decided

Since 0.15.0, a sign-in that nobody could decide answers `503` `provider-unavailable`. The callback
and the SAML ACS redirect to `failureRedirect` with `?error=provider-unavailable` instead when it is
set; the login route always answers `503`. It says nothing about the person signing in, so tell them
to try again. It happens when:

- the provider, its discovery document or its keys do not answer within their time limit, its token
  or userinfo endpoint answers `408`, `429` or a `5xx`, or it sends the browser back with
  `error=server_error` or `error=temporarily_unavailable`;
- a SAML provider's `store` fails;
- the application's `toPrincipal`, `sessionStamp` or `mfa.required` throws or takes longer than five
  seconds, or `mfa.required` answers neither `true` nor `false`.

So let a database error leave `toPrincipal`, and return `null` only to refuse the user. A
`toPrincipal` that answers with a user that cannot be used, such as one with an empty `id`, throws
`InvalidPrincipalError`, which `errorHandler` answers with `500`. An application that calls
`IAuthSessionService.signIn` itself gets the same errors: the one for a failed `sessionStamp` or
`mfa.required` carries the `503`, and nothing is recorded.

### In the full-stack template

`setu add auth --sign-in` writes the ready-made password sign-in:

```bash
setu add auth --sign-in
```

It writes:

- `src/database/user-table.ts` — the users table (`id`, `email` unique, `passwordHash`,
  `createdAt`), exported at the end of `src/database/schema.ts`.
- `src/modules/account/` — the address normalizer, the sign-in service the login page calls, the
  session-stamp reader, and the module's token and index.
- `src/modules/account/add-user.ts`, and the `user:add` script entry in the manifest.
- the pages and guards: `app/routes/_auth/login.tsx`, `app/routes/_app/logout.tsx`,
  `app/routes/_app/_index.tsx`, `app/server/require-user.server.ts`,
  `src/shared/require-signed-in.ts`, and `test/support/sign-in.ts`.
- the `auth` and `pagePolicies` wiring in `setu.config.ts`, `@setu-ts/auth-plugin` beside its peers
  in the manifest's dependencies.

Run `setu add database --type drizzle` first
([all requirements](./cli-add.md#ready-made-sign-in-setu-add-auth---sign-in)). If one is missing, or
you edited a file it replaces, the command says so and writes nothing. Afterwards, run the install
command it prints, then:

1. `db:generate` writes the users table's migration, and `db:migrate` applies it.
2. `user:add you@example.com` creates the first user; it asks for the password.

The application adds the rest itself: registration, password rules, password reset, roles, more user
fields, and a limit per email, which can lock an owner out.

#### The login limit

The generated `pagePolicies` entry allows 20 posts to the login page's action in 15 minutes. A
signed-out caller counts by address, a signed-in one by user. The count lives in this process: run
one process, or give the middleware a shared store, `store: new RedisRateLimitStore(…)` — see
[rate limiting](./auth-limits-events.md#rate-limiting).

Behind a proxy every caller shares the proxy's count, so one visitor can block sign-in for everyone
for 15 minutes. Put your proxies' own addresses in `TRUSTED_PROXIES`, which the scaffold's dotenv
file lists, so the request's address is the client's one — see
[behind a reverse proxy](./deployment.md#behind-a-reverse-proxy).

#### Sessions end when a user or a password goes

The generated `auth` arm sets `signIn.sessionStamp` from the stored password hash, read in
`src/modules/account/session-stamp.ts`. Deleting a user or changing a password ends that user's
sessions.

- It costs one database read for each request of a signed-in user.
- While the database does not answer, a page or route that needs a user answers 503, and any other
  shows the visitor as signed out. The session is kept. The login form itself answers 500 then: any
  fault in a page action reaches the page's error boundary ([Pages](./pages.md)).
- Signing in with a stored hash of another algorithm or a lower cost writes a fresh one. That ends
  the user's other sessions once; the session this sign-in creates stays.
- On a password change page, sign the user in again afterwards, or their own session ends too. The
  recipe is under [Ending every session of a user](#ending-every-session-of-a-user).
- A sign-in that is being checked while the password changes can still start a session. Change the
  password again to end it.
- To switch the check off, delete the `sessionStamp` setting and its import from `setu.config.ts`.

#### Add a field to the user table

Add one line to the table in `src/database/user-table.ts`, then run `db:generate` and `db:migrate`.
On SQLite the line is the same; keep the rest of your file as it is:

```typescript
import { pgTable, text, timestamp } from 'drizzle-orm/pg-core';

export const users = pgTable('users', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  email: text('email').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  // The field you add, for example:
  name: text('name'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});
```

To show it on a page, add it to the `claims` in `account.service.ts` and read it as the home page
reads the email. `user:add` stores only the email and the password, so let the column be empty or
give it a default.

#### A registration page

Give the account module a `register` function, and the account service a `register(email, password)`
method that calls it with the request's context. The function normalizes the address with the
module's `normalizeEmail`, hashes the password with `PasswordHasher.hash`, and stores the row
through the `users` repository:

```typescript
import { PasswordHasher } from '@setu-ts/auth-plugin';
import { CAPABILITIES, DuplicateKeyError } from '@setu-ts/common';
import type { IRequestContext } from '@setu-ts/common';
import { createRuntimeServices } from '@setu-ts/runtime';
import { normalizeEmail } from './email.ts';

/** One hasher for the process: building it reads no secret and opens nothing. */
const hasher = new PasswordHasher(createRuntimeServices());

/**
 * Stores one registration.
 *
 * @param ctx - The kernel request context
 * @param email - The address as the form typed it
 * @param password - The password as the form typed it
 * @returns The message the form shows, or undefined when the user is stored
 * @throws The database's own error
 */
export async function register(
  ctx: IRequestContext,
  email: string,
  password: string,
): Promise<string | undefined> {
  const address = normalizeEmail(email);
  if (address === undefined) return 'Enter a valid email address.';
  if (password === '') return 'Enter a password.';
  const users = ctx.services.get(CAPABILITIES.DATABASE).getRepository('users');
  try {
    await users.create({ email: address, passwordHash: await hasher.hash(password) });
    return undefined;
  } catch (error) {
    if (!(error instanceof DuplicateKeyError)) throw error;
    return 'That address is already registered.';
  }
}
```

Call the method from the page's action with `getService(context, ACCOUNT)`, and give the form the
hidden `_csrf` field the login form carries. Add your password rules before the hash, and give the
page a `pagePolicies` entry like the login page's: each post costs a hash. The unique index on
`email` decides the answer: `DuplicateKeyError` means the address is already registered. The message
shows that to anyone who asks; verify addresses by email if that matters to you.

#### Apply the changes by hand

When the command refuses because a file is yours or was edited, wire a sign-in yourself. These steps
check the password against your own user directory; they add no users table, `user:add` script or
`sessionStamp`. Change all seven files, or a signed-in user still looks signed out on the home page
and every `/api` route a generated module writes answers 401:

1. `setu.config.ts` — the `auth` arm below and the `pagePolicies` entry below.
2. `app/routes/_auth/login.tsx` — call the account service with the email and password.
3. `app/routes/_app/logout.tsx` — call the account service's `signOut`; the action is under
   [Signing out](#signing-out).
4. `app/server/require-user.server.ts` — read the principal from `userContext`, not the session.
5. `app/routes/_app/_index.tsx` — read the principal from `userContext`, not the session.
6. `src/shared/require-signed-in.ts` — test `ctx.request.user`, not the session.
7. `test/support/sign-in.ts` — post an email and a password of a user the test directory knows.

To sign in for real, give the starter's `auth` arm a password-only `signIn` and a `local.verify` —
`signIn` alone satisfies the plugin's passive-strategy rule, and without `local.verify` the
`verifyCredentials` call below always answers `null`:

```typescript
import type { IPrincipal } from '@setu-ts/common';
import type { AuthPluginOptions } from '@setu-ts/auth-plugin';

declare function findUser(
  tenantId: string | undefined,
  email: string,
  password: string,
): Promise<IPrincipal | null>;

// The `auth` arm of the object the callback passed to
// `createFullStackAppFromConfig` returns (the `FullStackStarterOptions` in
// `setu.config.ts`), beside `reactRouter` and `session`.
export const auth: AuthPluginOptions = {
  signIn: { providers: [] },
  // `request` is the one the sign-in service passes below. Under multi-tenancy, look the user up
  // within the request's tenant, or one tenant's user can sign in on another tenant's host.
  local: { verify: (email, password, request) => findUser(request?.tenant?.id, email, password) },
};
```

The `pagePolicies` entry goes inside the starter's `reactRouter` arm in `setu.config.ts`. It is what
the [login limit](#the-login-limit) above describes:

```typescript
import { rateLimitMiddleware } from '@setu-ts/auth-plugin';

const pagePolicies = {
  'routes/_auth/login': {
    on: 'action',
    middleware: [rateLimitMiddleware({ policyName: 'login', windowMs: 15 * 60_000, max: 20 })],
  },
};
```

A React Router action never receives the kernel request, and `IAuthSessionService.signIn` needs it.
Wrap the sign-in in a request-bound module service, whose factory receives the request; the action
reaches it with `getService`. Generate the module, then keep only its token, its service and its
index:

```bash
setu g module account
rm src/modules/account/account.{controller,types,test,e2e.test}.ts
```

Replace `src/modules/account/account.service.ts` with the sign-in service, then run `setu sync`,
which rewrites the module's index to register only the service. `account.token.ts` keeps exporting
`ACCOUNT`, typed by this interface, and the module index already registers
`requestService(accountService)` under it:

```typescript
import { CAPABILITIES } from '@setu-ts/common';
import type { IAuthService, IAuthSessionService, IRequestContext } from '@setu-ts/common';

/** What the sign-in page calls. Built once per request, so it can write the session. */
export interface AccountService {
  signIn(email: string, password: string): Promise<boolean>;
  signOut(): void;
}

export function accountService(ctx: IRequestContext): AccountService {
  return {
    async signIn(email, password) {
      const auth = ctx.services.get<IAuthService>(CAPABILITIES.AUTH);
      const principal = await auth.verifyCredentials(
        { identifier: email, secret: password },
        ctx.request,
      );
      if (!principal) return false;
      const authSession = ctx.services.get<IAuthSessionService>(CAPABILITIES.AUTH_SESSION);
      await authSession.signIn(ctx, principal, { methods: ['pwd'] });
      return true;
    },
    signOut() {
      ctx.services.get<IAuthSessionService>(CAPABILITIES.AUTH_SESSION).signOut(ctx);
    },
  };
}
```

The login page's action (`app/routes/_auth/login.tsx`) calls it and keeps the template's hidden
`_csrf` field, so the session plugin's form CSRF check still runs before the action. The template's
`requireUser` (`app/server/require-user.server.ts`) reads the `userEmail` the placeholder wrote,
which a real sign-in never writes: read the signed-in principal from `userContext` instead, which
the plugin sets on every authenticated request, and keep setting `currentUserContext`, which the
products loader reads through `getCurrentUser`.

The session cookie reaches the browser on the action's redirect, because the session plugin commits
the session after the page has rendered. A page may import only a module's `*.token.ts` by value
(`setu check` refuses anything else as `setu.E017`, except in React Router `.server` files and
`.server/` directories), through the template's aliases, `~kernel/*` for `src/` and `~/*` for
`app/`:

`app/routes/_auth/login.tsx` — the action:

```typescript
import { getService } from '@setu-ts/react-router-plugin';
import type { RouterContextKey } from '@setu-ts/react-router-plugin';
import { ACCOUNT } from '~kernel/modules/account/account.token.ts';

export async function action({
  request,
  context,
}: {
  request: Request;
  context: { get<V>(key: RouterContextKey<V>): V };
}) {
  const form = await request.formData();
  const signedIn = await getService(context, ACCOUNT).signIn(
    String(form.get('email') ?? ''),
    String(form.get('password') ?? ''),
  );
  if (!signedIn) return { error: 'Invalid email or password.' };
  return new Response(null, { status: 303, headers: { location: '/products' } });
}
```

`app/server/require-user.server.ts` — the guard, with the imports it now needs:

```typescript
import { userContext } from '@setu-ts/react-router-plugin';
import type { RouterContextKey } from '@setu-ts/react-router-plugin';
import { currentUserContext } from '~/server/context-keys.server.ts';

interface Context {
  get<V>(key: RouterContextKey<V>): V;
  set<V>(key: RouterContextKey<V>, value: V): void;
}

export function requireUser({ context }: { context: Context }, next: () => Promise<Response>) {
  const principal = context.get(userContext);
  // The template throws redirect('/login') here; the thrown Response ends the chain.
  if (principal === null) throw new Response(null, { status: 302, headers: { location: '/login' } });
  context.set(currentUserContext, { email: principal.id });
  return next();
}
```

If you set `signIn.refreshPrincipal` or `signIn.sessionStamp`, also protect the pages with
`pagePolicies` and `requireAuth({ signInPage: '/login' })` ([Pages](pages.md)), which runs before
this guard. It answers `503` when one of them cannot answer; the guard alone would redirect to
`/login`.

`principal.id` is the id your `local.verify` returned. Once the action no longer writes the session,
remove `getSession` from the login route's imports: React Router refuses to build a route that keeps
an import from a `.server.ts` module no loader or action uses.

The home page's loader (`app/routes/_app/_index.tsx`) reads the same principal, so remove its
`getSession` import too. To greet the user by email, return it from `local.verify` as
`claims: { email }` beside the stable `id`; without it, the page shows the id:

```typescript
import { userContext } from '@setu-ts/react-router-plugin';
import type { RouterContextKey } from '@setu-ts/react-router-plugin';

export function loader({ context }: { context: { get<V>(key: RouterContextKey<V>): V } }) {
  const principal = context.get(userContext);
  const email = principal?.claims?.email;
  return { signedInAs: typeof email === 'string' ? email : (principal?.id ?? null) };
}
```

A generated module's `/api` routes use `src/shared/require-signed-in.ts`. Replace its session check
with this guard. `authenticationFailureInit` gives the `503` or `500` for a request whose sign-in
could not be checked:

```typescript
import { authenticationFailureInit, respondWithError } from '@setu-ts/common';
import type { MiddlewareFunction } from '@setu-ts/common';
import { unauthorized } from '@setu-ts/exceptions';

export const requireSignedIn: MiddlewareFunction = async (ctx, next) => {
  if (ctx.request.user !== undefined) return next();
  const failure = authenticationFailureInit(ctx);
  if (failure === undefined) throw unauthorized('Sign in first.');
  respondWithError(ctx, failure);
};
```

`test/support/sign-in.ts` posts the login form. Post an email and a password of a user `findUser`
knows, with the same defaults in both places:

```typescript
/** Signs in through the login form and returns the rotated cookie. */
export async function signIn(
  baseUrl: string,
  session: { readonly cookie: string; readonly token: string },
  email = 'e2e@example.test',
  password = 'e2e-password',
): Promise<string> {
  const signedIn = await fetch(baseUrl + '/login', {
    method: 'POST',
    redirect: 'manual',
    headers: { cookie: session.cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ email, password, _csrf: session.token }),
  });
  await signedIn.text();
  if (signedIn.status !== 302 && signedIn.status !== 303) {
    throw new Error('POST /login did not redirect after sign-in.');
  }
  const cookies = signedIn.headers.getSetCookie();
  const cookie = cookies.map((line) => line.split(';', 1)[0]).join('; ');
  if (cookie.length === 0) throw new Error('POST /login returned no rotated session cookie.');
  return cookie;
}
```

### Remember me

`signIn(ctx, principal, { methods, remember })` chooses the session cookie's lifetime: `true` keeps
the user signed in across browser restarts for `SessionPlugin`'s `rememberMaxAge`, `false` ends the
session when the browser closes (a cookie without `Max-Age`; the server still ends it after
`maxAge`). Omitted, the cookie stays as it was. `remember: true` without `rememberMaxAge` throws
`TypeError` before the session is written.

```typescript
import { CAPABILITIES } from '@setu-ts/common';
import type { IRequestContext } from '@setu-ts/common';

declare const ctx: IRequestContext;
declare const form: { remember: boolean };

await ctx.services
  .get(CAPABILITIES.AUTH_SESSION)
  .signIn(ctx, { id: 'alice' }, { methods: ['pwd'], remember: form.remember });
```

### Signing out

`app/routes/_app/logout.tsx` — the action:

```typescript
import { getService } from '@setu-ts/react-router-plugin';
import type { RouterContextKey } from '@setu-ts/react-router-plugin';
import { ACCOUNT } from '~kernel/modules/account/account.token.ts';

export async function action({
  context,
}: {
  context: { get<V>(key: RouterContextKey<V>): V };
}) {
  getService(context, ACCOUNT).signOut();
  return new Response(null, { status: 303, headers: { location: '/login' } });
}
```

The page posts to it from a `<form method="post">` that keeps the hidden `_csrf` field, exactly as
the login form does: the login route's loader returns `getCsrfToken(context)` from
`~/server/session.server.ts`, and the form renders it as
`<input type='hidden' name='_csrf' value={csrfToken} />`. With `signIn.providers: []`, the plugin
also installs `POST <basePath>/logout` (default `/auth/logout`), so a form posting there with the
`_csrf` field needs no account-service method. The template ships its own sign-out page at `/logout`
(`app/routes/_app/logout.tsx`), whose action clears and regenerates the session; an application on
this plugin's sign-in calls `signOut(ctx)` from a request-bound service there instead.

### Ending every session of a user

Keep a stamp on your user record — a `sessionVersion` counter, or a prefix of the password hash —
and give `signIn` a reader for it. `IAuthSessionService.signIn` records a SHA-256 digest of the
stamp; every request compares the digest of the current stamp with it, in constant time. Change the
stamp and every session of that user answers anonymous on its next request — `ctx.request.user` is
unset, and passkey registration refuses it.

A definite mismatch removes the auth record and regenerates the writable HTTP session when the old
cookie is next presented on a request the session strategy authenticates, even if that request
throws (strategies answer first-match, so a request that also carries a valid bearer token is
authenticated by the JWT strategy and leaves the cookie unchecked); the store strategy deletes the
old session id then, so a later stamp restore cannot revive it.

When that request completes normally, the browser also receives a replacement cookie without its
auth record; a request that throws sends none. Revocation needs that presentation: an id never
presented while the stamp differed, and any copy of an encrypted-cookie session (which has no
server-side record, even after it was presented), authenticate again if the stamp is restored. So a
stamp must only move forward on either strategy: to end sessions, set a new value, never an old one.

A reader that throws, takes longer than five seconds or returns anything but a string or `null`
suspends only this request and leaves the record and id unchanged, so an identity-store outage does
not sign everyone out. A route that needs a user answers `503` meanwhile, not `401`. Let a store
error leave the reader: `null` would count as a changed stamp and end the session.
`verifiedCurrent(ctx)` applies the same mutation for the plugin's own identity reads. Read-only
`fromHeaders` callers (including WebSocket upgrades) remain suspension-only because they cannot
commit a session change, and so does the auth middleware when a custom `middleware.priority` runs it
before the session middleware has loaded the session.

```typescript
import type { IPrincipal } from '@setu-ts/common';
import { AuthPlugin } from '@setu-ts/auth-plugin';

declare const users: {
  find(id: string): Promise<{ active: boolean; roles: string[]; sessionVersion: number } | null>;
};

// Principals this request's refreshPrincipal just loaded. A snapshot read back
// from the session is a new object and never in here.
const loaded = new WeakSet<IPrincipal>();

AuthPlugin({
  signIn: {
    providers: [],
    // One user load per request: the re-read carries the stamp in a claim…
    refreshPrincipal: async (stored) => {
      const user = await users.find(stored.id);
      if (user?.active !== true) return null;
      const principal: IPrincipal = {
        id: stored.id,
        roles: user.roles,
        claims: { sessionVersion: String(user.sessionVersion) },
      };
      loaded.add(principal);
      return principal;
    },
    // …and the stamp reader takes it only from a principal refreshPrincipal
    // loaded; at sign-in (or for anything else) it reads the user record.
    sessionStamp: async (principal) => {
      const claim = principal.claims?.sessionVersion;
      if (loaded.has(principal) && typeof claim === 'string') return claim;
      const user = await users.find(principal.id);
      return user === null ? null : String(user.sessionVersion);
    },
  },
});
```

The claim shortcut is safe only for a principal `refreshPrincipal` loaded **on this request**. A
reader that trusts the claim on any principal also trusts the stored snapshot — which is what it
receives at sign-in, and on every request when `refreshPrincipal` is not configured — and then a
bump never ends anything. Without `refreshPrincipal`, read the stamp from the user record.

- **The reader runs at sign-in and on every request.** At sign-in it receives the principal you pass
  to `signIn`; on a request, the principal `refreshPrincipal` returned (or the stored snapshot
  without one). At sign-in, a reader that throws or takes longer than five seconds rejects `signIn`
  with an error that carries a `503`, and one that answers something else rejects it with
  `TypeError`. Nothing is recorded in either case.
- **`null` means "no stamp"** and matches only a session recorded with none. Enabling `sessionStamp`
  on a running application ends every existing session whose user already has a stamp.
- **Only the digest is stored.** Under `SessionPlugin({ mode: 'sign' })` the client can read the
  cookie, so a password-hash prefix never reaches it as the stamp — but a claim you put on the
  principal you pass to `signIn` IS stored. Put a secret-derived stamp in the reader, not in the
  signed-in principal's claims; a counter is safe in either.
- **Sign out everywhere** is one write: `UPDATE users SET session_version = session_version + 1`.
- **Keep the current session through a password change** by signing it in again after the bump, with
  the methods it already recorded — passing only `['pwd']` would send an MFA session back to the
  second-factor step. A re-sign-in also forgets the provider-session keys, so RP-initiated logout no
  longer reaches the provider for a federated user:

```typescript
import { CAPABILITIES } from '@setu-ts/common';
import type { AuthMethod, IAuthSessionService } from '@setu-ts/common';
import { requireAuth } from '@setu-ts/auth-plugin';

declare const users: { bumpSessionVersion(id: string): Promise<void> };

app.router.post('/account/password', {
  middleware: [requireAuth()],
  handler: async (ctx) => {
    const principal = ctx.request.user!;
    // …verify the current password and store the new hash…
    await users.bumpSessionVersion(principal.id);
    const methods = (principal.claims?.amr ?? []) as AuthMethod[];
    const authSession = ctx.services.get<IAuthSessionService>(CAPABILITIES.AUTH_SESSION);
    // Only the id: the request's principal still carries the OLD sessionVersion
    // claim, which the stamp reader would record. refreshPrincipal reloads the rest.
    await authSession.signIn(ctx, { id: principal.id }, { methods });
    return ctx.response.json({ ok: true });
  },
});
```

Password reset and email verification are features: see
[Password reset and email verification](#password-reset-and-email-verification). Two related flows
are recipes rather than features:

- **Forced password reset.** Have `refreshPrincipal` add a claim such as `mustResetPassword: true`
  and register a middleware that refuses every route but the reset page while the claim is set.
- **Admin impersonation** is not provided. An application that needs it signs the admin in as the
  target principal with a claim naming the real admin (`impersonatedBy`), records both ids through
  `@setu-ts/audit-plugin`, and ends the impersonation with an ordinary sign-in as the admin.

Listing a user's sessions with their IP address and device needs a server-side session index, which
`ISessionStore` does not have; it is not provided.

Not provided: the implicit and hybrid flows, the device flow, dynamic client registration, front-
and back-channel logout, and account linking — `toPrincipal` decides what an identity maps to.

## SAML 2.0 single sign-on

A `saml` provider makes the application a SAML 2.0 **service provider** (SP) for an enterprise
identity provider (Entra ID, Okta, ADFS, Keycloak, Google Workspace). It joins the same
`signIn.providers` list and lands in the same signed-in session, with `methods: ['fed']`, so
`signIn.mfa` and `requireMfa()` apply to it exactly as to an OpenID Connect sign-in.

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { SessionPlugin } from '@setu-ts/session-plugin';
import { AuthPlugin } from '@setu-ts/auth-plugin';

const idpSigningCert = '-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----\n';

const app = createApplication({
  plugins: [
    RuntimePlugin(),
    SessionPlugin({ store: 'memory' }), // SESSION_SECRET from secrets, config or env
    AuthPlugin({
      signIn: {
        providers: [
          {
            kind: 'saml',
            name: 'corp',
            entityId: 'https://app.example.com/saml',
            idp: {
              entityId: 'https://sts.example.com/acme',
              ssoUrl: 'https://sts.example.com/acme/saml2',
              // Several certificates let a signing-key rotation overlap.
              certs: [idpSigningCert],
            },
            acsUrl: 'https://app.example.com/auth/corp/acs',
            // A NameID is unique only within its issuer: namespace it.
            toPrincipal: (profile) => ({
              id: `corp|${profile.nameID}`,
              claims: { email: profile.attributes.email?.[0] },
            }),
          },
        ],
      },
    }),
  ],
});
```

Three routes per provider:

- `GET <basePath>/<name>/login` — issues an AuthnRequest over the **HTTP-Redirect** binding and
  redirects to `idp.ssoUrl`. `?returnTo=` follows the same same-origin rule as the other providers
  and is stored server-side. If the pending request cannot be stored the route answers `503`
  `provider-unavailable` rather than redirecting.
- `POST <basePath>/<name>/acs` — the assertion consumer service, over the **HTTP-POST** binding.
- `GET <basePath>/<name>/metadata` — the SP descriptor (`application/samlmetadata+xml`) to register
  with the IdP: the entity id, the ACS URL, `AuthnRequestsSigned="false"` and
  `WantAssertionsSigned="true"`.

**What the ACS checks.** The assertion must be signed by one of `idp.certs` (a signature only on the
response envelope is not enough, and an unsigned or encrypted assertion is refused); its `Issuer`
must equal `idp.entityId`; its `Audience` must be `entityId`; one bearer `SubjectConfirmation` must
meet every condition itself, that is one `SubjectConfirmationData` with `acsUrl` as its `Recipient`,
an `InResponseTo` naming the consumed request (the response envelope is unsigned when only the
assertion is, so its own `InResponseTo` cannot bind the assertion), a `NotOnOrAfter` that has not
passed and no `NotBefore`; the assertion's own `NotBefore`/`NotOnOrAfter` must hold, and every time
allows 60 seconds of skew; the response's `InResponseTo` must name a pending request this server
issued for this provider, and that request is consumed — once; the assertion `ID` must not have been
used before; and the browser must present the binding cookie set at login.

Two posts of one captured response cannot both sign in. The `Issuer` and `NameID` the plugin checks
and hands to `toPrincipal` are read from the signed assertion's own `<Issuer>` and
`<Subject><NameID>` elements — never from the library's profile object, where a same-named IdP
attribute could stand in for them — and an assertion missing either is refused. **IdP-initiated
(unsolicited) login is refused**: it has no request to bind to. XML signature verification,
including resistance to signature-wrapping, is delegated to
[`@node-saml/node-saml`](https://github.com/node-saml/node-saml) rather than hand-written.

Every signature and digest must use SHA-256 or SHA-512: `rsa-sha256`, `rsa-sha512`, or RSA-PSS with
SHA-256. A response with a document type declaration, or one that is not UTF-8, is refused.

**`idp.certs`** holds X.509 certificates, not public keys: one certificate per entry, as PEM text or
as the plain base64 text that IdP metadata contains. Indentation, and line breaks typed as `\n`, are
accepted. Each is read while the application starts and needs an RSA key of at least 2048 bits; any
other stops the start with `AuthPluginConfigurationError`, naming the entry. Validity dates are not
checked.

**`profile.attributes`** maps each attribute's `Name` to the list of its text values, also when
there is only one: `profile.attributes.email?.[0]`. A value with child elements is left out, and an
attribute without a text value is an empty list.

**Refusals** answer `401` — or redirect to `failureRedirect` with `?error=<code>` — with one of two
fixed codes, and `503` or the same redirect when the login could not be decided. The library's own
message reaches only the `debug` log:

| Code                   | Meaning                                                                                                            |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `assertion-invalid`    | The response did not verify, answered no pending request, or reused an assertion id.                               |
| `state-invalid`        | The response answers a login this browser did not start: another browser's request, or a missing or wrong binding. |
| `provider-unavailable` | `503`: the provider's `store`, or the application's `toPrincipal`, `sessionStamp` or `mfa.required`, failed.       |

`toPrincipal` returning `null` answers `403` `principal-refused`. A sign-in held for a second factor
redirects to `signIn.mfa.challengePath` when set.

**Why a second cookie.** The IdP returns by a cross-site `POST`, which the session cookie's default
`SameSite=Lax` does not accompany, so the pending request cannot live in the session. It lives in
the provider's `store`, and the browser that started the login is bound to it by `__Host-setu-saml`
(`SameSite=None; Secure; HttpOnly; Path=/; Max-Age=600`). Without that binding an attacker could
start a login, obtain a valid response for their own account, and make a victim's browser post it.
Do **not** set the session cookie to `SameSite=None` to "make SAML work" — it is unnecessary.
Because the binding is one cookie per browser, a login started in a second tab replaces the first
tab's, which then fails closed; retrying succeeds.

**The ACS runs on a new session.** The `Lax` session cookie is not sent with the IdP's `POST`, so
the session middleware opens an empty session, `signIn` writes the identity into it, and its cookie
replaces the browser's previous one. Anything the previous session held is gone (on the store
strategy its entry is orphaned until its own expiry). Do not keep state across a SAML sign-in in the
session; `returnTo` is the supported way to resume.

**Several replicas need a shared store.** The default `MemorySamlRequestStore` is correct for ONE
process: a login started on one replica and answered on another is refused. Implement
`ISamlRequestStore` over a shared backend; `consumeRequest` and `claimAssertionId` MUST be atomic,
and `claimAssertionId` answers `true` or `false`.

**The login route is unauthenticated, so bound what it can cost.** Each `GET …/login` records a
pending request for its lifetime. `MemorySamlRequestStore` caps how many it holds
(`maxPendingRequests`, default `DEFAULT_MAX_PENDING_SAML_REQUESTS` = 10,000): past the cap the
OLDEST pending request is evicted, so its login fails closed and is retried while memory stays
bounded. A shared store needs its own bound (a TTL and a size limit). Rate-limit the login route as
well, and set `RuntimePlugin({ maxBodyBytes })` — the ACS reads a form body, and a SAML response is
a few kilobytes, so a cap of tens of kilobytes is ample.

**CSRF composition.** The IdP's `POST` carries no form token, so with the session plugin's form CSRF
the ACS path must be in `csrf.exclude`. The `Origin` is the subtler half: an IdP that serves
`Referrer-Policy: no-referrer` (Keycloak does) makes the browser post the ACS with `Origin: null`,
which no origin allowlist can admit safely — `trustedOrigins: ['null']` would admit every
opaque-origin `POST` on every route. The documented recipe therefore puts the ACS path in
`http-security-plugin`'s `csrf.exclude` too, so BOTH checks exempt the path rather than trusting an
origin. Exempting it is sound because the signed assertion, the single-use request and the binding
cookie are the ACS's own defences. Keep `trustedOrigins` only for an IdP that sends a real origin.

```typescript
import { SessionPlugin } from '@setu-ts/session-plugin';
import { HttpSecurityPlugin } from '@setu-ts/http-security-plugin';

SessionPlugin({
  // SESSION_SECRET from secrets, config or env
  csrf: { exclude: ['/auth/corp/acs'] },
});
HttpSecurityPlugin({ csrf: { exclude: ['/auth/corp/acs'] } });
```

**The library.** `@node-saml/node-saml` is imported lazily when a `saml` provider is configured,
awaited in `register()`, so a missing package fails at startup with `SamlRuntimeLoadError` rather
than at the first login. Pass `module` to inject it instead. On Cloudflare Workers it needs the
`nodejs_compat` compatibility flag; without it the library cannot bundle, and the error says so.

Not provided: IdP-initiated login, encrypted assertions, single logout, the Artifact binding, signed
AuthnRequests, and acting as an IdP.

## Multi-Factor Authentication (TOTP)

`signIn.mfa` adds a TOTP second factor to any sign-in flow that records its principal through
`IAuthSessionService` — a federated callback, a password login, or both. It is off by default;
nothing changes until you set `signIn.mfa.required`.

`TotpService` is an app-instantiated service (like `PasswordHasher` and `RefreshTokenService`) — it
is not an `AuthPlugin` option and registers nothing. It computes RFC 6238 TOTP codes (HMAC-SHA1,
30-second step, 6 digits, ±1 step window) from a base32 secret, and it verifies them against an
`ITotpStore`. Remove spaces from the form value before verification (`code.replace(/ /g, '')`); a
TOTP code must be six consecutive digits. The shipped `MemoryTotpStore` is single-process; a
multi-instance application supplies a shared implementation, and must implement `stageSecret`,
`confirmSecret`, `claimStep`, `reserveAttempt` and `consumeRecoveryCode` as single atomic operations
(a compare-and-set or a transaction) — each one closes a race that a read followed by a write
reopens. Where the contract says `true` or `false`, any other answer throws a `TypeError` that names
the method: a database returns a row count, so answer `count === 1`. The same goes for the record's
`confirmed`, and for `claimAssertionId`, `updateCounter` and `claimChallenge`.

A shared `ITotpStore` implementation must preserve these operations across replicas:

| Method                                                  | Operation / return contract                                                                                                                                                                                                           | Race closed                                                                  |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `getEnrolment(principalId)`                             | Read the enrolment or `null`; memory returns a copy                                                                                                                                                                                   | Read without mutating the stored record                                      |
| `stageSecret(principalId, secret, label)`               | Atomically create an unconfirmed record with step 0; replace secret/label on an unconfirmed record; on a confirmed record set pending fields, keeping the active secret. Never reset an existing step or confirmation. Returns `void` | Re-enrolment cannot undo a concurrent step claim                             |
| `confirmSecret(principalId, secret, minStep)`           | Atomically confirm only the still-awaiting secret, clear pending fields, raise the claimed step to at least `minStep`. `true` when applied; `false` without changes if missing or replaced                                            | A code checked for an old candidate cannot confirm a new one                 |
| `deleteEnrolment(principalId)`                          | Delete enrolment, recovery codes and attempt counts; `void`                                                                                                                                                                           | Remove factor state, including recovery codes                                |
| `claimStep(principalId, step)`                          | Atomically raise the claimed step; `true` only if greater than the previous step, `false` for replay or missing enrolment                                                                                                             | Concurrent uses of one code cannot both claim its step                       |
| `reserveAttempt(principalId, now, { limit, windowMs })` | Atomically expire old attempts, count this attempt before verification and return `{ allowed, count }`. Refused attempts are not stored; memory reports the stored count plus one for a refusal                                       | A burst cannot bypass lockout; refused guesses cannot extend it indefinitely |
| `clearAttempts(principalId)`                            | Clear counted attempts after successful verification; `void`                                                                                                                                                                          | Clear the window without writing back a stale count                          |
| `saveRecoveryCodes(principalId, digests)`               | Replace the whole recovery set with SHA-256 hex digests, never plaintext; `void`                                                                                                                                                      | Regeneration replaces the previous set                                       |
| `consumeRecoveryCode(principalId, digest)`              | Atomically find and consume; `true` once, `false` when absent or already used                                                                                                                                                         | Concurrent uses of one recovery code cannot both succeed                     |

A connection failure of the store is recognised by `toBackendFault`. A failure known to come before
anything was sent, such as a refused connection, throws `BackendUnavailableError` (`503`). Any other
lost connection or timeout, `ETIMEDOUT` included, may follow a call that was applied and throws
`BackendOutcomeUnknownError` (`504`); a stopped Redis behind ioredis is usually this one. The
original error is the `cause`. Clients see these statuses when `errorHandler` is registered. An
error that carries its own HTTP status, and one that is not recognised, is thrown unchanged. A
`TimeoutError` from `AbortSignal.timeout()` is not recognised. The plugin sets no time limit on the
call, so set one in your driver.

A password-only application sets `providers: []` with `mfa` and records its own principal through
`IAuthSessionService.signIn`, as the `/login` route below does; `signIn` then supplies the
auth-session capability, the pending state and the logout route.

```typescript
import { authenticationFailureInit, CAPABILITIES } from '@setu-ts/common';
import type { IAuthSessionService, IRequestContext } from '@setu-ts/common';
import { AuthPlugin, MemoryTotpStore, requireMfa, TotpService } from '@setu-ts/auth-plugin';
import { errorHandler } from '@setu-ts/exceptions';
import { createRuntimeServices, RuntimePlugin } from '@setu-ts/runtime';
import { SessionPlugin } from '@setu-ts/session-plugin';
import { createApplication } from '@setu-ts/kernel';

const runtime = createRuntimeServices();
const totp = new TotpService({ store: new MemoryTotpStore(), runtime, issuer: 'MyApp' });

const app = createApplication({
  plugins: [
    RuntimePlugin(),
    SessionPlugin({ store: 'memory' }), // SESSION_SECRET from secrets, config or env
    AuthPlugin({
      signIn: {
        providers: [],
        mfa: {
          // Typically: does this principal have a confirmed factor (or a policy
          // that demands one)? Your own lookup decides.
          required: (principal) => principal.id.startsWith('local|'),
          pendingTtlMs: 300_000,
          challengePath: '/mfa',
        },
      },
    }),
  ],
});

// Answers a failed store call with its 503 or 504.
app.middleware.add(errorHandler({ format: 'rfc9457' }), { priority: 0, name: 'error-handler' });

// Your own credential check — whatever your user store provides.
declare function checkPassword(username: string, password: string): Promise<{ id: string } | null>;

app.router.post('/login', async (ctx) => {
  const { username, password } = await ctx.request.json<{ username: string; password: string }>();
  const user = await checkPassword(username, password);
  if (user === null) return ctx.response.status(401).json({ error: 'invalid credentials' });
  const auth = ctx.services.get<IAuthSessionService>(CAPABILITIES.AUTH_SESSION);
  const outcome = await auth.signIn(ctx, { id: user.id, roles: [] }, { methods: ['pwd'] });
  // 'second-factor-required': send the browser to the code form.
  return ctx.response.json(outcome);
});

// Who is enrolling: the signed-in principal (a settings page), or — during a
// sign-in held for its first second factor — the pending one. NEVER an id from
// the request body: that would let anyone enrol a factor on another account.
function enrollingPrincipal(ctx: IRequestContext): string | null {
  const auth = ctx.services.get<IAuthSessionService>(CAPABILITIES.AUTH_SESSION);
  return ctx.request.user?.id ?? auth.pending(ctx)?.principal.id ?? null;
}

// 503 or 500 when the sign-in could not be checked, 401 when there is none.
function refuse(ctx: IRequestContext) {
  const failure = authenticationFailureInit(ctx);
  const error = failure?.detail ?? 'sign in first';
  return ctx.response.status(failure?.status ?? 401).json({ error });
}

app.router.post('/mfa/enrol', async (ctx) => {
  const principalId = enrollingPrincipal(ctx);
  if (principalId === null) return refuse(ctx);
  const { secret, uri } = await totp.beginEnrolment(principalId, principalId);
  return ctx.response.json({ secret, uri });
});

// `proof` is required only when REPLACING a confirmed factor: a code from the
// current authenticator, or an unused recovery code.
app.router.post('/mfa/confirm', async (ctx) => {
  const principalId = enrollingPrincipal(ctx);
  if (principalId === null) return refuse(ctx);
  const { code, proof } = await ctx.request.json<{ code: string; proof?: string }>();
  const result = await totp.confirmEnrolment(principalId, code, proof);
  if (result.status !== 'ok') return ctx.response.status(401).json({ error: result.status });
  // Confirmation mints the recovery codes; show them to the user this once.
  return ctx.response.json({ recoveryCodes: result.recoveryCodes });
});

app.router.post('/mfa/complete', async (ctx) => {
  const { code } = await ctx.request.json<{ code: string }>();
  const result = await totp.completeSignIn(ctx, code);
  if (result !== 'signed-in') {
    return ctx.response.status(401).json({ error: result });
  }
  return ctx.response.redirect('/', 302);
});

app.router.post('/mfa/complete-recovery', async (ctx) => {
  const { code } = await ctx.request.json<{ code: string }>();
  const result = await totp.completeSignInWithRecoveryCode(ctx, code);
  if (result !== 'signed-in') {
    return ctx.response.status(401).json({ error: result });
  }
  return ctx.response.redirect('/', 302);
});

// Settings: regenerating codes or disabling the factor takes the factor.
app.router.post('/account/mfa/recovery-codes', {
  middleware: [requireMfa()],
  handler: async (ctx) => {
    const { proof } = await ctx.request.json<{ proof: string }>();
    const result = await totp.generateRecoveryCodes(ctx.request.user?.id ?? '', proof);
    if (result.status !== 'ok') return ctx.response.status(401).json({ error: result.status });
    return ctx.response.json({ recoveryCodes: result.recoveryCodes });
  },
});

app.router.post('/account/mfa/disable', {
  middleware: [requireMfa()],
  handler: async (ctx) => {
    const { proof } = await ctx.request.json<{ proof: string }>();
    const result = await totp.disable(ctx.request.user?.id ?? '', proof);
    return ctx.response.status(result === 'ok' ? 200 : 401).json({ result });
  },
});

app.router.get('/account/bank', {
  middleware: [requireMfa()],
  handler: async (ctx) => ctx.response.json({ ok: true }),
});
```

- **Who may change a factor.** Enrolment, confirmation, regeneration and disabling all take a
  principal id, and the routes that call them must take it from the session — the signed-in
  principal, or the pending one during a sign-in — never from the request. The service then enforces
  the rest: confirming a REPLACEMENT for a confirmed factor, regenerating recovery codes, and
  disabling a confirmed factor each require `proof` of the current factor (a code from it or an
  unused recovery code), answering `proof-required` without it. So a caller who can name a principal
  still cannot take over or remove its second factor. A FIRST enrolment needs no proof, because
  there is nothing to prove: an account with no factor is trust-on-first-use, and whoever holds its
  password during the pending state can enrol one. If that matters, enrol factors only from a
  signed-in session, or have `mfa.required` answer `true` only for principals that already have one.
  An administrator reset that cannot obtain proof calls `ITotpStore.deleteEnrolment` directly,
  behind its own authorization. A PASSKEY is a second factor too: with `signIn.mfa` configured, a
  one-factor session cannot register one — not even the first — unless `PasskeyOptions.mayRegister`
  admits it, so a stolen password cannot add a passkey beside a TOTP factor (see Passkeys).
- **`mfa.required` must answer `true` or `false`.** When it answers anything else, throws or takes
  longer than five seconds, the sign-in answers `503` and nothing is recorded; it is never read as
  "no second factor". For a column that can be empty, return `user.mfaEnabled === true`.
- **Pending sign-in.** When `mfa.required` returns `true`, `signIn` does NOT sign the session in. It
  stores a `PendingSignIn` record under a private session key and returns `second-factor-required`.
  The session is anonymous until `completeSignIn` (or `completeSignInWithRecoveryCode`) succeeds, at
  which point the principal is recorded with `methods: ['pwd', 'otp']` (or `['fed', 'otp']`) and the
  session id is rotated. A pending record expires after `signIn.mfa.pendingTtlMs` (default 300 000
  ms; a positive integer, anything else is refused when `AuthPlugin(...)` is called). An expired
  record is not reported by `pending(ctx)`, so `completeSignIn` answers `no-pending` without
  checking — or spending — the code; that option is the only place the TTL is configured, because
  `TotpService` has no TTL option of its own. The internal promotion (`promotePending`) is not
  exported, and `TotpService` is the framework's only path that completes a pending sign-in — after
  checking a factor for the pending principal. That is a guarantee about the framework's surface,
  not a sandbox: application code holding the request can always call `signIn` with
  `methods: ['pwd', 'otp']` itself, and is trusted to record only methods it verified.
- **Federated sign-ins.** A provider callback whose sign-in is held pending redirects to
  `signIn.mfa.challengePath` (a same-origin absolute path) — the code form — instead of `returnTo`;
  without it, it falls back to `returnTo`, where the page must read `pending(ctx)` to tell the
  pending state from an anonymous one. The provider-session facts the callback records survive the
  promotion, so RP-initiated logout still ends the provider session afterwards.
- **Lockout.** Five failed attempts within 15 minutes lock the principal out of verification until
  15 minutes after the oldest counted attempt. A refused attempt is not counted, so continued
  guessing cannot extend the lock. `MemoryTotpStore` keeps an entry only for a principal with an
  attempt inside the window — expired entries are swept as the map grows — so its size is bounded by
  the attempt rate, not by every principal id ever presented. The attempt is reserved BEFORE the
  code is checked, so the fifth failure is what trips the lock and the sixth answers `locked`
  without computing or comparing anything. Recovery codes share that counter: five wrong recovery
  codes lock out TOTP verification too. A successful verification clears the count.
- **Re-enrolment is non-destructive.** A confirmed factor stays confirmed and stays usable while a
  new secret awaits confirmation; confirming swaps the pending secret in and keeps the step counter
  monotonic, so a code valid before the swap is still refused afterwards. Confirmation succeeds only
  if the secret its code was checked against is STILL the one awaiting confirmation
  (`ITotpStore.confirmSecret`), so a secret staged concurrently by someone else is never confirmed
  on the strength of the user's code — the user's confirmation answers `invalid` instead. A wrong
  new code is checked before any recovery code offered as proof, so it does not spend one.
- **Replay protection.** The store's `claimStep` is monotonic: a code whose step is ≤ the last
  claimed step is refused, so a captured code cannot be replayed within its ±1 window.
- **Recovery codes.** Confirming a factor mints the first set (`confirmEnrolment` returns it), so
  codes never exist without a proven factor; `generateRecoveryCodes(principalId, proof)` replaces
  the set later. Each set is 10 codes of 16 base32 characters (80 bits each). They are stored as
  SHA-256 digests and consumed atomically on use — a code works exactly once. The plaintext list is
  returned to the caller exactly once and is not recoverable.
- **`requireMfa()` guard.** Answers `401` for an anonymous request and `403`
  `second-factor-required` for a principal whose `claims.amr` lacks `otp` or `pop`. A session that
  completed a second factor carries `amr: [..., 'otp']` and passes. A non-array `amr` — a bare
  `'otp'`, a number, an object — is treated as ABSENT rather than coerced, so a string merely
  containing a factor name cannot satisfy the guard. The guard is branded `AUTHENTICATED`, so it
  composes with `requireRole`/`requirePermission` on the same route.
- **Both completion paths append `otp`.** `completeSignIn` and `completeSignInWithRecoveryCode` each
  append `otp` to the pending record's methods, so a password sign-in that finished with either ends
  up with `methods: ['pwd', 'otp']` and `amr: ['pwd', 'otp']`. `requireMfa()` accepts `otp` or
  `pop`.

## Passkeys (WebAuthn)

`signIn.passkeys` registers the four ceremony routes — `POST <basePath>/passkeys/register/options`,
`POST <basePath>/passkeys/register/verify`, `POST <basePath>/passkeys/login/options` and
`POST <basePath>/passkeys/login/verify` (`basePath` defaults to `/auth`) — and lets a passkey
assertion with user verification count as the second factor for `signIn.mfa`'s step-up model.
Registration and authentication ceremonies are WebAuthn Level 2 with attestation conveyance `none`;
ES256, RS256 and EdDSA credentials are accepted; an RS256 key needs at least 2048 bits.

The verifier is **zero-dependency**: a bounded CBOR/COSE decoder over `runtime.subtle`. It does not
use `@simplewebauthn/server`, because importing that library installs a global `Reflect.getMetadata`
polyfill in every application that enables passkeys (its `reflect-metadata` dependency) and
advertises ML-DSA-44 on some runtimes only — the framework requires no reflection library, and the
plugin keeps that true. The library appears only in the package's own differential test, as a test
oracle.

Verification checks `clientDataJSON` (ceremony type, the session-held challenge, the origin against
an exact allowlist, `crossOrigin` refused), `authenticatorData` (RP ID hash, user-present and
user-verified flags), and the signature over `authenticatorData ‖ SHA-256(clientDataJSON)`.
Challenges are held in the session with a 5-minute expiry AND claimed once in the credential store:
on the default encrypted-cookie session strategy an older cookie still carries a consumed challenge,
and a synced passkey's counter is always `0`, so the session alone cannot stop a replayed assertion.

```typescript
import type { IPrincipal } from '@setu-ts/common';
import { AuthPlugin, MemoryPasskeyStore } from '@setu-ts/auth-plugin';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { SessionPlugin } from '@setu-ts/session-plugin';

/** The application's own principal lookup; `null` refuses the sign-in. */
function loadPrincipal(principalId: string): Promise<IPrincipal | null> {
  return Promise.resolve(null);
}

const app = createApplication({
  plugins: [
    RuntimePlugin(),
    SessionPlugin(), // SESSION_SECRET from secrets, config or env
    AuthPlugin({
      signIn: {
        providers: [],
        mfa: { required: (principal) => principal.roles?.includes('admin') === true },
        passkeys: {
          rpId: 'example.com',
          rpName: 'My App',
          origins: ['https://example.com'],
          store: new MemoryPasskeyStore(),
          resolvePrincipal: loadPrincipal,
        },
      },
    }),
  ],
});
```

The browser and the authenticator show an account name for each passkey: the principal's `id`,
unless `passkeys.userName(principal)` (since 0.15.0) answers another text, such as the email
address.

When `resolvePrincipal`, `refreshPrincipal` or `sessionStamp` throws or takes longer than five
seconds, the passkey routes answer `503`. `resolvePrincipal` returning `null` stays a refusal. A
passkey sign-in does not ask `mfa.required`, because a passkey is itself a second factor.

The browser calls the routes with `navigator.credentials` and the CSRF header token the session
plugin's form CSRF check requires:

```js
const options = await fetch('/auth/passkeys/login/options', {
  method: 'POST',
  headers: { 'x-csrf-token': csrfToken },
}).then((r) => r.json());

// The options are JSON (base64url strings); WebAuthn needs ArrayBuffers. Registration
// does the same with `parseCreationOptionsFromJSON` before `navigator.credentials.create`.
const assertion = await navigator.credentials.get({
  publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options),
});

const result = await fetch('/auth/passkeys/login/verify', {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-csrf-token': csrfToken },
  body: JSON.stringify(assertion),
}).then((r) => r.json());
// { status: 'signed-in' } — or { status: 'second-factor-required' }
```

Credentials are the application's data: `PasskeyOptions.store` is a required `IPasskeyStore`, and
the shipped `MemoryPasskeyStore` is single-process. A multi-instance application supplies a shared
implementation and **must implement `updateCounter` as an atomic compare-and-advance** — it stores
the observed counter only when it is greater than the stored one (or both are zero) and reports
whether it did. A failure of the store, or of `userName`, is answered like a TOTP store failure: 503
when it is known that nothing was sent, such as a refused connection, and 504 for any other lost
connection or timeout, because the call may have been applied — see
[Multi-Factor Authentication (TOTP)](#multi-factor-authentication-totp).

A read-then-write lets two concurrent assertions both validate against the same stored value and
lets the lower one overwrite the higher, which is exactly how a cloned authenticator's stale counter
slips through. **`save` must be an atomic compare-and-set** — it stores a NEW credential only when
its id is absent AND the principal holds fewer than `options.maxPerPrincipal` credentials, both
checked in the same atomic step as the insert, and answers `'saved'`, `'duplicate'` or `'limit'`.

A blind write lets two concurrent registrations of the same credential id both succeed and lets the
later record silently replace the earlier one, `principalId` included; a count read before a
separate write lets a burst of concurrent registrations overshoot the cap. `claimChallenge` must be
atomic too. It and `updateCounter` answer `true` or `false`.

A sign-in advances only the counter: `updateCounter` never writes `backedUp`, so a credential's
`backedUp` flag stays the one it reported at registration, even when the key later becomes backed up
(or stops being so).

Under the default `userVerification: 'required'` a UV-unset assertion is refused everywhere — the
options told the browser user verification is required, so the server enforces it. Under
`'preferred'` or `'discouraged'` a UV-unset assertion is refused for a username-less sign-in and
accepted only as the second factor after a first one: without user verification it proves possession
alone, and recording `pop` for it would satisfy `requireMfa()` with one factor.

A passkey-only application needs no provider and no `mfa`: `signIn: { providers: [], passkeys }` is
accepted, and the `passkeys` option is validated when `AuthPlugin(...)` is called, so a malformed
origin or `rpId` refuses before an application exists. The recorded method is always `pop` (proof of
possession) — never `hwk`/`swk`, which the plugin cannot know with attestation unverified.

**Registration is gated.** Registering a passkey requires a signed-in principal (401 otherwise), and
a principal who ALREADY holds a passkey must have proved a second factor (`otp` or `pop`) in the
current session — otherwise a stolen password alone could enrol the attacker's own authenticator,
whose later assertions are recorded as `pop` and pass `requireMfa()`. That is refused with
`403 second-factor-required`, at both `register/options` and `register/verify`.

The FIRST passkey depends on whether `signIn.mfa` is configured. Without it (a passkey-only
application) the first passkey is trusted on first use. **With it, and no `mayRegister`, the first
passkey needs a proven second factor too** — the principal may hold a TOTP factor this plugin cannot
see, and a stolen password must not enrol an authenticator that then satisfies `requireMfa()`.

A user with no factor yet therefore cannot add a first passkey until the application says so:
`PasskeyOptions.mayRegister` receives the principal, the session's recorded `methods` and the
principal's `credentialCount`, is consulted after the built-in rules, and decides the first passkey
when it is set — admit a password-only first enrolment only for a principal that holds no other
factor. `false` or a throw answers `403 registration-refused`. One principal holds at most 16
credentials (`409 credential-limit`, enforced atomically by the store's `save`), and only the six
defined WebAuthn `transports` values are stored, each once. An EC2 key is checked to be a point on
P-256 at registration, because the runtimes disagree on whether Web Crypto does.

Attestation statements are NOT verified: `attestation: 'none'` is requested, any `fmt` the client
sends is accepted with its statement unread, and the stored credential records
`attestation: 'unverified'`. Verifying attestations against trust roots is out of scope.

## Password reset and email verification

`AuthPlugin({ accounts })` registers `IAccountFlows` under `CAPABILITIES.ACCOUNT_FLOWS`. It needs
`signedValues`, a registered mailer (`MailPlugin`) once a flow is configured, and your user records
as an `AccountDirectory`. The application owns the routes and pages. A failure of the directory, or
of the session-stamp reader, is answered like a TOTP store failure: 503 when it is known that
nothing was sent, such as a refused connection, and 504 for any other lost connection or timeout,
because the call may have been applied — see
[Multi-Factor Authentication (TOTP)](#multi-factor-authentication-totp). `requestPasswordReset` has
already answered by then, so a failure there is only logged.

```typescript
import { AuthPlugin } from '@setu-ts/auth-plugin';
import type { AccountDirectory } from '@setu-ts/auth-plugin';

declare const directory: AccountDirectory;
declare const users: { stamp(id: string): Promise<string | null> };

AuthPlugin({
  signIn: { providers: [], sessionStamp: (principal) => users.stamp(principal.id) },
  signedValues: {},
  accounts: {
    directory,
    passwordReset: { link: (token) => `https://app.example/password/reset?token=${token}` },
    emailVerification: { link: (token) => `https://app.example/email/verify?token=${token}` },
  },
});
```

- **`link`** must return an absolute `http://` or `https://` URL with no space or control character:
  a mail reader has no base for a relative one. Anything else throws `AccountFlowConfigurationError`
  before a mail is sent (for a reset, logged at `warn`, since the reset answered already).
- **The directory** returns `{ id, email, emailVerified, passwordHash }` from `findByEmail` and
  `findById`, stores a `PasswordHasher` hash in `setPasswordHash` (conditionally, below), and
  records a verified address in `markEmailVerified`, which writes only while the account still has
  that address and returns whether it wrote. `emailVerified` is `true` or `false`; the email
  verification flow throws `AccountFlowConfigurationError` for anything else. `findById` is called
  with the id read from a token before its signature is checked, so treat it as caller-chosen input:
  look it up as a value, never build a query from it.
- **`requestPasswordReset(email)`** rejects a value that is not a plausible address (`RangeError`);
  for any other it resolves at once, whether or not an account has the address; the lookup and the
  mail run afterwards, so neither the answer nor its timing reveals an account. A delivery failure
  is logged at `warn` without the address. Stopping the application waits for deliveries in progress
  before and after the last requests finish, up to 5 s each time. On Workers, where the application
  never stops, a delivery outlives the response only through `runtime.waitUntil`: pass `waitUntil`
  to `RuntimePlugin` in the Worker entry.
- **`resetPassword(token, newPassword)`** answers `reset`, `invalid` or `expired`, and rejects an
  empty or over-1024-character password with `RangeError`. The token is bound to the account's email
  and current password hash, so once redeemed it is `invalid`, as is a token for an address the
  account no longer has. `setPasswordHash(id, hash, { expectedHash, expectedEmail })` must write
  only while both still match and answer whether it wrote
  (`UPDATE … WHERE password_hash = ? AND email = ?`, or `updateVersioned`); of two redemptions
  racing each other, the one whose write is refused answers `invalid`, as does one whose address
  changed while the new password was being hashed. After the write it reads the account and the
  stamp once more, so a `503` or `504` can come after the new password was saved. The token is then
  `invalid`; the user signs in with the new password.
- **Sessions end on reset.** `resetPassword` reads the session stamp (`accounts.sessionStamp`, else
  `signIn.sessionStamp`) before and after storing the hash and throws
  `AccountFlowConfigurationError` when it did not change: derive the stamp from the password hash or
  a version `setPasswordHash` bumps. There is one effective stamp: cookie sessions check
  `signIn.sessionStamp`, else `accounts.sessionStamp`, so a reset ends them when `signIn` is
  configured, and setting the two to different functions throws at construction. Pass the same
  function as `RefreshTokenService`'s `sessionStamp` so a reset ends refresh-token families too.
  Access tokens already issued live until they expire; `accessTokenRevocationStore` revokes them by
  id.
- **`sendEmailVerification(userId)`** answers `sent`, `already-verified` or `unknown-account`, and
  propagates a mailer failure. **`verifyEmail(token)`** answers `verified`, `already-verified`,
  `invalid` or `expired`; `markEmailVerified(id, email)` writes only while the account still has
  that email and returns whether it wrote, and a refused write answers `invalid`.
- **Lifetimes** default to `'1h'` for reset and `'24h'` for verification (`expiresIn`). A flow's
  `mail.template` renders through the mailer with `{ link, expiresAt }` (`expiresAt` is an ISO-8601
  string); without one a plain-text and HTML body is sent. `mail.from` names the sender (since
  0.15.0): set it when the mail provider has no default sender, because a mail with no sender from
  either place fails.

```typescript
import { CAPABILITIES } from '@setu-ts/common';
import type { IRouterApi } from '@setu-ts/common';

export function registerPasswordRoutes(router: IRouterApi): void {
  router.post('/password/forgot', async (ctx) => {
    const body = await ctx.request.json<unknown>();
    const email = (body as { email?: unknown } | null)?.email;
    if (typeof email !== 'string') return ctx.response.status(400).json({ error: 'email' });
    try {
      await ctx.services.get(CAPABILITIES.ACCOUNT_FLOWS).requestPasswordReset(email);
    } catch (error) {
      if (error instanceof RangeError) return ctx.response.status(400).json({ error: 'email' });
      throw error;
    }
    return ctx.response.status(202).json({ ok: true });
  });
  router.post('/password/reset', async (ctx) => {
    const body = (await ctx.request.json<unknown>()) as { token?: unknown; password?: unknown } | null;
    const token = body?.token;
    const password = body?.password;
    if (typeof token !== 'string' || typeof password !== 'string') {
      return ctx.response.status(400).json({ error: 'body' });
    }
    try {
      const outcome = await ctx.services
        .get(CAPABILITIES.ACCOUNT_FLOWS)
        .resetPassword(token, password);
      return outcome.status === 'reset'
        ? ctx.response.json({ ok: true })
        : ctx.response.status(400).json({ error: outcome.status });
    } catch (error) {
      if (error instanceof RangeError) return ctx.response.status(400).json({ error: 'password' });
      throw error;
    }
  });
}
```

### Accounts per tenant

Every method takes `{ tenantId }` as its last argument (since 0.15.0), and the directory's four
methods and `link` receive it as their last argument, `{ tenantId: string | null }`. A token issued
for one tenant redeems only for that tenant.

```typescript
import { CAPABILITIES } from '@setu-ts/common';
import type { IRouterApi } from '@setu-ts/common';

export function registerTenantPasswordRoute(router: IRouterApi): void {
  router.post('/password/forgot', async (ctx) => {
    const tenant = ctx.request.tenant?.id;
    if (tenant === undefined) return ctx.response.status(404).json({ error: 'tenant' });
    const body = await ctx.request.json<unknown>();
    const email = (body as { email?: unknown } | null)?.email;
    if (typeof email !== 'string') return ctx.response.status(400).json({ error: 'email' });
    try {
      await ctx.services.get(CAPABILITIES.ACCOUNT_FLOWS).requestPasswordReset(email, { tenantId: tenant });
    } catch (error) {
      if (error instanceof RangeError) return ctx.response.status(400).json({ error: 'email' });
      throw error;
    }
    return ctx.response.status(202).json({ ok: true });
  });
}
```

- **While a multi-tenancy service is registered**, a call that states no tenant throws
  `AccountFlowConfigurationError` before any lookup. When all tenants share the accounts, pass
  `{ tenantId: null }`. Never write `tenantId: ctx.request.tenant?.id ?? null`: a tenant that could
  not be resolved would then mean "shared".
- **The directory must use the tenant** in every lookup and in every write's condition, and return
  `tenantId` on each record. The service compares it with the call's tenant exactly: a different
  value is treated as no account, and a missing one is a configuration error. So is a record that
  names a tenant when the call named none. `resetPassword` and `verifyEmail` answer `invalid` for
  these errors and log them at `warn`, as `requestPasswordReset` does after it has answered;
  `sendEmailVerification` throws.
- **An empty, non-string or malformed tenant** is a `RangeError` when a token is issued, and
  `invalid` when one is redeemed.
- **`claims` on the record** are handed to the session stamp beside the id, for a stamp that needs
  the tenant to find the user. After a reset the account is read again before the second stamp; one
  removed meanwhile answers `invalid`.

Three related flows stay recipes: **lockout** is `rateLimitMiddleware` keyed on the submitted
address on the sign-in and reset routes; **password strength** is your own check before
`resetPassword`; **issued API tokens** are `apiKey.validate` over hashed tokens you store.
