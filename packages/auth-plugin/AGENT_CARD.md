# @setu-ts/auth-plugin — request authentication

**Add it:** `setu add auth`; register `AuthPlugin({ jwt: {}, rbac: { roles: {} } })`. Provides
`CAPABILITIES.AUTH`, `CAPABILITIES.JWT`, `CAPABILITIES.AUTHORIZATION`.

## Protect orders

```ts
import type { IRouterApi } from '@setu-ts/common';
import { requireAuth, requirePermission } from '@setu-ts/auth-plugin';

export function registerOrderRoutes(router: IRouterApi): void {
  router.get('/orders', {
    middleware: [requireAuth(), requirePermission('orders:read')],
    handler: (ctx) => ctx.response.json({ userId: ctx.request.user?.id }),
  });
}
```

## Sign a token

Needs `local: { verify }`.

```ts
import { CAPABILITIES } from '@setu-ts/common';
import type { IAuthService, IJwtService } from '@setu-ts/common';

const auth = ctx.services.get<IAuthService>(CAPABILITIES.AUTH);
const principal = await auth.verifyCredentials(
  await ctx.request.json<{ identifier: string; secret: string }>(),
  ctx.request,
);
if (principal === null) {
  ctx.response.status(401).json({ error: 'Invalid credentials' });
} else {
  const jwt = ctx.services.get<IJwtService>(CAPABILITIES.JWT);
  const token = await jwt.sign({ sub: principal.id, roles: principal.roles }, { expiresIn: '1h' });
  ctx.response.json({ token });
}
```

## Behaviour

- For signed route links, `ISignedValues.signRoute` binds the method. Sign GET for HEAD callers.
- Guards enforce authentication (401) or authorization (403, or 501 without RBAC).
- A principal `id` is non-empty text (`String(user.id)`); anything else is `InvalidPrincipalError`.
- API-key `validate`: null = bad; throw → 503. Other callbacks and stores that throw: guarded routes
  answer 503, not 401. Return null only for "no user".
- `sign` without `expiresIn` ends the token after 15 minutes; `'never'` for no end.
- Login: `hasher.verify(user?.passwordHash, password)`; a missing user takes the same work.
- JWT_SECRET: option → secrets → config → env. HS256 needs ≥32 bytes; RS256 skips lookup.
- `requireAuth({ strategies: ['api-key'] })` selects strategies by configured name.
- Sign-in/MFA clear CSRF. `signIn.sessionStamp` (else `accounts.sessionStamp`) revokes sessions.
  JWTs need non-empty `sub`; scoped tokens fail RBAC guards; `tenantClaim` binds tenants.
- `requireAuth({ credentials: 'header' })` limits credential kind. `signInPage` redirects GET/HEAD
  navigations (Sec-Fetch-Mode navigate, else an HTML/XHTML Accept; never XHR or its own path) with
  `returnTo`; else 401.
- `requireScopes` is ALL-of; `definePolicy`/`requirePolicy` for policies; `scopedRbac` scopes.
- `issuers` trusts external JWTs. `resourceServer` sets resourceHosts; top-level
  confineScopedTokens. `signIn` needs SessionPlugin and supplies `CAPABILITIES.AUTH_EVENTS`.
- `RefreshTokenService` requires `resolvePrincipal`. Set sessionStamp for revocation,
  refreshTokenFamilyMaxAge for lifetime. Production: `RedisRefreshTokenStore`.
- Links: `signedValues`/`requireSignedUrl`, not JWTs; `accounts` reset/verify; pass `{ tenant }`
  with tenants.
