/**
 * The entities the example stores, and the entity names the repositories are
 * addressed by. One shared module, because the delivery job reads endpoints
 * and deliveries, the fan-out writes deliveries, and the orders module writes
 * orders — no module owns an entity another one needs.
 *
 * @module
 */

/** Repository name of the orders. */
export const ORDERS_ENTITY = 'Order';

/** Repository name of the webhook endpoints. */
export const ENDPOINTS_ENTITY = 'WebhookEndpoint';

/** Repository name of the delivery log. */
export const DELIVERIES_ENTITY = 'WebhookDelivery';

/** Repository name of the receiver's receipts. */
export const RECEIPTS_ENTITY = 'WebhookReceipt';

/** An order, the business event whose changes fan out to endpoints. */
export interface Order {
  readonly id: string;
  readonly tenantId: string;
  readonly total: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** Why an endpoint was disabled; `''` while it is enabled. */
export type DisabledReason = 'gone' | 'failing';

/**
 * A subscriber URL a tenant registered, with the secrets it is verified by.
 * `secret` and `previousSecret` are encrypted fields — the store holds
 * `sfe1:` ciphertext, the repository reads plaintext.
 */
export interface WebhookEndpoint {
  readonly id: string;
  readonly tenantId: string;
  readonly url: string;
  /** The signing secret new messages are signed with (`whsec_…`). */
  readonly secret: string;
  /** The previous secret, `''` when the endpoint has none. */
  readonly previousSecret: string;
  /** Epoch ms until which `previousSecret` is still signed for, `0` when none. */
  readonly previousSecretUntil: number;
  readonly status: 'enabled' | 'disabled';
  /** `''` while enabled. */
  readonly disabledReason: DisabledReason | '';
  /** Consecutive failed attempts; reset to 0 by a delivery. */
  readonly failureCount: number;
  readonly createdAt: number;
}

/** One message to one endpoint, and where its delivery stands. */
export interface WebhookDelivery {
  readonly id: string;
  readonly tenantId: string;
  readonly endpointId: string;
  /** The Standard Webhooks message id, `msg_<envelope id>_<endpoint id>`. */
  readonly webhookId: string;
  readonly eventType: string;
  /** The exact JSON bytes that are signed and POSTed. */
  readonly payload: string;
  readonly status: 'pending' | 'delivered' | 'failed' | 'refused';
  /** Failed attempts so far; the first try is attempt 0 until one fails. */
  readonly attempts: number;
  /** The HTTP status the last attempt answered, `0` when it never answered. */
  readonly lastStatus: number;
  /** A refusal reason or an error name from the last failed attempt, `''` when none. */
  readonly lastError: string;
  /** Epoch ms the next retry is scheduled for, `0` when none is. */
  readonly nextAttemptAt: number;
  readonly createdAt: number;
}

/** One accepted webhook at the receiver, keyed by `webhook-id` for de-duplication. */
export interface WebhookReceipt {
  readonly id: string;
  readonly webhookId: string;
  readonly receivedAt: number;
}
