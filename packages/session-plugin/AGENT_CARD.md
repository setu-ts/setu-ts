# @setu-ts/session-plugin — cookie sessions and form CSRF

**Add it:** `setu add session` prints registration. Use `SessionPlugin({ csrf: {} })` for
`CAPABILITIES.SESSION` (`ISessionService`).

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

- HTML detection needs explicit `text/html` with q > 0.
- Cookies encrypt by default; `mode: 'sign'` exposes them. `maxAge`: 7200 s; optional
  `idleTimeoutMs` in ms. Defaults: secure, httpOnly, lax; local HTTP needs
  `cookie: { secure: false }`. Segments decode canonically.
- Missing keys yield `undefined`; commit nested changes with `set`.
- `csrf: {}` checks unsafe methods: `_csrf` field or `x-csrf-token` header.
- `csrf.exemptBearer` defaults true: a header credential (Bearer, X-API-Key) that restored no
  session skips CSRF and commits no cookie, even on excluded paths; not for restored sessions or
  non-Bearer Authorization. Token-to-cookie exchanges need false.
- `csrf.exclude`: only for a route no browser session ever reaches (a mounted machine surface or an
  unauthenticated webhook), never a form route.
- Secrets: option → secrets → config → env; ≥32 chars. Arrays rotate, index 0 seals.

## Other options

- `store: 'memory'`, `'cache'` or `ISessionStore` stores server-side.
- `regenerate` rotates id, keeps data and clears CSRF; refetch after sign-in/MFA; `destroy` logs
  out.
- Remember-me: `rememberMaxAge`, `setPersistence`. Commit rotates id and keeps CSRF.
- `rolling` renews expiry; `tenantBinding` defaults true; mismatch refuses (403).
- Per-visitor responses get private, no-store, Vary: Cookie. Handler Cache-Control combines by
  middleware order. Public forms for new visitors fail CSRF.
