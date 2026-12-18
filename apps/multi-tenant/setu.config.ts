import { createDatabaseTenantDataStore, DatabasePlugin } from '@setu-ts/database-plugin';
import type { DatabasePluginOptions } from '@setu-ts/database-plugin';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { DatabasePerTenant, MultiTenancyPlugin } from '@setu-ts/multi-tenancy-plugin';
import { RuntimePlugin } from '@setu-ts/runtime';
import { registerModules } from './src/modules/index.ts';

/** The request header that names the tenant. */
export const TENANT_HEADER = 'x-tenant-id';

/** The tenants that exist; any other id answers 404 Unknown Tenant. */
export const TENANTS = ['acme', 'globex'] as const;

/**
 * Builds each tenant's database options. The memory arm stands in for a
 * connection here so the example runs with no external service; a deployment
 * returns its real database options — Drizzle, Prisma, D1 — from its own
 * configuration or secret store.
 */
function databases(): DatabasePluginOptions {
  return { type: 'memory' };
}

/** Builds an application whose every tenant reads and writes its own database, without starting it. */
export function createApp(): IKernelApplication {
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      DatabasePlugin({ type: 'memory' }),
      MultiTenancyPlugin({
        resolver: 'header',
        header: { name: TENANT_HEADER },
        required: true,
        tenants: TENANTS,
        // Each tenant is named by `DatabasePerTenant` and served by its own
        // connected service, built from `databases()` per tenant; the pool
        // keeps at most `maxOpen` of them open while one is idle — the
        // default of 16 — closes the least-recently-used idle one past it,
        // and builds one more only when every open service is leased.
        database: new DatabasePerTenant(),
        dataStore: createDatabaseTenantDataStore({ databases }),
      }),
    ],
  });

  registerModules(app.router, app.services);

  return app;
}
