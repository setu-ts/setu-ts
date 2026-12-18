import { beforeEach, describe, expect, it } from 'vitest';
import type {
  HandlerResult,
  IMiddleware,
  IRequestContext,
  MiddlewareFunction,
  NextFunction,
} from '@setu-ts/common';
import { createCapabilityToken } from '@setu-ts/common';

import { Controller } from '../../src/decorators/controller.ts';
import { Get, Post } from '../../src/decorators/http.ts';
import {
  UseFilters,
  UseGuards,
  UseInterceptors,
  UseMiddleware,
} from '../../src/decorators/pipeline.ts';
import type { UseMiddlewareOptions } from '../../src/decorators/pipeline.ts';
import { metadataStore } from '../../src/metadata/metadata-store.ts';

const guardFn: MiddlewareFunction = () => {};
const interceptorFn: MiddlewareFunction = () => {};
const filterFn: MiddlewareFunction = () => {};
const middlewareFn: MiddlewareFunction = () => {};
const quotaToken = createCapabilityToken('acme.quota');

class GuardClass implements IMiddleware {
  handle(): void | HandlerResult | Promise<void | HandlerResult> {
    return;
  }
}

class InterceptorClass implements IMiddleware {
  handle(
    _ctx: IRequestContext,
    _next: NextFunction,
  ): void | HandlerResult | Promise<void | HandlerResult> {
    return;
  }
}

describe('Pipeline decorators', () => {
  beforeEach(() => {
    metadataStore.clear();
  });

  it('@UseGuards appends guards at the method level', () => {
    @Controller('/x')
    class C {
      @Get('/')
      @UseGuards(guardFn)
      list() {
        return [];
      }
    }
    expect(metadataStore.getRoutesFor(C)[0].guards).toHaveLength(1);
  });

  it('@UseGuards accepts an IMiddleware class', () => {
    @Controller('/x')
    class C {
      @Get('/')
      @UseGuards(GuardClass)
      list() {
        return [];
      }
    }
    expect(metadataStore.getRoutesFor(C)[0].guards).toHaveLength(1);
  });

  it('@UseInterceptors stores interceptors at the method level', () => {
    @Controller('/x')
    class C {
      @Get('/')
      @UseInterceptors(interceptorFn, InterceptorClass)
      list() {
        return [];
      }
    }
    expect(metadataStore.getRoutesFor(C)[0].interceptors).toHaveLength(2);
  });

  it('@UseFilters stores filters at the method level', () => {
    @Controller('/x')
    class C {
      @Get('/')
      @UseFilters(filterFn)
      list() {
        return [];
      }
    }
    expect(metadataStore.getRoutesFor(C)[0].filters).toHaveLength(1);
  });

  it('class-level @UseGuards applies to the controller', () => {
    @Controller('/x')
    @UseGuards(guardFn)
    class C {
      @Get('/a')
      a() {
        return 1;
      }
      @Post('/b')
      b() {
        return 2;
      }
    }
    expect(metadataStore.getController(C)?.guards).toHaveLength(1);
  });

  it('class- and method-level guards are both stored (merged at registration)', () => {
    @Controller('/x')
    @UseGuards(guardFn)
    class C {
      @Get('/')
      @UseGuards(guardFn, GuardClass)
      list() {
        return [];
      }
    }
    expect(metadataStore.getController(C)?.guards).toHaveLength(1);
    expect(metadataStore.getRoutesFor(C)[0].guards).toHaveLength(2);
  });

  it('class-level @UseFilters is supported', () => {
    @Controller('/x')
    @UseFilters(filterFn)
    class C {
      @Get('/')
      list() {
        return [];
      }
    }
    expect(metadataStore.getController(C)?.filters).toHaveLength(1);
  });

  it('class-level @UseInterceptors is supported', () => {
    @Controller('/x')
    @UseInterceptors(interceptorFn)
    class C {
      @Get('/')
      list() {
        return [];
      }
    }
    expect(metadataStore.getController(C)?.interceptors).toHaveLength(1);
  });

  it('class-level @UseInterceptors with IMiddleware class', () => {
    @Controller('/x')
    @UseInterceptors(InterceptorClass)
    class C {
      @Get('/')
      list() {
        return [];
      }
    }
    expect(metadataStore.getController(C)?.interceptors).toHaveLength(1);
  });

  it('method-level @UseInterceptors on Post', () => {
    @Controller('/x')
    class C {
      @Post('/')
      @UseInterceptors(interceptorFn)
      create() {
        return 1;
      }
    }
    expect(metadataStore.getRoutesFor(C)[0].interceptors).toHaveLength(1);
  });

  it('method-level @UseFilters on Post', () => {
    @Controller('/x')
    class C {
      @Post('/')
      @UseFilters(filterFn)
      create() {
        return 1;
      }
    }
    expect(metadataStore.getRoutesFor(C)[0].filters).toHaveLength(1);
  });
});

