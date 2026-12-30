import { once } from 'node:events';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { generateOpenApiClient } from '../../src/codegen/openapi-codegen.ts';
import { createClient } from '../../src/index.ts';
import { OpenApiCodegenError } from '../../src/errors.ts';
import { wireDocument } from '../fixtures/codegen-wire-document.ts';
import type {
  SdkOpenApiDocument,
  SdkOpenApiOperation,
  SdkOpenApiParameter,
  SdkOpenApiSchema,
} from '../../src/codegen/openapi-types.ts';

const generatedPath = resolve('.tmp/codegen-shapes-generated.ts');
const callerPath = resolve('.tmp/codegen-shapes-caller.ts');

function compile(source: string, caller = '', globals?: Set<string>): string[] {
  const files = new Map([
    [generatedPath, source],
    [callerPath, caller],
  ]);
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.NodeNext,
    strict: true,
    exactOptionalPropertyTypes: true,
    noUncheckedIndexedAccess: true,
    skipLibCheck: true,
    noEmit: true,
    allowImportingTsExtensions: true,
    paths: {
      '@setu-ts/sdk': [resolve('packages/sdk/src/index.ts')],
      '@setu-ts/common': [resolve('packages/common/src/index.ts')],
    },
  };
  const host = ts.createCompilerHost(options);
  const getSourceFile = host.getSourceFile.bind(host);
  host.fileExists = (name) => files.has(name) || ts.sys.fileExists(name);
  host.getSourceFile = (name, version) => {
    const content = files.get(name);
    return content === undefined
      ? getSourceFile(name, version)
      : ts.createSourceFile(name, content, version, true);
  };
  const program = ts.createProgram([...files.keys()], options, host);
  if (globals !== undefined) {
    const checker = program.getTypeChecker();
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node)) {
        const parent = node.parent;
        const member =
          (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
          (ts.isQualifiedName(parent) && parent.right === node);
        const symbol = checker.getSymbolAtLocation(node);
        if (
          !member &&
          (node.text === 'globalThis' ||
            symbol?.declarations?.some((declaration) =>
              program.isSourceFileDefaultLibrary(declaration.getSourceFile()),
            ))
        )
          globals?.add(node.text);
      }
      ts.forEachChild(node, visit);
    };
    const output = program.getSourceFile(generatedPath);
    if (output !== undefined) visit(output);
  }
  return ts
    .getPreEmitDiagnostics(program)
    .filter((d) => d.file === undefined || files.has(d.file.fileName))
    .map((d) => {
      const line = d.file?.getLineAndCharacterOfPosition(d.start ?? 0).line ?? 0;
      return `${line + 1}: ${ts.flattenDiagnosticMessageText(d.messageText, '\n')}`;
    });
}

function document(
  operation: Omit<SdkOpenApiOperation, 'operationId'>,
  components?: SdkOpenApiDocument['components'],
): SdkOpenApiDocument {
  return {
    openapi: '3.1.0',
    paths: { '/review': { post: { operationId: 'review', ...operation } } },
    ...(components === undefined ? {} : { components }),
  };
}

function ref(name: string): SdkOpenApiSchema {
  return { $ref: `#/components/schemas/${name}` };
}

const callerImport = "from './codegen-shapes-generated.ts';";

async function loadWireClient() {
  const source = generateOpenApiClient(wireDocument);
  const transpiled = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
  }).outputText;
  return (await import(`data:text/javascript,${encodeURIComponent(transpiled)}`)) as {
    createApi(client: ReturnType<typeof createClient>): {
      encodePathArgument(value: unknown): Promise<unknown>;
      tree(value: string): Promise<unknown>;
      dates(value: Date): Promise<unknown>;
      values(args: {
        one: bigint;
        many: (boolean | string)[];
        joined: (Date | number)[];
        skip: null;
        xCount: number;
        body: [string];
      }): Promise<unknown>;
    };
  };
}

