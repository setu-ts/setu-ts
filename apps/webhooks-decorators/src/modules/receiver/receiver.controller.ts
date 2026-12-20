import type { HandlerResult, IRequestContext } from '@setu-ts/common';
import { Controller, Ctx, Params, Post } from '@setu-ts/decorator-plugin';
import { unauthorized } from '@setu-ts/exceptions';
import { receiverDeps } from './receiver.service.ts';
import {
  readWebhookHeaders,
  SignatureVerificationError,
  verifyAndRecord,
} from './receiver.service.ts';

/**
 * The receiver route. It is deliberately bare: no validation middleware, no
 * body schema — it reads the raw bytes itself, because the signature covers
 * exactly those bytes and any re-serialization would break it. It is also
 * excluded from tenant resolution (`MultiTenancyPlugin({ exclude })`).
 * Dependencies resolve per request, because registration runs before
 * `start()`.
 */
@Controller('/receiver')
export class ReceiverController {
  /**
   * Verifies one webhook delivery's signature over the exact bytes it read and
   * records the receipt through the tier-C idempotency record.
   *
   * @param ctx - The request context
   * @returns `204 No Content` for a first delivery and a repeat alike
   * @throws {import('@setu-ts/exceptions').HttpError} 401 when the signature
   *   headers are missing or do not verify
   */
  @Post('/')
  @Params(Ctx())
  async receive(ctx: IRequestContext): Promise<HandlerResult> {
    const deps = receiverDeps(ctx.services);
    const payload = await ctx.request.bytes();
    const headers = readWebhookHeaders((name) => ctx.request.headers.get(name));
    if (headers === null) throw unauthorized('Missing webhook signature headers.');
    try {
      await verifyAndRecord(deps, payload, headers);
    } catch (error) {
      if (error instanceof SignatureVerificationError) throw unauthorized(error.message);
      throw error;
    } // Both a first delivery and a repeat answer 204 No Content.
    return ctx.response.status(204).send();
  }
}