describe('@UseMiddleware', () => {
  beforeEach(() => {
    metadataStore.clear();
  });

  it('records a function entry unchanged, in the middleware band', () => {
    @Controller('/x')
    class C {
      @Get('/')
      @UseMiddleware(middlewareFn)
      list() {
        return [];
      }
    }
    const route = metadataStore.getRoutesFor(C)[0];
    expect(route.middleware).toEqual([middlewareFn]);
    expect(route.middlewareAfterIdempotency).toBeUndefined();
  });

  it('records a class entry wrapped for per-request construction', () => {
    class Quota implements IMiddleware {
      handle(): void {
        return;
      }
    }
    @Controller('/x')
    class C {
      @Get('/')
      @UseMiddleware(Quota)
      list() {
        return [];
      }
    }
    const recorded = metadataStore.getRoutesFor(C)[0].middleware[0];
    // Not the class itself: normalization wraps it so an instance is built
    // per invocation, exactly like every other pipeline decorator.
    expect(recorded).not.toBe(Quota);
    expect(typeof recorded).toBe('function');
  });

  it('records a capability token unchanged, for resolution at onInit', () => {
    @Controller('/x')
    class C {
      @Get('/')
      @UseMiddleware(quotaToken)
      list() {
        return [];
      }
    }
    expect(metadataStore.getRoutesFor(C)[0].middleware).toEqual([quotaToken]);
  });

  it('records class-level entries on the controller', () => {
    @Controller('/x')
    @UseMiddleware(middlewareFn)
    class C {
      @Get('/')
      list() {
        return [];
      }
    }
    expect(metadataStore.getController(C)?.middleware).toHaveLength(1);
    expect(metadataStore.getController(C)?.middlewareAfterIdempotency).toBeUndefined();
  });

  it('records class- and method-level entries separately (merged at registration)', () => {
    @Controller('/x')
    @UseMiddleware(middlewareFn)
    class C {
      @Get('/')
      @UseMiddleware(middlewareFn, middlewareFn)
      list() {
        return [];
      }
    }
    expect(metadataStore.getController(C)?.middleware).toHaveLength(1);
    expect(metadataStore.getRoutesFor(C)[0].middleware).toHaveLength(2);
  });

  it('routes the after-idempotency position to its own band, method level', () => {
    @Controller('/x')
    class C {
      @Get('/')
      @UseMiddleware(middlewareFn, { position: 'after-idempotency' })
      list() {
        return [];
      }
    }
    const route = metadataStore.getRoutesFor(C)[0];
    expect(route.middleware).toHaveLength(0);
    expect(route.middlewareAfterIdempotency).toEqual([middlewareFn]);
  });

  it('routes class-level after-idempotency entries to the controller band', () => {
    @Controller('/x')
    @UseMiddleware(middlewareFn, { position: 'after-idempotency' })
    class C {
      @Get('/')
      list() {
        return [];
      }
    }
    const ctrl = metadataStore.getController(C);
    expect(ctrl?.middleware).toHaveLength(0);
    expect(ctrl?.middlewareAfterIdempotency).toEqual([middlewareFn]);
  });

  it('attaches nothing for options without entries', () => {
    @Controller('/x')
    class C {
      @Get('/')
      @UseMiddleware({ position: 'after-idempotency' })
      list() {
        return [];
      }
    }
    const route = metadataStore.getRoutesFor(C)[0];
    expect(route.middleware).toHaveLength(0);
    expect(route.middlewareAfterIdempotency).toBeUndefined();
  });

  it('refuses a position other than after-idempotency', () => {
    const beforeHandler = { position: 'before-handler' } as unknown as UseMiddlewareOptions;
    expect(() => UseMiddleware(middlewareFn, beforeHandler)).toThrow(TypeError);
    expect(() => UseMiddleware(middlewareFn, beforeHandler)).toThrow(
      "position must be 'after-idempotency'",
    );
  });

  it('refuses an explicitly undefined position', () => {
    // The own key is present, so the options arm reads it — and `undefined`
    // has no JSON form, which the refusal message must still name.
    const undefinedPosition = { position: undefined } as unknown as UseMiddlewareOptions;
    expect(() => UseMiddleware(middlewareFn, undefinedPosition)).toThrow(TypeError);
    expect(() => UseMiddleware(middlewareFn, undefinedPosition)).toThrow('got undefined');
  });

  it('refuses an options object with keys other than position', () => {
    const withOrder = { position: 'after-idempotency', order: 2 } as const;
    expect(() => UseMiddleware(middlewareFn, withOrder)).toThrow(TypeError);
    expect(() => UseMiddleware(middlewareFn, withOrder)).toThrow('exactly one key');
  });

  it('refuses an entry that is neither a function nor a string', () => {
    expect(() => UseMiddleware(42 as never)).toThrow(TypeError);
    expect(() => UseMiddleware(middlewareFn, 42 as never)).toThrow(TypeError);
  });

  it('attaches nothing with no arguments at all', () => {
    @Controller('/x')
    class C {
      @Get('/')
      @UseMiddleware()
      list() {
        return [];
      }
    }
    const route = metadataStore.getRoutesFor(C)[0];
    expect(route.middleware).toHaveLength(0);
    expect(route.middlewareAfterIdempotency).toBeUndefined();
  });

  it('refuses an options object whose keys are not the single enumerable position', () => {
    // A non-enumerable `position` is still an own key, so the object is read
    // as the options arm — and its visible keys are then wrong, both the
    // empty set and a wrong one.
    const hiddenOnly = Object.defineProperty({}, 'position', { value: 'after-idempotency' });
    expect(() =>
      UseMiddleware(middlewareFn, hiddenOnly as unknown as UseMiddlewareOptions),
    ).toThrow(TypeError);
    expect(() =>
      UseMiddleware(middlewareFn, hiddenOnly as unknown as UseMiddlewareOptions),
    ).toThrow('{}');
    const withOrder = Object.defineProperty({ order: 1 }, 'position', {
      value: 'after-idempotency',
    });
    expect(() => UseMiddleware(middlewareFn, withOrder as unknown as UseMiddlewareOptions)).toThrow(
      '{ order }',
    );
  });

  it('keeps a class-level after-idempotency band when another class decorator merges', () => {
    @Controller('/x')
    @UseGuards(guardFn)
    @UseMiddleware(middlewareFn, { position: 'after-idempotency' })
    class C {
      @Get('/')
      list() {
        return [];
      }
    }
    const ctrl = metadataStore.getController(C);
    expect(ctrl?.guards).toHaveLength(1);
    expect(ctrl?.middlewareAfterIdempotency).toEqual([middlewareFn]);
  });

  it('keeps @UseGuards refusing a non-function entry as before', () => {
    expect(() => UseGuards(42 as never)).toThrow(TypeError);
  });
});
