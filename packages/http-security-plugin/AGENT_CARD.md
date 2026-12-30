# @setu-ts/http-security-plugin — browser and transport protections

**Add it:** `setu add http-security` writes `HttpSecurityPlugin` with a 1 MiB body limit and the
default security headers. It provides middleware, with no capability token.

## Admit a browser frontend and check unsafe requests

Use this registration in `setu.config.ts`:

```ts
import { HttpSecurityPlugin } from '@setu-ts/http-security-plugin';

export const security = HttpSecurityPlugin({
  cors: { origin: ['https://app.example.com'], credentials: true },
  csrf: { trustedOrigins: ['https://app.example.com'], customHeader: 'x-csrf-token' },
  headers: { contentSecurityPolicy: { defaultSrc: "'self'" } },
});
```

## Give one route its own body limit

```ts
import type { IRouterApi } from '@setu-ts/common';

export function registerImportRoutes(router: IRouterApi): void {
  router.post('/imports', {
    maxBodyBytes: 20 * 1024 * 1024,
    handler: (ctx) => ctx.response.json({ accepted: true }),
  });
}
```

## Behaviour the types do not show

- Security headers are enabled by default: nosniff, frame denial, no-referrer, a year of strict
  transport security, and opener policy `same-origin-allow-popups`. No CSP by default.
- CSP `nonce: true` adds a fresh nonce to `script-src`. Read it with `cspNonceOf(ctx)` from
  @setu-ts/common.
- Cross-origin handling is opt-in. With `credentials: true`, an unrestricted origin matcher admits
  every browser origin; use an explicit list. `cors.origin: true` reflects; `'*'` is refused; a
  matcher may be async. `cors.maxAge: -1` turns the preflight cache off.
- CSRF checks unsafe methods against the request's own origin and `trustedOrigins`. `customHeader`
  requires a nonempty header. Use `csrf.exclude` for protocol endpoints and
  `acceptNullOriginSameOrigin: false` to refuse null origins.
- `requestSize.maxBodySize` is in bytes and defaults to 1048576. It checks the declared length only:
  larger returns 413, not plain digits 400, absent passes through. Bound the read itself with
  `RuntimePlugin({ maxBodyBytes })`.
- A route's `maxBodyBytes` (or `@MaxBodyBytes`) replaces both limits there, before sign-in is
  checked. Raise it only where needed.

## Other options

- `ipSecurity`: use `trustProxy` and `trustedProxies` (IPv4/IPv6 CIDR) or `proxyHops`. Select
  `forwardedHeader` or `ipHeader`.
- `headers: { enabled: false }` disables all headers; individual header options accept `false`.
- CSP supports reportOnly, workerSrc, frameAncestors, baseUri, formAction and
  upgradeInsecureRequests. Configure cross-origin opener/embedder/resource policies under headers.
