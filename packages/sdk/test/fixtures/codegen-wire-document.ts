import type { SdkOpenApiDocument } from '../../src/codegen/openapi-types.ts';

export const wireDocument: SdkOpenApiDocument = {
  openapi: '3.1.0',
  components: {
    schemas: {
      Tuple: {
        type: 'array',
        minItems: 1,
        prefixItems: [{ type: 'string' }, { type: 'integer' }],
        items: false,
      },
    },
  },
  paths: {
    '/files/{encodePathArgument}': {
      get: {
        operationId: 'encodePathArgument',
        parameters: [{ name: 'encodePathArgument', in: 'path' }],
        responses: { '204': {} },
      },
    },
    '/tree/{key}': {
      get: {
        operationId: 'tree',
        parameters: [{ name: 'key', in: 'path', 'x-setu-wildcard': true }],
        responses: { '204': {} },
      },
    },
    '/dates/{when}': {
      get: {
        operationId: 'dates',
        parameters: [{ name: 'when', in: 'path', schema: { type: 'string', format: 'date-time' } }],
        responses: { '204': {} },
      },
    },
    '/values': {
      post: {
        operationId: 'values',
        parameters: [
          { name: 'one', in: 'query', schema: {} },
          { name: 'many', in: 'query', schema: { type: 'array', items: {} } },
          { name: 'joined', in: 'query', explode: false, schema: { type: 'array', items: {} } },
          { name: 'skip', in: 'query', schema: { type: ['string', 'null'] } },
          { name: 'X-Count', in: 'header', schema: { type: 'integer' } },
        ],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { $ref: '#/components/schemas/Tuple' } } },
        },
        responses: { '204': {} },
      },
    },
  },
};
