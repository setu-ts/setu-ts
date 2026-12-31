/**
 * A route's declared response schema shapes its own JSON body.
 *
 * Dispatch installs the shaper compiled at start; every error path — the
 * kernel's masked 500, a `respondWithError` 400, and the ResponseSchemaError
 * itself — bypasses it, and the failure log names route/status/issue paths
 * without repeating a body value.
 *
 * @module
 */
import { describe, expect, it, vi } from 'vitest';
import {
  CAPABILITIES,
  ResponseSchemaError,
  respondWithError,
  withJsonSchema,
} from '@setu-ts/common';
import type {
  CompiledResponseSchema,
  ILogger,
  MiddlewareFunction,
  IPlugin,
  IPluginContext,
  IResponseSchemaService,
  RouteDefinition,
} from '@setu-ts/common';
import { errorHandler, HttpError } from '@setu-ts/exceptions';

import { createApplication } from '../../src/application/application.ts';
import { ResponseBuilder } from '../../src/context/response.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

/** A schema-shaped value `compile` can see; `safeParse` is never called. */
const jsonSchemaLike = { safeParse: () => undefined };

/** A compiled shaper stripping any `passwordHash` field (top level only). */
const stripPasswordHash: CompiledResponseSchema = {
  shape: (body) => {
    const { passwordHash: _drop, ...rest } = body as Record<string, unknown>;
    return { success: true, value: rest };
  },
};

/** A compiled shaper refusing any body. */
const refuseAll = (issuePath: string): CompiledResponseSchema => ({
  shape: () => ({
    success: false,
    error: [{ path: issuePath, message: `validator said: ${issuePath} failed` }],
  }),
});

/**
 * Registers a `RESPONSE_SCHEMA` provider that maps the given declared values
 * to compiled shapers (and refuses an unknown one, like a real provider would).
 */
function schemaProvider(map: ReadonlyMap<unknown, CompiledResponseSchema>): IPlugin {
  const service: IResponseSchemaService = {
    compile(schema: unknown): CompiledResponseSchema | undefined {
      return map.get(schema);
    },
  };
  return {
    name: 'fake-schema-provider',
    version: '1.0.0',
    provides: [CAPABILITIES.RESPONSE_SCHEMA],
    register(ctx: IPluginContext): void {
      ctx.services.register(CAPABILITIES.RESPONSE_SCHEMA, service);
    },
  };
}

/** A logger plugin recording every call at every level. */
function capturingLoggerPlugin(): { plugin: IPlugin; records: Array<Record<string, unknown>> } {
  const records: Array<Record<string, unknown>> = [];
  const logger: ILogger = {
    level: 'trace',
    fatal: (m, meta) => records.push({ level: 'fatal', msg: m, ...meta }),
    error: (m, meta) => records.push({ level: 'error', msg: m, ...meta }),
    warn: (m, meta) => records.push({ level: 'warn', msg: m, ...meta }),
    info: (m, meta) => records.push({ level: 'info', msg: m, ...meta }),
    debug: () => {},
    trace: () => {},
    child: () => logger,
  };
  return {
    records,
    plugin: {
      name: 'capturing-logger',
      version: '1.0.0',
      provides: [CAPABILITIES.LOGGER],
      register(ctx: IPluginContext): void {
        ctx.services.register(CAPABILITIES.LOGGER, logger);
      },
    },
  };
}

/** The fake-runtime application this file starts everywhere. */
function app(plugins: IPlugin[], diagnostics = false): ReturnType<typeof createApplication> {
  return createApplication({
    plugins: [runtime(), ...plugins],
    ...(diagnostics ? { diagnostics: {} } : {}),
  });
}

/** Standalone fake-runtime plugin. */
function runtime(): IPlugin {
  const fake = createFakeRuntime();
  return {
    name: 'fake-runtime',
    version: '1.0.0',
    provides: [CAPABILITIES.RUNTIME],
    register(ctx: IPluginContext): void {
      ctx.services.register(CAPABILITIES.RUNTIME, fake.runtime);
    },
  };
}

