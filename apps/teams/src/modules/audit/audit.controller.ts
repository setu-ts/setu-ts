/**
 * Registers the audit route — owner only, through the scoped ROLE guard (a
 * non-owner may hold every permission through a custom role and still not be
 * an owner).
 *
 * @param router - The application router
 * @param services - The service registry
 */
import type { IRouterApi, IServiceRegistry } from '@setu-ts/common';
import { requireAuth, requireScopedRole } from '@setu-ts/auth-plugin';
import { requireTenant } from '../tenant.ts';
import { auditDeps, listAuditEntries } from './audit.service.ts';

/**
 * @param router - The application router
 * @param services - The service registry
 */
export function registerAuditRoutes(router: IRouterApi, services?: IServiceRegistry): void {
  if (services === undefined) throw new Error('audit routes need the service registry');
  const deps = (): ReturnType<typeof auditDeps> => auditDeps(services);
  router.get('/audit', {
    middleware: [requireAuth(), requireScopedRole('owner')],
    handler: async (ctx) =>
      ctx.response.json(await listAuditEntries(deps(), requireTenant(ctx).id)),
  });
}
