/**
 * Read routes for what the digest worker has seen.
 *
 * @module
 */
import type { HandlerResult, IRequestContext } from '@setu-ts/common';
import { Controller, Ctx, Get, Inject, Params } from '@setu-ts/decorator-plugin';
import { PIPELINE_LOG } from './digest.service.ts';
import type { IPipelineLog } from './digest.service.ts';

/**
 * The digest read surface: one decorated route over the worker's record.
 *
 * `@Inject` names the constructor dependency; the decorator plugin resolves
 * the pipeline log the digest worker writes to from the service registry.
 */
@Controller('/digests')
@Inject(PIPELINE_LOG)
export class DigestController {
  constructor(private readonly log: IPipelineLog) {}

  /**
   * Serves everything the digest worker has observed so far.
   *
   * @param ctx - Request context
   * @returns 200 with the pipeline snapshot
   */
  @Get('/')
  @Params(Ctx())
  snapshot(ctx: IRequestContext): HandlerResult {
    return ctx.response.json(this.log.snapshot());
  }
}
