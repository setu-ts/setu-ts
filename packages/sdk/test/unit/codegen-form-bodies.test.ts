import { resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { generateOpenApiClient, OpenApiCodegenError } from '../../src/index.ts';
import type {
  SdkOpenApiDocument,
  SdkOpenApiRequestBody,
  SdkOpenApiSchema,
} from '../../src/index.ts';

const schema = {
  type: 'object',
  properties: { title: { type: 'string' }, file: { type: 'string', format: 'binary' } },
  required: ['title', 'file'],
};
const doc = (requestBody?: SdkOpenApiRequestBody): SdkOpenApiDocument => ({
  openapi: '3.1.0',
  paths: {
    '/uploads': {
      post: {
        operationId: 'upload',
        ...(requestBody === undefined ? {} : { requestBody }),
        responses: { '200': { description: 'OK' } },
      },
    },
  },
});

describe('codegen form bodies', () => {
  it('selects JSON independent of content order when all three media types exist', () => {
    const source = generateOpenApiClient(
      doc({
        required: true,
        content: {
          'multipart/form-data': { schema },
          'application/x-www-form-urlencoded': { schema },
          'application/json': { schema },
        },
      }),
    );
    expect(source).toContain('json: opts.body,');
    expect(source).not.toContain('multipart:');
  });
  it('emits multipart with Blob fields for required and optional bodies', () => {
    for (const required of [true, false]) {
      const source = generateOpenApiClient(
        doc({ required, content: { 'multipart/form-data': { schema } } }),
      );
      expect(source).toContain("'file': globalThis.Blob;");
      expect(source).toContain(
        required
          ? 'multipart: opts.body,'
          : '...(opts?.body === undefined ? {} : { multipart: opts.body }),',
      );
      expect(source).not.toContain('json:');
    }
  });
  it('refuses unsupported or empty body content with path and method', () => {
    for (const content of [
      { 'application/x-www-form-urlencoded': { schema } },
      { 'text/plain': { schema } },
      {},
    ]) {
      try {
        generateOpenApiClient(doc({ content }));
        expect.fail('must refuse a body the client would drop');
      } catch (error) {
        expect(error).toBeInstanceOf(OpenApiCodegenError);
        expect(error).toMatchObject({ path: '/uploads', method: 'post' });
        expect((error as Error).message).toContain(
          `request body media types ${Object.keys(content).join(', ')} are not supported: the generated method would drop the body`,
        );
      }
    }
  });
  it('keeps bodies without content bodiless', () => {
    for (const body of [undefined, {}]) {
      const source = generateOpenApiClient(doc(body));
      expect(source).not.toContain('json:');
      expect(source).not.toContain('multipart:');
    }
  });
  it('refuses a multipart body that is not an object of form fields (review)', () => {
    const withComponents = (body: SdkOpenApiRequestBody): SdkOpenApiDocument => ({
      ...doc(body),
      components: {
        schemas: {
          Upload: schema,
          Text: { type: 'string' },
          Loop: { $ref: '#/components/schemas/Loop' },
        },
      },
    });
    for (const media of [
      {},
      { schema: { type: 'string' } },
      { schema: { $ref: '#/components/schemas/Text' } },
      { schema: { $ref: '#/components/schemas/Missing' } },
      { schema: { $ref: '#/components/schemas/Loop' } },
      { schema: { $ref: 'https://example.test/schema.json' } },
      // Properties without `type` render as `unknown`, which `multipart` refuses.
      { schema: { properties: { title: { type: 'string' } } } },
      // Composition keywords render before `type` (review): each would emit a
      // type `multipart?: object` does not accept.
      { schema: { type: 'object', anyOf: [{ type: 'string' }, { type: 'object' }] } },
      { schema: { type: 'object', oneOf: [{ type: 'string' }] } },
      { schema: { type: 'object', allOf: [{ type: 'string' }] } },
      { schema: { type: 'object', enum: ['a'] } },
      { schema: { type: 'object', const: 'a' } },
      { schema: { type: ['object', 'null'] } },
      { schema: { type: ['object', 'string'] } },
    ]) {
      try {
        generateOpenApiClient(
          withComponents({ required: true, content: { 'multipart/form-data': media } }),
        );
        expect.fail(`must refuse ${JSON.stringify(media)}`);
      } catch (error) {
        expect(error).toBeInstanceOf(OpenApiCodegenError);
        expect(error).toMatchObject({ path: '/uploads', method: 'post' });
        expect((error as Error).message).toContain(
          'multipart/form-data request body schema is not an object of form fields',
        );
      }
    }
    // A reference to an object component is accepted.
    for (const media of [{ schema: { $ref: '#/components/schemas/Upload' } }]) {
      expect(
        generateOpenApiClient(
          withComponents({ required: true, content: { 'multipart/form-data': media } }),
        ),
      ).toContain('multipart: opts.body,');
    }
  });
  it('refuses a multipart field the encoder can never send, naming it (review)', () => {
    const components = {
      schemas: {
        Meta: { type: 'object', properties: { a: { type: 'string' } } },
        Tags: { type: 'array', items: { type: 'string' } },
      },
    };
    const body = (properties: Record<string, unknown>): SdkOpenApiDocument => ({
      ...doc({
        required: true,
        content: {
          'multipart/form-data': {
            schema: { type: 'object', properties } as SdkOpenApiSchema,
          },
        },
      }),
      components,
    });
    for (const [field, properties] of [
      ['metadata', { metadata: { type: 'object' } }],
      ['meta', { meta: { $ref: '#/components/schemas/Meta' } }],
      ['rows', { rows: { type: 'array', items: { type: 'object' } } }],
      ['grid', { grid: { type: 'array', items: { $ref: '#/components/schemas/Tags' } } }],
      ['bad\nname', { 'bad\nname': { type: 'object' } }],
      ['gone', { gone: { type: 'null' } }],
      ['onlyNull', { onlyNull: { type: ['null'] } }],
      ['nulls', { nulls: { type: 'array', items: { type: 'null' } } }],
    ] as const) {
      try {
        generateOpenApiClient(body(properties));
        expect.fail(`must refuse ${field}`);
      } catch (error) {
        expect(error).toBeInstanceOf(OpenApiCodegenError);
        expect((error as Error).message).toContain(
          `field '${field.replace('\n', '')}' is not a flat form value`,
        );
      }
    }
    // Flat fields, arrays of them, enums, composed and untyped fields pass.
    expect(
      generateOpenApiClient(
        body({
          title: { type: 'string' },
          count: { type: 'integer' },
          file: { type: 'string', format: 'binary' },
          files: { type: 'array', items: { type: 'string', format: 'binary' } },
          tags: { $ref: '#/components/schemas/Tags' },
          kind: { enum: ['a', 'b'] },
          either: { anyOf: [{ type: 'string' }, { type: 'number' }] },
          anything: {},
        }),
      ),
    ).toContain('multipart: opts.body,');
  });
  it('wraps encoded JSON fields on optional multipart bodies, including quoted names', () => {
    const source = generateOpenApiClient(
      doc({
        content: {
          'multipart/form-data': {
            schema: {
              type: 'object',
              properties: {
                "row's-data": { type: 'array', items: { type: 'object' } },
                meta: { type: 'null' },
                untyped: {},
              },
            },
            encoding: {
              "row's-data": {
                contentType:
                  'text/plain, Application/Vnd.Example+JSON; charset=utf-8, application/json',
              },
              meta: { contentType: 'application/json' },
              untyped: {},
            },
          },
        },
      }),
    );
    expect(source.match(/function toJsonPart\(/g)).toHaveLength(1);
    expect(source).toContain("meta'?: null | globalThis.Blob;");
    expect(source).toContain('Record<string, unknown>[] | globalThis.Blob;');
    expect(source).toContain('opts?.body === undefined');
    expect(source).toContain('instanceof globalThis.FormData');
    expect(source).toContain("opts.body['row\\'s-data']");
    expect(source).toContain("'Application/Vnd.Example+JSON; charset=utf-8'");
  });

  it.each([
    ['application/*+json', 'application/json'],
    ['application/*+json, application/vnd.x+json', 'application/vnd.x+json'],
  ])('uses a concrete JSON multipart type for %s', (contentType, expected) => {
    const source = generateOpenApiClient(
      doc({
        required: true,
        content: {
          'multipart/form-data': {
            schema: { type: 'object', properties: { meta: { type: 'object' } } },
            encoding: { meta: { contentType } },
          },
        },
      }),
    );
    expect(source).toContain(`toJsonPart(opts.body.meta, '${expected}')`);
  });

  it('keeps flat form rules for a */* multipart encoding', () => {
    const generate = (field: SdkOpenApiSchema): string =>
      generateOpenApiClient(
        doc({
          required: true,
          content: {
            'multipart/form-data': {
              schema: { type: 'object', properties: { meta: field } },
              encoding: { meta: { contentType: '*/*' } },
            },
          },
        }),
      );
    const source = generate({ type: 'string' });
    expect(source).toContain('multipart: opts.body,');
    expect(source).not.toContain('toJsonPart');
    expect(() => generate({ type: 'object' })).toThrow("field 'meta' is not a flat form value");
  });

  it('shares one helper across operations without shadowing public operation or path names', () => {
    const requestBody = {
      required: true,
      content: {
        'multipart/form-data': {
          schema: { type: 'object', properties: { a: { type: 'null' } } },
          encoding: { a: { contentType: 'application/json' } },
        },
      },
    };
    const source = generateOpenApiClient({
      openapi: '3.1.0',
      paths: {
        '/upload/{toJsonPart}/{globalThis}': {
          post: {
            operationId: 'toJsonPart',
            requestBody,
            parameters: [
              { in: 'path', name: 'toJsonPart', required: true },
              { in: 'path', name: 'globalThis', required: true },
            ],
          },
        },
        '/other': { post: { operationId: 'globalThis', requestBody } },
      },
    });
    expect(source.match(/function toJsonPart\(/g)).toHaveLength(1);
    expect(source).toContain('toJsonPart: _toJsonPart,');
    expect(source).toContain('globalThis: _globalThis,');
    expect(source).toContain("encodePathArgument(_toJsonPart, 'toJsonPart')");
    expect(source).toContain("encodePathArgument(_globalThis, 'globalThis')");
    expect(source.match(/toJsonPart\(opts.body.a, 'application\/json'\)/g)).toHaveLength(2);
  });

  it.each<{ name: string; field: string; schema: SdkOpenApiSchema; expected: string }>([
    {
      name: 'a binary string',
      field: 'file',
      schema: { type: 'string', format: 'binary' },
      expected: 'globalThis.Blob',
    },
    {
      name: 'an array of binary strings',
      field: 'files',
      schema: { type: 'array', items: { type: 'string', format: 'binary' } },
      expected: 'globalThis.Blob[]',
    },
    {
      name: 'an array with a single-entry item type array',
      field: 'files',
      schema: { type: 'array', items: { type: ['string'], format: 'binary' } },
      expected: 'globalThis.Blob[]',
    },
    {
      name: 'a single-entry array type with binary items',
      field: 'files',
      schema: { type: ['array'], items: { type: 'string', format: 'binary' } },
      expected: 'globalThis.Blob[]',
    },
    {
      name: 'a binary string with a single-entry type array',
      field: 'file',
      schema: { type: ['string'], format: 'binary' },
      expected: 'globalThis.Blob',
    },
    {
      name: 'an array of nullable binary strings',
      field: 'files',
      schema: { type: 'array', items: { type: ['string', 'null'], format: 'binary' } },
      expected: '(globalThis.Blob | null)[]',
    },
    {
      name: 'a tuple of binary strings',
      field: 'files',
      schema: {
        type: 'array',
        prefixItems: [{ type: 'string', format: 'binary' }],
        minItems: 1,
        items: false,
      },
      expected: '[globalThis.Blob]',
    },
    {
      name: 'a nullable binary string',
      field: 'file',
      schema: { type: ['string', 'null'], format: 'binary' },
      expected: 'globalThis.Blob | null',
    },
  ])('keeps $name unwrapped with a JSON encoding', ({ field, schema, expected }) => {
    const source = generateOpenApiClient(
      doc({
        required: true,
        content: {
          'multipart/form-data': {
            schema: {
              type: 'object',
              properties: { [field]: schema },
            },
            encoding: { [field]: { contentType: 'application/json' } },
          },
        },
      }),
    );
    expect(source).not.toContain('toJsonPart');
    expect(source).toContain('multipart: opts.body,');
    expect(source).toContain(`'${field}'?: ${expected};`);
  });

  it('ignores tuple positions that maxItems rules out', () => {
    const field: SdkOpenApiSchema = {
      type: 'array',
      prefixItems: [{ type: 'string' }, { type: 'object' }],
      minItems: 1,
      maxItems: 1,
    };
    const source = generateOpenApiClient(
      doc({
        required: true,
        content: { 'multipart/form-data': { schema: { type: 'object', properties: { field } } } },
      }),
    );
    expect(source).toContain('multipart: opts.body,');
  });

  it('ignores the items of a tuple that maxItems leaves no room for', () => {
    const field: SdkOpenApiSchema = {
      type: 'array',
      prefixItems: [{ type: 'string' }],
      items: { type: 'object' },
      minItems: 1,
      maxItems: 1,
    };
    const body = (schema: SdkOpenApiSchema) =>
      doc({
        required: true,
        content: {
          'multipart/form-data': { schema: { type: 'object', properties: { field: schema } } },
        },
      });
    expect(generateOpenApiClient(body(field))).toContain("'field'?: [string];");
    expect(() => generateOpenApiClient(body({ ...field, maxItems: 2 }))).toThrow(/flat form value/);
  });

  it('accepts a multipart body with a single-entry object type array', () => {
    const source = generateOpenApiClient(
      doc({
        required: true,
        content: {
          'multipart/form-data': {
            schema: { type: ['object'], properties: { title: { type: 'string' } } },
          },
        },
      }),
    );
    expect(source).toContain("'title'?: string;");
    expect(source).toContain('multipart: opts.body,');
  });

  it.each<{ name: string; schema: SdkOpenApiSchema }>([
    { name: 'a single-entry object type array', schema: { type: ['object'] } },
    { name: 'a nullable object', schema: { type: ['object', 'null'] } },
    {
      name: 'a nullable array of objects',
      schema: { type: ['array', 'null'], items: { type: 'object' } },
    },
    {
      name: 'a tuple holding an object',
      schema: {
        type: 'array',
        prefixItems: [{ type: 'string' }, { type: 'object' }],
        minItems: 2,
        items: false,
      },
    },
  ])('refuses $name as an unencoded multipart field', ({ schema }) => {
    const generate = () =>
      generateOpenApiClient(
        doc({
          required: true,
          content: {
            'multipart/form-data': {
              schema: { type: 'object', properties: { meta: schema } },
            },
          },
        }),
      );
    expect(generate).toThrow(OpenApiCodegenError);
    expect(generate).toThrow("field 'meta' is not a flat form value");
  });
  it('type-checks File, JSON object, Blob and FormData callers under exact optional types', () => {
    const files = new Map<string, string>();
    for (const { required, query, blob } of [
      { required: true, query: false, blob: false },
      { required: false, query: false, blob: false },
      { required: false, query: true, blob: false },
      // A component named `Blob` must not capture the binary field's type
      // (review): unqualified, it emitted the circular `type Blob = Blob`.
      { required: true, query: false, blob: true },
    ]) {
      const path = resolve(`.tmp/m137c-generated-${required}-${query}-${blob}.ts`);
      const plain = doc({ required, content: { 'multipart/form-data': { schema } } });
      const base: SdkOpenApiDocument = blob
        ? {
            ...plain,
            components: {
              schemas: {
                Blob: { type: 'string', format: 'binary' },
                Attachment: {
                  type: 'object',
                  properties: { data: { $ref: '#/components/schemas/Blob' } },
                },
              },
            },
          }
        : plain;
      const source = generateOpenApiClient(
        query
          ? {
              ...base,
              paths: {
                '/uploads': {
                  post: {
                    ...base.paths['/uploads']!.post!,
                    parameters: [
                      { name: 'token', in: 'query', required: true, schema: { type: 'string' } },
                    ],
                  },
                },
              },
            }
          : base,
      );
      const missingBodyCall = required
        ? ''
        : query
          ? "api.upload({ token: 'x' });"
          : 'api.upload();\napi.upload({});';
      files.set(
        path,
        `${source}\nimport { createClient } from '@setu-ts/sdk';\nconst api = createApi(createClient({ baseUrl: 'https://example.test' }));\napi.upload({ ${query ? "token: 'x', " : ''}body: { title: 'hello', file: new File(['hello'], 'hello.txt') } });\n${missingBodyCall}`,
      );
    }
    for (const required of [true, false]) {
      const path = resolve(`.tmp/m143k-generated-json-part-${required}.ts`);
      const document = doc({
        required,
        content: {
          'multipart/form-data': {
            schema: {
              ...schema,
              properties: { ...schema.properties, "row's-data": { type: 'null' } },
            },
            encoding: { "row's-data": { contentType: 'application/json' } },
          },
        },
      });
      const source = generateOpenApiClient({
        ...document,
        components: { schemas: { Blob: { type: 'string' } } },
      });
      files.set(
        path,
        `${source}
import { createClient } from '@setu-ts/sdk';
const api = createApi(createClient({ baseUrl: 'https://example.test' }));
const file = new File(['hello'], 'hello.txt');
api.upload({ body: { title: 'hello', file, "row's-data": null } });
api.upload({ body: { title: 'hello', file, "row's-data": new globalThis.Blob(['null']) } });
api.upload({ body: new FormData() });
${required ? '' : 'api.upload();'}`,
      );
    }
    const options: ts.CompilerOptions = {
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      strict: true,
      exactOptionalPropertyTypes: true,
      noEmit: true,
      allowImportingTsExtensions: true,
      skipLibCheck: true,
      paths: {
        '@setu-ts/sdk': [resolve('packages/sdk/src/index.ts')],
        '@setu-ts/common': [resolve('packages/common/src/index.ts')],
      },
    };
    const host: ts.LanguageServiceHost = {
      getCompilationSettings: () => options,
      getScriptFileNames: () => [...files.keys()],
      getScriptVersion: () => '0',
      getScriptSnapshot: (name) => {
        const text = files.get(name) ?? ts.sys.readFile(name);
        return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text);
      },
      getCurrentDirectory: () => process.cwd(),
      getDefaultLibFileName: ts.getDefaultLibFilePath,
      fileExists: (name) => files.has(name) || ts.sys.fileExists(name),
      readFile: (name) => files.get(name) ?? ts.sys.readFile(name),
      readDirectory: ts.sys.readDirectory,
    };
    const service = ts.createLanguageService(host);
    try {
      for (const path of files.keys()) {
        expect(service.getSyntacticDiagnostics(path)).toEqual([]);
        expect(
          service
            .getSemanticDiagnostics(path)
            .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n')),
        ).toEqual([]);
      }
    } finally {
      service.dispose();
    }
  });
});