interface WireRequest {
  method: string | undefined;
  url: string | undefined;
  body: string;
  count?: string;
}

async function exerciseWire(client: ReturnType<typeof createClient>, requests: WireRequest[]) {
  const { createApi } = await loadWireClient();
  const api = createApi(client);
  for (const value of ['', '.', '..', null, undefined]) {
    const rejected = api.encodePathArgument(value);
    expect(rejected).toBeInstanceOf(Promise);
    await expect(rejected).rejects.toThrow(
      new TypeError("Path argument 'encodePathArgument' must not be empty, '.' or '..'."),
    );
  }
  await expect(api.tree('top//sub')).rejects.toThrow(TypeError);
  expect(requests).toEqual([]);

  const when = new Date('2026-01-02T03:04:05.000Z');
  await api.encodePathArgument('a/b?');
  await api.tree('top/a b');
  await api.dates(when);
  await api.values({
    one: 5n,
    many: [true, 'x y'],
    joined: [when, 2],
    skip: null,
    xCount: 3,
    body: ['row'],
  });
  await api.values({ one: 5n, many: [], joined: [], skip: null, xCount: 3, body: ['row'] });
  expect(requests).toEqual([
    { method: 'GET', url: '/files/a%2Fb%3F', body: '' },
    { method: 'GET', url: '/tree/top/a%20b', body: '' },
    { method: 'GET', url: '/dates/2026-01-02T03%3A04%3A05.000Z', body: '' },
    {
      method: 'POST',
      url: '/values?one=5&many=true&many=x+y&joined=2026-01-02T03%3A04%3A05.000Z%2C2',
      body: '["row"]',
      count: '3',
    },
    // An empty list sends no key, joined or repeated.
    { method: 'POST', url: '/values?one=5', body: '["row"]', count: '3' },
  ]);
}

describe('generated client wire format', () => {
  it('compiles path arguments, query values and an optional tuple position', () => {
    const source = generateOpenApiClient(wireDocument);
    const caller = `
      import { createApi } ${callerImport}
      import type { IHttpClient } from '@setu-ts/sdk';
      export async function exercise(client: IHttpClient): Promise<void> {
        const api = createApi(client);
        const when = new Date('2026-01-02T03:04:05.000Z');
        await api.encodePathArgument('a/b?');
        await api.tree('top/a b');
        await api.dates(when);
        await api.values({
          one: 5n, many: [true, 'x y'], joined: [when, 2], skip: null, xCount: 3, body: ['row'],
        });
      }
    `;
    expect(compile(source, caller)).toEqual([]);
    expect(source).toBe(generateOpenApiClient(wireDocument));
    expect(source).not.toMatch(/eslint-disable|lint-ignore/);
  });

  it('serializes and validates requests through the HTTP client', async () => {
    const requests: WireRequest[] = [];
    const client = createClient({
      baseUrl: 'https://example.test',
      fetch: async (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        const count = request.headers.get('x-count');
        requests.push({
          method: request.method,
          url: url.pathname + url.search,
          body: await request.text(),
          ...(count === null ? {} : { count }),
        });
        return new Response(null, { status: 204 });
      },
    });
    await exerciseWire(client, requests);
  });

  it('sends requests from the transpiled fixture to a loopback HTTP server', async ({ skip }) => {
    const requests: WireRequest[] = [];
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const count = request.headers['x-count'];
        requests.push({
          method: request.method,
          url: request.url,
          body: Buffer.concat(chunks).toString(),
          ...(typeof count === 'string' ? { count } : {}),
        });
        response.writeHead(204).end();
      });
    });
    server.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'EPERM') {
        skip(true, 'Loopback socket binding is unavailable');
      }
      throw error;
    }
    try {
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('Expected TCP address');
      const client = createClient({ baseUrl: `http://127.0.0.1:${address.port}` });
      await exerciseWire(client, requests);
    } finally {
      await new Promise<void>((done, reject) => {
        server.close((error) => (error ? reject(error) : done()));
      });
    }
  });
});

