# @setu-ts/auth-plugin — request authentication

**Add it:** `setu add auth`; register `AuthPlugin({ jwt: {}, rbac: { roles: {} } })`. Provides
`CAPABILITIES.AUTH`, `CAPABILITIES.JWT` (`jwt`), `CAPABILITIES.AUTHORIZATION` (`rbac`).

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
const body = await ctx.request.json<{ identifier: string; secret: string }>();
const principal = await auth.verifyCredentials(body, ctx.request);
if (principal === null) {
  ctx.response.status(401).json({ error: 'Invalid credentials' });
} else {
  const jwt = ctx.services.get<IJwtService>(CAPABILITIES.JWT);
  const token = await jwt.sign({ sub: principal.id, roles: principal.roles }, { expiresIn: '1h' });
  ctx.response.json({ token });
}
```

## Behaviour and options

- After startup, `ISignedValues.signRoute` binds the method. HEAD throws TypeError. Sign GET.
- Passive auth (300) needs guards. No principal: 401; denied: 403; no RBAC: 501. Scoped grant source
  errors or limit breaches return 503. Scoped RBAC policies need target `context`.
- API-key `validate`: null = bad key; throw → 503.
- API-key, JWT and issuer headers refuse Cookie.
- JWT_SECRET: option → secrets → config → env. HS256 needs ≥32 bytes; RS256 skips lookup; canonical
  base64url.
- Sign-in/MFA clear CSRF. `signIn.sessionStamp` (else `accounts.sessionStamp`) revokes sessions.
  JWTs need non-empty `sub`; scoped tokens fail RBAC guards. `tenantClaim` binds tokens to tenants.
- `requireAuth({ credentials: 'header' })` limits credential kind; `signInPage` redirects with
  `returnTo`; APIs keep 401. Accept fallback needs explicit HTML/XHTML at positive q.
- `requireScopes` is ALL-of; `definePolicy`/`requirePolicy` for policies; `scopedRbac` scopes.
- `createQuota({ message })` sets the 429 detail; `quota.usage(key)` reads budgets.
- `RefreshTokenService` needs `resolvePrincipal` (re-reads the user; `null` refuses).
- Links: `signedValues`/`requireSignedUrl`, not JWTs; `accounts`: reset/verify.
