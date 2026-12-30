/**
 * Startup compilation of declared response schemas.
 *
 * The compiler runs once, decides between enforce / warn / refuse exactly per
 * R1, and hands dispatch a shaper that never leaks a body value into the
 * error's message.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type {
  CompiledResponseSchema,
  HttpMethod,
  ILogger,
  IResponseSchemaService,
  Result,
  RouteDefinition,
  ValidationIssue,
} from '@setu-ts/common';
import { ResponseSchemaError, withJsonSchema } from '@setu-ts/common';

import {
  prepareRouteResponseSchemas,
  ResponseSchemaProviderMissingError,
} from '../../src/application/response-schemas.ts';
import type { RouteEntry } from '../../src/router/router.ts';

/** Builds a minimal kernel route entry. */
function entry(pattern: string, method: HttpMethod, definition: RouteDefinition): RouteEntry {
  return {
    pattern,
    method,
    definition,
    middleware: [],
    index: 0,
    statics: 1,
    wildcards: 0,
    paramNames: [],
    matchPattern: pattern,
  };
}

/** A Zod-shaped value whose `safeParse` the compiler can see. */
function fakeSchema(parse: (body: unknown) => unknown): { safeParse: (body: unknown) => unknown } {
  return { safeParse: parse };
}

/** A compiled schema double driven by the given function. */
function compiled(
  shape: (body: unknown) => Result<unknown, readonly ValidationIssue[]>,
): CompiledResponseSchema {
  return { shape };
}

/** A logger recording its `warn` calls. */
function capturingLogger(): { logger: ILogger; warnings: Array<readonly [string, unknown]> } {
  const warnings: Array<readonly [string, unknown]> = [];
  const logger: ILogger = {
    level: 'info',
    fatal: () => {},
    error: () => {},
    warn: (message, metadata) => warnings.push([message, metadata]),
    info: () => {},
    debug: () => {},
    trace: () => {},
    child: () => logger,
  };
  return { logger, warnings };
}

/** A service double recording every compile call. */
function fakeService(
  compile: (schema: unknown) => CompiledResponseSchema | undefined = () =>
    compiled((body) => ({ success: true, value: body })),
): { service: IResponseSchemaService; compiled: unknown[] } {
  const compiledValues: unknown[] = [];
  return {
    compiled: compiledValues,
    service: {
      compile(schema: unknown) {
        compiledValues.push(schema);
        return compile(schema);
      },
    },
  };
}

