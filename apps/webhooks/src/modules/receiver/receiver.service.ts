/**
 * The receiver: the POST target inside this same application that webhook
 * deliveries to a trusted origin reach in the smoke run. It verifies the
 * Standard Webhooks signature over the exact bytes received, de-duplicates
 * on `webhook-id`, and answers `204` — or `401` when the signature does not
 * verify. It has no tenant: receipts are the receiver's own memory, keyed by
 * the message id, and the route is excluded from tenant resolution.
 *
 * @module
 */
import { CAPABILITIES } from '@setu-ts/common';
import type { IConfig, IServiceRegistry, IRuntimeServices } from '@setu-ts/common';
import type { IDatabaseService, IRepository } from '@setu-ts/database-plugin';
import { getConfigSection } from '@setu-ts/config-plugin';
import { Webhook, WebhookVerificationError } from 'standardwebhooks';
import { WEBHOOKS_CONFIG } from '../config.ts';
import { RECEIPTS_ENTITY } from '../entities.ts';
import type { WebhookReceipt } from '../entities.ts';

/** The three headers the Standard Webhooks signature rides on. */
interface WebhookHeaders {
  readonly 'webhook-id': string;
  readonly 'webhook-timestamp': string;
  readonly 'webhook-signature': string;
}

/** What the receiver reads and writes. */
export interface ReceiverDeps {
  readonly db: IDatabaseService;
  readonly config: IConfig;
  readonly runtime: IRuntimeServices;
}

/** Resolves the receiver dependencies once, from the service registry. */
export function receiverDeps(services: IServiceRegistry): ReceiverDeps {
  return {
    db: services.get(CAPABILITIES.DATABASE),
    config: services.get(CAPABILITIES.CONFIG),
    runtime: services.get(CAPABILITIES.RUNTIME),
  };
}

/** The receipts store. Not tenant-scoped: the receiver has no tenant. */
function receipts(deps: ReceiverDeps): IRepository<WebhookReceipt, string> {
  return deps.db.getRepository(RECEIPTS_ENTITY);
}

/**
 * Reads the three signature headers, or `null` when any is missing — a
 * missing header is a bad signature, not a crash.
 *
 * @param read - Reads one request header
 * @returns The headers, or `null`
 */
export function readWebhookHeaders(read: (name: string) => string | null): WebhookHeaders | null {
  const id = read('webhook-id');
  const timestamp = read('webhook-timestamp');
  const signature = read('webhook-signature');
  if (id === null || timestamp === null || signature === null) return null;
  return { 'webhook-id': id, 'webhook-timestamp': timestamp, 'webhook-signature': signature };
}

/** Thrown when the signature does not verify; the route answers 401. */
export class SignatureVerificationError extends Error {
  override readonly name = 'SignatureVerificationError';

  constructor() {
    super('webhook signature verification failed');
  }
}

/**
 * Verifies a Standard Webhooks signature over the exact bytes received.
 *
 * @param secret - The receiver's configured `whsec_` secret
 * @param payload - The exact request bytes
 * @param headers - The signature headers
 * @throws {SignatureVerificationError} When the signature does not verify
 * @throws {RangeError} When the secret itself is not a usable `whsec_` value
 */
export function verifySignature(
  secret: string,
  payload: Uint8Array,
  headers: WebhookHeaders,
): void {
  try {
    new Webhook(secret).verify(payload, headers);
  } catch (error) {
    if (error instanceof WebhookVerificationError) throw new SignatureVerificationError();
    throw error;
  }
}

/**
 * Verifies the signature over the exact bytes received and — only then —
 * de-duplicates on `webhook-id`: a repeat is acknowledged without a second
 * receipt. Verification runs before de-duplication, so an invalid replay is
 * refused like any other invalid call.
 *
 * @param deps - The resolved receiver dependencies
 * @param payload - The exact request bytes
 * @param headers - The signature headers
 * @returns `true` when this delivery was NEW (a receipt was written), `false` for a repeat
 * @throws {SignatureVerificationError} When the signature does not verify
 */
export async function verifyAndRecord(
  deps: ReceiverDeps,
  payload: Uint8Array,
  headers: WebhookHeaders,
): Promise<boolean> {
  verifySignature(getConfigSection(deps.config, WEBHOOKS_CONFIG).RECEIVER_SECRET, payload, headers);
  const existing = await receipts(deps).findOne({ where: { webhookId: headers['webhook-id'] } });
  if (existing !== null) return false;
  await receipts(deps).create({
    id: deps.runtime.uuid(),
    webhookId: headers['webhook-id'],
    receivedAt: deps.runtime.now(),
  });
  return true;
}
