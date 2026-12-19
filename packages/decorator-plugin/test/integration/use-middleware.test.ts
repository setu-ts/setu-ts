/**
 * `@UseMiddleware` at `register()` (D13): the default band sits between
 * interceptors and filters, class-level entries precede method-level ones, and
 * `position: 'after-idempotency'` runs after the idempotency middleware — so a
 * REPLAYED request never reaches those entries — while a route without
 * `@Idempotent` runs them at the same point (after validation, before the
 * handler). The idempotency cases run the REAL `IdempotencyPlugin` on a kernel
 * app: the mcp-tools quota case is a middleware that must not charge a quota
 * to a replay.
 *
 * @module
 */
import { beforeEach, describe, expect, it } from 'vitest';
import type {
  Constructor,
  HandlerResult,
  IMiddleware,
  IRequestContext,
  MiddlewareFunction,
  NextFunction,
} from '@setu-ts/common';
import {
  Body,
  Controller,
  DecoratorPlugin,
  Get,
  Idempotent,
  metadataStore,
  Params,
  Post,
  UseFilters,
  UseGuards,
  UseInterceptors,
  UseMiddleware,
  ValidateBody,
} from '../../src/index.ts';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { ValidationPlugin } from '@setu-ts/validation-plugin';
import {
  IDEMPOTENCY_KEY_HEADER,
  IDEMPOTENT_REPLAYED_HEADER,
  IdempotencyPlugin,
} from '@setu-ts/idempotency-plugin';

// Real Zod, guarded the same way the validation suites are: the
// route-without-@Idempotent case needs a schema that actually rejects, so it
// is skipped where npm:zod cannot load rather than passing vacuously.
const zodModule = await import('zod-v4').catch(() => undefined);
const z = zodModule?.z;
const itZod = z === undefined ? it.skip : it;

/** A middleware that records its name in `order` and continues. */
function marker(order: string[], name: string): MiddlewareFunction {
  return (_ctx, next) => {
    order.push(name);
    return next();
  };
}

describe('@UseMiddleware — the default band', () => {
  beforeEach(() => {
    metadataStore.clear();
  });

  it('runs between the interceptors and the filters, class-level before method-level', async () => {
    const order: string[] = [];
    @Controller('/x')
    @UseInterceptors(marker(order, 'class-interceptor'))
    @UseMiddleware(marker(order, 'class-middleware'))
    @UseFilters(marker(order, 'class-filter'))
    class C {
      @Get('/')
      @UseInterceptors(marker(order, 'method-interceptor'))
      @UseMiddleware(marker(order, 'method-middleware'))
      @UseFilters(marker(order, 'method-filter'))
      list(): number[] {
        order.push('handler');
        return [];
      }
    }
    const app = createApplication({
      plugins: [RuntimePlugin(), DecoratorPlugin({ controllers: [C as unknown as Constructor] })],
    });
    await app.start();
    try {
      const res = await app.inject({ method: 'GET', url: 'http://localhost/x' });
      expect(res.statusCode).toBe(200);
      // composeMiddleware: interceptors, then middleware, then filters; each
      // class-level entry before its method-level counterpart.
      expect(order).toEqual([
        'class-interceptor',
        'method-interceptor',
        'class-middleware',
        'method-middleware',
        'class-filter',
        'method-filter',
        'handler',
      ]);
    } finally {
      await app.stop();
    }
  });

  it('still lets a guard short-circuit ahead of the middleware band', async () => {
    const order: string[] = [];
    const refusing: MiddlewareFunction = (ctx: IRequestContext): HandlerResult => {
      order.push('guard');
      ctx.response.status(401).json({ error: 'unauthorized' });
      return { __handlerResult: true } as HandlerResult;
    };
    @Controller('/x')
    @UseGuards(refusing)
    @UseMiddleware(marker(order, 'middleware'))
    class C {
      @Get('/')
      list(): number[] {
        order.push('handler');
        return [];
      }
    }
    const app = createApplication({
      plugins: [RuntimePlugin(), DecoratorPlugin({ controllers: [C as unknown as Constructor] })],
    });
    await app.start();
    try {
      const res = await app.inject({ method: 'GET', url: 'http://localhost/x' });
      expect(res.statusCode).toBe(401);
      expect(order).toEqual(['guard']);
    } finally {
      await app.stop();
    }
  });
});