describe('generated schema and response types', () => {
  it('combines distinct JSON error bodies', () => {
    const source = generateOpenApiClient(
      document({
        responses: {
          '400': {
            content: {
              'application/json': { schema: { type: 'string' } },
              'application/problem+json': { schema: { type: 'number' } },
              'application/vnd.example+json': { schema: { type: 'string' } },
              'text/plain': { schema: { type: 'boolean' } },
            },
          },
        },
      }),
    );
    expect(
      compile(
        source,
        `
      import type { ReviewError } ${callerImport}
      export const check = (body: string | number): ReviewError['body'] => body;
      export const reverse = (error: ReviewError): string | number => error.body;
    `,
      ),
    ).toEqual([]);
    expect(source).toContain('HttpClientError<string | number>');
  });

  it('compiles scalar and list query union arms reached through component references', () => {
    const spec = document(
      {
        parameters: [
          { name: 'date', in: 'query', schema: ref('Timestamp') },
          { name: 'each', in: 'query', style: 'form', explode: true, schema: ref('Selection') },
          { name: 'one', in: 'query', style: 'form', explode: false, schema: ref('Selection') },
          { name: 'header', in: 'header', schema: { anyOf: [{ type: 'boolean' }, { const: 1 }] } },
          { name: 'typed', in: 'query', schema: ref('TypedList') },
        ],
      },
      {
        schemas: {
          Timestamp: { type: 'string', format: 'date-time' },
          Selection: {
            anyOf: [{ type: 'string' }, { type: 'array', items: ref('Untyped') }, { type: 'null' }],
          },
          Untyped: {},
          TypedList: {
            type: ['array'],
            minItems: 1,
            prefixItems: [{ type: 'number' }],
            items: false,
          },
        },
      },
    );
    const source = generateOpenApiClient(spec);
    expect(
      compile(
        source,
        `
      import type { Api } ${callerImport}
      export function exercise(api: Api): void {
        void api.review({
          date: '2026-01-02T03:04:05Z', each: [1n, false], one: 'x', header: 1, typed: [2],
        });
        void api.review({ one: null, each: 'x' });
        // @ts-expect-error date-time query schemas take a string
        void api.review({ date: new Date() });
      }
    `,
      ),
    ).toEqual([]);
    expect(source).toMatch(/each'?: opts\?\.each/);
    expect(source).toContain('joinQueryList(opts?.one)');
  });

  it('resolves chained operation and path-level component references', () => {
    const value: SdkOpenApiDocument = {
      ...document(
        {
          parameters: [{ $ref: '#/components/parameters/Override' }],
          requestBody: { $ref: '#/components/requestBodies/BodyAlias' },
          responses: { '200': { $ref: '#/components/responses/ReplyAlias' } },
        },
        {
          parameters: {
            KeyAlias: { $ref: '#/components/parameters/Key~1Value' },
            'Key/Value': { name: 'key', in: 'query', schema: { type: 'string' } },
            Override: { name: 'key', in: 'query', required: true, schema: { type: 'integer' } },
            Extra: { name: 'extra', in: 'query', schema: { type: 'boolean' } },
          },
          requestBodies: {
            BodyAlias: { $ref: '#/components/requestBodies/Body' },
            Body: {
              required: true,
              content: { 'application/json': { schema: { type: 'string' } } },
            },
          },
          responses: {
            ReplyAlias: { $ref: '#/components/responses/Reply' },
            Reply: { content: { 'application/json': { schema: { type: 'boolean' } } } },
          },
        },
      ),
    };
    const path = value.paths['/review']!;
    const source = generateOpenApiClient({
      ...value,
      paths: {
        '/review': {
          ...path,
          parameters: [
            { $ref: '#/components/parameters/KeyAlias' },
            { $ref: '#/components/parameters/Extra' },
          ],
        },
      },
    });
    expect(
      compile(
        source,
        `
      import type { Api } ${callerImport}
      export async function check(api: Api): Promise<boolean | undefined> {
        return (await api.review({ key: 3, extra: false, body: 'send' })).data;
      }
    `,
      ),
    ).toEqual([]);
  });

  it('intersects constraints and preserves grouping and reference annotations', () => {
    const source = generateOpenApiClient(
      document(
        {},
        {
          schemas: {
            Base: { type: 'object', properties: { a: { type: 'string' } } },
            Row: {
              allOf: [ref('Base'), { required: ['a'] }],
              oneOf: [
                { properties: { x: { const: 1 } }, required: ['x'] },
                {
                  properties: { x: { const: 2 } },
                  required: ['x'],
                },
              ],
              properties: { flag: { type: 'boolean' } },
              required: ['flag'],
            },
            Refined: { ...ref('Base'), properties: { n: { type: 'number' } }, required: ['n'] },
            Annotated: {
              ...ref('Base'),
              description: 'Example',
              title: 'Title',
              'x-example': true,
            },
            Items: {
              type: 'array',
              items: {
                allOf: [
                  { type: ['string', 'number'] },
                  {
                    anyOf: [{ const: 1 }, { const: 'x' }],
                  },
                ],
              },
            },
            Dict: {
              allOf: [{ type: 'object', properties: { k: { type: 'number' } } }],
              additionalProperties: { type: 'number' },
            },
            Literal: { type: 'integer', enum: [1, 2] },
          },
        },
      ),
    );
    expect(
      compile(
        source,
        `
      import type { Row, Refined, Annotated, Items, Dict, Literal } ${callerImport}
      export const row: Row = { a: 'a', x: 1, flag: false };
      // @ts-expect-error a is required by another allOf arm
      export const missing: Row = { x: 2, flag: true };
      // @ts-expect-error the base properties still constrain oneOf
      export const noFlag: Row = { a: 'a', x: 2 };
      // @ts-expect-error the reference's sibling is required
      export const refined: Refined = { a: 'a' };
      export const annotated: Annotated = { a: 'a' };
      export const items: Items = [1, 'x'];
      // @ts-expect-error the intersection restricts each array item
      export const invalid: Items = [2];
      // @ts-expect-error additional keys must be numbers
      export const dict: Dict = { k: 1, extra: 'x' };
      export const literal: Literal = 2;
    `,
      ),
    ).toEqual([]);
    expect(source).toContain('export type Annotated = Base;');
  });

  it('renders closed tuples, optional positions, and typed or unknown rest items', () => {
    const prefixItems = [{ type: 'string' }, { type: ['number', 'null'] }];
    const source = generateOpenApiClient(
      document(
        {},
        {
          schemas: {
            Closed: { type: 'array', prefixItems, minItems: 2, items: false },
            Limited: { type: 'array', prefixItems, minItems: 1, maxItems: 2 },
            Open: { type: 'array', prefixItems, items: { type: ['string', 'boolean'] } },
            Unknown: { type: 'array', prefixItems, minItems: 1 },
            Ordinary: { type: 'array' },
            Free: { type: 'array', prefixItems, minItems: 2, items: true },
            Long: {
              type: 'array',
              minItems: 14,
              items: false,
              prefixItems: Array.from({ length: 14 }, () => ({ type: 'number' })),
            },
          },
        },
      ),
    );
    expect(
      compile(
        source,
        `
      import type { Closed, Limited, Open, Unknown, Ordinary, Free, Long } ${callerImport}
      export const closed: Closed = ['a', null];
      // @ts-expect-error closed tuples have no rest
      export const extra: Closed = ['a', 1, true];
      export const limited: Limited = ['a'];
      // @ts-expect-error maxItems closes the tuple
      export const excess: Limited = ['a', 1, true];
      export const open: Open = [];
      export const rest: Open = ['a', 1, false];
      // @ts-expect-error the rest item is string or boolean
      export const bad: Open = ['a', 1, 2];
      export const unknown: Unknown = ['a', 1, { yes: true }];
      export const ordinary: Ordinary = [true, 1];
      export const free: Free = ['a', 1, 2];
      export const long: Long = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13];
    `,
      ),
    ).toEqual([]);
  });

  it('keeps all emitted global names available alongside same-named components', () => {
    const names = [
      'Record',
      'Array',
      'Promise',
      'Date',
      'Error',
      'Partial',
      'PropertyKey',
      'Blob',
      'FormData',
      'String',
      'TypeError',
      'encodeURIComponent',
      'globalThis',
      'JSON',
      'RecordSchema',
    ];
    const schemas = Object.fromEntries(names.map((name) => [name, { const: name }]));
    const source = generateOpenApiClient({
      ...wireDocument,
      components: {
        schemas: {
          ...schemas,
          ...wireDocument.components?.schemas,
          References: {
            type: 'object',
            properties: Object.fromEntries(names.map((name) => [name, ref(name)])),
          },
          Empty: { type: 'object', additionalProperties: false },
          Binary: { type: 'string', format: 'binary' },
        },
      },
    });
    const globals = new Set<string>();
    expect(
      compile(
        source,
        `
      import type {
        References, RecordSchema, RecordSchema2, PromiseSchema, PropertyKeySchema, Blob,
      } ${callerImport}
      export const check: References = {
        Record: 'Record', Promise: 'Promise', PropertyKey: 'PropertyKey', Blob: 'Blob',
      };
      export const types: [RecordSchema, RecordSchema2, PromiseSchema, PropertyKeySchema, Blob] =
        ['RecordSchema', 'Record', 'Promise', 'PropertyKey', 'Blob'];
    `,
        globals,
      ),
    ).toEqual([]);
    expect([...globals].sort()).toEqual([
      'Promise',
      'PropertyKey',
      'Record',
      'String',
      'globalThis',
    ]);
  });

  it('uses unknown success bodies and retains optional data and bodyless success types', () => {
    const json = { content: { 'application/json': {} } };
    const binary = { content: { 'application/pdf': {} } };
    const source = generateOpenApiClient({
      openapi: '3.1.0',
      paths: {
        '/bare': { get: { operationId: 'bare', responses: { '200': {} } } },
        '/missing': { get: { operationId: 'missing', responses: { '404': {} } } },
        '/json': { get: { operationId: 'json', responses: { '201': json } } },
        '/empty': { get: { operationId: 'empty', responses: { '204': binary, '205': {} } } },
        '/head': { head: { operationId: 'head', responses: { '200': binary } } },
        '/events': {
          get: {
            operationId: 'events',
            responses: {
              '200': {
                content: { 'text/event-stream': {} },
              },
            },
          },
        },
      },
    });
    expect(
      compile(
        source,
        `
      import type { Api } ${callerImport}
      import type { ClientResponse } from '@setu-ts/sdk';
      type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends
        (<T>() => T extends B ? 1 : 2) ? true : false;
      type Result<K extends keyof Api> = Awaited<ReturnType<Api[K]>>;
      export const bare: Equal<Result<'bare'>, ClientResponse<unknown>> = true;
      export const missing: Equal<Result<'missing'>, ClientResponse<unknown>> = true;
      export const json: Equal<Result<'json'>, ClientResponse<unknown>> = true;
      export const empty: Equal<Result<'empty'>, ClientResponse<void>> = true;
      export const head: Equal<Result<'head'>, ClientResponse<void>> = true;
      export const events: Equal<Result<'events'>, ClientResponse<void>> = true;
      export const optional: Equal<Result<'empty'>['data'], void | undefined> = true;
    `,
      ),
    ).toEqual([]);
  });
});

describe('unsupported generated parameter and component shapes', () => {
  it.each([
    { name: 'record', in: 'query', schema: { type: 'object' } },
    { name: 'nested', in: 'query', schema: { type: 'array', items: { type: 'array' } } },
    { name: 'mixed', in: 'query', schema: { anyOf: [{ type: 'string' }, ref('Object')] } },
    { name: 'nullItems', in: 'query', schema: { type: 'array', items: { type: 'null' } } },
    { name: 'binary', in: 'header', schema: { type: 'string', format: 'binary' } },
    { name: 'headerList', in: 'header', schema: { type: 'array', items: { type: 'string' } } },
    { name: 'space', in: 'query', style: 'spaceDelimited', schema: { type: 'array' } },
    { name: 'pipe', in: 'query', style: 'pipeDelimited', schema: { type: 'array' } },
    { name: 'deep', in: 'query', style: 'deepObject', schema: {} },
    { name: 'style', in: 'query', style: 'matrix', schema: {} },
    { name: 'content', in: 'query', content: { 'application/json': {} } },
  ] satisfies SdkOpenApiParameter[])('refuses unsendable parameter $name', (parameter) => {
    const spec = document({ parameters: [parameter] }, { schemas: { Object: { type: 'object' } } });
    expect(() => generateOpenApiClient(spec)).toThrow(OpenApiCodegenError);
    expect(() => generateOpenApiClient(spec)).toThrow(
      expect.objectContaining({
        path: '/review',
        method: 'post',
        message: expect.stringContaining(parameter.name),
      }),
    );
  });

  it.each(['array', 'object'])('refuses a path %s schema', (type) => {
    const spec: SdkOpenApiDocument = {
      openapi: '3.1.0',
      paths: {
        '/a/{key}': {
          get: {
            operationId: 'read',
            parameters: [{ name: 'key', in: 'path', schema: { type } }],
          },
        },
      },
    };
    expect(() => generateOpenApiClient(spec)).toThrow(
      expect.objectContaining({
        path: '/a/{key}',
        method: 'get',
        message: expect.stringContaining('key'),
      }),
    );
  });

  it.each([
    ['missing', '#/components/parameters/Missing'],
    ['external', 'other.json#/components/parameters/Foo'],
    ['cycle', '#/components/parameters/Loop'],
  ])('refuses a %s reference with context', (kind, $ref) => {
    const spec = document(
      { parameters: [{ $ref }] },
      {
        parameters: { Loop: { $ref: '#/components/parameters/Loop' } },
      },
    );
    expect(() => generateOpenApiClient(spec)).toThrow(
      expect.objectContaining({
        path: '/review',
        method: 'post',
        message: expect.stringContaining(kind === 'cycle' ? 'Circular' : $ref),
      }),
    );
  });

  it.each([
    { requestBody: { $ref: '#/components/requestBodies/Request' } },
    { responses: { '204': { $ref: '#/components/responses/Response' } } },
  ] satisfies Omit<SdkOpenApiOperation, 'operationId'>[])(
    'refuses an unresolved body or response reference',
    (operation) => {
      expect(() => generateOpenApiClient(document(operation))).toThrow(
        expect.objectContaining({
          path: '/review',
          method: 'post',
          message: expect.stringMatching(/Request|Response/),
        }),
      );
    },
  );

  it('refuses path-item references', () => {
    const spec: SdkOpenApiDocument = {
      openapi: '3.1.0',
      paths: {
        '/review': { $ref: '#/components/pathItems/Review', get: { operationId: 'review' } },
      },
    };
    expect(() => generateOpenApiClient(spec)).toThrow(
      expect.objectContaining({
        path: '/review',
        method: 'get',
        message: expect.stringContaining('Review'),
      }),
    );
  });
});

describe('generated code for uncommon documents', () => {
  it('compiles a component that contains itself through additional properties', () => {
    const Json = {
      anyOf: [
        { type: 'string' },
        { type: 'array', items: ref('Json') },
        { type: 'object', additionalProperties: ref('Json') },
        {
          type: 'object',
          properties: { id: { type: 'string' } },
          additionalProperties: ref('Json'),
        },
      ],
    } satisfies SdkOpenApiSchema;
    const spec = document(
      { requestBody: { required: true, content: { 'application/json': { schema: ref('Json') } } } },
      { schemas: { Json } },
    );
    const caller = `
      import type { Api } ${callerImport}
      export const call = (api: Api) => api.review({ body: { deep: [{ deeper: 'x' }] } });
      // @ts-expect-error a number is not part of the schema
      export const wrong = (api: Api) => api.review({ body: { deep: [{ deeper: 1 }] } });
    `;
    expect(compile(generateOpenApiClient(spec), caller)).toEqual([]);
  });

  it('writes a map of objects the way a formatter leaves it', () => {
    const Labels = {
      type: 'object',
      additionalProperties: {
        type: 'object',
        required: ['text'],
        properties: { text: { type: 'string' } },
      },
    } satisfies SdkOpenApiSchema;
    const source = generateOpenApiClient(document({}, { schemas: { Labels } }));
    expect(source).toContain(
      "export type Labels = {\n  [key: string]: {\n    'text': string;\n  };\n};",
    );
    expect(compile(source)).toEqual([]);
  });

  it('takes any JSON value for a body documented without a schema', () => {
    const source = generateOpenApiClient(
      document({ requestBody: { required: true, content: { 'application/json': {} } } }),
    );
    expect(source).toContain('body: unknown');
    expect(source).toContain('json: ');
    expect(compile(source)).toEqual([]);
  });

  it('gives a header no date type and leaves a null header out', async () => {
    const source = generateOpenApiClient(
      document(
        {
          parameters: [
            { name: 'x-any', in: 'header', schema: {} },
            { name: 'x-null', in: 'header', schema: ref('Nullable') },
          ],
        },
        { schemas: { Nullable: { type: ['string', 'null'] } } },
      ),
    );
    const caller = `
      import type { Api } ${callerImport}
      export const call = (api: Api) => api.review({ xAny: 5n, xNull: null });
      // @ts-expect-error a header takes no date
      export const wrong = (api: Api) => api.review({ xAny: new Date() });
    `;
    expect(compile(source, caller)).toEqual([]);
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
    });
    const { createApi } = (await import(
      `data:text/javascript,${encodeURIComponent(outputText)}`
    )) as { createApi(client: unknown): { review(args: unknown): Promise<unknown> } };
    const sent: Headers[] = [];
    const client = createClient({
      baseUrl: 'https://example.test',
      fetch: (input, init) => {
        sent.push(new Request(input, init).headers);
        return Promise.resolve(new Response(null, { status: 204 }));
      },
    });
    await createApi(client).review({ xAny: 5n, xNull: null });
    expect(sent[0]!.get('x-any')).toBe('5');
    expect(sent[0]!.has('x-null')).toBe(false);
  });

  it('compiles operation and path names that TypeScript reserves', () => {
    const spec: SdkOpenApiDocument = {
      openapi: '3.1.0',
      paths: {
        '/a/{eval}/{undefined}': {
          get: {
            operationId: 'eval',
            parameters: [
              { name: 'eval', in: 'path', required: true, schema: { type: 'string' } },
              { name: 'undefined', in: 'path', required: true, schema: { type: 'string' } },
            ],
          },
        },
        '/b': { get: { operationId: 'undefined' } },
      },
    };
    expect(compile(generateOpenApiClient(spec))).toEqual([]);
  });

  it.each(['path', 'header'] as const)('refuses a %s style it cannot send', (where) => {
    const spec: SdkOpenApiDocument = {
      openapi: '3.1.0',
      paths: {
        '/a/{id}': {
          get: {
            operationId: 'styled',
            parameters: [
              { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
              { name: where === 'path' ? 'id' : 'x-id', in: where, required: true, style: 'label' },
            ].slice(where === 'path' ? 1 : 0) as SdkOpenApiParameter[],
          },
        },
      },
    };
    expect(() => generateOpenApiClient(spec)).toThrow(
      expect.objectContaining({
        path: '/a/{id}',
        method: 'get',
        message: expect.stringContaining(`Unsupported ${where} style 'label'`),
      }),
    );
  });

  it('calls a path whose first segment holds a colon', async () => {
    const id = { name: 'id', in: 'path', required: true, schema: { type: 'string' } } as const;
    const source = generateOpenApiClient({
      openapi: '3.1.0',
      paths: {
        '/items:batch': { get: { operationId: 'batch' } },
        '/{id}:cancel': { get: { operationId: 'cancel', parameters: [id] } },
      },
    });
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
    });
    const { createApi } = (await import(
      `data:text/javascript,${encodeURIComponent(outputText)}`
    )) as {
      createApi(client: unknown): {
        batch(): Promise<unknown>;
        cancel(id: string): Promise<unknown>;
      };
    };
    const urls: string[] = [];
    const client = createClient({
      baseUrl: 'https://example.test/v1',
      fetch: (input) => {
        urls.push(String(input));
        return Promise.resolve(new Response(null, { status: 204 }));
      },
    });
    await createApi(client).batch();
    await createApi(client).cancel('abc');
    expect(urls).toEqual([
      'https://example.test/v1/items:batch',
      'https://example.test/v1/abc:cancel',
    ]);
  });
});

