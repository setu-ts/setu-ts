import { CAPABILITIES, withRateLimitMetadata } from '@setu-ts/common';
import type { IRuntimeServices, MiddlewareFunction } from '@setu-ts/common';
import {
  createQuota,
  MemoryQuotaStore,
  QuotaExceededError,
  rateLimitMiddleware,
  respondQuotaExceeded,
} from '@setu-ts/auth-plugin';
import type { IQuota, QuotaReservation } from '@setu-ts/auth-plugin';

/** Creates one lazy, per-principal archive budget per application. */
export function archiveQuota(): MiddlewareFunction {
  let quota: IQuota | undefined;
  return async (ctx, next) => {
    if (quota === undefined) {
      const runtime = ctx.services.get<IRuntimeServices>(CAPABILITIES.RUNTIME);
      quota = createQuota({
        name: 'archive',
        window: 'utc-day',
        limit: 3,
        store: new MemoryQuotaStore(runtime),
        runtime,
      });
    }
    let reservation: QuotaReservation;
    try {
      reservation = await quota.reserve(ctx.request.user!.id, 2);
    } catch (error) {
      if (!(error instanceof QuotaExceededError)) throw error;
      respondQuotaExceeded(ctx, error);
      return;
    }
    try {
      await next();
    } catch (error) {
      // Thrown HTTP exceptions are formatted by the outer errorHandler.
      await quota.release(reservation);
      throw error;
    }
    if (ctx.response.snapshot().status >= 400) await quota.release(reservation);
    else await quota.settle(reservation, reservation.amount);
  };
}

/**
 * Creates the per-application per-tool rate limiter: ONE middleware whose
 * limiters are built lazily — one per tool, keyed by method and route template
 * — so every route that carried the functional `toolRateLimit()` keeps its own
 * bucket, as the original's per-route closures did. A `HEAD` request is served
 * by the `GET` route, so it shares that route's bucket, as it did there. Config is available after
 * bootstrap, so the first request for a tool builds its limiter from that
 * application's `MCP_RATE_MAX`. The wrapper carries the limiter's brand itself,
 * so the OpenAPI document lists the 429 and its headers (the inner limiter's
 * brand never reaches the route).
 *
 * @returns The middleware, registered under `TOOL_RATE_LIMIT` once per application
 */
export function toolRateLimit(): MiddlewareFunction {
  const limiters = new Map<string, MiddlewareFunction>();
  return withRateLimitMetadata(
    (ctx, next) => {
      const method = ctx.request.method === 'HEAD' ? 'GET' : ctx.request.method;
      const key = `${method} ${ctx.route ?? ''}`;
      let limiter = limiters.get(key);
      if (limiter === undefined) {
        limiter = rateLimitMiddleware({
          windowMs: 60_000,
          max: ctx.services.get(CAPABILITIES.CONFIG).getOrThrow<number>('MCP_RATE_MAX'),
        });
        limiters.set(key, limiter);
      }
      return limiter(ctx, next);
    },
    { standardHeaders: true },
  );
}
