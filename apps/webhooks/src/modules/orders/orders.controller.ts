import type { IRouterApi, IServiceRegistry } from '@setu-ts/common';
import { validateBody, validateParams } from '@setu-ts/validation-plugin';
import { requireTenant } from '../tenant.ts';
import { CreateOrderBody, OrderParams, OrderResponse, UpdateOrderBody } from './orders.schemas.ts';
import { createOrder, orderDeps, toOrderResponse, updateOrder } from './orders.service.ts';
import type { OrderDeps } from './orders.service.ts';

const createBody = validateBody(CreateOrderBody);
const updateBody = validateBody(UpdateOrderBody);
const params = validateParams(OrderParams);

/**
 * Registers the order routes. The tenant comes from the tenant middleware
 * (`x-tenant-id`), so a request can only ever touch its own partition.
 * Dependencies resolve per request: registration runs before `start()`, and
 * the capabilities appear in the registry only then.
 *
 * @param router - The application router
 * @param services - The service registry
 */
export function registerOrdersRoutes(router: IRouterApi, services?: IServiceRegistry): void {
  if (services === undefined) throw new Error('order routes need the service registry');
  const deps = (): OrderDeps => orderDeps(services);
  router.group('/orders', (routes) => {
    routes.post('/', {
      middleware: [createBody],
      schema: { response: { 201: OrderResponse } },
      handler: async (ctx) => {
        const order = await createOrder(deps(), requireTenant(ctx).id, createBody.value(ctx));
        return ctx.response.status(201).json(toOrderResponse(order));
      },
    });
    routes.patch('/:id', {
      middleware: [params, updateBody],
      schema: { response: { 200: OrderResponse } },
      handler: async (ctx) => {
        const order = await updateOrder(
          deps(),
          requireTenant(ctx).id,
          params.value(ctx).id,
          updateBody.value(ctx),
        );
        return ctx.response.json(toOrderResponse(order));
      },
    });
  });
}
