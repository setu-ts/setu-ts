/**
 * The MCP route's document declarations (M143l §3.14): GET/DELETE are excluded
 * from the OpenAPI document and POST carries the JSON-RPC 2.0 route schema.
 * Generator-free: asserts the registered route definitions only.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { jsonSchemaOf } from '@setu-ts/common';
import type { IPluginContext, RouteDefinition, RouteInfo } from '@setu-ts/common';
import { McpPlugin } from '../../src/index.ts';

/** Registers the plugin against a fake context and returns its route registry. */
function registeredRoutes(): readonly RouteInfo[] {
  const routes: RouteInfo[] = [];
  const register =
    (method: string) =>
    (path: string, route: RouteDefinition): void => {
      routes.push({ method: method.toUpperCase() as RouteInfo['method'], path, definition: route });
    };
  const ctx = {
    middleware: { add(): void {} },
    lifecycle: { onBootstrap(): void {}, onShutdown(): void {} },
    router: {
      get: register('get'),
      delete: register('delete'),
      post: register('post'),
      listRoutes: () => routes,
    },
  } as unknown as IPluginContext;
  McpPlugin({}).register(ctx);
  return routes;
}

describe('MCP route document (M143l §3.14)', () => {
  it('excludes GET and DELETE from the document and keeps their 405 handlers', () => {
    const routes = registeredRoutes();
    for (const method of ['GET', 'DELETE']) {
      const route = routes.find((r) => r.method === method && r.path === '/mcp');
      expect(route, `${method} /mcp is registered`).toBeDefined();
      expect(route?.definition.schema?.excludeFromDocument).toBe(true);
      expect(route?.definition.handler).toBeTypeOf('function');
    }
  });

  it('registers POST with the branded JSON-RPC request body', () => {
    const route = registeredRoutes().find((r) => r.method === 'POST' && r.path === '/mcp');
    expect(route, 'POST /mcp is registered').toBeDefined();
    const body = route?.definition.schema?.body;
    expect(jsonSchemaOf(body), 'the body schema is branded').toBeDefined();
    expect(jsonSchemaOf(body)).toEqual({
      anyOf: [
        {
          type: 'object',
          properties: {
            jsonrpc: { const: '2.0' },
            method: { type: 'string' },
            id: { type: ['string', 'integer'] },
            params: { type: 'object' },
          },
          required: ['jsonrpc', 'method'],
        },
        {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              jsonrpc: { const: '2.0' },
              method: { type: 'string' },
              id: { type: ['string', 'integer'] },
              params: { type: 'object' },
            },
            required: ['jsonrpc', 'method'],
          },
          minItems: 1,
          maxItems: 100,
        },
      ],
    });
  });

  it('documents 200 with both content arms, 202, 400, 401, 403, 406, 413, 415, 500 and 503 without schemas', () => {
    const route = registeredRoutes().find((r) => r.method === 'POST' && r.path === '/mcp');
    const response = route?.definition.schema?.response as Readonly<
      Record<
        number,
        { description?: string; content?: Readonly<Record<string, { schema?: unknown }>> }
      >
    >;
    expect(response, 'the response map is declared').toBeDefined();
    const jsonArm = response?.[200]?.content?.['application/json'];
    expect(jsonArm?.schema, 'the 200 application/json arm is branded').toBeDefined();
    expect(jsonSchemaOf(jsonArm?.schema)).toEqual({
      anyOf: [
        {
          type: 'object',
          properties: {
            jsonrpc: { const: '2.0' },
            id: { type: ['string', 'number', 'null'] },
            result: { type: ['object', 'array', 'string', 'number', 'boolean', 'null'] },
          },
          required: ['jsonrpc'],
        },
        {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              jsonrpc: { const: '2.0' },
              id: { type: ['string', 'number', 'null'] },
              result: { type: ['object', 'array', 'string', 'number', 'boolean', 'null'] },
            },
            required: ['jsonrpc'],
          },
        },
      ],
    });
    expect(
      response?.[200]?.content?.['text/event-stream'],
      'the SSE arm is raw, no schema',
    ).toEqual({});
    // Every status the access gate and the SDK path send is documented, with a
    // description and no schema.
    for (const status of [202, 400, 401, 403, 406, 413, 415, 500, 503]) {
      expect(response?.[status]?.description, `the ${status} description`).toBeTypeOf('string');
      expect(response?.[status]?.content, `the ${status} has no content`).toBeUndefined();
    }
    // The 403 covers BOTH the refused origin and missing privileges.
    expect(response?.[403]?.description).toMatch(/privileges/);
    expect(response?.[403]?.description).toMatch(/origin/);
    expect(response?.[401]?.description).toBe(
      'Unauthorized: the Bearer token is not valid, or the tool requires a signed-in caller',
    );
    expect(response?.[503]?.description).toBe(
      'Service unavailable: the Bearer token could not be checked',
    );
    // A batch over 100 messages is a 400 (SDK MAX_BATCH_SIZE).
    expect(response?.[400]?.description).toMatch(/batch over 100 messages/);
  });
});
