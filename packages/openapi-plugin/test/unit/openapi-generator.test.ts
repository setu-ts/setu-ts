/**
 * Tests for OpenApiGenerator.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod-v4';
import type { MiddlewareFunction, RouteInfo } from '@setu-ts/common';
import { withIdempotencyMetadata, withSecurityMetadata } from '@setu-ts/common';
import { OpenApiGenerator } from '../../src/generators/openapi-generator.ts';

describe('OpenApiGenerator', () => {
  describe('generate', () => {
    it('should generate basic OpenAPI document with info', () => {
      const generator = new OpenApiGenerator({
        title: 'Test API',
        version: '1.0.0',
      });

      const routes: readonly RouteInfo[] = [];
      const result = generator.generate(routes);

      expect(result.openapi).toBe('3.1.0');
      expect(result.info).toEqual({
        title: 'Test API',
        version: '1.0.0',
      });
    });

    it('should include description when provided', () => {
      const generator = new OpenApiGenerator({
        title: 'Test API',
        version: '1.0.0',
        description: 'Test description',
      });

      const routes: readonly RouteInfo[] = [];
      const result = generator.generate(routes);

      expect(result.info).toEqual({
        title: 'Test API',
        version: '1.0.0',
        description: 'Test description',
      });
    });

    it('should convert :param to {param} in paths', () => {
      const generator = new OpenApiGenerator({
        title: 'Test API',
        version: '1.0.0',
      });

      const routes: readonly RouteInfo[] = [
        {
          method: 'GET',
          path: '/users/:id',
          definition: {
            handler: () => {
              throw new Error('not used');
            },
            schema: {
              response: {
                200: z.object({ id: z.string(), name: z.string() }),
              },
            },
          },
        },
      ];

      const result = generator.generate(routes);

      expect(result.paths).toHaveProperty('/users/{id}');
      expect(result.paths).not.toHaveProperty('/users/:id');
    });

    it('should generate operationId from method and path', () => {
      const generator = new OpenApiGenerator({
        title: 'Test API',
        version: '1.0.0',
      });

      const routes: readonly RouteInfo[] = [
        {
          method: 'GET',
          path: '/users/:id',
          definition: {
            handler: () => {
              throw new Error('not used');
            },
          },
        },
      ];

      const result = generator.generate(routes);

      // M70m/X11-8: a path placeholder is unwrapped rather than carried into
      // the id verbatim — braces are URL-unsafe and Redocly's recommended
      // ruleset flags them.
      expect(result.paths['/users/{id}']?.get?.operationId).toBe('get-users-by-id');
    });

    it('should include summary from RouteSchema', () => {
      const generator = new OpenApiGenerator({
        title: 'Test API',
        version: '1.0.0',
      });

      const routes: readonly RouteInfo[] = [
        {
          method: 'GET',
          path: '/users',
          definition: {
            handler: () => {
              throw new Error('not used');
            },
            schema: {
              summary: 'Get all users',
            },
          },
        },
      ];

      const result = generator.generate(routes);

      expect(result.paths['/users']?.get?.summary).toBe('Get all users');
    });

    it('should include tags from RouteSchema', () => {
      const generator = new OpenApiGenerator({
        title: 'Test API',
        version: '1.0.0',
      });

      const routes: readonly RouteInfo[] = [
        {
          method: 'GET',
          path: '/users',
          definition: {
            handler: () => {
              throw new Error('not used');
            },
            schema: {
              tags: ['users'],
            },
          },
        },
      ];

      const result = generator.generate(routes);

      expect(result.paths['/users']?.get?.tags).toEqual(['users']);
    });

    it('should generate requestBody from body schema', () => {
      const generator = new OpenApiGenerator({
        title: 'Test API',
        version: '1.0.0',
      });

      const routes: readonly RouteInfo[] = [
        {
          method: 'POST',
          path: '/users',
          definition: {
            handler: () => {
              throw new Error('not used');
            },
            schema: {
              body: z.object({ name: z.string() }),
            },
          },
        },
      ];

      const result = generator.generate(routes);

      // The generator includes the schema in the requestBody
      const requestBody = result.paths['/users']?.post?.requestBody;
      expect(requestBody).toBeDefined();
      expect(requestBody?.content?.['application/json']?.schema).toBeDefined();
      // Verify the schema has the correct structure
      expect(requestBody?.content?.['application/json']?.schema).toEqual(
        expect.objectContaining({
          type: 'object',
          properties: expect.objectContaining({
            name: expect.objectContaining({ type: 'string' }),
          }),
          required: expect.arrayContaining(['name']),
        }),
      );
    });

    it('should generate parameters from params schema', () => {
      const generator = new OpenApiGenerator({
        title: 'Test API',
        version: '1.0.0',
      });

      const routes: readonly RouteInfo[] = [
        {
          method: 'GET',
          path: '/users/:id',
          definition: {
            handler: () => {
              throw new Error('not used');
            },
            schema: {
              params: z.object({ id: z.string() }),
            },
          },
        },
      ];

      const result = generator.generate(routes);

      const params = result.paths['/users/{id}']?.get?.parameters;
      expect(params).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: 'id',
            in: 'path',
            required: true,
          }),
        ]),
      );
    });

    it('should generate parameters from query schema', () => {
      const generator = new OpenApiGenerator({
        title: 'Test API',
        version: '1.0.0',
      });

      const routes: readonly RouteInfo[] = [
        {
          method: 'GET',
          path: '/users',
          definition: {
            handler: () => {
              throw new Error('not used');
            },
            schema: {
              query: z.object({
                page: z.number().optional(),
                limit: z.number(),
              }),
            },
          },
        },
      ];

      const result = generator.generate(routes);

      const params = result.paths['/users']?.get?.parameters;
      expect(params).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: 'page',
            in: 'query',
            required: false,
          }),
          expect.objectContaining({
            name: 'limit',
            in: 'query',
            required: true,
          }),
        ]),
      );
    });

    it('should generate parameters from headers schema', () => {
      const generator = new OpenApiGenerator({
        title: 'Test API',
        version: '1.0.0',
      });

      const routes: readonly RouteInfo[] = [
        {
          method: 'GET',
          path: '/users',
          definition: {
            handler: () => {
              throw new Error('not used');
            },
            schema: {
              headers: z.object({
                'x-request-id': z.string(),
                'x-trace-flags': z.string().optional(),
              }),
            },
          },
        },
      ];

      const result = generator.generate(routes);

      const params = result.paths['/users']?.get?.parameters;
      expect(params).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: 'x-request-id',
            in: 'header',
            required: true,
          }),
          expect.objectContaining({
            name: 'x-trace-flags',
            in: 'header',
            required: false,
          }),
        ]),
      );
    });

    it('should emit no header parameters when the headers schema has no properties', () => {
      const generator = new OpenApiGenerator({
        title: 'Test API',
        version: '1.0.0',
      });

      const routes: readonly RouteInfo[] = [
        {
          method: 'GET',
          path: '/users',
          definition: {
            handler: () => {
              throw new Error('not used');
            },
            // A non-object schema transforms to `{ type: 'string' }` — no
            // `properties`, no `required` — which must yield no parameters
            // rather than throwing.
            schema: { headers: z.string() },
          },
        },
      ];

      const result = generator.generate(routes);

      expect(result.paths['/users']?.get?.parameters).toBeUndefined();
    });

    it('should generate responses from response schema', () => {
      const generator = new OpenApiGenerator({
        title: 'Test API',
        version: '1.0.0',
      });

      const routes: readonly RouteInfo[] = [
        {
          method: 'GET',
          path: '/users/:id',
          definition: {
            handler: () => {
              throw new Error('not used');
            },
            schema: {
              response: {
                200: z.object({ id: z.string() }),
                404: z.object({ error: z.string() }),
              },
            },
          },
        },
      ];

      const result = generator.generate(routes);

      expect(result.paths['/users/{id}']?.get?.responses).toEqual({
        '200': expect.objectContaining({
          description: 'Successful response',
        }),
        '404': expect.objectContaining({
          description: 'Not found',
        }),
      });
    });

    it('should unwrap the decorator { schema, description } response shape', () => {
      const generator = new OpenApiGenerator({ title: 'Test API', version: '1.0.0' });

      const routes: readonly RouteInfo[] = [
        {
          method: 'GET',
          path: '/users/:id',
          definition: {
            handler: () => {
              throw new Error('not used');
            },
            schema: {
              // Shape produced by the decorator plugin's @ApiResponse.
              response: {
                200: { description: 'The user', schema: z.object({ id: z.string() }) },
              },
            },
          },
        },
      ];

      const response = generator.generate(routes).paths['/users/{id}']?.get?.responses['200'];
      // The decorator description wins over the status-code default.
      expect(response?.description).toBe('The user');
      // The inner Zod schema is transformed, NOT collapsed to `{}`.
      expect(response?.content?.['application/json']?.schema).toEqual({
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
        additionalProperties: false,
      });
    });

    it('should emit a bare response (no content) for a schemaless status', () => {
      const generator = new OpenApiGenerator({ title: 'Test API', version: '1.0.0' });

      const routes: readonly RouteInfo[] = [
        {
          method: 'DELETE',
          path: '/users/:id',
          definition: {
            handler: () => {
              throw new Error('not used');
            },
            // A non-object response value (e.g. an unset status) yields a
            // description-only response with no content block.
            schema: { response: { 204: null as unknown as undefined } },
          },
        },
      ];

      const response = generator.generate(routes).paths['/users/{id}']?.delete?.responses['204'];
      expect(response?.description).toBe('No content');
      expect(response?.content).toBeUndefined();
    });

    it('should deduplicate schemas into components/schemas', () => {
      const generator = new OpenApiGenerator({
        title: 'Test API',
        version: '1.0.0',
      });

      const userSchema = z.strictObject({ id: z.string(), name: z.string() });

      const routes: readonly RouteInfo[] = [
        {
          method: 'GET',
          path: '/users/:id',
          definition: {
            handler: () => {
              throw new Error('not used');
            },
            schema: {
              response: {
                200: userSchema,
              },
            },
          },
        },
        {
          method: 'POST',
          path: '/users',
          definition: {
            handler: () => {
              throw new Error('not used');
            },
            schema: {
              body: userSchema,
              response: {
                201: userSchema,
              },
            },
          },
        },
      ];

      const result = generator.generate(routes);

      // M70m/X11-6: a hoisted component is named from the site that first
      // reached it — here the GET route, which is listed first — rather than
      // the meaningless `Schema1`. Exactly one component, not one per site.
      expect(Object.keys(result.components?.schemas ?? {})).toEqual(['GetUsersByIdResponse200']);
    });

    it('should use $ref for deduplicated schemas', () => {
      const generator = new OpenApiGenerator({
        title: 'Test API',
        version: '1.0.0',
      });

      const userSchema = z.strictObject({ id: z.string(), name: z.string() });

      // Use the same schema twice to trigger deduplication
      const routes: readonly RouteInfo[] = [
        {
          method: 'POST',
          path: '/users',
          definition: {
            handler: () => {
              throw new Error('not used');
            },
            schema: {
              body: userSchema,
              response: {
                201: userSchema,
              },
            },
          },
        },
        {
          method: 'GET',
          path: '/users/:id',
          definition: {
            handler: () => {
              throw new Error('not used');
            },
            schema: {
              response: {
                200: userSchema,
              },
            },
          },
        },
      ];

      const result = generator.generate(routes);

      // M70m/X11-6: EVERY site of a reused schema carries the `$ref`,
      // including the first. Before this the first use was inlined and never
      // rewritten, so one shape appeared in two forms in one document.
      const ref = { $ref: '#/components/schemas/PostUsersBody' };
      const responseSchema =
        result.paths['/users/{id}']?.get?.responses['200']?.content?.['application/json']?.schema;
      expect(responseSchema).toEqual(ref);

      const bodySchema =
        result.paths['/users']?.post?.requestBody?.content['application/json']?.schema;
      expect(bodySchema).toEqual(ref);

      const createdSchema =
        result.paths['/users']?.post?.responses['201']?.content?.['application/json']?.schema;
      expect(createdSchema).toEqual(ref);

      // Exactly one component, not one per site.
      expect(Object.keys(result.components?.schemas ?? {})).toEqual(['PostUsersBody']);
    });

    it('should include servers when provided', () => {
      const generator = new OpenApiGenerator({
        title: 'Test API',
        version: '1.0.0',
        servers: [{ url: 'https://api.example.com', description: 'Production' }],
      });

      const routes: readonly RouteInfo[] = [];
      const result = generator.generate(routes);

      expect(result.servers).toEqual([
        { url: 'https://api.example.com', description: 'Production' },
      ]);
    });

    it('should include securitySchemes in components', () => {
      const generator = new OpenApiGenerator({
        title: 'Test API',
        version: '1.0.0',
        securitySchemes: {
          bearerAuth: {
            type: 'http',
            scheme: 'bearer',
          },
        },
      });

      const routes: readonly RouteInfo[] = [];
      const result = generator.generate(routes);

      expect(result.components?.securitySchemes).toEqual({
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
        },
      });
    });

    it('should handle multi-segment path parameters', () => {
      const generator = new OpenApiGenerator({
        title: 'Test API',
        version: '1.0.0',
      });

      const routes: readonly RouteInfo[] = [
        {
          method: 'GET',
          path: '/orgs/:orgId/users/:userId',
          definition: {
            handler: () => {
              throw new Error('not used');
            },
          },
        },
      ];

      const result = generator.generate(routes);

      expect(result.paths).toHaveProperty('/orgs/{orgId}/users/{userId}');
    });
  });

  describe('addSchema', () => {
    it('should register a named schema for deduplication', () => {
      const generator = new OpenApiGenerator({
        title: 'Test API',
        version: '1.0.0',
      });

      // Use a unique schema name that won't match any auto-generated names
      const schema = z.object({ customField: z.string() });
      generator.addSchema('CustomSchema', schema);

      const routes: readonly RouteInfo[] = [];
      const result = generator.generate(routes);

      // The schema should be registered in components
      expect(result.components?.schemas).toBeDefined();
      expect(Object.keys(result.components?.schemas || {})).toContain('CustomSchema');
    });
  });

  describe('path parameter schemas', () => {
    it('should type a path parameter its schema says nothing about as a string', () => {
      const document = new OpenApiGenerator({ title: 'Test', version: '1.0.0' }).generate([
        {
          method: 'GET',
          path: '/items/:id/:note',
          definition: {
            handler: (ctx) => ctx.response.json({}),
            schema: { params: z.object({ id: z.any(), note: z.any().describe('A note') }) },
          },
        },
      ]);
      expect(document.paths['/items/{id}/{note}']!.get!.parameters!.map((p) => p.schema)).toEqual([
        { type: 'string' },
        { type: 'string', description: 'A note' },
      ]);
    });

    it('should type an undeclared path parameter as a string, not as any', () => {
      const generator = new OpenApiGenerator({ title: 'Test API', version: '1.0.0' });

      const result = generator.generate([route('GET', '/users/:id')]);

      const params = result.paths['/users/{id}']?.get?.parameters;
      expect(params).toEqual([
        { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
      ]);
    });

    it('should still prefer the declared params schema over the string default', () => {
      const generator = new OpenApiGenerator({ title: 'Test API', version: '1.0.0' });

      const result = generator.generate([
        route('GET', '/users/:id', { params: z.object({ id: z.string().uuid() }) }),
      ]);

      const params = result.paths['/users/{id}']?.get?.parameters;
      expect(params?.[0]?.schema).toEqual({
        type: 'string',
        format: 'uuid',
        pattern: z.string().uuid().toJSONSchema().pattern,
      });
    });

    it('should give each parameter its OWN default schema object', () => {
      const generator = new OpenApiGenerator({ title: 'Test API', version: '1.0.0' });

      const result = generator.generate([route('GET', '/a/:x'), route('GET', '/b/:y')]);

      const first = result.paths['/a/{x}']?.get?.parameters?.[0]?.schema;
      const second = result.paths['/b/{y}']?.get?.parameters?.[0]?.schema;

      // `OpenApiSchemaObject` declares mutable fields and `OpenApiDocument` is
      // public API, so a consumer post-processing the document may assign to a
      // parameter schema. A shared constant would alias every path parameter
      // in the process; a frozen one would throw on a legitimate write.
      expect(first).not.toBe(second);
      expect(Object.isFrozen(first)).toBe(false);

      (first as { type?: string }).type = 'integer';
      expect(second).toEqual({ type: 'string' });
    });

    it('should default only the parameters the params schema omits', () => {
      const generator = new OpenApiGenerator({ title: 'Test API', version: '1.0.0' });

      const result = generator.generate([
        route('GET', '/orgs/:orgId/users/:userId', {
          params: z.object({ orgId: z.number() }),
        }),
      ]);

      const params = result.paths['/orgs/{orgId}/users/{userId}']?.get?.parameters;
      expect(params?.[0]).toEqual({
        name: 'orgId',
        in: 'path',
        required: true,
        schema: { type: 'number' },
      });
      expect(params?.[1]).toEqual({
        name: 'userId',
        in: 'path',
        required: true,
        schema: { type: 'string' },
      });
    });
  });

  describe('exclude', () => {
    it('should omit an excluded path from the document', () => {
      const generator = new OpenApiGenerator({
        title: 'Test API',
        version: '1.0.0',
        exclude: ['/openapi.json', '/docs'],
      });

      const result = generator.generate([
        route('GET', '/users'),
        route('GET', '/openapi.json'),
        route('GET', '/docs'),
      ]);

      expect(Object.keys(result.paths)).toEqual(['/users']);
    });

    it('should omit every method registered on an excluded path', () => {
      const generator = new OpenApiGenerator({
        title: 'Test API',
        version: '1.0.0',
        exclude: ['/internal'],
      });

      const result = generator.generate([
        route('GET', '/internal'),
        route('POST', '/internal'),
        route('DELETE', '/internal'),
      ]);

      expect(result.paths).toEqual({});
    });

    it('should match the registered router path, not the OpenAPI template', () => {
      const generator = new OpenApiGenerator({
        title: 'Test API',
        version: '1.0.0',
        exclude: ['/users/:id'],
      });

      const result = generator.generate([route('GET', '/users/:id'), route('GET', '/users')]);

      expect(Object.keys(result.paths)).toEqual(['/users']);
    });

    it('should keep every path when no exclusions are configured', () => {
      const generator = new OpenApiGenerator({ title: 'Test API', version: '1.0.0' });

      const result = generator.generate([route('GET', '/users'), route('GET', '/docs')]);

      expect(Object.keys(result.paths).sort()).toEqual(['/docs', '/users']);
    });
  });

  describe('derived idempotency key header', () => {
    const generator = new OpenApiGenerator({ title: 'T', version: '1' });
    const keyed = (keyHeader?: string, required?: boolean) =>
      withIdempotencyMetadata(passthrough(), {
        idempotent: true,
        ...(keyHeader === undefined ? {} : { keyHeader }),
        ...(required === undefined ? {} : { required }),
      });
    const headers = (
      method: RouteInfo['method'],
      middleware: MiddlewareFunction[],
      schema?: RouteInfo['definition']['schema'],
    ) =>
      (
        generator.generate([route(method, '/items', schema, middleware)]).paths['/items']?.[
          method.toLowerCase() as 'post'
        ]?.parameters ?? []
      ).filter((p) => p.in === 'header');

    it('should document the brand key header on an unsafe method', () => {
      expect(headers('POST', [keyed('Idempotency-Key', true)])).toEqual([
        {
          name: 'Idempotency-Key',
          in: 'header',
          required: true,
          description: 'A unique key per operation; send the same key when retrying it.',
          schema: { type: 'string', minLength: 1, maxLength: 255, pattern: '^[!#-~]+$' },
          // The vendor extension the generated client reads (M143l §3.13).
          'x-setu-idempotency-key': true,
        },
      ]);
    });

    it('should mark the header optional only when the brand says required: false', () => {
      expect(headers('PATCH', [keyed('X-Request-Key', false)])).toMatchObject([
        { name: 'X-Request-Key', required: false },
      ]);
      // An older brand without `required` means the middleware default: required.
      expect(headers('PUT', [keyed('Idempotency-Key')])).toMatchObject([{ required: true }]);
    });

    it('should derive nothing for safe methods, unbranded routes or a non-header key', () => {
      for (const method of ['GET', 'HEAD', 'OPTIONS'] as const)
        expect(headers(method, [keyed('Idempotency-Key')])).toEqual([]);
      expect(headers('POST', [passthrough()])).toEqual([]);
      expect(headers('POST', [keyed()])).toEqual([]);
      expect(headers('POST', [])).toEqual([]);
    });

    it('should document every distinct key header once, required if any brand requires it', () => {
      const derived = headers('POST', [
        keyed('Idempotency-Key', false),
        keyed('X-Request-Key', false),
        keyed('idempotency-key', true),
      ]);
      expect(derived.map((p) => [p.name, p.required])).toEqual([
        ['Idempotency-Key', true],
        ['X-Request-Key', false],
      ]);
    });

    it('should describe exactly the key characters the middleware accepts', () => {
      const [parameter] = headers('POST', [keyed('Idempotency-Key')]);
      const pattern = new RegExp((parameter!.schema as { pattern: string }).pattern);
      for (const ok of ['abc-123', '!#$%&~', 'x'.repeat(255)]) expect(pattern.test(ok)).toBe(true);
      for (const bad of ['a b', 'say"hi"', 'café', '']) expect(pattern.test(bad)).toBe(false);
    });

    it('should let a header the route declares win, whatever its case', () => {
      const declared = headers('POST', [keyed('Idempotency-Key')], {
        headers: z.object({ 'idempotency-key': z.string().uuid() }),
      });
      expect(declared).toHaveLength(1);
      expect(declared[0]).toMatchObject({ name: 'idempotency-key', schema: { format: 'uuid' } });
    });
  });

  describe('deriveSecurity', () => {
    /** Stand-ins for branded guards; the real ones are driven in the integration suite. */
    const guard = () => withSecurityMetadata(passthrough(), { authenticated: true });
    const open = () => withSecurityMetadata(passthrough(), { authenticated: false });

    it('should derive a requirement from a branded guard', () => {
      const generator = new OpenApiGenerator({
        title: 'T',
        version: '1',
        securitySchemes: { bearerAuth: {} },
        deriveSecurity: { scheme: 'bearerAuth' },
      });

      const result = generator.generate([route('GET', '/todos', undefined, [guard()])]);

      expect(result.paths['/todos']?.get?.security).toEqual([{ bearerAuth: [] }]);
    });

    it('should derive an empty requirement from an explicitly public guard', () => {
      const generator = new OpenApiGenerator({
        title: 'T',
        version: '1',
        deriveSecurity: { scheme: 'bearerAuth' },
      });

      const result = generator.generate([route('GET', '/health', undefined, [open()])]);

      expect(result.paths['/health']?.get?.security).toEqual([]);
    });

    it('should let a DECLARED requirement win over a derived one', () => {
      const generator = new OpenApiGenerator({
        title: 'T',
        version: '1',
        deriveSecurity: { scheme: 'bearerAuth' },
      });

      // The guard says protected; the route declares public. Declared wins, so
      // this milestone cannot change a document that already declares.
      const result = generator.generate([route('POST', '/login', { security: [] }, [guard()])]);

      expect(result.paths['/login']?.post?.security).toEqual([]);
    });

    it('should treat authenticated as winning when a route carries both brands', () => {
      const generator = new OpenApiGenerator({
        title: 'T',
        version: '1',
        deriveSecurity: { scheme: 'bearerAuth' },
      });

      // Matches enforcement: publicRoute() only calls next(), so requireAuth()
      // still rejects an anonymous caller.
      const result = generator.generate([route('GET', '/both', undefined, [open(), guard()])]);

      expect(result.paths['/both']?.get?.security).toEqual([{ bearerAuth: [] }]);
    });

    it('should derive nothing when the option is absent', () => {
      const generator = new OpenApiGenerator({ title: 'T', version: '1' });

      const result = generator.generate([route('GET', '/todos', undefined, [guard()])]);

      expect('security' in (result.paths['/todos']?.get as object)).toBe(false);
    });

    it('should derive nothing from unbranded middleware', () => {
      const generator = new OpenApiGenerator({
        title: 'T',
        version: '1',
        deriveSecurity: { scheme: 'bearerAuth' },
      });

      const result = generator.generate([route('GET', '/todos', undefined, [passthrough()])]);

      expect('security' in (result.paths['/todos']?.get as object)).toBe(false);
    });

    it('should derive nothing when the route declares no middleware at all', () => {
      const generator = new OpenApiGenerator({
        title: 'T',
        version: '1',
        deriveSecurity: { scheme: 'bearerAuth' },
      });

      // `RouteDefinition.middleware` is optional — the derivation must not
      // assume an array is present.
      const result = generator.generate([route('GET', '/todos')]);

      expect('security' in (result.paths['/todos']?.get as object)).toBe(false);
    });

    it('should merge, sort and deduplicate scopes from every authenticated brand', () => {
      const generator = new OpenApiGenerator({
        title: 'T',
        version: '1',
        deriveSecurity: { scheme: 'bearerAuth' },
      });
      const scoped = (scopes: readonly string[]) =>
        withSecurityMetadata(passthrough(), { authenticated: true, scopes });

      const result = generator.generate([
        route('GET', '/tools', undefined, [scoped(['b', 'a']), scoped(['c', 'a'])]),
      ]);

      expect(result.paths['/tools']?.get?.security).toEqual([{ bearerAuth: ['a', 'b', 'c'] }]);
    });

    it('should emit an empty scope list when an authenticated guard declares none', () => {
      const generator = new OpenApiGenerator({
        title: 'T',
        version: '1',
        deriveSecurity: { scheme: 'bearerAuth' },
      });

      const result = generator.generate([route('GET', '/todos', undefined, [guard()])]);

      expect(result.paths['/todos']?.get?.security).toEqual([{ bearerAuth: [] }]);
    });

    it('should use the configured scheme name verbatim', () => {
      const generator = new OpenApiGenerator({
        title: 'T',
        version: '1',
        deriveSecurity: { scheme: 'myCustomScheme' },
      });

      const result = generator.generate([route('GET', '/todos', undefined, [guard()])]);

      expect(result.paths['/todos']?.get?.security).toEqual([{ myCustomScheme: [] }]);
    });
  });

  describe('security', () => {
    it('should emit the document-level requirement when configured', () => {
      const generator = new OpenApiGenerator({
        title: 'Test API',
        version: '1.0.0',
        securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } },
        security: [{ bearerAuth: [] }],
      });

      const result = generator.generate([route('GET', '/users')]);

      expect(result.security).toEqual([{ bearerAuth: [] }]);
      expect(result.components?.securitySchemes).toEqual({
        bearerAuth: { type: 'http', scheme: 'bearer' },
      });
    });

    it('should omit document-level security when not configured', () => {
      const generator = new OpenApiGenerator({ title: 'Test API', version: '1.0.0' });

      const result = generator.generate([route('GET', '/users')]);

      expect(result.security).toBeUndefined();
      expect('security' in result).toBe(false);
    });

    it('should emit a route-declared requirement on the operation', () => {
      const generator = new OpenApiGenerator({ title: 'Test API', version: '1.0.0' });

      const result = generator.generate([
        route('GET', '/todos', { security: [{ bearerAuth: [] }] }),
      ]);

      expect(result.paths['/todos']?.get?.security).toEqual([{ bearerAuth: [] }]);
    });

    it('should emit scopes for an OAuth2-style requirement', () => {
      const generator = new OpenApiGenerator({ title: 'Test API', version: '1.0.0' });

      const result = generator.generate([
        route('POST', '/todos', { security: [{ oauth2: ['write:todos'] }] }),
      ]);

      expect(result.paths['/todos']?.post?.security).toEqual([{ oauth2: ['write:todos'] }]);
    });

    it('should emit an EMPTY security array so a route can opt out of the document default', () => {
      const generator = new OpenApiGenerator({
        title: 'Test API',
        version: '1.0.0',
        security: [{ bearerAuth: [] }],
      });

      const result = generator.generate([route('POST', '/login', { security: [] })]);

      // The empty array is the specification's marker for a public operation.
      // Dropping it (an `.length > 0` guard) would leave `/login` inheriting
      // the document requirement and documented as needing the token it issues.
      expect(result.paths['/login']?.post?.security).toEqual([]);
    });

    it('should leave an undeclared operation without a security key so it inherits', () => {
      const generator = new OpenApiGenerator({
        title: 'Test API',
        version: '1.0.0',
        security: [{ bearerAuth: [] }],
      });

      const result = generator.generate([route('GET', '/todos')]);

      const operation = result.paths['/todos']?.get;
      expect(operation).toBeDefined();
      expect('security' in (operation as object)).toBe(false);
    });
  });

  describe('reserved header names are dropped with a warning (§3.16)', () => {
    it('drops an Authorization header parameter and warns once per route', () => {
      const warnings: string[] = [];
      const generator = new OpenApiGenerator({
        title: 'Test API',
        version: '1.0.0',
        onWarning: (message: string): void => {
          warnings.push(message);
        },
      });

      const result = generator.generate([
        route('POST', '/users', {
          headers: z.object({
            Authorization: z.string(),
            'x-request-id': z.string(),
          }),
        }),
      ]);

      const params = result.paths['/users']?.post?.parameters ?? [];
      const names = params.map((p) => p.name);
      // The reserved name is left out; the non-reserved one is kept.
      expect(names).not.toContain('Authorization');
      expect(names).toContain('x-request-id');
      // One warning, naming the route and the dropped name.
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('/users');
      expect(warnings[0]).toContain('Authorization');
    });

    it('drops Accept and Content-Type (case-insensitive) and warns once', () => {
      const warnings: string[] = [];
      const generator = new OpenApiGenerator({
        title: 'Test API',
        version: '1.0.0',
        onWarning: (message: string): void => {
          warnings.push(message);
        },
      });

      const result = generator.generate([
        route('POST', '/files', {
          headers: z.object({
            accept: z.string(),
            'Content-Type': z.string(),
            'x-custom': z.string(),
          }),
        }),
      ]);

      const params = result.paths['/files']?.post?.parameters ?? [];
      const names = params.map((p) => p.name);
      expect(names).not.toContain('accept');
      expect(names).not.toContain('Content-Type');
      expect(names).toContain('x-custom');
      // Both reserved names in one route collapse to a single warning.
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('Accept');
      expect(warnings[0]).toContain('Content-Type');
    });
  });
});

