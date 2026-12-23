/**
 * The example's settings, read from `WEBHOOKS_*` and validated at startup: a
 * bad value stops the application rather than mis-configuring the sender or
 * the receiver. Delivery constants live here too, because the tests adjust
 * their expectations when the schedule changes.
 *
 * @module
 */
import { defineConfigSection } from '@setu-ts/config-plugin';
import { z } from 'zod';
import { Webhook } from 'standardwebhooks';
import { ENDPOINTS_ENTITY } from './entities.ts';

/** The `whsec_` prefix every Standard Webhooks shared secret carries. */
const WHSEC_PREFIX = 'whsec_';

/**
 * The grammar a shared secret must match: the `whsec_` prefix over base64.
 * The decoded length is checked separately, by
 * {@linkcode decodedSecretBytes} — this pattern alone would admit ~12-byte
 * keys, weaker than what {@linkcode generateSecret} makes.
 */
export const WEBHOOK_SECRET_PATTERN = /^whsec_[A-Za-z0-9+/=]{16,}$/;

/** The smallest signing key accepted, in decoded bytes: what the app generates. */
export const SECRET_MIN_BYTES = 32;

/** The ONE refusal message for a secret that fails {@linkcode isUsableWebhookSecret}. */
export const WEBHOOK_SECRET_MESSAGE =
  `a whsec_-prefixed base64 secret the standardwebhooks library accepts, ` +
  `decoding to at least ${SECRET_MIN_BYTES} bytes`;

/**
 * Decodes the base64 after the `whsec_` prefix and counts the bytes. `0` for
 * a non-`whsec_` or undecodable value. (The decoder re-pads unpadded input so
 * `atob` can read it; that is decode mechanics only — acceptance additionally
 * requires the signing library to accept the secret, so an unpadded value is
 * refused overall by {@linkcode isUsableWebhookSecret}.)
 *
 * @param secret - The candidate secret
 * @returns The decoded key length in bytes, `0` for a non-`whsec_` or undecodable value
 */
export function decodedSecretBytes(secret: string): number {
  if (!secret.startsWith(WHSEC_PREFIX)) return 0;
  let encoded = secret.slice(WHSEC_PREFIX.length);
  const remainder = encoded.length % 4;
  if (remainder !== 0) encoded += '='.repeat(4 - remainder);
  try {
    return atob(encoded).length;
  } catch {
    return 0;
  }
}

/**
 * The ONE validity check for a shared secret: the grammar above, a decoded
 * key of at least {@linkcode SECRET_MIN_BYTES} bytes, and — decisively — a
 * `Webhook` the signing library can construct. The library rejects padding
 * shapes this grammar still matches (the unpadded 43-character form of a
 * 32-byte key among them), and a secret it cannot decode would turn every
 * verification into a 500, so config validation must refuse it at startup.
 * Both the endpoint schema and the receiver secret's config schema refine
 * through this.
 *
 * @param secret - The candidate secret
 * @returns `true` when the example accepts it
 */
export function isUsableWebhookSecret(secret: string): boolean {
  if (!WEBHOOK_SECRET_PATTERN.test(secret)) return false;
  if (decodedSecretBytes(secret) < SECRET_MIN_BYTES) return false;
  try {
    // Constructed only to prove the library decodes it; the instance is dropped.
    new Webhook(secret);
  } catch {
    return false;
  }
  return true;
}

/**
 * `WEBHOOKS_TRUSTED_ORIGINS` — comma-separated exact origins the guarded
 * fetch may reach without the address check (the application's own receiver),
 * empty by default; `WEBHOOKS_DELIVERY_RETENTION_DAYS` — days a delivery row
 * is kept; `WEBHOOKS_RECEIVER_SECRET` — the secret `/receiver` verifies
 * against. The receiver secret is required: a receiver without its secret
 * must not start, rather than refuse every delivery at runtime.
 */
export const WEBHOOKS_CONFIG = defineConfigSection({
  prefix: 'WEBHOOKS_',
  keys: ['TRUSTED_ORIGINS', 'DELIVERY_RETENTION_DAYS', 'RECEIVER_SECRET'],
  schema: z.object({
    /** Exact origins, comma-separated; whitespace around entries is ignored. */
    TRUSTED_ORIGINS: z.string().default(''),
    /** Deliveries older than this many days are deleted by the hourly job. */
    DELIVERY_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).default(7),
    /**
     * A `whsec_`-prefixed base64 secret whose decoded key is at least 32
     * bytes and that the signing library accepts — the app refuses to start
     * on anything else, rather than 500 every verification.
     */
    RECEIVER_SECRET: z.string().refine(isUsableWebhookSecret, { message: WEBHOOK_SECRET_MESSAGE }),
  }),
});

/** Splits the configured list into exact origins, dropping blanks. */
export function parseTrustedOrigins(raw: string): readonly string[] {
  return raw
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin !== '');
}

/** The guarded fetch bound: 15 s per delivery, Standard Webhooks' recommendation. */
export const DELIVERY_TIMEOUT_MS = 15_000;

/** Attempts per message, the first try included: the 6th failed attempt is final. */
export const MAX_ATTEMPTS = 6;

/** The retry backoff for attempt n (1-based), when `Retry-After` says nothing. */
export const RETRY_SCHEDULE_MS: readonly number[] = [
  5_000,
  5 * 60_000,
  30 * 60_000,
  2 * 3_600_000,
  5 * 3_600_000,
];

/** The largest delay a `Retry-After` header may ask for. */
export const RETRY_AFTER_CAP_MS = 24 * 3_600_000;

/** How long a rotated-out secret keeps signing (and verifying). */
export const ROTATION_WINDOW_MS = 24 * 3_600_000;

/**
 * Consecutive failed attempts — counted across all of the endpoint's
 * deliveries, not per message — that disable it (`disabledReason: 'failing'`).
 * The example's queue starts about one attempt per second, so a receiver that
 * fails fast is disabled after about 20 seconds of steady traffic, and a queue
 * with more concurrency reaches the limit sooner. The example ships no route
 * that re-enables an endpoint.
 */
export const FAILURE_LIMIT = 20;

/** The cleanup job's cadence. */
export const RETENTION_SWEEP_INTERVAL_MS = 3_600_000;

/**
 * The endpoint fields stored as AES-256-GCM ciphertext, bound to the tenant
 * column. `DatabasePlugin({ encryption })` reads the keyring from the
 * SecretsPlugin.
 */
export const ENDPOINT_FIELD_ENCRYPTION = {
  entities: {
    [ENDPOINTS_ENTITY]: {
      tenantColumn: 'tenantId',
      fields: { secret: true, previousSecret: true },
    },
  },
} as const;
