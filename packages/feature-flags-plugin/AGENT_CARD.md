# @setu-ts/feature-flags-plugin — control feature rollout and route access

**Add it:** `setu add feature-flags` prints the registration; add `FeatureFlagsPlugin` with a
provider. It provides `CAPABILITIES.FEATURE_FLAGS` (`IFeatureFlags`).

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
- `isEnabled` is synchronous; the guard awaits `isEnabledAsync` when the service has it, and derives
  user and tenant ids from the request unless `context` overrides them. Enabled calls the handler;
  disabled redirects to `fallback` or answers 404 (or `statusCode`).
- Missing `CAPABILITIES.FEATURE_FLAGS` propagates the registry error, not a silent allow.

## Other options

- `provider` also selects `'memory'`, `'database'`, `'launchdarkly'`, `'custom'`.
- `MemoryProvider` supports `setFlag`, `removeFlag`, `replaceFlags`; config flags stay fixed.
- `statusCode` overrides the refusal status; `fallback` wins. Integer 400-599 only, else RangeError
  at creation; title names the status served.
- LaunchDarkly accepts `sdkKey` or injected `client`, `fallbackValue`, `initTimeoutSeconds`,
  `ldOptions`. A bad startup snapshot stays unhealthy until a valid refill. A `tenantId` targets a
  `tenant` context kind; `key`, `kind`, `anonymous`, `_meta` drop; `LaunchDarklyContext` is a union;
  narrow before `.key`.
