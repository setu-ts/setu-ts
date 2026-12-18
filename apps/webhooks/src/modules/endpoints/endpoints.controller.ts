import type { IRouterApi, IServiceRegistry } from '@setu-ts/common';
import { validateBody, validateParams } from '@setu-ts/validation-plugin';
import { z } from 'zod';
import { requireTenant } from '../tenant.ts';
import {
  CreateEndpointBody,
  EndpointParams,
  EndpointResponse,
  EndpointSecretResponse,
} from './endpoints.schemas.ts';
import {
  createEndpoint,
  endpointDeps,
  listEndpoints,
  rotateEndpoint,
} from './endpoints.service.ts';
import type { EndpointDeps } from './endpoints.service.ts';

const createBody = validateBody(CreateEndpointBody);
const params = validateParams(EndpointParams);

/**
 * Registers the endpoint routes, all tenant-scoped. `POST /endpoints` and
 * `POST /endpoints/:id/rotate` are the only responses that ever carry a
 * secret; `GET /endpoints` maps through {@linkcode toEndpointResponse},
 * which has no secret field. Dependencies resolve per request, because
 * registration runs before `start()`.
 *
 * @param router - The application router
 * @param services - The service registry
 */
export function registerEndpointsRoutes(router: IRouterApi, services?: IServiceRegistry): void {
  if (services === undefined) throw new Error('endpoint routes need the service registry');
  const deps = (): EndpointDeps => endpointDeps(services);
  router.group('/endpoints', (routes) => {
    routes.post('/', {
      middleware: [createBody],
      schema: { response: { 201: EndpointSecretResponse } },
      handler: async (ctx) => {
        const endpoint = await createEndpoint(deps(), requireTenant(ctx).id, createBody.value(ctx));
        return ctx.response.status(201).json({
          id: endpoint.id,
          url: endpoint.url,
          secret: endpoint.secret,
        });
      },
    });
    routes.post('/:id/rotate', {
      middleware: [params],
      schema: { response: { 200: EndpointSecretResponse } },
      handler: async (ctx) => {
        const endpoint = await rotateEndpoint(deps(), requireTenant(ctx).id, params.value(ctx).id);
        return ctx.response.json({ id: endpoint.id, url: endpoint.url, secret: endpoint.secret });
      },
    });
    routes.get('/', {
      schema: { response: { 200: z.array(EndpointResponse) } },
      handler: async (ctx) => ctx.response.json(await listEndpoints(deps(), requireTenant(ctx).id)),
    });
  });
}