describe('prepareRouteResponseSchemas', () => {
  it('compiles a bare schema and hands dispatch a working shaper', () => {
    const route = entry('/users', 'GET', {
      handler: () => ({ __handlerResult: true }) as never,
      schema: { response: { 200: fakeSchema(() => undefined) } },
    });
    const { service, compiled: seen } = fakeService();
    prepareRouteResponseSchemas([route], service, undefined);
    expect(seen).toHaveLength(1);
    expect(route.shapeResponse).toBeTypeOf('function');
    const shaped = route.shapeResponse?.(200, { id: 1 });
    expect(shaped).toEqual({ id: 1 });
  });

  it('names the missing declaration in the response schema error cause', () => {
    const route = entry('/users', 'GET', {
      handler: () => ({ __handlerResult: true }) as never,
      schema: { response: { 200: fakeSchema(() => undefined) } },
    });
    const { service } = fakeService();
    prepareRouteResponseSchemas([route], service, undefined);
    expect(route.shapeResponse?.declares?.(299)).toBe(true);
    expect(() => route.shapeResponse?.(299, {})).toThrow(
      expect.objectContaining({
        route: 'GET /users',
        status: 299,
        issues: [],
        cause: expect.objectContaining({
          message: expect.stringMatching(/no declared response.*Declare it/),
        }),
      }),
    );
  });

  it('unwraps a wrapper value and passes its schema to compile', () => {
    const schema = fakeSchema(() => undefined);
    const route = entry('/users', 'GET', {
      handler: () => ({ __handlerResult: true }) as never,
      schema: {
        response: {
          200: { description: 'The user', schema },
        },
      },
    });
    const { service, compiled: seen } = fakeService();
    prepareRouteResponseSchemas([route], service, undefined);
    expect(seen).toEqual([schema]);
  });

  it('unwraps a wrapper that also carries content', () => {
    const schema = fakeSchema(() => undefined);
    const route = entry('/users', 'GET', {
      handler: () => ({ __handlerResult: true }) as never,
      schema: {
        response: {
          200: { content: { 'application/json': {} }, schema },
        },
      },
    });
    const { service, compiled: seen } = fakeService();
    prepareRouteResponseSchemas([route], service, undefined);
    expect(seen).toEqual([schema]);
  });

  it('leaves a branded JSON Schema unenforced and names it in the one warn line', () => {
    const route = entry('/users', 'GET', {
      handler: () => ({ __handlerResult: true }) as never,
      schema: {
        response: {
          200: withJsonSchema({ type: 'object', properties: { id: { type: 'string' } } }),
        },
      },
    });
    const { service, compiled: seen } = fakeService();
    const { logger, warnings } = capturingLogger();
    prepareRouteResponseSchemas([route], service, logger);
    expect(seen).toHaveLength(0);
    expect(route.shapeResponse).toBeUndefined();
    expect(warnings).toEqual([
      [
        expect.stringContaining('GET /users 200'),
        { unenforced: [{ route: 'GET /users', status: 200 }] },
      ],
    ]);
  });

  it.each<[string, unknown, boolean]>([
    ['a description', { description: 'List of users' }, false],
    ['headers', { headers: { 'x-total': {} } }, false],
    ['an unset schema', { description: 'List', schema: undefined }, false],
    ['raw bytes', { content: { 'application/pdf': {} } }, false],
    ['no media type', { description: 'List', content: undefined }, false],
    [
      'a schema under a media type',
      { content: { 'application/pdf': {}, 'application/json': { schema: { type: 'object' } } } },
      true,
    ],
    ['a branded JSON Schema', withJsonSchema({ type: 'object', description: 'List' }), true],
    ['a wrapped branded JSON Schema', { schema: withJsonSchema({ type: 'object' }) }, true],
  ])('names a response in the warning only for a schema: %s', (_name, value, named) => {
    const route = entry('/users', 'GET', {
      handler: () => ({ __handlerResult: true }) as never,
      schema: { response: { 200: value } },
    });
    const { service, compiled: seen } = fakeService();
    const { logger, warnings } = capturingLogger();
    prepareRouteResponseSchemas([route], service, logger);
    expect(seen).toHaveLength(0);
    expect(warnings.map(([message]) => message)).toEqual(
      named ? [expect.stringContaining('GET /users 200')] : [],
    );
  });

  it('warns when compile cannot enforce the value and does not install a shaper', () => {
    const route = entry('/users', 'GET', {
      handler: () => ({ __handlerResult: true }) as never,
      schema: { response: { 200: { type: 'object' } } },
    });
    const { service } = fakeService(() => undefined);
    const { logger, warnings } = capturingLogger();
    prepareRouteResponseSchemas([route], service, logger);
    expect(route.shapeResponse).toBeUndefined();
    expect(warnings).toHaveLength(1);
  });

  it('refuses to start when an enforceable schema exists and no provider is registered', () => {
    const route = entry('/users', 'GET', {
      handler: () => ({ __handlerResult: true }) as never,
      schema: { response: { 200: fakeSchema(() => undefined) } },
    });
    let caught: unknown;
    try {
      prepareRouteResponseSchemas([route], undefined, undefined);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ResponseSchemaProviderMissingError);
    expect((caught as Error).message).toContain("'response-schema'");
    expect((caught as Error).message).toContain('GET /users');
    expect((caught as Error).message).toContain('200');
    expect((caught as Error).name).toBe('ResponseSchemaProviderMissingError');
  });

  it('passes a toJSONSchema value (a Zod v4 schema) to compile as a candidate', () => {
    const schema = { toJSONSchema: () => ({ type: 'object' }) };
    const route = entry('/users', 'GET', {
      handler: () => ({ __handlerResult: true }) as never,
      schema: { response: { 200: schema } },
    });
    const { service, compiled: seen } = fakeService();
    prepareRouteResponseSchemas([route], service, undefined);
    expect(seen).toEqual([schema]);
  });

  it('warns for a plain JSON Schema object when no provider is registered', () => {
    const route = entry('/users', 'GET', {
      handler: () => ({ __handlerResult: true }) as never,
      schema: { response: { 200: { type: 'object' } } },
    });
    const { logger, warnings } = capturingLogger();
    expect(() => prepareRouteResponseSchemas([route], undefined, logger)).not.toThrow();
    expect(warnings).toEqual([
      [
        expect.stringContaining('GET /users 200'),
        { unenforced: [{ route: 'GET /users', status: 200 }] },
      ],
    ]);
    expect(route.shapeResponse).toBeUndefined();
  });

  it('emits ONE warn line across routes, capped at twenty entries plus a count', () => {
    const routes = Array.from({ length: 25 }, (_, index) =>
      entry(`/r${index}`, 'GET', {
        handler: () => ({ __handlerResult: true }) as never,
        schema: { response: { 200: { content: { 'text/csv': { schema: {} } } } } },
      }),
    );
    const { logger, warnings } = capturingLogger();
    prepareRouteResponseSchemas(routes, fakeService().service, logger);
    expect(warnings).toHaveLength(1);
    const message = warnings[0]?.[0] as string;
    expect(message).toContain('GET /r0 200');
    expect(message).toContain('GET /r19 200');
    expect(message).not.toContain('GET /r20 200');
    expect(message).toContain('(and 5 more)');
  });

  it('does not refuse when nothing can parse and no provider is registered', () => {
    const routes = [
      entry('/users', 'GET', {
        handler: () => ({ __handlerResult: true }) as never,
        schema: { response: { 200: withJsonSchema({ type: 'object' }) } },
      }),
      entry('/docs', 'GET', {
        handler: () => ({ __handlerResult: true }) as never,
        schema: { response: { 404: { type: 'object' } } },
      }),
    ];
    const { logger, warnings } = capturingLogger();
    expect(() => prepareRouteResponseSchemas(routes, undefined, logger)).not.toThrow();
    // ONE line names every documentation-only declaration.
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.[0]).toContain('GET /users 200');
    expect(warnings[0]?.[0]).toContain('GET /docs 404');
    expect(routes.every((route) => route.shapeResponse === undefined)).toBe(true);
  });

  it('skips a route that declares no response schema at all', () => {
    const route = entry('/users', 'GET', {
      handler: () => ({ __handlerResult: true }) as never,
      schema: { body: fakeSchema(() => undefined) },
    });
    const { service, compiled: seen } = fakeService();
    prepareRouteResponseSchemas([route], service, undefined);
    expect(seen).toHaveLength(0);
    expect(route.shapeResponse).toBeUndefined();
  });

  it('returns the body unchanged for a status with no schema', () => {
    const route = entry('/users', 'GET', {
      handler: () => ({ __handlerResult: true }) as never,
      schema: { response: { 200: fakeSchema(() => undefined) } },
    });
    const { service } = fakeService();
    prepareRouteResponseSchemas([route], service, undefined);
    const body = { untouched: true };
    expect(route.shapeResponse?.(404, body)).toBe(body);
  });

  it('carries the validator failures in a ResponseSchemaError without the message text', () => {
    const issue: ValidationIssue = { path: 'passwordHash', message: 'required field missing' };
    const route = entry('/users', 'GET', {
      handler: () => ({ __handlerResult: true }) as never,
      schema: { response: { 200: fakeSchema(() => undefined) } },
    });
    const { service } = fakeService(() => compiled(() => ({ success: false, error: [issue] })));
    prepareRouteResponseSchemas([route], service, undefined);
    let caught: unknown;
    try {
      route.shapeResponse?.(200, {});
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ResponseSchemaError);
    expect((caught as ResponseSchemaError).route).toBe('GET /users');
    expect((caught as ResponseSchemaError).status).toBe(200);
    expect((caught as ResponseSchemaError).issues).toEqual([issue]);
    expect((caught as Error).message).not.toContain('required field missing');
  });

  it('wraps a throwing schema with an empty issue list and the cause', () => {
    const cause = new Error('schema exploded');
    const route = entry('/users', 'GET', {
      handler: () => ({ __handlerResult: true }) as never,
      schema: { response: { 500: fakeSchema(() => undefined) } },
    });
    const { service } = fakeService(() =>
      compiled(() => {
        throw cause;
      }),
    );
    prepareRouteResponseSchemas([route], service, undefined);
    let caught: unknown;
    try {
      route.shapeResponse?.(500, {});
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ResponseSchemaError);
    expect((caught as ResponseSchemaError).issues).toEqual([]);
    expect((caught as ResponseSchemaError).cause).toBe(cause);
  });

  it('warns per unenforceable status and enforces the rest on one route', () => {
    const route = entry('/users', 'GET', {
      handler: () => ({ __handlerResult: true }) as never,
      schema: {
        response: {
          200: fakeSchema(() => undefined),
          404: { content: { 'text/plain': { schema: {} } } },
        },
      },
    });
    const { service } = fakeService();
    const { logger, warnings } = capturingLogger();
    prepareRouteResponseSchemas([route], service, logger);
    expect(warnings).toEqual([
      [
        expect.stringContaining('GET /users 404'),
        { unenforced: [{ route: 'GET /users', status: 404 }] },
      ],
    ]);
    expect(route.shapeResponse).toBeTypeOf('function');
  });
});
