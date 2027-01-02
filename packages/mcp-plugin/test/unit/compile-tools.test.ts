import { describe, it, expect } from 'vitest';
import { z } from 'zod-v4';
import {
  withIdempotencyMetadata,
  withSecurityMetadata,
  withValidationMetadata,
  withResponseMetadata,
} from '@setu-ts/common';
import type { MiddlewareFunction, RouteDefinition } from '@setu-ts/common';
import { compileTools } from '../../src/compile/compile-tools.ts';
import { mergeInput, toJsonSchema } from '../../src/compile/json-schema.ts';
import { declaration, tool } from '../fixtures.ts';
const validate = (target: 'body' | 'params' | 'query', schema: unknown) =>
  withValidationMetadata<MiddlewareFunction>(
    async (_ctx, next) => {
      await next();
    },
    { target, schema },
  );
const schema = (value: unknown) => ({ toJSONSchema: () => value });
const post = {
  ...declaration,
  route: { method: 'POST' as const, path: '/items/:id' },
  repeatable: true as const,
};
describe('tool compiler', () => {
  it('binds exact method/pattern and requires the route', () => {
    expect(() => compileTools([declaration], [])).toThrow('not registered');
    expect(() =>
      compileTools(
        [declaration],
        [
          {
            method: 'POST',
            path: declaration.route.path,
            definition: { handler: (ctx) => ctx.response.send() },
          },
        ],
      ),
    ).toThrow();
    expect(tool().schema).toEqual({
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
      additionalProperties: false,
    });
  });
  it('merges branded params/query/body, using the last brand, required union and body setting', () => {
    const compiled = tool(
      {
        middleware: [
          validate('params', z.object({ id: z.string().min(2) })),
          validate('query', z.object({ old: z.string() })),
          validate(
            'query',
            z.object({ q: z.string(), tags: z.array(z.string()), page: z.number().optional() }),
          ),
          validate('body', z.object({ value: z.boolean() }).passthrough()),
        ],
      },
      post,
    );
    expect(compiled.sources).toEqual({
      id: 'path',
      q: 'query',
      tags: 'query',
      page: 'query',
      value: 'body',
    });
    expect(compiled.schema.required).toEqual(['id', 'q', 'tags', 'value']);
    expect(compiled.schema.additionalProperties).toBe(false);
    expect(Object.isFrozen(compiled.schema)).toBe(true);
    expect((compiled.schema.properties as Record<string, unknown>).id).toMatchObject({
      minLength: 2,
    });
  });
  it.each([
    [new Map([['body', {}]]), 'Zod'],
    [
      new Map([
        [
          'body',
          {
            toJSONSchema() {
              throw new Error('no');
            },
          },
        ],
      ]),
      'convert',
    ],
    [new Map([['body', schema(null)]]), 'convert'],
    [new Map([['body', z.string()]]), 'object'],
    [new Map([['query', z.string()]]), 'object'],
    [new Map([['params', z.string()]]), 'object'],
    [new Map([['query', z.object({ id: z.string() })]]), 'collision'],
    [new Map([['body', z.object({ id: z.string() })]]), 'collision'],
    [
      new Map([
        ['query', z.object({ q: z.string() })],
        ['body', z.object({ q: z.string() })],
      ]),
      'collision',
    ],
    [new Map([['query', z.object({ q: z.object({ x: z.string() }) })]]), 'scalar'],
    [new Map([['query', z.object({ q: z.array(z.object({ x: z.string() })) })]]), 'scalar'],
    [
      new Map([
        ['body', schema({ type: 'object', properties: {}, $defs: {} })],
        ['query', schema({ type: 'object', properties: {}, $defs: {} })],
      ]),
      '$defs',
    ],
    // A path property's `$ref` would point at params definitions the merge drops.
    [
      new Map([
        ['params', schema({ type: 'object', properties: {}, $defs: {} })],
        ['body', schema({ type: 'object', properties: {}, $defs: {} })],
      ]),
      '$defs',
    ],
    [
      new Map([
        ['params', schema({ type: 'object', properties: {}, $defs: {} })],
        ['query', schema({ type: 'object', properties: {}, $defs: {} })],
      ]),
      '$defs',
    ],
  ])('refuses input %j', (brands, message) => {
    expect(() => mergeInput('/items/:id', brands)).toThrow(message);
  });
  it('hoists definitions and ignores malformed required entries', () => {
    for (const source of ['body', 'query', 'params']) {
      const result = mergeInput(
        '/:id',
        new Map([
          [
            source,
            schema({
              type: 'object',
              properties: {},
              required: [1],
              $defs: { X: { type: 'string' } },
            }),
          ],
        ]),
      );
      expect(result.schema.$defs).toEqual({ X: { type: 'string' } });
    }
    expect(toJsonSchema(z.object({}), 'input').type).toBe('object');
  });
  it.each(['POST', 'PUT', 'PATCH'] as const)('refuses %s without body validation', (method) => {
    expect(() => tool({}, { ...post, route: { ...post.route, method } })).toThrow(
      'body validation',
    );
  });
  it.each(['POST', 'PATCH'] as const)('requires retry safety on %s', (method) => {
    const decl = { ...declaration, route: { ...declaration.route, method } };
    const middleware = [validate('body', z.object({ value: z.string() }))];
    expect(() => tool({ middleware }, decl)).toThrow('retry safety');
    expect(tool({ middleware }, { ...decl, repeatable: true }).annotations.idempotentHint).toBe(
      true,
    );
    expect(
      tool(
        {
          middleware: [
            ...middleware,
            withSecurityMetadata<MiddlewareFunction>(() => {}, { authenticated: true }),
            withIdempotencyMetadata<MiddlewareFunction>(() => {}, {
              idempotent: true,
              keyHeader: 'Idempotency-Key',
            }),
          ],
        },
        decl,
      ).idempotent,
    ).toBe(true);
  });
  it('advertises a closed schema even when the body schema allows extra properties', () => {
    const middleware = [validate('body', z.object({ value: z.string() }).loose())];
    expect(tool({ middleware }, post).schema.additionalProperties).toBe(false);
  });
  it('treats a final optional path parameter as not required', () => {
    const compiled = tool({}, { ...declaration, route: { method: 'GET', path: '/items/:id?' } });
    expect(compiled.sources).toEqual({ id: 'path' });
    expect(compiled.schema.required).toEqual([]);
  });
  it('requires an optional path parameter that the params schema requires', () => {
    const compiled = tool(
      { middleware: [validate('params', z.object({ id: z.string() }))] },
      { ...declaration, route: { method: 'GET', path: '/items/:id?' } },
    );
    expect(compiled.schema.required).toEqual(['id']);
  });
  it('records the idempotency key header and refuses a key MCP cannot supply', () => {
    const auth = withSecurityMetadata<MiddlewareFunction>(() => {}, { authenticated: true });
    const body = validate('body', z.object({ value: z.string() }));
    const decl = { ...declaration, route: { ...declaration.route, method: 'POST' as const } };
    const custom = tool(
      {
        middleware: [
          auth,
          body,
          withIdempotencyMetadata<MiddlewareFunction>(() => {}, {
            idempotent: true,
            keyHeader: 'X-Request-Key',
          }),
        ],
      },
      decl,
    );
    expect(custom.idempotencyKeyHeader).toBe('X-Request-Key');
    // A body-field or function key source leaves no header in the brand: a retry
    // through MCP would run the handler again, so startup refuses it.
    expect(() =>
      tool(
        {
          middleware: [
            auth,
            body,
            withIdempotencyMetadata<MiddlewareFunction>(() => {}, { idempotent: true }),
          ],
        },
        { ...decl, repeatable: true },
      ),
    ).toThrow(
      'POST /items/:id (read): MCP cannot supply a body-field or function idempotency key.',
    );
  });
  it.each(['GET', 'PUT', 'DELETE'] as const)('derives annotations for %s', (method) => {
    const c = tool(
      { middleware: method === 'PUT' ? [validate('body', z.object({}))] : [] },
      { ...declaration, route: { ...declaration.route, method } },
    );
    expect(c.annotations).toEqual({ readOnlyHint: method === 'GET', idempotentHint: true });
  });
  it('unions security even beside a public brand', () => {
    const guard = (authenticated: boolean, scopes?: string[]) =>
      withSecurityMetadata<MiddlewareFunction>(() => {}, {
        authenticated,
        ...(scopes === undefined ? {} : { scopes }),
      });
    const c = tool({ middleware: [guard(false), guard(true, ['b', 'a']), guard(true, ['a'])] });
    expect(c.authenticated).toBe(true);
    expect(c.requiredScopes).toEqual(['a', 'b']);
  });
  it.each([false, undefined])(
    'refuses idempotency without an authenticating brand, even with schema security: %s',
    (authenticated) => {
      const middleware: MiddlewareFunction[] = [
        withIdempotencyMetadata(() => {}, { idempotent: true, keyHeader: 'Idempotency-Key' }),
      ];
      if (authenticated !== undefined)
        middleware.push(withSecurityMetadata(() => {}, { authenticated }));
      expect(() => tool({ middleware, schema: { security: [{ bearerAuth: [] }] } })).toThrow(
        'GET /items/:id (read): MCP idempotency requires an authenticating security brand.',
      );
    },
  );
  it('derives object output at the declared success status, bare or wrapped', () => {
    for (const wrap of [false, true]) {
      const output = z.object({ ok: z.boolean() });
      const handler = withResponseMetadata<RouteDefinition['handler']>(
        (ctx) => ctx.response.json({ ok: true }),
        { status: 201 },
      );
      const c = tool({
        handler,
        schema: { response: { 201: wrap ? { schema: output } : output } },
      });
      expect(c.outputSchema?.type).toBe('object');
      expect(c.outputValidator?.safeParse({ ok: true }).success).toBe(true);
    }
    expect(tool({ schema: { response: { 200: z.string() } } }).outputSchema).toBeUndefined();
    expect(
      tool({ schema: { response: { 200: { description: 'only' } } } }).outputSchema,
    ).toBeUndefined();
    expect(
      tool({ schema: { response: { 200: schema({ type: 'object', properties: {} }) } } })
        .outputSchema,
    ).toBeUndefined();
    expect(
      tool({ schema: { response: { 200: z.object({ created: z.date() }) } } }).outputSchema,
    ).toBeUndefined();
  });
  it('advertises outputSchema only for exactly one declared 2xx', () => {
    const output = z.object({ ok: z.boolean() });
    const sole = tool({ schema: { response: { 201: output, 400: { description: 'bad' } } } });
    expect(sole.outputSchema?.type).toBe('object');
    expect(sole.outputStatus).toBe(201);
    const two = tool({
      schema: { response: { 200: output, 201: z.object({ created: z.boolean() }) } },
    });
    expect(two.outputSchema).toBeUndefined();
    expect(two.outputStatus).toBeUndefined();
    const oneWithoutSchema = tool({
      schema: { response: { 200: output, 204: { description: 'none' } } },
    });
    expect(oneWithoutSchema.outputSchema).toBeUndefined();
    expect(oneWithoutSchema.outputStatus).toBeUndefined();
    expect(
      tool({ schema: { response: { 204: { description: 'none' } } } }).outputSchema,
    ).toBeUndefined();
    expect(tool({}).outputSchema).toBeUndefined();
    const other = withResponseMetadata<RouteDefinition['handler']>(
      (ctx) => ctx.response.status(201).json({ created: true }),
      { status: 201 },
    );
    expect(
      tool({ handler: other, schema: { response: { 200: output } } }).outputSchema,
    ).toBeUndefined();
  });

  it('derives outputSchema from a content application/json schema', () => {
    // A response that names its body through a `content` arm (M143l §3.1)
    // rather than a top-level `schema` still supplies the tool's output.
    const c = tool({
      schema: {
        response: {
          200: {
            content: { 'application/json': { schema: z.object({ ok: z.boolean() }) } },
          },
        },
      },
    });
    expect(c.outputSchema?.type).toBe('object');
    expect(c.outputValidator?.safeParse({ ok: true }).success).toBe(true);
  });

  const bodyMiddleware = [validate('body', z.object({ value: z.string() }))];
  const withMethod = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', extra = {}) => ({
    ...declaration,
    route: { method, path: '/items/:id' },
    ...extra,
  });

  it.each([
    ['GET', {}, { readOnlyHint: true, idempotentHint: true }],
    [
      'GET',
      { destructive: true },
      { readOnlyHint: false, idempotentHint: true, destructiveHint: true },
    ],
    [
      'GET',
      { destructive: false },
      { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    ],
    ['GET', { readOnly: false }, { readOnlyHint: false, idempotentHint: true }],
    ['GET', { readOnly: true }, { readOnlyHint: true, idempotentHint: true }],
    [
      'DELETE',
      { destructive: true },
      { readOnlyHint: false, idempotentHint: true, destructiveHint: true },
    ],
    ['POST', { repeatable: true }, { readOnlyHint: false, idempotentHint: true }],
    [
      'POST',
      { repeatable: true, destructive: true },
      { readOnlyHint: false, idempotentHint: true, destructiveHint: true },
    ],
    [
      'POST',
      { repeatable: true, destructive: false },
      { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    ],
    ['POST', { repeatable: true, readOnly: true }, { readOnlyHint: true, idempotentHint: true }],
    ['PUT', { readOnly: true }, { readOnlyHint: true, idempotentHint: true }],
  ] as const)('derives annotations for %s %j', (method, extra, expected) => {
    const needsBody = ['POST', 'PUT', 'PATCH'].includes(method);
    const c = tool(needsBody ? { middleware: bodyMiddleware } : {}, withMethod(method, extra));
    expect(c.annotations).toEqual(expected);
    expect('destructiveHint' in c.annotations).toBe('destructiveHint' in expected);
  });

  it.each(['POST', 'PATCH'] as const)('readOnly satisfies retry safety on %s', (method) => {
    const c = tool({ middleware: bodyMiddleware }, withMethod(method, { readOnly: true }));
    expect(c.annotations).toEqual({ readOnlyHint: true, idempotentHint: true });
    expect(() =>
      tool({ middleware: bodyMiddleware }, withMethod(method, { readOnly: false })),
    ).toThrow(`${method} /items/:id (read): MCP retry safety required.`);
  });

  it('prefixes every compile refusal with method, path and name, keeping the cause', () => {
    let caught: unknown;
    try {
      compileTools([declaration], []);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe('GET /items/:id (read): MCP route not registered.');
    expect((caught as Error).cause).toBeInstanceOf(Error);
    expect(((caught as Error).cause as Error).message).toBe('MCP route not registered.');
    expect(() => tool({}, withMethod('POST'))).toThrow(
      'POST /items/:id (read): MCP body validation required.',
    );
    expect(() => tool({ middleware: bodyMiddleware }, withMethod('POST'))).toThrow(
      'POST /items/:id (read): MCP retry safety required.',
    );
    expect(() =>
      tool(
        { middleware: [validate('query', z.object({ q: z.object({ x: z.string() }) }))] },
        withMethod('GET'),
      ),
    ).toThrow('GET /items/:id (read): MCP query property must be scalar: q');
    expect(() =>
      tool({ middleware: [validate('body', {})] }, withMethod('POST', { repeatable: true })),
    ).toThrow('POST /items/:id (read): MCP requires a Zod v4 toJSONSchema schema.');
  });

  it('leaves a non-configuration error from compile unchanged', () => {
    const route = {
      method: 'GET',
      path: declaration.route.path,
      get definition(): never {
        throw new TypeError('boom');
      },
    } as unknown as Parameters<typeof compileTools>[1][number];
    expect(() => compileTools([declaration], [route])).toThrow(TypeError);
    expect(() => compileTools([declaration], [route])).toThrow('boom');
  });
});

it('exposes a named Zod root while retaining the definitions its fields use', () => {
  const child = z.object({ id: z.string() }).meta({ id: 'ChildToolRecord' });
  const record = z.object({ child }).meta({ id: 'ParentToolRecord' });
  expect(toJsonSchema(record, 'output')).toMatchObject({
    type: 'object',
    properties: { child: { $ref: '#/$defs/ChildToolRecord' } },
    $defs: { ChildToolRecord: { type: 'object' } },
  });
});

it('accepts a named query and a named body on one route, and keeps a root that names itself', () => {
  const query = z.object({ page: z.string() }).meta({ id: 'ToolQuery' });
  const body = z.object({ name: z.string() }).meta({ id: 'ToolBody' });
  const input = mergeInput(
    '/',
    new Map<string, unknown>([
      ['query', query],
      ['body', body],
    ]),
  );
  expect(JSON.stringify(input)).toContain('"page"');
  expect(JSON.stringify(input)).toContain('"name"');
  const itself = {
    toJSONSchema: () => ({
      $ref: '#/$defs/Node',
      $defs: { Node: { type: 'object', properties: { next: { $ref: '#/$defs/Node' } } } },
    }),
  };
  expect(toJsonSchema(itself, 'input')).toMatchObject({ $defs: { Node: { type: 'object' } } });
});

it('leaves a schema with an external reference for the object check to refuse', () => {
  const remote = { toJSONSchema: () => ({ $ref: 'https://example.test/schema' }) };
  expect(toJsonSchema(remote, 'input')).toEqual({ $ref: 'https://example.test/schema' });
  expect(() => mergeInput('/', new Map([['body', remote]]))).toThrow('must be an object');
});
