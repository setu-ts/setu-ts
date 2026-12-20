import type { HandlerResult, IRequestContext } from '@setu-ts/common';
import {
  ApiResponse,
  Body,
  Controller,
  Ctx,
  Param,
  Params,
  Patch,
  Post,
  ValidateBody,
  ValidateParams,
} from '@setu-ts/decorator-plugin';
import { requireTenant } from '../tenant.ts';
import { CreateOrderBody, OrderParams, OrderResponse, UpdateOrderBody } from './orders.schemas.ts';
import { createOrder, orderDeps, toOrderResponse, updateOrder } from './orders.service.ts';

/**
 * The order routes. The tenant comes from the tenant middleware
 * (`x-tenant-id`), so a request can only ever touch its own partition.
 * Dependencies resolve per request: registration runs before `start()`, and
 * the capabilities appear in the registry only then.
 */
@Controller('/orders')
export class OrdersController {
  /**
   * Creates an order and publishes its `order.changed` event.
   *
   * @param ctx - The request context
   * @param body - The validated request body
   * @returns The created order as JSON
   */
  @Post('/')
  @ValidateBody(CreateOrderBody)
  @ApiResponse({ status: 201, schema: OrderResponse })
  @Params(Ctx(), Body<CreateOrderBody>())
  async create(ctx: IRequestContext, body: CreateOrderBody): Promise<HandlerResult> {
    const order = await createOrder(orderDeps(ctx.services), requireTenant(ctx).id, body);
    return ctx.response.status(201).json(toOrderResponse(order));
  }

  /**
   * Changes an order and publishes the change, exactly as creating does.
   *
   * @param ctx - The request context
   * @param id - The validated order id
   * @param body - The validated request body
   * @returns The updated order as JSON
   * @throws {import('@setu-ts/exceptions').HttpError} 404 when the id is not
   *   this tenant's order
   */
  @Patch('/:id')
  @ValidateParams(OrderParams)
  @ValidateBody(UpdateOrderBody)
  @ApiResponse({ status: 200, schema: OrderResponse })
  @Params(Ctx(), Param('id'), Body<UpdateOrderBody>())
  async update(ctx: IRequestContext, id: string, body: UpdateOrderBody): Promise<HandlerResult> {
    const order = await updateOrder(orderDeps(ctx.services), requireTenant(ctx).id, id, body);
    return ctx.response.json(toOrderResponse(order));
  }
}
