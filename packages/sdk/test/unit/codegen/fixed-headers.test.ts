/**
 * Headers a document fixes, which the generated client sends by itself.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';

import { generateOpenApiClient } from '../../../src/index.ts';
import type { SdkOpenApiOperation, SdkOpenApiParameter } from '../../../src/index.ts';

/** Generates a client for one operation. */
function sourceOf(operation: Partial<SdkOpenApiOperation>): string {
  return generateOpenApiClient({
    openapi: '3.1.0',
    paths: { '/items': { get: { operationId: 'list', responses: {}, ...operation } } },
  });
}

const version = (overrides: Partial<SdkOpenApiParameter> = {}): SdkOpenApiParameter => ({
  name: 'X-API-Version',
  in: 'header',
  required: true,
  schema: { type: 'string', enum: ['2'] },
  'x-setu-api-version': true,
  ...overrides,
});

describe('the API version in a generated client', () => {
  it('is sent without an argument', () => {
    const source = sourceOf({ parameters: [version()] });
    expect(source).toContain("headers: { 'X-API-Version': '2' },");
    expect(source).not.toContain('ListArgs');
  });

  it.each([
    ['beside the reference', ['2'], ['1', '2']],
    ['of the component', ['1', '2'], ['2', '3']],
  ])('is sent when the enum %s leaves one version', (_name, own, component) => {
    const source = generateOpenApiClient({
      openapi: '3.1.0',
      components: {
        schemas: {
          Version: { $ref: '#/components/schemas/Known' },
          Known: { type: 'string', enum: component },
        },
      },
      paths: {
        '/items': {
          get: {
            operationId: 'list',
            responses: {},
            parameters: [version({ schema: { $ref: '#/components/schemas/Version', enum: own } })],
          },
        },
      },
    });
    expect(source).toContain("headers: { 'X-API-Version': '2' },");
    expect(source).not.toContain('ListArgs');
  });

  it('is sent beside the header arguments', () => {
    const source = sourceOf({
      parameters: [version(), { name: 'x-trace', in: 'header', schema: { type: 'string' } }],
    });
    expect(source).toContain("const headers: Record<string, string> = { 'X-API-Version': '2' };");
    expect(source).toContain("headers['x-trace']");
  });

  it('is sent as Accept when the document says so', () => {
    expect(sourceOf({ 'x-setu-accept': "application/json;v=2, a/b;c='" })).toContain(
      "headers: { 'Accept': 'application/json;v=2, a/b;c=\\'' },",
    );
  });

  it.each<[string, SdkOpenApiParameter]>([
    ['an application’s own header with one value', version({ 'x-setu-api-version': false })],
    ['a marked header with two values', version({ schema: { type: 'string', enum: ['1', '2'] } })],
    ['a marked header without values', version({ schema: { type: 'string' } })],
  ])('stays an argument for %s', (_name, parameter) => {
    const source = sourceOf({ parameters: [parameter] });
    expect(source).toContain('ListArgs');
    expect(source).not.toContain("'X-API-Version': '");
  });
});