describe('parameter schemas that share their parts', () => {
  /** `S1` to `S<depth>`, each naming the one before twice; counts how often a schema is read. */
  function sharedDocument(depth: number, leaf: SdkOpenApiSchema, wrap: 'anyOf' | 'allOf') {
    let reads = 0;
    const ref = (index: number) => ({ $ref: `#/components/schemas/S${index}` });
    const schemas: Record<string, SdkOpenApiSchema> = { S0: leaf };
    for (let index = 1; index <= depth; index++) {
      const arms = [ref(index - 1), ref(index - 1)];
      schemas[`S${index}`] = Object.defineProperty({} as SdkOpenApiSchema, wrap, {
        enumerable: true,
        get: () => {
          // Far above a linear walk and far below a doubling one, which would not end.
          if (++reads > depth * 100) throw new Error('schemas are read again and again');
          return arms;
        },
      });
    }
    const document: SdkOpenApiDocument = {
      openapi: '3.1.0',
      components: { schemas },
      paths: {
        '/x': {
          get: {
            operationId: 'x',
            parameters: [
              { name: 'plain', in: 'query', schema: ref(depth) },
              { name: 'list', in: 'query', schema: { type: 'array', items: ref(depth) } },
            ],
            responses: { 204: { description: 'done' } },
          },
        },
      },
    };
    return document;
  }

  const ANY = 'string | number | boolean | bigint | globalThis.Date';

  it.each([
    ['anyOf', { type: 'string' }, 'S50', 'S50[]'],
    ['allOf', { type: 'string' }, 'S50', 'S50[]'],
    ['anyOf', {}, ANY, `(${ANY})[]`],
    ['allOf', {}, ANY, `(${ANY})[]`],
  ] as const)('reads 50 levels of %s over %j once each', (wrap, leaf, plain, list) => {
    const source = generateOpenApiClient(sharedDocument(50, leaf, wrap));
    expect(source).toContain(`plain?: ${plain};`);
    expect(source).toContain(`list?: ${list};`);
  });

  it('still refuses a circle behind a shared part', () => {
    const document = sharedDocument(3, { $ref: '#/components/schemas/S2' }, 'anyOf');
    expect(() => generateOpenApiClient(document)).toThrow('Circular parameter schema');
  });
});
