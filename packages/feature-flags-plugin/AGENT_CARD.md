# @setu-ts/feature-flags-plugin — control feature rollout and route access

**Add it:** `setu add feature-flags` writes `FeatureFlagsPlugin({ provider: 'memory' })`. It
provides `CAPABILITIES.FEATURE_FLAGS` (`IFeatureFlags`).

## Define a targeted rollout

```ts
import { FeatureFlagsPlugin } from '@setu-ts/feature-flags-plugin';

export const flags = FeatureFlagsPlugin({
  provider: 'config',
  options: {
    flags: {
      'new-checkout': { enabled: false, users: ['user-1'] },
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
    handler: (ctx) => {
      const flags = ctx.services.get<IFeatureFlags>(CAPABILITIES.FEATURE_FLAGS);
      const dark = flags.isEnabled('dark-mode', ctx.request.user ? { userId: ctx.request.user.id } : undefined);
      return ctx.response.json({ dark });
    },
  });
}
```

## Behaviour the types do not show

- For local definitions, unknown flags are false. A non-empty `tenants` list restricts first; a
  matching `users` entry overrides even `enabled: false`.
- Partial percentage rollouts need `userId`; the bucket is deterministic for flag plus user.
  `percentage: 100` needs no user id.
- `enabled` is `true` or `false`; a malformed database row is off and logged. `refreshIntervalMs` is
  a whole number from 1 to 2147483647 (default 30000).
- Evaluate with `isEnabled` or `isEnabledAsync` when supported. `FlagContext` from @setu-ts/common
  takes userId, tenantId and attributes. The guard derives IDs unless context overrides them.
  Disabled redirects to fallback or returns statusCode (404 by default).

## Other options

- `provider` also selects `'memory'`, `'database'`, `'launchdarkly'`, `'custom'`.
- `MemoryProvider` supports `setFlag`, `removeFlag`, `replaceFlags`; config flags stay fixed.
- `statusCode` overrides the refusal status; `fallback` wins. Integer 400-599 only, else RangeError
  at creation; title names the status served.
- Database uses `options.store` with `IFlagStore.loadFlags`. Custom uses `options.instance`.
  LaunchDarkly accepts `sdkKey` or injected `client`, plus `fallbackValue`.
