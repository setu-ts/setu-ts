/**
 * The receiver: the POST target inside this same application that webhook
 * deliveries to a trusted origin reach in the smoke run. It verifies the
 * Standard Webhooks signature over the exact bytes received, then commits the
 * receipt through a tier-C idempotency record keyed on the verified
 * `webhook-id` (the pattern `docs/webhooks.md` teaches), so exactly one copy
 * of a concurrent replay does the work and the others replay its result.
 * It answers `204` — or `401` when the signature does not verify. It has no
 * tenant, and the route is excluded from tenant resolution.
 *
 * @module
 */
import { CAPABILITIES } from '@setu-ts/common';
import type { IConfig, IIdempotencyService, IServiceRegistry } from '@setu-ts/common';
import type { IRuntimeServices } from '@setu-ts/common';
import type { IUnitOfWork } from '@setu-ts/database-plugin';
import { getConfigSection } from '@setu-ts/config-plugin';
import { badRequest } from '@setu-ts/exceptions';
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

/**
 * The grammar `within` requires of its key, applied to the verified
 * `webhook-id`: 1–255 printable ASCII characters, `"` excluded. A hostile or
 * buggy sender controls the header, so it is checked before the store sees it.
 */
const WEBHOOK_ID_PATTERN = /^[\x21\x23-\x7e]{1,255}$/;

/** What the receiver reads and writes. */
export interface ReceiverDeps {
  readonly config: IConfig;
  readonly idempotency: IIdempotencyService;
  readonly runtime: IRuntimeServices;
}

/** Resolves the receiver dependencies once, from the service registry. */
export function receiverDeps(services: IServiceRegistry): ReceiverDeps {
  return {
    config: services.get(CAPABILITIES.CONFIG),
    idempotency: services.get(CAPABILITIES.IDEMPOTENCY),
    runtime: services.get(CAPABILITIES.RUNTIME),
  };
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
 * commits the receipt through a tier-C idempotency record keyed on the
 * verified `webhook-id`. The claim, the receipt and the record commit in ONE
 * transaction: exactly one copy of a concurrent replay writes a receipt, and
 * the others replay the winner's result — whatever the store's latency.
 * Verification runs before any of it, so an invalid replay is refused like
 * any other invalid call.
 *
 * @param deps - The resolved receiver dependencies
 * @param payload - The exact request bytes
 * @param headers - The signature headers
 * @returns `true` when this delivery was NEW (the work ran), `false` for a replay
 * @throws {SignatureVerificationError} When the signature does not verify
 */
export async function verifyAndRecord(
  deps: ReceiverDeps,
  payload: Uint8Array,
  headers: WebhookHeaders,
): Promise<boolean> {
  verifySignature(getConfigSection(deps.config, WEBHOOKS_CONFIG).RECEIVER_SECRET, payload, headers);
  const webhookId = headers['webhook-id'];
  if (!WEBHOOK_ID_PATTERN.test(webhookId)) {
    throw badRequest('webhook-id must be 1-255 printable ASCII characters without a double quote.');
  }
  // The fingerprint pins the message to its bytes: the same id replayed with
  // different content is a protocol violation, refused 422 by the store.
  const digest = await deps.runtime.subtle.digest('SHA-256', payload.slice().buffer);
  const sha256 = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
  const { replayed } = await deps.idempotency.within<{ accepted: true }, IUnitOfWork>(
    {
      key: webhookId,
      namespace: 'webhooks.receive',
      scope: 'webhook:provider',
      fingerprint: { sha256 },
    },
    async (uow) => {
      await uow.getRepository<WebhookReceipt>(RECEIPTS_ENTITY).create({
        id: deps.runtime.uuid(),
        webhookId,
        receivedAt: deps.runtime.now(),
      });
      return { accepted: true };
    },
  );
  return !replayed;
}
