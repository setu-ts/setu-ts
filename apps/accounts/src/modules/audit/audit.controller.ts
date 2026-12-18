/**
 * The audit routes. The check itself lives in `src/audit/verify.ts`; this
 * module only serves it.
 *
 * @module
 */
import type { IRouterApi, IServiceRegistry } from '@setu-ts/common';
import { verifyAuditTrail } from '../../audit/verify.ts';

/**
 * Registers `GET /audit/verify`.
 *
 * @param router - The application router
 * @param services - The service registry
 * @throws {Error} When the registry was not passed
 */
export function registerAuditRoutes(router: IRouterApi, services?: IServiceRegistry): void {
  if (services === undefined) throw new Error('audit routes need the service registry');
  router.get('/audit/verify', async (ctx) => ctx.response.json(await verifyAuditTrail(services)));
}
