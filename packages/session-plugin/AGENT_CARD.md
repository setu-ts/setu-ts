# @setu-ts/session-plugin — cookie sessions and form CSRF

**Add it:** `setu add session` prints the registration for `setu.config.ts`; use
`SessionPlugin({ csrf: {} })`. It provides `CAPABILITIES.SESSION` (`ISessionService`).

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

- Cookies encrypt by default; `mode: 'sign'` exposes payloads. `maxAge`: 7200 seconds; optional
  `idleTimeoutMs`: milliseconds. Defaults: secure, httpOnly, sameSite lax; local HTTP needs
  `cookie: { secure: false }`.
- Missing keys are `undefined`; nested mutations need another `set`.
- `csrf: {}` checks unsafe methods: `_csrf` field or `x-csrf-token` header.
- `csrf.exemptBearer` defaults true: authenticated header credentials with a new session skip CSRF
  and commit no cookie, even on excluded paths; not for restored sessions or non-Bearer
  Authorization. Token-to-cookie exchanges need false.
- Secrets: option → secrets manager → config → env; ≥32 characters. Arrays rotate (index 0 seals).

## Other options

- `store: 'memory'`, `'cache'` or an `ISessionStore` enables server-side storage.
- `regenerate` rotates the id and clears the form-CSRF token; refetch it after sign-in or MFA. Other
  data (tenant binding too) stays. `destroy` logs out.
- Remember-me: `rememberMaxAge`, `setPersistence('remember' | 'browser')`; its commit changes the id
  (CSRF token kept).
- `rolling` renews expiry; `tenantBinding` defaults to true and refuses tenant mismatches (403).
- Per-visitor responses get private, no-store and Vary: Cookie; a handler's own Cache-Control
  combines by middleware order (README, Caching). New visitors' public-page forms fail CSRF.
