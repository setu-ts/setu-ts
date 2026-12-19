import type { HandlerResult, IRequestContext } from '@setu-ts/common';
import {
  ApiResponse,
  Controller,
  Ctx,
  Get,
  Param,
  Params,
  Post,
  ValidateParams,
} from '@setu-ts/decorator-plugin';
import { notFound } from '@setu-ts/exceptions';
import { z } from 'zod';
import { requireTenant } from '../tenant.ts';
import { DeliveryParams, DeliveryResponse } from './deliveries.schemas.ts';
import { deliveryDeps } from './deliveries.wiring.ts';
import { redeliver } from './deliveries.service.ts';
import type { WebhookDelivery } from '../entities.ts';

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
 * The delivery routes. The list never carries a secret and never carries
 * another tenant's rows; redelivery resets only this tenant's row.
 * Dependencies resolve per request, because registration runs before
 * `start()`.
 */
@Controller('/deliveries')
export class DeliveriesController {
  /**
   * Lists the tenant's deliveries, newest first.
   *
   * @param ctx - The request context
   * @returns The delivery list as JSON
   */
  @Get('/')
  @ApiResponse({ status: 200, schema: z.array(DeliveryResponse) })
  @Params(Ctx())
  async list(ctx: IRequestContext): Promise<HandlerResult> {
    const all = await deliveryDeps(ctx.services).delivery(requireTenant(ctx).id).findAll();
    const newestFirst = all
      .slice()
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(toDeliveryResponse);
    return ctx.response.json(newestFirst);
  }

  /**
   * Re-queues one settled delivery of the tenant.
   *
   * @param ctx - The request context
   * @param id - The validated delivery id
   * @returns The reset delivery as JSON
   * @throws {import('@setu-ts/exceptions').HttpError} 404 when the id is not
   *   this tenant's, 409 while the delivery is not settled
   */
  @Post('/:id/redeliver')
  @ValidateParams(DeliveryParams)
  @ApiResponse({ status: 200, schema: DeliveryResponse })
  @Params(Ctx(), Param('id'))
  async redeliver(ctx: IRequestContext, id: string): Promise<HandlerResult> {
    const reset = await redeliver(deliveryDeps(ctx.services), requireTenant(ctx).id, id);
    if (reset === null) throw notFound('Delivery not found.');
    return ctx.response.json(toDeliveryResponse(reset));
  }
}
