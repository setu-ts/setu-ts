import type { HandlerResult, IRequestContext } from '@setu-ts/common';
import { Controller, Ctx, Get, Inject, Params } from '@setu-ts/decorator-plugin';
import { SMOKE_TOKEN } from '../../contract.ts';
import { EVENTS_SERVICE } from './events.service.ts';
import type { EventsService } from './events.service.ts';

/**
 * The events HTTP surface: an authenticated SSE stream that sends one event
 * and closes, plus `/resume`, which reports the `Last-Event-ID` of the latest
 * reconnect. The two routes share no path prefix, so the controller binds at
 * the root and each `@Get` names its full path.
 */
@Controller('/')
@Inject(EVENTS_SERVICE)
export class EventsController {
  constructor(private readonly events: EventsService) {}

  /**
   * Streams one event and closes, so the SDK client reconnects.
   *
   * @param ctx - Request context
   * @returns The streaming response, or 401 without the bearer token
   */
  @Get('/events')
  @Params(Ctx())
  stream(ctx: IRequestContext): HandlerResult {
    if (ctx.request.headers.get('authorization') !== `Bearer ${SMOKE_TOKEN}`) {
      return ctx.response.status(401).send();
    }
    return this.events.stream(ctx);
  }

  /**
   * Reports the `Last-Event-ID` the latest reconnect carried.
   *
   * @param ctx - Request context
   * @returns The `{ resumedWith }` JSON body
   */
  @Get('/resume')
  @Params(Ctx())
  resume(ctx: IRequestContext): HandlerResult {
    return ctx.response.json({ resumedWith: this.events.resumedWith });
  }
}