/**
 * Builds a `RouteInfo` with a handler that is never invoked — these tests
 * exercise document generation, never dispatch.
 */
function route(
  method: RouteInfo['method'],
  path: string,
  schema?: RouteInfo['definition']['schema'],
  middleware?: readonly MiddlewareFunction[],
): RouteInfo {
  return {
    method,
    path,
    definition: {
      handler: () => {
        throw new Error('not used');
      },
      ...(schema !== undefined ? { schema } : {}),
      ...(middleware !== undefined ? { middleware } : {}),
    },
  };
}

/** An unbranded middleware, for the negative derivation cases. */
function passthrough(): MiddlewareFunction {
  return async (_ctx, next) => {
    await next();
  };
}

describe('the email format carries no pattern anywhere in the document', () => {
  /** What a schema object looks like in these assertions. */
  type SchemaOut = {
    properties?: Record<string, { format?: string; pattern?: string } | undefined>;
  };

  it('documents body, parameter and component email schemas without a pattern', () => {
    const shared = z.object({ contact: z.string().email() });
    const generator = new OpenApiGenerator({ title: 'T', version: '1' });
    const doc = generator.generate([
      route('POST', '/things/:id', {
        body: z.object({ email: z.string().email() }),
        query: z.object({ replyTo: z.string().email() }),
      }),
      route('PUT', '/other', { body: shared }),
      route('POST', '/second', { body: shared }),
    ]);
    const paths = doc.paths as Record<
      string,
      {
        post?: {
          parameters?: readonly { name: string; schema: SchemaOut }[];
          requestBody?: { content: { 'application/json': { schema: SchemaOut } } };
        };
        put?: { requestBody?: { content: { 'application/json': { schema: SchemaOut } } } };
      }
    >;
    const body = paths['/things/{id}']!.post!.requestBody!.content['application/json'].schema;
    expect(body.properties?.['email']).toEqual({ type: 'string', format: 'email' });
    // The parameter site keeps the format and loses the pattern.
    const replyTo = paths['/things/{id}']!.post!.parameters?.find(
      (parameter) => parameter.name === 'replyTo',
    );
    expect(replyTo?.schema).toEqual({ type: 'string', format: 'email' });
    // The reused body is hoisted to a component, and the component carries
    // the rule too.
    const ref = paths['/second']!.post!.requestBody!.content['application/json'].schema;
    const name = (ref as { $ref: string }).$ref.slice('#/components/schemas/'.length);
    const component = doc.components?.schemas?.[name] as SchemaOut;
    expect(component.properties?.['contact']).toEqual({ type: 'string', format: 'email' });
  });
});
