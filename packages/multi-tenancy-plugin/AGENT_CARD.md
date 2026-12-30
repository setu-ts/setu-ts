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
  answers `rejectionStatus` (400) before the handler. A resolver that throws answers 503: return
  `none()` for no tenant.
- `getRepository` throws `TenantNotResolvedError` when unresolved.
- The default store is in-process memory. `createDatabaseTenantDataStore` (@setu-ts/database-plugin)
  serves column, schema or database isolation. Provision schemas/databases first. Schema names must
  be lowercase. A second tenant in one transaction throws `TenantSchemaConflictError`. Per-tenant
  pools use `databases`, `maxOpen` and `acquireTimeoutMs` (503 on expiry). A refused ID gives
  `TenantIdRefusedError` (404).
- The JWT resolver reads an unverified claim; bind verified tokens with auth's `tenantClaim`. A text
  claim names the tenant; a whole number of at least 0 becomes text; others name none.
- `getRepositoryFor` trusts its explicit id; HTTP routes use the context.
- A third `getRepository`/`getRepositoryFor` argument, `db.transaction`'s unit of work, joins it
  (database store; its database arm and memory store refuse).
- With `tenants`, an unlisted id answers 404, a fault 503; without it any resolved id is the tenant.

## Other options

- `resolver`: a known name, an object with a resolve method, or an array of resolver objects.
  Malformed entries refuse registration.
- `database` selects the arm; `dataStore` takes an instance or factory.
- `tenants` also takes a registry or factory; `tenantCache` bounds its cache.
- Use `getTenantCachePrefix(ctx)` to read the request cache prefix.
