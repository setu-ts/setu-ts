# @setu-ts/service-discovery-plugin

**Add:** `setu add service-discovery`; register in `setu.config.ts`. Provides
`CAPABILITIES.SERVICE_DISCOVERY` (`IServiceDiscovery`).

## Static pool

```ts
import { ServiceDiscoveryPlugin } from '@setu-ts/service-discovery-plugin';

export const discovery = ServiceDiscoveryPlugin({
  provider: 'static',
  services: {
    billing: [{ host: '10.0.0.1', port: 8080 }, { host: '10.0.0.2', port: 8080 }],
  },
});
```

## URL

```ts
import { CAPABILITIES } from '@setu-ts/common';
import type { IRouterApi, IServiceDiscovery } from '@setu-ts/common';

export function registerBillingRoutes(router: IRouterApi): void {
  router.get('/billing-location', {
    handler: async (ctx) => {
      const discovery = ctx.services.get<IServiceDiscovery>(CAPABILITIES.SERVICE_DISCOVERY);
      const url = await discovery.resolveUrl('billing', '/invoices');
      return url === null
        ? ctx.response.status(503).json({ error: 'No billing instance' })
        : ctx.response.json({ url });
    },
  });
}
```

## Rules

- `resolve` includes ejected instances. `pick` filters with full-pool fallback. `pick`/`resolveUrl`
  return `null` when empty. Default round-robin. A cold outage throws `DiscoveryUnavailableError`
  (503).
- Warm reads use cache; a read (watched too) starts background refresh once `cacheTtlMs` old (30000
  ms; `0` every call; bad values refused). Cold reads share `resolveTimeoutMs` (2000 ms; `0`
  unbounded).
- `emptyAnswerGraceMs` holds warm lists on empty answers (30000 ms; `0` immediate). A timer re-reads
  at expiry; empty results reach watchers unprompted. Nonempty answers/close end it.
- `watch(name, listener)` resolves an unsubscribe function. Joiners get the cached list first.
- DNS absent names resolve an empty list. Other errors reject.
- Consul, or a custom provider implementing `registerSelf`, supports `selfRegistration` with
  serviceName, address and port. static, kubernetes and dns refuse with
  `SelfRegistrationNotSupportedError`. A custom `registerSelf` must apply `registration.check`.
- `await discoveryFetch(discovery, 'billing', '/invoices', init)` calls an instance once and reports
  the outcome for ejection. Other clients: `report(instance, 'success' | 'failure')`. Tune
  failureThreshold, windowMs, durationMs and maxEjectionPercent in `ejection`.

Providers: static/consul/kubernetes/dns/custom. `strategy` or a `pick` override selects round-robin,
random or weighted-random. `ejection: false` disables ejection. DNS needs runtime `dns` (`servers`:
`createDnsResolver`).
