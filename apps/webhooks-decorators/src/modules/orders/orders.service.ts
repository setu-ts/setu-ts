/**
 * Orders, and the integration event every order change publishes through the
 * transactional outbox: the business write and the event row commit together,
 * and the caller asks for a dispatch after the transaction resolves.
 *
 * @module
 */
import { defineIntegrationEvent } from '@setu-ts/messaging-plugin';
import type { IOutbox } from '@setu-ts/messaging-plugin';
import type { IDatabaseService, IUnitOfWork } from '@setu-ts/database-plugin';
import type { ITenantRepository, ITenantUnitOfWork } from '@setu-ts/common';
import type { IMultiTenancyService, IRuntimeServices } from '@setu-ts/common';
import type { IServiceRegistry } from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';
import { z } from 'zod';
import { notFound } from '@setu-ts/exceptions';
import { ORDERS_ENTITY } from '../entities.ts';
import type { Order } from '../entities.ts';
import type { CreateOrderBody, UpdateOrderBody } from './orders.schemas.ts';

/**
 * The event published on every order write. `tenantId` rides in the payload,
 * because the queue jobs and the fan-out are not HTTP work: they scope their
 * repositories with `getRepositoryFor`, which needs the id the event carries.
 */
export const orderChangedPayload = z.object({
  orderId: z.string(),
  tenantId: z.string().min(1),
  action: z.enum(['created', 'updated']),
  total: z.number().int(),
  occurredAt: z.string(),
});
export type OrderChangedPayload = z.infer<typeof orderChangedPayload>;

/** The versioned integration event; the topic carries the version. */
export const orderChanged = defineIntegrationEvent({
  type: 'order.changed',
  version: 1,
  topic: 'orders.changed.v1',
  parse: (value) => orderChangedPayload.parse(value),
});

/** What the order routes read and write. */
export interface OrderDeps {
  readonly db: IDatabaseService;
  readonly outbox: IOutbox;
  readonly tenancy: IMultiTenancyService;
  readonly runtime: IRuntimeServices;
}

/** Resolves the order dependencies once, from the service registry. */
export function orderDeps(services: IServiceRegistry): OrderDeps {
  return {
    db: services.get(CAPABILITIES.DATABASE),
    outbox: services.get<IOutbox>(CAPABILITIES.OUTBOX),
    tenancy: services.get(CAPABILITIES.MULTI_TENANCY),
    runtime: services.get(CAPABILITIES.RUNTIME),
  };
}

/** The order repository of one tenant, joined to a unit of work when given. */
export function ordersOf(
  deps: OrderDeps,
  tenantId: string,
  unitOfWork?: ITenantUnitOfWork,
): ITenantRepository<Order, string> {
  return deps.tenancy.getRepositoryFor<Order>(tenantId, ORDERS_ENTITY, unitOfWork);
}

/** The order as the route returns it. */
export function toOrderResponse(order: Order): {
  id: string;
  total: number;
  createdAt: number;
  updatedAt: number;
} {
  return {
    id: order.id,
    total: order.total,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
  };
}

/**
 * Writes the order and its `order.changed` event in one transaction, then
 * asks the outbox for a dispatch. The event reaches the fan-out only when
 * the order write commits.
 *
 * @param deps - The resolved order dependencies
 * @param tenantId - The tenant resolved for the request
 * @param body - The validated request body
 * @returns The stored order
 */
export async function createOrder(
  deps: OrderDeps,
  tenantId: string,
  body: CreateOrderBody,
): Promise<Order> {
  const now = deps.runtime.now();
  const order = await deps.db.transaction(async (uow: IUnitOfWork) => {
    const created = await ordersOf(deps, tenantId, uow).create({
      id: deps.runtime.uuid(),
      tenantId,
      total: body.total,
      createdAt: now,
      updatedAt: now,
    });
    await deps.outbox.write(
      uow,
      orderChanged,
      {
        orderId: created.id,
        tenantId,
        action: 'created',
        total: created.total,
        occurredAt: new Date(now).toISOString(),
      },
      { tenantId },
    );
    return created;
  });
  deps.outbox.dispatch();
  return order;
}

/**
 * Changes an order and publishes the change, exactly as creating does.
 *
 * @param deps - The resolved order dependencies
 * @param tenantId - The tenant resolved for the request
 * @param orderId - The order to change
 * @param body - The validated request body
 * @returns The stored order
 * @throws {HttpError} 404 when the id is not this tenant's order
 */
export async function updateOrder(
  deps: OrderDeps,
  tenantId: string,
  orderId: string,
  body: UpdateOrderBody,
): Promise<Order> {
  const now = deps.runtime.now();
  const saved = await deps.db.transaction(async (uow: IUnitOfWork) => {
    const orders = ordersOf(deps, tenantId, uow);
    const current = await orders.findById(orderId);
    if (current === null) return null;
    const updated = await orders.update(orderId, { total: body.total, updatedAt: now });
    await deps.outbox.write(
      uow,
      orderChanged,
      {
        orderId,
        tenantId,
        action: 'updated',
        total: body.total,
        occurredAt: new Date(now).toISOString(),
      },
      { tenantId },
    );
    return updated;
  });
  if (saved === null) throw notFound('Order not found.');
  deps.outbox.dispatch();
  return saved;
}
