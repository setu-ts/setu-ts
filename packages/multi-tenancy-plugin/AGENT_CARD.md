# @setu-ts/multi-tenancy-plugin — resolve tenants and scope data

**Add it:** `setu add multi-tenancy` prints the `setu.config.ts` registration. Provides
`CAPABILITIES.MULTI_TENANCY` (`IMultiTenancyService`).

## Require a tenant from the host

```ts
import { MultiTenancyPlugin } from '@setu-ts/multi-tenancy-plugin';
export const tenancy = MultiTenancyPlugin({
  resolver: 'subdomain',
  subdomain: { baseDomain: 'example.com' },
  required: true,
  tenants: ['acme', 'globex'],
});
```

## Read one tenant's orders

```ts
import { CAPABILITIES, type IMultiTenancyService, type IRouterApi } from '@setu-ts/common';
export function orderRoutes(router: IRouterApi): void {
  router.get('/orders', {
    handler: async (ctx) => {
      const tenancy = ctx.services.get<IMultiTenancyService>(CAPABILITIES.MULTI_TENANCY);
      const orders = await tenancy.getRepository<{ id: string; total: number }>(ctx, 'Order').findAll();
      return ctx.response.json(orders);
    },
  });
}
```

## Behaviour the types do not show

- The middleware runs at priority 40, sets `ctx.request.tenant`; a required unresolved tenant
  answers `rejectionStatus` (400) before the handler.
- `subdomain.baseDomain` constrains hosts; else a multi-label host's first label is used.
- `getRepository` throws `TenantNotResolvedError` when unresolved.
- The default store is in-process memory; `createDatabaseTenantDataStore` (@setu-ts/database-plugin)
  serves all three arms: column stamping, `SET LOCAL search_path` per transaction, a per-tenant pool
  (`maxOpen` default 16, evicts idle only). Strategy names create no schemas or databases: provision
  each first, then list it in `tenants`. The schema arm 404s ids that cannot form a lowercase schema
  name; conform, or map ids to valid names in a strategy.
- The JWT resolver reads an unverified claim; bind verified tokens with auth's `tenantClaim`.
- `getRepositoryFor` trusts its explicit id; HTTP routes use the context.
- A third `getRepository`/`getRepositoryFor` argument, `db.transaction`'s unit of work, joins it
  (database store; its database arm and memory store refuse).
- With `tenants`, an unlisted id answers 404, a fault 503; without it any resolved id is the tenant.

## Other options

- `resolver`: a built-in name, an `ITenantResolver`, or an array of instances.
- `database` selects the arm; `dataStore` takes an instance or factory.
- `tenants` also takes a registry or factory; `tenantCache` bounds its cache.
- `prefixCacheKey` keys are `4:acme:<key>`; keep `cache.separator` non-empty, not digit-led.
