import { describe, expect, it } from 'vitest';
import { generateOpenApiClient, OpenApiCodegenError } from '../../src/index.ts';
import type { SdkOpenApiOperation } from '../../src/index.ts';

function generate(operation: Omit<SdkOpenApiOperation, 'operationId'>): string {
  return generateOpenApiClient({
    openapi: '3.1.0',
    paths: { '/test/{id}': { post: { operationId: 'run', ...operation } } },
  });
}

const pathParam = { name: 'id', in: 'path', required: true } as const;

function markedHeader(name: string) {
  return { name, in: 'header', 'x-setu-idempotency-key': true } as const;
}

describe('generated idempotency headers', () => {
  it('drops the key-only opts argument and escapes the required wire header', () => {
    const source = generate({
      parameters: [pathParam, { ...markedHeader("X-Order'Key"), required: true }],
    });
    expect(source).toContain('run(id: string, request?: OperationRequestOptions)');
    expect(source).not.toContain('RunArgs');
    expect(source).not.toContain('headers:');
    expect(source).toContain("idempotencyHeader: 'X-Order\\'Key',");
  });

  it.each([{ required: false }, {}])(
    'keeps a non-required marked header as an optional field (%j)',
    (required) => {
      const source = generate({
        parameters: [pathParam, { ...markedHeader('X-Key'), ...required }],
      });
      expect(source).toContain('xKey?: string;');
      expect(source).toContain("headers['X-Key'] = String(opts?.xKey);");
      expect(source).not.toContain('idempotencyHeader:');
    },
  );

  it('refuses two required marked headers with operation metadata', () => {
    const operation = () =>
      generate({
        parameters: [
          pathParam,
          { ...markedHeader('X-One'), required: true },
          { ...markedHeader('X-Two'), required: true },
        ],
      });
    expect(operation).toThrow(OpenApiCodegenError);
    expect(operation).toThrow(
      expect.objectContaining({
        message: expect.stringContaining('more than one idempotency-key header'),
        path: '/test/{id}',
        method: 'post',
      }),
    );
  });

  it('refuses an invalid marked header token and sanitizes its displayed name', () => {
    const operation = () => generate({ parameters: [pathParam, markedHeader('X-\nKey:bad')] });
    expect(operation).toThrow(OpenApiCodegenError);
    expect(operation).toThrow(
      expect.objectContaining({
        message: expect.stringContaining("'X-Key:bad'"),
        path: '/test/{id}',
        method: 'post',
      }),
    );
  });
});

describe('generated success media types', () => {
  it.each([
    ['Application/JSON; charset=utf-8', 'number'],
    ['application/vnd.api+JSON; charset=utf-8', 'number'],
    ['*/*', 'unknown'],
    ['Application/*; q=1', 'unknown'],
    ['Text/Event-Stream; charset=utf-8', 'void'],
    ['application/octet-stream', 'globalThis.Blob'],
    ['text/plain', 'globalThis.Blob'],
  ])('classifies %s by essence as %s', (mediaType, type) => {
    const source = generate({
      parameters: [pathParam],
      responses: { '200': { content: { [mediaType]: { schema: { type: 'number' } } } } },
    });
    expect(source).toContain(`ClientResponse<${type}>`);
    expect(source.includes('binaryResponse: true,')).toBe(type === 'globalThis.Blob');
  });

  it('unions distinct success media renderings and collapses a union containing unknown', () => {
    const content = {
      'application/json': { schema: { type: 'string' } },
      'application/vnd.example+json': { schema: { type: 'string' } },
      'image/png': {},
      'text/plain': {},
      'text/event-stream': {},
    };
    const source = generate({ parameters: [pathParam], responses: { '200': { content } } });
    expect(source).toContain('ClientResponse<string | globalThis.Blob | void>');
    expect(source).toContain('binaryResponse: true,');
    const wildcard = generate({
      parameters: [pathParam],
      responses: { '200': { content: { ...content, '*/*': {} } } },
    });
    expect(wildcard).toContain('ClientResponse<unknown>');
    expect(wildcard).toContain('binaryResponse: true,');
  });

  it('deduplicates inline schemas before hoisting them and handles a 2XX range', () => {
    const schema = { type: 'object', properties: { id: { type: 'string' } } };
    const source = generate({
      parameters: [pathParam],
      responses: {
        '2XX': {
          content: {
            'application/json': { schema },
            'application/vnd.example+json': { schema },
            'image/png': {},
          },
        },
      },
    });
    expect(source.match(/export type RunResponse2XX/g)).toHaveLength(1);
    expect(source).toContain('ClientResponse<RunResponse2XX | globalThis.Blob>');
    expect(source).toContain('binaryResponse: true,');
  });

  it('leaves followed redirects unknown and leaves non-JSON error arms unknown', () => {
    const source = generate({
      parameters: [pathParam],
      responses: {
        '200': { content: { 'image/png': {} } },
        '303': {},
        '400': { content: { 'application/problem+json': { schema: { type: 'string' } } } },
        '422': { content: { 'application/json': { schema: { type: 'string' } } } },
        '500': { content: { 'image/png': {} } },
      },
    });
    expect(source).toContain('ClientResponse<unknown>');
    // The 2xx `image/png` arm still decides `binaryResponse` even though the
    // operation also declares a 303: the declared body must be read.
    expect(source).toContain('binaryResponse: true,');
    expect(source).toContain('HttpClientError<unknown> & { readonly status: 400 }');
    expect(source).toContain('HttpClientError<string> & { readonly status: 422 }');
    expect(source).toContain('HttpClientError<unknown> & { readonly status: 500 }');
  });
});
