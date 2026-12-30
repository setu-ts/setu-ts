# @setu-ts/feature-flags-plugin — control feature rollout and route access

**Add it:** `setu add feature-flags` writes `FeatureFlagsPlugin({ provider: 'memory' })`, providing
`CAPABILITIES.FEATURE_FLAGS` (`IFeatureFlags`).

## Define a targeted rollout

```ts
import { FeatureFlagsPlugin } from '@setu-ts/feature-flags-plugin';

export const flags = FeatureFlagsPlugin({
  provider: 'static',
  options: {
    flags: {
      'new-checkout': { enabled: true, users: ['user-1'], percentage: 0 },
      'dark-mode': { enabled: true, percentage: 25 },
    },
  },
});
```

## Guard a route and evaluate a flag

```ts
import { CAPABILITIES, type IFeatureFlags, type IRouterApi } from '@setu-ts/common';
import { createFlagGuard } from '@setu-ts/feature-flags-plugin';

export function registerCheckoutRoutes(router: IRouterApi): void {
  router.get('/checkout', {
    middleware: [createFlagGuard('new-checkout', { fallback: '/waitlist' })],
    handler: (ctx) => ctx.response.json({
      dark: ctx.services.get<IFeatureFlags>(CAPABILITIES.FEATURE_FLAGS)
        .isEnabled('dark-mode', ctx.request.user ? { userId: ctx.request.user.id } : undefined),
    }),
  });
}
```

## Behaviour the types do not show

- Order: `enabled: false` off for everyone; then `tenants`; then `users`; then `percentage`. Unknown
  flags are false. Unknown option keys/definition fields and empty `users`/`tenants` lists are
  refused.
- Percentage shares go down to 0.01%, stable per flag and user. Partial rollouts need `userId`;
  `percentage: 100` needs none.
- Database: `refreshIntervalMs` 1–2147483647 (default 30000); `requestTimeoutMs` bounds one load
  (default 5000, `0` = none); loads never overlap; a bad row is off, others load, logged once until
  it changes. First-load failure stops startup; later failures keep the last snapshot.
- Guard `context`: object or per-request function; a failing function closes the route. Disabled
  redirects to `fallback` or returns `statusCode` (404 by default).
- LaunchDarkly: an edited flag falls back alone until refill; `isEnabledAsync` answers `false` for
  unknown flags once connected; `stop()` flushes. No `userId` = shared `__anonymous__` key; pass a
  cookie id as `userId`.

## Other options

- `provider` also selects `'memory'`, `'database'`, `'launchdarkly'`, `'custom'`.
- `MemoryProvider`: `setFlag` / `removeFlag` / `replaceFlags`; static flags stay fixed.
- `statusCode` 400–599 only, else RangeError at creation; `fallback` wins; title names the status.
- Database: `options.store` (`IFlagStore.loadFlags`). Custom: `options.instance`. LaunchDarkly:
  `sdkKey` or injected `client`, plus `fallbackValue`.
