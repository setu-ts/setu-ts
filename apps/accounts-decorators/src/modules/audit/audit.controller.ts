/**
 * The audit routes. The check itself lives in `src/audit/verify.ts`; this
 * controller only serves it.
 *
 * @module
 */
import type { HandlerResult, IRequestContext } from '@setu-ts/common';
import { requireAuth } from '@setu-ts/auth-plugin';
import { Controller, Ctx, Get, Params, UseGuards } from '@setu-ts/decorator-plugin';
import { verifyAuditTrail } from '../../audit/verify.ts';

/**
 * `GET /audit/verify`. Signed in: verifying re-signs the whole trail, so it
 * is not left open to anonymous callers. The check reads the services it
 * needs — runtime, secrets and database — through the request's service
 * registry, which resolves the same instances the composition registered.
 */
@Controller('/audit')
export class AuditController {
  /**
   * Verifies the stored audit trail.
   *
   * @param ctx - Request context
   * @returns 200 with the verification result
   * @throws A `401` when no session is presented
   */
  @Get('/verify')
  @UseGuards(requireAuth())
  @Params(Ctx())
  async verify(ctx: IRequestContext): Promise<HandlerResult> {
    return ctx.response.json(await verifyAuditTrail(ctx.services));
  }
}
