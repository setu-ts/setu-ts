import { DatabaseAuditStorage, verifyAuditEntries } from '@setu-ts/audit-plugin';
import { CAPABILITIES } from '@setu-ts/common';
import type { IRouterApi, IServiceRegistry } from '@setu-ts/common';
import type { IDatabaseService } from '@setu-ts/database-plugin';
import { createAuditDbClient } from './audit.client.ts';
import { AUDIT_INTEGRITY } from './audit.integrity.ts';

/**
 * Registers the audit routes over the same client the plugin writes with. The
 * storage is built once here, at registration; its `query()` resolves the
 * database at call time, never at registration.
 *
 * @param router - The application router
 * @param services - The application service registry
 */
export function registerAuditRoutes(router: IRouterApi, services: IServiceRegistry): void {
  const auditStorage = new DatabaseAuditStorage({
    client: createAuditDbClient(() => services.get<IDatabaseService>(CAPABILITIES.DATABASE)),
  });

  router.group('/audit', (routes) => {
    // Verifies the whole stored trail: `valid` is true while no stored row has
    // been edited since it was signed.
    routes.get('/verify', async (ctx) => {
      const entries = await auditStorage.query();
      return ctx.response.json(await verifyAuditEntries(entries, AUDIT_INTEGRITY.keys));
    });
  });
}
