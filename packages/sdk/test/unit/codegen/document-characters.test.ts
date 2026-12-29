import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { generateOpenApiClient } from '../../../src/codegen/openapi-codegen.ts';
import type { SdkOpenApiDocument } from '../../../src/codegen/openapi-types.ts';

/** A document that puts `text` into every kind of name and literal the client writes. */
const documentWith = (text: string): SdkOpenApiDocument =>
  ({
    openapi: '3.1.0',
    paths: {
      [`/plain${text}`]: {
        get: { operationId: `read ${text}`, responses: { '200': { description: 'OK' } } },
      },
      [`/items${text}/{id}`]: {
        post: {
          operationId: `write ${text}`,
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: `q${text}`, in: 'query', schema: { type: 'string' } },
            { name: `h${text}`, in: 'header', schema: { type: 'string' } },
          ],
          requestBody: {
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: { [`k${text}z`]: { type: 'string', enum: [`v${text}`] } },
                },
              },
            },
          },
          responses: { '200': { description: 'OK' } },
        },
      },
    },
  }) as unknown as SdkOpenApiDocument;

/** The value of every string and template piece in the source. */
function stringValues(source: string): readonly string[] {
  const values: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateTail(node)) {
      values.push(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile('api.ts', source, ts.ScriptTarget.Latest, true));
  return values;
}

describe('characters of the document in the generated client', () => {
  it.each([
    ['U+2E2F, which is not allowed in a TypeScript name', '\u2E2F'],
    ['a right-to-left override', '\u202E'],
    ['a left-to-right mark', '\u200E'],
    ['a line separator', '\u2028'],
    ['an escape character', '\u001B'],
    ['half of a surrogate pair', '\uD800'],
  ])('escapes %s and keeps the value', (_name, char) => {
    const source = generateOpenApiClient(documentWith(char));
    expect(source).not.toContain(char);
    const values = stringValues(source);
    for (const expected of [`plain${char}`, `k${char}z`, `v${char}`, `q${char}`, `h${char}`]) {
      expect(values).toContain(expected);
    }
    expect(values.some((value) => value.includes(`items${char}/`))).toBe(true);
  });

  it.each(['über', '名前', 'имя', 'שם', 'नाम', '👩\u200D💻', 'e\u0301', '❤\uFE0F'])(
    'writes %s as the document has it',
    (text) => {
      const source = generateOpenApiClient(documentWith(text));
      expect(source).toContain(`'k${text}z'?: 'v${text}';`);
      expect(source).toContain(`'plain${text}'`);
      expect(source).not.toContain('\\u');
    },
  );
});
