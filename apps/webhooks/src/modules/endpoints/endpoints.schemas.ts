import { z } from 'zod';
import { SECRET_MIN_BYTES, isUsableWebhookSecret } from '../config.ts';

/**
 * Input for registering an endpoint: the URL to POST to. `secret` is the
 * operator's pre-shared secret, for a receiver whose secret is fixed by its
 * own configuration — the smoke uses it to point endpoint A at the receiver's
 * configured secret. Omitted, a secret is generated and shown once.
 */
export const CreateEndpointBody = z.object({
  url: z.string().min(1).max(2_048),
  secret: z
    .string()
    .refine(isUsableWebhookSecret, {
      message: `a whsec_-prefixed base64 secret decoding to at least ${SECRET_MIN_BYTES} bytes`,
    })
    .optional(),
});
export type CreateEndpointBody = z.infer<typeof CreateEndpointBody>;

export const EndpointParams = z.object({ id: z.string().min(1).max(128) });
export type EndpointParams = z.infer<typeof EndpointParams>;

/** An endpoint as the list returns it — never a secret. */
export const EndpointResponse = z.object({
  id: z.string(),
  url: z.string(),
  status: z.enum(['enabled', 'disabled']),
  disabledReason: z.string(),
  failureCount: z.number().int(),
  /** Epoch ms until which the previous secret still verifies, `0` when none. */
  previousSecretUntil: z.number().int(),
  createdAt: z.number().int(),
});
export type EndpointResponse = z.infer<typeof EndpointResponse>;

/** The ONE response that shows a secret: creation and rotation. */
export const EndpointSecretResponse = z.object({
  id: z.string(),
  url: z.string(),
  /** The signing secret; never shown again after this response. */
  secret: z.string(),
});
export type EndpointSecretResponse = z.infer<typeof EndpointSecretResponse>;