describe('route response shaping', () => {
  it.each(['direct', 'status change', 'late', 'versioned', 'HEAD'] as const)(
    'refuses an undeclared success response through %s',
    async (entry) => {
      const { plugin, records } = capturingLoggerPlugin();
      const application = app([
        plugin,
        schemaProvider(new Map([[jsonSchemaLike, stripPasswordHash]])),
      ]);
      const path = entry === 'versioned' ? '/v1/result' : '/result';
      const register = () => {
        application.router.get('/result', {
          ...(entry === 'versioned' ? { version: 'v1' } : {}),
          schema: { response: { 200: jsonSchemaLike } },
          handler: (ctx) => {
            const body = { privateField: 'private-value' };
            if (entry !== 'status change') return ctx.response.status(201).json(body);
            const result = ctx.response.json(body);
            ctx.response.status(201);
            return result;
          },
        });
      };
      if (entry !== 'late') register();
      await application.start();
      try {
        if (entry === 'late') register();
        const response = await application.inject({
          method: entry === 'HEAD' ? 'HEAD' : 'GET',
          url: path,
        });
        expect(response.statusCode).toBe(500);
        expect(records).toContainEqual(
          expect.objectContaining({
            route: 'GET ' + path,
            status: 500,
            responseStatus: 201,
            issues: [],
          }),
        );
        for (const text of [response.body ?? '', JSON.stringify(records)]) {
          expect(text).not.toContain('privateField');
          expect(text).not.toContain('private-value');
        }
      } finally {
        await application.stop();
      }
    },
  );

  it.each([
    { status: 201, response: { 200: jsonSchemaLike, 201: { description: 'Created' } } },
    { status: 201, response: { 200: jsonSchemaLike, 201: { schema: { type: 'object' } } } },
    { status: 201, response: { 200: jsonSchemaLike, 201: withJsonSchema({ type: 'object' }) } },
    { status: 201, response: { 200: { description: 'OK' } } },
    { status: 201, response: { 400: jsonSchemaLike } },
    { status: 201, response: { 200: { description: 'OK' }, 400: jsonSchemaLike }, expected: 500 },
    { status: 302, response: { 200: jsonSchemaLike } },
    { status: 400, response: { 200: jsonSchemaLike } },
    { status: 500, response: { 200: jsonSchemaLike } },
  ] satisfies {
    status: number;
    response: NonNullable<NonNullable<RouteDefinition['schema']>['response']>;
    expected?: number;
  }[])(
    'answers JSON at $status with declarations $response',
    async ({ status, response, expected }) => {
      const application = app([schemaProvider(new Map([[jsonSchemaLike, stripPasswordHash]]))]);
      const body = { id: 1 };
      application.router.get('/result', {
        schema: { response },
        handler: (ctx) => ctx.response.status(status).json(body),
      });
      await application.start();
      try {
        const result = await application.inject({ method: 'GET', url: '/result' });
        expect(result.statusCode).toBe(expected ?? status);
        if (expected === undefined) expect(result.json()).toEqual(body);
      } finally {
        await application.stop();
      }
    },
  );

  it.each(['text', 'html', 'send', 'stream'] as const)(
    'serves %s at an undeclared success status',
    async (writer) => {
      const application = app([schemaProvider(new Map([[jsonSchemaLike, stripPasswordHash]]))]);
      application.router.get('/result', {
        schema: { response: { 200: jsonSchemaLike } },
        handler: (ctx) => {
          const response = ctx.response.status(201);
          if (writer === 'stream') {
            return response.stream(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(new TextEncoder().encode('created'));
                  controller.close();
                },
              }),
            );
          }
          if (writer === 'send') return response.send(new TextEncoder().encode('created'));
          return response[writer]('created');
        },
      });
      await application.start();
      try {
        const result = await application.dispatch?.(new Request('http://localhost/result'));
        expect(result?.status).toBe(201);
        expect(await result?.text()).toBe('created');
      } finally {
        await application.stop();
      }
    },
  );

  it.each(['handler', 'onResponse hook'])(
    'keeps the stripped body when the %s moves to an undeclared status',
    async (setBy) => {
      const hook: IPlugin = {
        name: 'response-hook',
        version: '1.0.0',
        register(ctx) {
          ctx.lifecycle.onResponse((request) => {
            if (setBy === 'onResponse hook') request.response.status(500);
          });
        },
      };
      const application = app([
        schemaProvider(new Map([[jsonSchemaLike, stripPasswordHash]])),
        hook,
      ]);
      application.router.get('/me', {
        schema: { response: { 200: jsonSchemaLike } },
        handler: (ctx) => {
          const result = ctx.response.json({ id: 7, passwordHash: 'hunter2' });
          if (setBy === 'handler') ctx.response.status(500);
          return result;
        },
      });
      await application.start();
      try {
        const response = await application.inject({ method: 'GET', url: '/me' });
        expect(response.statusCode).toBe(500);
        expect(response.json()).toEqual({ id: 7 });
      } finally {
        await application.stop();
      }
    },
  );

  it('sends the body without an undeclared field through inject()', async () => {
    const application = app([schemaProvider(new Map([[jsonSchemaLike, stripPasswordHash]]))]);
    application.router.get('/me', {
      schema: { response: { 200: jsonSchemaLike } },
      handler: (ctx) => ctx.response.json({ id: 7, passwordHash: 'hunter2' }),
    });
    await application.start();
    try {
      const response = await application.inject({ method: 'GET', url: '/me' });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ id: 7 });
    } finally {
      await application.stop();
    }
  });

  it.each(['handler', 'after middleware'])(
    're-checks the raw JSON when status is changed by %s',
    async (setBy) => {
      const nonFinalSchema = { safeParse: jsonSchemaLike.safeParse };
      const application = app([
        schemaProvider(
          new Map([
            [nonFinalSchema, { shape: () => ({ success: true, value: { id: 0 } }) }],
            [jsonSchemaLike, stripPasswordHash],
          ]),
        ),
      ]);
      application.router.post('/users', {
        schema: { response: { 200: nonFinalSchema, 201: jsonSchemaLike } },
        middleware: [
          async (ctx, next) => {
            await next();
            if (setBy === 'after middleware') ctx.response.status(201);
          },
        ],
        handler: (ctx) => {
          const result = ctx.response.json({ id: 7, passwordHash: 'private' });
          if (setBy === 'handler') ctx.response.status(201);
          return result;
        },
      });
      await application.start();
      try {
        const response = await application.inject({ method: 'POST', url: '/users' });
        expect(response.statusCode).toBe(201);
        expect(response.json()).toEqual({ id: 7 });
      } finally {
        await application.stop();
      }
    },
  );

  it.each(['throw', 'respondWithError'])(
    'keeps the 503 Problem Details when the route writes JSON and then uses %s',
    async (writer) => {
      const problemSchema = { safeParse: jsonSchemaLike.safeParse };
      const checkProblem = vi.fn(refuseAll('problem').shape);
      const application = app([
        schemaProvider(
          new Map([
            [jsonSchemaLike, stripPasswordHash],
            [problemSchema, { shape: checkProblem }],
          ]),
        ),
      ]);
      application.middleware.add(errorHandler({ format: 'rfc9457', logErrors: false }));
      application.router.get('/unavailable', {
        schema: { response: { 200: jsonSchemaLike, 503: problemSchema } },
        handler: (ctx) => {
          const result = ctx.response.json({ name: 'alice' });
          if (writer === 'throw') throw new HttpError(503, 'Temporarily unavailable');
          respondWithError(ctx, { status: 503, title: 'Service Unavailable' });
          return result;
        },
      });
      await application.start();
      try {
        const response = await application.inject({ method: 'GET', url: '/unavailable' });
        expect(response.statusCode).toBe(503);
        expect(response.headers.get('content-type')).toContain('application/problem+json');
        expect(response.json()).toMatchObject({ status: 503, title: 'Service Unavailable' });
        expect(checkProblem).not.toHaveBeenCalled();
      } finally {
        await application.stop();
      }
    },
  );

  it.each(['handler', 'route middleware', 'global middleware'] as const)(
    'lets %s replace staged JSON after an incompatible status change',
    async (stage) => {
      const missingSchema = { safeParse: jsonSchemaLike.safeParse };
      const application = app([
        schemaProvider(
          new Map([
            [jsonSchemaLike, stripPasswordHash],
            [
              missingSchema,
              {
                shape: (body) =>
                  typeof body === 'object' && body !== null && 'error' in body
                    ? { success: true, value: { error: body.error } }
                    : { success: false, error: [{ path: 'error', message: 'Required' }] },
              },
            ],
          ]),
        ),
      ]);
      const replace: MiddlewareFunction = async (ctx, next) => {
        await next();
        return ctx.response.status(404).json({ error: 'missing', secret: true });
      };
      application.middleware.add(errorHandler({ format: 'rfc9457', logErrors: false }));
      if (stage === 'global middleware') application.middleware.add(replace);
      application.router.get('/missing', {
        schema: { response: { 200: jsonSchemaLike, 404: missingSchema } },
        ...(stage === 'route middleware' ? { middleware: [replace] } : {}),
        handler: (ctx) => {
          const result = ctx.response.json({ name: 'alice' });
          return stage === 'handler'
            ? ctx.response.status(404).json({ error: 'missing', secret: true })
            : result;
        },
      });
      await application.start();
      try {
        const response = await application.inject({ method: 'GET', url: '/missing' });
        expect(response.statusCode).toBe(404);
        expect(response.json()).toEqual({ error: 'missing' });
      } finally {
        await application.stop();
      }
    },
  );

  it.each([
    ['handler', false],
    ['after middleware', false],
    ['handler', true],
    ['after middleware', true],
  ] as const)(
    'rejects a failed status re-check left by the %s within errorHandler (diagnostics=%s)',
    async (stage, diagnostics) => {
      const rejectedSchema = { safeParse: jsonSchemaLike.safeParse };
      const { plugin, records } = capturingLoggerPlugin();
      const application = app(
        [
          plugin,
          schemaProvider(
            new Map([
              [jsonSchemaLike, stripPasswordHash],
              [rejectedSchema, refuseAll('error')],
            ]),
          ),
        ],
        diagnostics,
      );
      application.middleware.add(errorHandler({ format: 'rfc9457' }));
      application.router.get('/invalid', {
        schema: { response: { 200: jsonSchemaLike, 404: rejectedSchema } },
        middleware: [
          async (ctx, next) => {
            await next();
            if (stage === 'after middleware') ctx.response.status(404);
          },
        ],
        handler: (ctx) => {
          const result = ctx.response.json({ name: 'alice' });
          if (stage === 'handler') ctx.response.status(404);
          return result;
        },
      });
      await application.start();
      try {
        const response = await application.inject({ method: 'GET', url: '/invalid' });
        expect(response.statusCode).toBe(500);
        expect(response.json()).toMatchObject({ status: 500, title: 'Internal Server Error' });
        expect(records).toContainEqual(
          expect.objectContaining({ status: 500, responseStatus: 404 }),
        );
        if (diagnostics) {
          const events = application.diagnostics!.read(0).events;
          expect(events).toContainEqual(
            expect.objectContaining(
              stage === 'handler'
                ? { kind: 'handler', outcome: 'error' }
                : { kind: 'middleware', stage: 'route', outcome: 'error' },
            ),
          );
        }
      } finally {
        await application.stop();
      }
    },
  );

  it('reports a failed status re-check in an onResponse hook as a masked 500', async () => {
    const rejectedSchema = { safeParse: jsonSchemaLike.safeParse };
    const { plugin, records } = capturingLoggerPlugin();
    const application = app(
      [
        plugin,
        schemaProvider(
          new Map([
            [jsonSchemaLike, stripPasswordHash],
            [rejectedSchema, refuseAll('error')],
          ]),
        ),
        {
          name: 'response-hook',
          version: '1.0.0',
          register(ctx) {
            ctx.lifecycle.onResponse((request) => {
              request.response.status(404);
            });
          },
        },
      ],
      true,
    );
    application.middleware.add(errorHandler({ format: 'rfc9457' }));
    application.router.get('/invalid-hook', {
      schema: { response: { 200: jsonSchemaLike, 404: rejectedSchema } },
      handler: (ctx) => ctx.response.json({ name: 'alice' }),
    });

    await application.start();
    try {
      const response = await application.inject({ method: 'GET', url: '/invalid-hook' });
      expect(response.statusCode).toBe(500);
      expect(response.json()).toMatchObject({ status: 500, title: 'Internal Server Error' });
      expect(response.body).not.toContain('alice');
      expect(records).toContainEqual(
        expect.objectContaining({
          msg: 'Unhandled request error',
          route: 'GET /invalid-hook',
          status: 500,
          responseStatus: 404,
          issues: ['error'],
        }),
      );
      expect(application.diagnostics!.read(0).events).toContainEqual(
        expect.objectContaining({ stage: 'response-hook', outcome: 'error' }),
      );
    } finally {
      await application.stop();
    }
  });

  it('skips checks in schema-less chains and enables the global check for a late shaped route', async () => {
    const rejectedSchema = { safeParse: jsonSchemaLike.safeParse };
    const application = app([
      schemaProvider(
        new Map([
          [jsonSchemaLike, stripPasswordHash],
          [rejectedSchema, refuseAll('error')],
        ]),
      ),
    ]);
    application.middleware.add(errorHandler());
    application.middleware.add(async (ctx, next) => {
      await next();
      if (ctx.request.path === '/late-shape') ctx.response.status(404);
    });
    application.router.get('/plain', {
      middleware: [(_ctx, next) => next()],
      handler: (ctx) => ctx.response.json({ plain: true }),
    });
    await application.start();
    const checks = vi.spyOn(ResponseBuilder.prototype, 'assertResponseShape');
    try {
      expect((await application.inject({ method: 'GET', url: '/plain' })).statusCode).toBe(200);
      expect(checks).not.toHaveBeenCalled();

      application.router.get('/late-shape', {
        schema: { response: { 200: jsonSchemaLike, 404: rejectedSchema } },
        handler: (ctx) => ctx.response.json({ name: 'alice' }),
      });
      expect((await application.inject({ method: 'GET', url: '/late-shape' })).statusCode).toBe(
        500,
      );
    } finally {
      checks.mockRestore();
      await application.stop();
    }
  });

  it('lets the handler catch a failing json() and send a fallback', async () => {
    const application = app([
      schemaProvider(new Map([[jsonSchemaLike, refuseAll('passwordHash')]])),
    ]);
    application.router.get('/catch-shape', {
      schema: { response: { 200: jsonSchemaLike } },
      handler: (ctx) => {
        try {
          return ctx.response.json({ passwordHash: 'invalid' });
        } catch (error) {
          if (!(error instanceof ResponseSchemaError)) throw error;
          return ctx.response.text('caught');
        }
      },
    });
    await application.start();
    try {
      const response = await application.inject({ method: 'GET', url: '/catch-shape' });
      expect(response.statusCode).toBe(200);
      expect(response.body).toBe('caught');
    } finally {
      await application.stop();
    }
  });

  it('leaves text() and other statuses untouched', async () => {
    const application = app([schemaProvider(new Map([[jsonSchemaLike, stripPasswordHash]]))]);
    application.router.get('/text', {
      schema: { response: { 200: jsonSchemaLike } },
      handler: (ctx) => ctx.response.text('passwordHash stays'),
    });
    application.router.get('/teapot', {
      schema: { response: { 200: jsonSchemaLike } },
      handler: (ctx) => ctx.response.status(418).json({ passwordHash: 'hunter2' }),
    });
    await application.start();
    try {
      const text = await application.inject({ method: 'GET', url: '/text' });
      expect(text.body).toBe('passwordHash stays');
      const teapot = await application.inject({ method: 'GET', url: '/teapot' });
      expect(teapot.statusCode).toBe(418);
      expect(teapot.json()).toEqual({ passwordHash: 'hunter2' });
    } finally {
      await application.stop();
    }
  });

  it('never shapes an error body, on 4xx or on 500', async () => {
    const thrower = refuseAll('passwordHash');
    const application = app([
      schemaProvider(new Map<unknown, CompiledResponseSchema>([[jsonSchemaLike, thrower]])),
    ]);
    application.router.get('/bad', {
      schema: {
        response: {
          400: jsonSchemaLike,
          500: jsonSchemaLike,
        },
      },
      handler: (ctx) => {
        respondWithError(ctx, { status: 400, title: 'Bad Request' });
        return { __handlerResult: true } as never;
      },
    });
    application.router.get('/boom', {
      schema: { response: { 500: jsonSchemaLike } },
      handler: () => {
        throw new Error('internal failure');
      },
    });
    await application.start();
    try {
      const bad = await application.inject({ method: 'GET', url: '/bad' });
      expect(bad.statusCode).toBe(400);
      expect(bad.json()).toEqual({ error: 'Bad Request' });
      const boom = await application.inject({ method: 'GET', url: '/boom' });
      expect(boom.statusCode).toBe(500);
      expect(boom.json()).toMatchObject({ error: 'Internal Server Error' });
    } finally {
      await application.stop();
    }
  });

  it('answers a failed shape with a masked 500 and logs route, status and issue paths only', async () => {
    const { plugin: loggerPlugin, records } = capturingLoggerPlugin();
    const application = app([
      loggerPlugin,
      schemaProvider(new Map([[jsonSchemaLike, refuseAll('passwordHash')]])),
    ]);
    application.router.get('/me', {
      schema: { response: { 200: jsonSchemaLike } },
      handler: (ctx) => ctx.response.json({ passwordHash: 'hunter2' }),
    });
    await application.start();
    try {
      const response = await application.inject({ method: 'GET', url: '/me' });
      expect(response.statusCode).toBe(500);
      expect(response.body).not.toContain('hunter2');
      const line = records.find((record) => record.msg === 'Unhandled request error');
      expect(line).toBeDefined();
      expect(line?.error).toBe(
        "ResponseSchemaError: Response schema validation failed for route 'GET /me' at status 200.",
      );
      expect(line).toMatchObject({
        route: 'GET /me',
        status: 500,
        responseStatus: 200,
        issues: ['passwordHash'],
      });
      expect(JSON.stringify(line)).not.toContain('hunter2');
      expect(JSON.stringify(line)).not.toContain('validator said');
    } finally {
      await application.stop();
    }
  });

  it('serves and logs the ResponseSchemaError under errorHandler', async () => {
    const { plugin, records } = capturingLoggerPlugin();
    const application = app([
      plugin,
      schemaProvider(new Map([[jsonSchemaLike, refuseAll('passwordHash')]])),
    ]);
    application.middleware.add(errorHandler({ format: 'rfc9457' }));
    application.router.get('/me', {
      schema: { response: { 200: jsonSchemaLike } },
      handler: (ctx) => ctx.response.json({ passwordHash: 'hunter2' }),
    });
    await application.start();
    try {
      const response = await application.inject({ method: 'GET', url: '/me' });
      expect(response.statusCode).toBe(500);
      expect(response.headers.get('content-type')?.startsWith('application/problem+json')).toBe(
        true,
      );
      const problem = response.json() as Record<string, unknown>;
      // A masked 500: the error's own text (which names route and status only)
      // is replaced, and no body value or validator text leaks either.
      expect(problem).toMatchObject({ title: 'Internal Server Error', status: 500 });
      expect(records).toContainEqual(
        expect.objectContaining({
          level: 'error',
          status: response.statusCode,
          responseStatus: 200,
          route: 'GET /me',
        }),
      );
      expect(problem).not.toHaveProperty('message');
      expect(JSON.stringify(problem)).not.toContain('hunter2');
      expect(JSON.stringify(problem)).not.toContain('passwordHash');
      expect(JSON.stringify(problem)).not.toContain('Response schema validation failed');
    } finally {
      await application.stop();
    }
  });

  it('refuses to start when an enforceable schema exists and no provider is registered', async () => {
    const application = app([]);
    application.router.get('/me', {
      schema: { response: { 200: jsonSchemaLike } },
      handler: (ctx) => ctx.response.json({ id: 1 }),
    });
    await expect(application.start()).rejects.toThrow(/'response-schema'/);
  });

  it('answers a THROWING schema with a masked 500', async () => {
    const explode: CompiledResponseSchema = {
      shape: () => {
        throw new Error('schema exploded');
      },
    };
    const application = app([schemaProvider(new Map([[jsonSchemaLike, explode]]))]);
    application.router.get('/me', {
      schema: { response: { 200: jsonSchemaLike } },
      handler: (ctx) => ctx.response.json({ id: 1 }),
    });
    await application.start();
    try {
      const response = await application.inject({ method: 'GET', url: '/me' });
      expect(response.statusCode).toBe(500);
      expect(response.body).not.toContain('schema exploded');
    } finally {
      await application.stop();
    }
  });

  it('compiles and enforces a route registered AFTER start', async () => {
    const application = app([schemaProvider(new Map([[jsonSchemaLike, stripPasswordHash]]))]);
    await application.start();
    try {
      // Registration after start() has always been allowed; the route is now
      // compiled at its registration, so its 200 body is shaped too.
      application.router.get('/late', {
        schema: { response: { 200: jsonSchemaLike } },
        handler: (ctx) => ctx.response.json({ id: 7, passwordHash: 'hunter2' }),
      });
      const response = await application.inject({ method: 'GET', url: '/late' });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ id: 7 });
    } finally {
      await application.stop();
    }
  });

  it('refuses a late registration when no provider is registered', async () => {
    const application = app([]);
    await application.start();
    try {
      let caught: unknown;
      try {
        application.router.get('/late', {
          schema: { response: { 200: jsonSchemaLike } },
          handler: (ctx) => ctx.response.json({ id: 1 }),
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toContain("'response-schema'");
      expect((caught as Error).name).toBe('ResponseSchemaProviderMissingError');
    } finally {
      await application.stop();
    }
  });
});
