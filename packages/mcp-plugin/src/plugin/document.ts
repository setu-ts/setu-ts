/**
 * The OpenAPI route schema the MCP endpoint registers (M143l §3.14).
 *
 * The stateless SDK path serves a JSON-RPC 2.0 request object per POST, or a
 * legacy-era batch of 1 to 100 messages (`handlePostRequest` maps an array body
 * when `Array.isArray`, and refuses one over `MAX_BATCH_SIZE = 100` with `400`;
 * `classifyBatch` refuses an empty batch and a batch carrying a 2026-07-28
 * request with `400`).
 * The response is a JSON-RPC 2.0
 * response object (`application/json`) or a raw stream (`text/event-stream`),
 * a bodyless `202` for notifications, a `401` from a refused Bearer token or
 * the access gate, a `403` from the access gate, a `503` when a Bearer token
 * could not be checked, and the `400`, `406`, `413`, `415` and `500` the SDK
 * path answers.
 *
 * This package has no Zod: the schemas are plain JSON Schema objects branded
 * with `withJsonSchema`, which `ZodToOpenApi.transform` passes through
 * verbatim (a deep-frozen copy) before its Zod check.
 *
 * @module
 */
import { withJsonSchema } from '@setu-ts/common';
import type { RouteSchema } from '@setu-ts/common';

/** The single JSON-RPC 2.0 request object the endpoint accepts; a batch is an array of these. */
const REQUEST_MESSAGE = {
  type: 'object',
  properties: {
    jsonrpc: { const: '2.0' },
    method: { type: 'string' },
    // The SDK's RequestId: a string or an integer, never null or a fraction.
    id: { type: ['string', 'integer'] },
    params: { type: 'object' },
  },
  required: ['jsonrpc', 'method'],
} as const;

/** One request object, or a batch of 1 to 100 of them (the SDK's `MAX_BATCH_SIZE`). */
const REQUEST_SCHEMA = withJsonSchema({
  anyOf: [REQUEST_MESSAGE, { type: 'array', items: REQUEST_MESSAGE, minItems: 1, maxItems: 100 }],
});

/** The JSON-RPC 2.0 response object; `result` is any JSON-RPC value. */
const RESPONSE_MESSAGE = {
  type: 'object',
  properties: {
    jsonrpc: { const: '2.0' },
    id: { type: ['string', 'number', 'null'] },
    result: { type: ['object', 'array', 'string', 'number', 'boolean', 'null'] },
  },
  required: ['jsonrpc'],
} as const;

/** One response object, or the array a batch request is answered with. */
const RESPONSE_SCHEMA = withJsonSchema({
  anyOf: [RESPONSE_MESSAGE, { type: 'array', items: RESPONSE_MESSAGE }],
});

/**
 * The route schema for the MCP endpoint's `POST` route.
 *
 * The refused-token check answers `401` when a presented Bearer token is not
 * valid, or `503` when the token could not be checked; the access gate answers
 * a hidden tool call with `401` (authentication required) or `403`
 * (insufficient privileges); the plugin answers `403` when the origin is
 * refused. The stateless SDK path (`@modelcontextprotocol/server`
 * 2.4.0, `handlePostRequest`) answers `400` (a JSON-RPC error: a parse error,
 * an invalid message, an already-initialized session, an empty batch, a batch
 * over 100 messages, or a batch carrying a 2026-07-28 request), `406` (the `Accept`
 * header lacks either `application/json` or `text/event-stream`), `413` (the
 * body exceeds the size limit), `415` (the `Content-Type` is not
 * `application/json`) and `500` (an internal server error).
 *
 * @returns The route schema: the branded JSON-RPC request body and the
 *   `200` (both content arms), `202`, `400`, `401`, `403`, `406`, `413`, `415`,
 *   `500` and `503` responses
 * @since 0.14.1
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
      400: {
        description:
          'Bad request: the body is not a JSON-RPC 2.0 request (a parse error, an ' +
          'invalid message, an already-initialized session, an empty batch, a batch over 100 ' +
          'messages, or a batch carrying a 2026-07-28 request)',
      },
      401: {
        description:
          'Unauthorized: the Bearer token is not valid, or the tool requires a signed-in caller',
      },
      403: {
        description:
          'Forbidden: the request origin is not allowed, or the caller lacks the ' +
          'privileges the tool requires',
      },
      406: {
        description:
          'Not acceptable: the Accept header lacks either application/json or text/event-stream',
      },
      413: { description: 'Payload too large: the request body exceeds the size limit' },
      415: {
        description: 'Unsupported media type: the Content-Type is not application/json',
      },
      500: { description: 'Internal server error' },
      503: {
        description: 'Service unavailable: the Bearer token could not be checked',
      },
    },
  };
}
