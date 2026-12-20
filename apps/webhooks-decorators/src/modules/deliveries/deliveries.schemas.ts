import { z } from 'zod';

export const DeliveryParams = z.object({ id: z.string().min(1).max(128) });
export type DeliveryParams = z.infer<typeof DeliveryParams>;

/**
 * A delivery as the list returns it: where the message stands, what the last
 * attempt answered, and when the next retry is due. The signed payload is
 * not part of the response — it is the fan-out's business, and it keeps the
 * list bounded.
 */
export const DeliveryResponse = z.object({
  id: z.string(),
  endpointId: z.string(),
  /** The Standard Webhooks message id; stable across retries and redeliveries. */
  webhookId: z.string(),
  eventType: z.string(),
  status: z.enum(['pending', 'delivered', 'failed', 'refused']),
  attempts: z.number().int(),
  lastStatus: z.number().int(),
  lastError: z.string(),
  /** Epoch ms the next retry is scheduled for, `0` when none is. */
  nextAttemptAt: z.number().int(),
  createdAt: z.number().int(),
});
export type DeliveryResponse = z.infer<typeof DeliveryResponse>;
