/**
 * Read routes for what the digest worker has seen.
 *
 * @module
 */
import type { IRouterApi, IServiceRegistry } from '@setu-ts/common';
import { PIPELINE_LOG } from './digest.service.ts';
import type { IPipelineLog } from './digest.service.ts';

/**
 * Registers `GET /digests`.
 *
 * @param router - The application router
 * @param services - The service registry
 */
export function registerDigestRoutes(router: IRouterApi, services?: IServiceRegistry): void {
  if (services === undefined) throw new Error('digest routes need the service registry');

  router.get('/digests', (ctx) =>
    ctx.response.json(services.get<IPipelineLog>(PIPELINE_LOG).snapshot()),
  );
}
