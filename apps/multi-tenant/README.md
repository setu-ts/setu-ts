# Multi-tenant example

The `MultiTenancyPlugin` resolves a tenant from `x-tenant-id` and checks it against the `tenants`
list (`acme`, `globex`). With `database: new DatabasePerTenant()` and
`createDatabaseTenantDataStore({ databases })`, every tenant operation runs on the tenant's own
connected database service, built from `databases(tenantId)` — here `{ type: 'memory' }`, so the
example needs no external service. A request naming any other tenant answers `404 Unknown Tenant`
before a handler runs.

`maxOpen` bounds how many per-tenant database services the pool holds open at once (the default of
16 here; least-recently-used idle services are closed past it). A deployment points `databases` at
real databases — Drizzle, Prisma, D1 — built from its own configuration or secret store, the
framework never builds a connection string.

```bash
pnpm --dir apps/multi-tenant run start
pnpm --dir apps/multi-tenant run smoke
```

The smoke check proves that each tenant reads only its own writes — `globex` cannot read `acme`'s
note, and each tenant's list grows by its own write alone — and that `initech` — not in the list —
is refused and creates nothing.

A queue job or message handler that reads a tenant id from its payload checks it the same way with
`lookupTenant` before touching the trusted `getRepositoryFor`:

```typescript
const tenancy = services.get<IMultiTenancyService>(CAPABILITIES.MULTI_TENANCY);
const tenant = await tenancy.lookupTenant(job.tenantId);
if (!tenant.present) return; // unknown tenant: drop the job
await tenancy.getRepositoryFor<Note>(tenant.value.id, 'Note').create({ text: job.text });
```

Read the [example deep dive](../../docs/examples.md#multi-tenant) for the concept and source
walkthrough.
