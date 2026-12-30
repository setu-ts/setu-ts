# @setu-ts/session-plugin — cookie sessions and form CSRF

**Add it:** `setu add session` writes `SessionPlugin()` and a SESSION_SECRET, or prints the call.
Pass `csrf: {}` for form CSRF. Provides `CAPABILITIES.SESSION` (`ISessionService`).

## Save and read a cart

```ts
import type { IRouterApi } from '@setu-ts/common';
import { getSession } from '@setu-ts/session-plugin';

export function registerCartRoutes(router: IRouterApi): void {
  router.post('/cart', {
    handler: (ctx) => {
      getSession(ctx).set('cartId', 'cart-1');
      return ctx.response.json({ ok: true });
    },
  });
  router.get('/cart', {
    handler: (ctx) => ctx.response.json({ cartId: getSession(ctx).get<string>('cartId') ?? null }),
  });
}
```

## Render a form that passes CSRF

```ts
import type { IRouterApi } from '@setu-ts/common';
import { csrfTokenField } from '@setu-ts/session-plugin';

export function registerCartFormRoutes(router: IRouterApi): void {
  router.get('/cart/form', {
    handler: (ctx) => ctx.response.html(
      `<form method="post" action="/cart">${csrfTokenField(ctx)}<button>Save</button></form>`,
    ),
  });
}
```

## Behaviour the types hide

- Cookies encrypt by default; `mode: 'sign'` exposes them. `maxAge`: 7200 s; optional
  `idleTimeoutMs` in ms. Defaults: secure, httpOnly, lax; local HTTP needs
  `cookie: { secure: false }`.
- Missing keys yield `undefined`; commit nested changes with `set`.
- `csrf: {}` checks unsafe methods: use the _csrf form field or send `getCsrfToken(ctx)` in the
  x-csrf-token header.
- `csrf.signInPage: '/login'` redirects a form without a session.
- `csrf.exemptBearer` defaults true: a strategy-authenticated header credential (Bearer, X-API-Key)
  that restored no session skips CSRF, sets no cookie, even on excluded paths; not beside non-Bearer
  Authorization. Token-to-cookie exchanges need false.
- `csrf.exclude`: only for a route no browser session reaches (machine surface, webhook), never a
  form route.
- Use `secretName` to choose the lookup key (secrets, config, env). Secrets: ≥32 chars. Arrays
  rotate with index 0 current.

## Other options

- `store: 'memory'`, `'cache'` or `ISessionStore` stores server-side. Default
  `storeCommit: 'changes'` merges keys; snapshot replaces.
- `regenerate` rotates id, keeps data, clears CSRF (refetch): call at sign-in/MFA and when setting
  keys after clearing. `destroy` logs out.
- Remember-me: `rememberMaxAge` and `setPersistence`.
- `rolling` renews expiry; `tenantBinding` (default true) ties sessions with data to a tenant;
  mismatch: 403.
- Per-visitor responses: private, no-store.
- `public`-cached pages' forms fail CSRF.
