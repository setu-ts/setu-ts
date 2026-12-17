# @setu-ts/session-plugin — cookie sessions and form CSRF

**Add it:** `setu add session` prints config registration. Use `SessionPlugin({ csrf: {} })` for
`CAPABILITIES.SESSION` (`ISessionService`).

## Save and read a shopping cart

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

## Render a form that passes CSRF verification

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

## Behaviour the types do not show

- Accept-based HTML detection requires explicit `text/html` with valid positive quality.
- Cookies encrypt by default; `mode: 'sign'` exposes payloads. `maxAge`: 7200 seconds; optional
  `idleTimeoutMs`: milliseconds. Defaults: secure, httpOnly, sameSite lax; local HTTP needs
  `cookie: { secure: false }`.
- Missing keys yield `undefined`; persist nested changes with `set`.
- `csrf: {}` checks unsafe methods: `_csrf` field or `x-csrf-token` header.
- `csrf.exemptBearer` defaults true: authenticated header credentials with a new session skip CSRF
  and commit no cookie, even on excluded paths; not for restored sessions or non-Bearer
  Authorization. Token-to-cookie exchanges need false.
- Secrets: option → secrets manager → config → env; ≥32 characters. Arrays rotate (index 0 seals).

## Other options

- `store: 'memory'`, `'cache'` or an `ISessionStore` enables server-side storage.
- `regenerate` rotates id, keeps session data and clears CSRF; refetch after sign-in or MFA.
  `destroy` logs out.
- Remember-me uses `rememberMaxAge` and `setPersistence`. Commit rotates id and keeps CSRF.
- `rolling` renews expiry; `tenantBinding` defaults to true and refuses tenant mismatches (403).
- Per-visitor responses get private, no-store and Vary: Cookie. Handler Cache-Control combines by
  middleware order. Public forms for new visitors fail CSRF.
