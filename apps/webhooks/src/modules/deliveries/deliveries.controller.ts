import type { IRouterApi, IServiceRegistry } from '@setu-ts/common';
import { notFound } from '@setu-ts/exceptions';
import { validateParams } from '@setu-ts/validation-plugin';
import { z } from 'zod';
import { requireTenant } from '../tenant.ts';
import { DeliveryParams, DeliveryResponse } from './deliveries.schemas.ts';
import { deliveryDeps } from './deliveries.wiring.ts';
import { redeliver } from './deliveries.service.ts';
import type { DeliveryDeps } from './deliveries.service.ts';
import type { WebhookDelivery } from '../entities.ts';

const params = validateParams(DeliveryParams);

/** The delivery as the routes return it. */
function toDeliveryResponse(delivery: WebhookDelivery): DeliveryResponse {
  return {
    id: delivery.id,
    endpointId: delivery.endpointId,
    webhookId: delivery.webhookId,
    eventType: delivery.eventType,
    status: delivery.status,
    attempts: delivery.attempts,
    lastStatus: delivery.lastStatus,
    lastError: delivery.lastError,
    nextAttemptAt: delivery.nextAttemptAt,
    createdAt: delivery.createdAt,
  };
}

/**
 * Registers the delivery routes. The list never carries a secret and never
 * carries another tenant's rows; redelivery resets only this tenant's row.
 * Dependencies resolve per request, because registration runs before
 * `start()`.
 *
 * @param router - The application router
 * @param services - The service registry
 */
export function registerDeliveriesRoutes(router: IRouterApi, services?: IServiceRegistry): void {
  if (services === undefined) throw new Error('delivery routes need the service registry');
  const deps = (): DeliveryDeps => deliveryDeps(services);
  router.group('/deliveries', (routes) => {
    routes.get('/', {
      schema: { response: { 200: z.array(DeliveryResponse) } },
      handler: async (ctx) => {
        const all = await deps().delivery(requireTenant(ctx).id).findAll();
        const newestFirst = all
          .slice()
          .sort((a, b) => b.createdAt - a.createdAt)
          .map(toDeliveryResponse);
        return ctx.response.json(newestFirst);
      },
    });
    routes.post('/:id/redeliver', {
      middleware: [params],
      schema: { response: { 200: DeliveryResponse } },
      handler: async (ctx) => {
        const reset = await redeliver(deps(), requireTenant(ctx).id, params.value(ctx).id);
        if (reset === null) throw notFound('Delivery not found.');
        return ctx.response.json(toDeliveryResponse(reset));
      },
    });
  });
}
