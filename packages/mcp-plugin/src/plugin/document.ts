/**
 * The OpenAPI route schema the MCP endpoint registers (M143l §3.14).
 *
 * The stateless SDK path serves ONE JSON-RPC 2.0 request object per POST — a
 * batch is not accepted and is not documented. The response is a JSON-RPC 2.0
 * response object (`application/json`) or a raw stream (`text/event-stream`),
 * a bodyless `202` for notifications, and a `403` when the origin is refused.
 *
 * This package has no Zod: the schemas are plain JSON Schema objects branded
 * with `withJsonSchema`, which `ZodToOpenApi.transform` passes through
 * verbatim (a deep-frozen copy) before its Zod check.
 *
 * @module
 */
import { withJsonSchema } from '@setu-ts/common';
import type { RouteSchema } from '@setu-ts/common';

/** The JSON-RPC 2.0 request object the endpoint accepts (no batch arm). */
const REQUEST_SCHEMA = withJsonSchema({
  type: 'object',
  properties: {
    jsonrpc: { const: '2.0' },
    method: { type: 'string' },
    id: { type: ['string', 'number', 'null'] },
    params: { type: 'object' },
  },
  required: ['jsonrpc', 'method'],
});

/** The JSON-RPC 2.0 response object; `result` is any JSON-RPC value. */
const RESPONSE_SCHEMA = withJsonSchema({
  type: 'object',
  properties: {
    jsonrpc: { const: '2.0' },
    id: { type: ['string', 'number', 'null'] },
    result: { type: ['object', 'array', 'string', 'number', 'boolean', 'null'] },
  },
  required: ['jsonrpc'],
});

/**
 * The route schema for the MCP endpoint's `POST` route.
 *
 * @returns The route schema: the branded JSON-RPC request body and the
 *   `200` (both content arms), `202` and `403` responses
 * @since 0.14.0
 */
export function mcpDocumentSchema(): RouteSchema {
  return {
    body: REQUEST_SCHEMA,
    response: {
      200: {
        content: {
          'application/json': { schema: RESPONSE_SCHEMA },
          'text/event-stream': {},
        },
      },
      202: { description: 'Accepted: the request was a notification and carries no response body' },
      403: { description: 'Forbidden: the request origin is not allowed' },
    },
  };
}
