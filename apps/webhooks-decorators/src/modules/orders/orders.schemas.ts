import { z } from 'zod';

/** Input for a new order. */
export const CreateOrderBody = z.object({
  /** The order total in minor units. */
  total: z.number().int().min(0).max(1_000_000_000),
});
export type CreateOrderBody = z.infer<typeof CreateOrderBody>;

/** Input for changing an order; the change is what fans out. */
export const UpdateOrderBody = z.object({
  total: z.number().int().min(0).max(1_000_000_000),
});
export type UpdateOrderBody = z.infer<typeof UpdateOrderBody>;

export const OrderParams = z.object({ id: z.string().min(1).max(128) });
export type OrderParams = z.infer<typeof OrderParams>;

/** An order as the routes return it — never another tenant's. */
export const OrderResponse = z.object({
  id: z.string(),
  total: z.number().int(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type OrderResponse = z.infer<typeof OrderResponse>;
