import { describe, expect, it } from 'vitest';

import { Controller } from '../../src/decorators/controller.ts';
import { Get, Post } from '../../src/decorators/http.ts';
import {
  Body,
  Ctx,
  CurrentUser,
  Custom,
  Header,
  Param,
  Params,
  Query,
} from '../../src/decorators/params.ts';
import type { IRequestContext } from '@setu-ts/common';
import { createToken } from '@setu-ts/common';
import { Inject, Optional } from '../../src/decorators/injection.ts';

/**
 * The legacy parameter decorators type-checked NOTHING about the handler they
 * bound — `@Param('id') id: number` was accepted and failed at runtime. The
 * positional form checks each source against the parameter it binds, and these
 * `@ts-expect-error` controls are what prove it: an unused directive is itself
 * a compile error, so each one fails `deno check` the moment the check weakens.
 */
describe('@Params type checking', () => {
  it('accepts a declaration whose sources match the handler signature', () => {
    interface NewWidget {
      name: string;
    }

    @Controller('/x')
    class C {
      @Post('/:id')
      @Params(Param('id'), Body<NewWidget>(), Ctx())
      create(id: string, input: NewWidget, ctx: IRequestContext): string {
        return `${id}${input.name}${typeof ctx}`;
      }

      @Get('/')
      @Params(Query(), Custom<{ id: string }>('tenant'))
      list(all: Readonly<Record<string, string | undefined>>, tenant: { id: string }): string {
        return `${Object.keys(all).length}${tenant.id}`;
      }
    }
    expect(typeof C).toBe('function');
  });

  it('lets a validated whole-query source declare the schema output type', () => {
    interface ListQuery {
      page: number;
      limit: number;
    }

    @Controller('/x')
    class C {
      @Get('/')
      @Params(Query<ListQuery>())
      list(query: ListQuery): number {
        return query.page + query.limit;
      }

      @Get('/raw')
      // @ts-expect-error A bare Query() is the raw string record, not ListQuery.
      @Params(Query())
      raw(_query: ListQuery): void {}
    }
    expect(typeof C).toBe('function');
  });

  it('rejects a parameter whose type disagrees with its source', () => {
    @Controller('/x')
    class C {
      @Get('/:id')
      // @ts-expect-error Param('id') resolves to string, not number.
      @Params(Param('id'))
      show(_id: number): void {}
    }
    expect(typeof C).toBe('function');
  });

  it('rejects a body source bound to an incompatible parameter', () => {
    interface NewWidget {
      name: string;
    }

    @Controller('/x')
    class C {
      @Post('/')
      // @ts-expect-error Body<NewWidget>() does not satisfy a `number` parameter.
      @Params(Body<NewWidget>())
      create(_input: number): void {}
    }
    expect(typeof C).toBe('function');
  });

  it('rejects fewer sources than the handler has parameters', () => {
    // The list must name EVERY parameter. The legacy form left an undecorated
    // parameter silently `undefined` at runtime; this is a compile error, and
    // the JSDoc on `Params` says so.
    @Controller('/x')
    class C {
      @Get('/:id')
      // @ts-expect-error one source declared, two parameters to bind.
      @Params(Param('id'))
      show(_id: string, _page: string | undefined): void {}
    }
    expect(typeof C).toBe('function');
  });

  it('rejects more sources than the handler has parameters', () => {
    @Controller('/x')
    class C {
      @Get('/')
      // @ts-expect-error two sources declared, one parameter to bind them to.
      @Params(Param('a'), Param('b'))
      list(_a: string): void {}
    }
    expect(typeof C).toBe('function');
  });
});

describe('request source types', () => {
  it('accepts wider parameters, caller-declared types and concrete parameters for unknown sources', () => {
    @Controller('/sources')
    class Sources {
      @Params(Param('id'), Header('h'))
      wider(_id: string | number, _header?: string | number): void {}

      @Params(Query<number>('page'), Query('limit'))
      query(_page: number, _limit = '10'): void {}

      @Params(Body(), CurrentUser())
      declared(_body: { id: string }, _user: { name: string }): void {}

      @Params(Body(), CurrentUser())
      unknown(_body: unknown, _user: unknown): void {}
    }
    expect(typeof Sources).toBe('function');
  });

  it('accepts rest parameters, type parameters and members of any visibility', () => {
    class Sources<T> {
      @Params(Param('a'), Param('b'))
      rest(..._names: string[]): void {}

      @Params(Param('id'), Param('b'))
      firstAndRest(_id: string, ..._names: string[]): void {}

      @Params(Param('id'))
      generic<U extends string>(id: U): U {
        return id;
      }

      @Params(Body())
      body(_body: T): void {}

      @Params(Param('id'))
      protected hidden(_id: string): void {}
    }
    expect(typeof Sources).toBe('function');
  });

  it('refuses a rest parameter that is narrower than a source', () => {
    class Sources {
      // @ts-expect-error Query can return undefined.
      @Params(Param('a'), Query('b'))
      rest(..._names: string[]): void {}
    }
    expect(typeof Sources).toBe('function');
  });

  it('rejects narrower parameters, including required strings for optional sources', () => {
    @Controller('/sources')
    class Sources {
      // @ts-expect-error Header can return undefined.
      @Params(Header('h'))
      header(_header: string): void {}

      // @ts-expect-error Query can return undefined.
      @Params(Query('page'))
      query(_page: string): void {}

      // @ts-expect-error A shorter list still leaves a declared parameter unbound.
      @Params(Param('id'))
      short(_id: string, _page?: string): void {}
    }
    expect(typeof Sources).toBe('function');
  });
});

it('accepts typed injection tokens and refuses classes', () => {
  const token = createToken<string>('value');
  @Inject(token, Optional(token))
  class Consumer {}

  // @ts-expect-error A class is not an injection token.
  expect(() => Inject(Consumer)).toThrow(
    'received the class Consumer; pass a string or a token from createToken()',
  );
  // @ts-expect-error A class is not an injection token.
  expect(() => Optional(Consumer)).toThrow(
    'received the class Consumer; pass a string or a token from createToken()',
  );
});