describe('@UseMiddleware — position: after-idempotency', () => {
  beforeEach(() => {
    metadataStore.clear();
  });

  it('runs after the idempotency middleware: a replay never reaches it', async () => {
    let quotaRuns = 0;
    let handlerRuns = 0;
    const quota: MiddlewareFunction = (_ctx, next) => {
      quotaRuns += 1;
      return next();
    };

    @Controller('/tools')
    class ToolController {
      @Post('/run')
      @Idempotent({ principal: 'optional' })
      @UseMiddleware(quota, { position: 'after-idempotency' })
      run(): { readonly ok: boolean } {
        handlerRuns += 1;
        return { ok: true };
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        IdempotencyPlugin(),
        DecoratorPlugin({ controllers: [ToolController as unknown as Constructor] }),
      ],
    });
    await app.start();
    try {
      const first = await app.inject({
        method: 'POST',
        url: 'http://localhost/tools/run',
        headers: { [IDEMPOTENCY_KEY_HEADER]: 'quota-1' },
        body: {},
      });
      expect(first.statusCode).toBe(200);
      // The first request claims the key: the quota middleware AND the handler run.
      expect(quotaRuns).toBe(1);
      expect(handlerRuns).toBe(1);

      const replay = await app.inject({
        method: 'POST',
        url: 'http://localhost/tools/run',
        headers: { [IDEMPOTENCY_KEY_HEADER]: 'quota-1' },
        body: {},
      });
      expect(replay.statusCode).toBe(200);
      expect(replay.headers.get(IDEMPOTENT_REPLAYED_HEADER)).toBe('true');
      // The replay is answered by the idempotency middleware itself, which
      // sits BEFORE this band: neither the quota middleware nor the handler
      // runs a second time — the mcp-tools quota is charged once per key.
      expect(quotaRuns).toBe(1);
      expect(handlerRuns).toBe(1);
    } finally {
      await app.stop();
    }
  });

  it('runs class-level entries before method-level ones', async () => {
    const order: string[] = [];
    @Controller('/tools')
    @UseMiddleware(marker(order, 'class-after'), { position: 'after-idempotency' })
    class ToolController {
      @Post('/run')
      @UseMiddleware(marker(order, 'method-after'), { position: 'after-idempotency' })
      run(): { readonly ok: boolean } {
        order.push('handler');
        return { ok: true };
      }
    }
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        IdempotencyPlugin(),
        DecoratorPlugin({ controllers: [ToolController as unknown as Constructor] }),
      ],
    });
    await app.start();
    try {
      const res = await app.inject({
        method: 'POST',
        url: 'http://localhost/tools/run',
        body: {},
      });
      expect(res.statusCode).toBe(200);
      // No @Idempotent here: the band runs at the same point — after the
      // (empty) idempotency step, before the handler — class-level first.
      expect(order).toEqual(['class-after', 'method-after', 'handler']);
    } finally {
      await app.stop();
    }
  });

  itZod('on a route without @Idempotent runs after validation and before the handler', async () => {
    const order: string[] = [];
    const Schema = z!.object({ amount: z!.number() });
    @Controller('/pay')
    class PayController {
      @Post('/')
      @ValidateBody(Schema)
      @UseMiddleware(marker(order, 'default-band'))
      @UseMiddleware(marker(order, 'after-band'), { position: 'after-idempotency' })
      @Params(Body())
      create(body: { readonly amount: number }): { readonly amount: number } {
        order.push('handler');
        return { amount: body.amount };
      }
    }
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        ValidationPlugin(),
        DecoratorPlugin({ controllers: [PayController as unknown as Constructor] }),
      ],
    });
    await app.start();
    try {
      const bad = await app.inject({
        method: 'POST',
        url: 'http://localhost/pay',
        body: { amount: 'not-a-number' },
      });
      expect(bad.statusCode).toBe(400);
      // The default band precedes validation, so it ran; validation answered
      // 400 before the after-idempotency band and the handler.
      expect(order).toEqual(['default-band']);
      order.length = 0;

      const good = await app.inject({
        method: 'POST',
        url: 'http://localhost/pay',
        body: { amount: 5 },
      });
      expect(good.statusCode).toBe(200);
      expect(order).toEqual(['default-band', 'after-band', 'handler']);
    } finally {
      await app.stop();
    }
  });

  it('stops the handler when the middleware responds without calling next()', async () => {
    let handlerRuns = 0;
    let refusalRuns = 0;
    const refusing: MiddlewareFunction = (ctx: IRequestContext): HandlerResult => {
      refusalRuns += 1;
      ctx.response.status(403).json({ error: 'quota exceeded' });
      return { __handlerResult: true } as HandlerResult;
    };
    @Controller('/tools')
    class ToolController {
      @Post('/run')
      @Idempotent({ principal: 'optional' })
      @UseMiddleware(refusing, { position: 'after-idempotency' })
      run(): { readonly ok: boolean } {
        handlerRuns += 1;
        return { ok: true };
      }
    }
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        IdempotencyPlugin(),
        DecoratorPlugin({ controllers: [ToolController as unknown as Constructor] }),
      ],
    });
    await app.start();
    try {
      const res = await app.inject({
        method: 'POST',
        url: 'http://localhost/tools/run',
        headers: { [IDEMPOTENCY_KEY_HEADER]: 'quota-2' },
        body: {},
      });
      expect(res.statusCode).toBe(403);
      expect(handlerRuns).toBe(0);
      expect(refusalRuns).toBe(1);

      // The refusal is recorded like any other response: re-sending the same
      // key is replayed from the store, and neither the band nor the handler
      // runs again.
      const replay = await app.inject({
        method: 'POST',
        url: 'http://localhost/tools/run',
        headers: { [IDEMPOTENCY_KEY_HEADER]: 'quota-2' },
        body: {},
      });
      expect(replay.statusCode).toBe(403);
      expect(replay.headers.get(IDEMPOTENT_REPLAYED_HEADER)).toBe('true');
      expect(refusalRuns).toBe(1);
      expect(handlerRuns).toBe(0);
    } finally {
      await app.stop();
    }
  });

  it('releases the key when the band refuses with 429, so a resend runs afresh', async () => {
    let refusalRuns = 0;
    const quota: MiddlewareFunction = (ctx: IRequestContext): HandlerResult => {
      refusalRuns += 1;
      ctx.response.status(429).json({ error: 'too many requests' });
      return { __handlerResult: true } as HandlerResult;
    };
    @Controller('/tools')
    class QuotaController {
      @Post('/run')
      @Idempotent({ principal: 'optional' })
      @UseMiddleware(quota, { position: 'after-idempotency' })
      run(): { readonly ok: boolean } {
        return { ok: true };
      }
    }
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        IdempotencyPlugin(),
        DecoratorPlugin({ controllers: [QuotaController as unknown as Constructor] }),
      ],
    });
    await app.start();
    try {
      const first = await app.inject({
        method: 'POST',
        url: 'http://localhost/tools/run',
        headers: { [IDEMPOTENCY_KEY_HEADER]: 'quota-3' },
        body: {},
      });
      expect(first.statusCode).toBe(429);
      expect(refusalRuns).toBe(1);

      // 429 is a release status: the key is released rather than recorded, so
      // the resend is NOT replayed — the band runs again and refuses again.
      const second = await app.inject({
        method: 'POST',
        url: 'http://localhost/tools/run',
        headers: { [IDEMPOTENCY_KEY_HEADER]: 'quota-3' },
        body: {},
      });
      expect(second.statusCode).toBe(429);
      expect(second.headers.get(IDEMPOTENT_REPLAYED_HEADER)).toBeNull();
      expect(refusalRuns).toBe(2);
    } finally {
      await app.stop();
    }
  });

  it('accepts an IMiddleware class in the after-idempotency band', async () => {
    const order: string[] = [];
    class Quota implements IMiddleware {
      handle(
        _ctx: IRequestContext,
        next: NextFunction,
      ): void | HandlerResult | Promise<void | HandlerResult> {
        order.push('class-middleware');
        return next();
      }
    }
    @Controller('/tools')
    class ToolController {
      @Post('/run')
      @UseMiddleware(Quota, { position: 'after-idempotency' })
      run(): { readonly ok: boolean } {
        order.push('handler');
        return { ok: true };
      }
    }
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DecoratorPlugin({ controllers: [ToolController as unknown as Constructor] }),
      ],
    });
    await app.start();
    try {
      const res = await app.inject({ method: 'POST', url: 'http://localhost/tools/run', body: {} });
      expect(res.statusCode).toBe(200);
      expect(order).toEqual(['class-middleware', 'handler']);
    } finally {
      await app.stop();
    }
  });
});
