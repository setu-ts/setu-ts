/**
 * The MCP route in a real document (M143l §3.14): `GET /openapi.json` lists
 * ONLY `POST /mcp` with the JSON-RPC 2.0 request body and the 200/202/403
 * responses; the 405 stubs for GET/DELETE never appear.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { McpPlugin } from '@setu-ts/mcp-plugin';
import { OpenApiPlugin } from '../../src/plugin/openapi-plugin.ts';
import type { OpenApiDocument } from '../../src/index.ts';

describe('MCP route document (M143l §3.14)', () => {
  it('documents only POST /mcp with the JSON-RPC request and 200/202/403', async () => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        McpPlugin({
          path: '/mcp',
          tools: [
            {
              name: 'read',
              description: 'Read an item',
              route: { method: 'GET', path: '/items/:id' },
            },
          ],
        }),
        OpenApiPlugin({ swagger: false }),
      ],
    });
    // The tool route must carry declared security intent for MCP discovery.
    app.router.get('/items/:id', {
      handler: (ctx) => ctx.response.json({ id: ctx.params.id }),
      schema: { security: [] },
    });
    await app.start();
    try {
      const document = (
        await app.inject({ method: 'GET', url: 'http://localhost/openapi.json' })
      ).json() as OpenApiDocument;
      const path = document.paths['/mcp'];
      expect(path, 'POST /mcp is documented').toBeDefined();
      expect(path?.get, 'GET /mcp is not documented').toBeUndefined();
      expect(path?.delete, 'DELETE /mcp is not documented').toBeUndefined();
      const operation = path?.post;
      expect(operation, 'the POST operation exists').toBeDefined();
      const body = operation?.requestBody?.content['application/json']?.schema;
      expect(body).toEqual({
        anyOf: [
          {
            type: 'object',
            properties: {
              jsonrpc: { const: '2.0' },
              method: { type: 'string' },
              id: { type: ['string', 'number', 'null'] },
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
                id: { type: ['string', 'number', 'null'] },
                params: { type: 'object' },
              },
              required: ['jsonrpc', 'method'],
            },
            minItems: 1,
            maxItems: 100,
          },
        ],
      });
      const responses = operation?.responses;
      expect(responses?.[200]?.content?.['application/json']?.schema).toEqual({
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
      expect(responses?.[200]?.content?.['text/event-stream'], 'the SSE arm is raw').toEqual({});
      expect(responses?.[202]?.description).toBeTypeOf('string');
      expect(responses?.[202]?.content).toBeUndefined();
      expect(responses?.[403]?.description).toBeTypeOf('string');
      expect(responses?.[403]?.content).toBeUndefined();
    } finally {
      await app.stop();
    }
  });
});
