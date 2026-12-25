/**
 * A schema that refers to itself, in every shape and at every site: each
 * reference in the document resolves, and the generated client compiles.
 */
import { join } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { z } from 'zod-v4';
import type { ZodType } from 'zod-v4';
import type { RouteInfo } from '@setu-ts/common';
import { OpenApiGenerator } from '../../src/index.ts';
import type { OpenApiDocument } from '../../src/index.ts';
import { generateOpenApiClient } from '../../../sdk/src/codegen/openapi-codegen.ts';
import type { SdkOpenApiDocument } from '../../../sdk/src/codegen/openapi-types.ts';
import { brokenReferences } from '../fixtures/document-references.ts';

type Meta = { id: string } | { title: string };
const n = z.string();

/** An object whose `sub` property is made from the object itself. */
const recursive =
  (sub: (self: ZodType) => ZodType, make: typeof z.strictObject | typeof z.object) =>
  (meta: Meta): ZodType => {
    const self: ZodType = make({
      n,
      get sub(): ZodType {
        return sub(self);
      },
    }).meta(meta);
    return self;
  };

const shapes: Record<string, (meta: Meta) => ZodType> = {
  array: recursive((self) => z.array(self), z.strictObject),
  optional: recursive((self) => self.optional(), z.strictObject),
  nullable: recursive((self) => self.nullable(), z.strictObject),
  'optional nullable': recursive((self) => self.nullable().optional(), z.strictObject),
  record: recursive((self) => z.record(z.string(), self), z.strictObject),
  tuple: recursive((self) => z.tuple([n, self.nullable()]), z.strictObject),
  union: recursive((self) => z.union([n, self]), z.strictObject),
  'lazy array': recursive((self) => z.lazy(() => z.array(self)), z.strictObject),
  'array of a described copy': recursive((self) => z.array(self.describe('child')), z.strictObject),
  'array in an open object': recursive((self) => z.array(self), z.object),
  'optional in an open object': recursive((self) => self.optional(), z.object),
  mutual: (meta) => {
    const other: ZodType = z.strictObject({
      get back(): ZodType {
        return self.optional();
      },
    });
    const self: ZodType = z.strictObject({ n, other: z.lazy(() => other.optional()) }).meta(meta);
    return self;
  },
  'shared child': (meta) => {
    const leaf = z.strictObject({ at: n });
    const self: ZodType = z
      .strictObject({
        first: leaf,
        last: leaf,
        get sub(): ZodType {
          return z.array(self);
        },
      })
      .meta(meta);
    return self;
  },
};

const get = (path: string, schema: unknown): RouteInfo => ({
  method: 'GET',
  path,
  definition: { handler: (ctx) => ctx.response.send(), schema: { response: { 200: schema } } },
});
const post = (path: string, body: unknown): RouteInfo => ({
  method: 'POST',
  path,
  definition: { handler: (ctx) => ctx.response.send(), schema: { body } },
});

const uses: Record<string, (schema: ZodType) => RouteInfo[]> = {
  'whole, once': (s) => [get('/a', s)],
  'whole, twice': (s) => [get('/a', s), get('/b', s)],
  'whole and nested': (s) => [get('/a', s), get('/b', z.strictObject({ c: s }))],
  'whole and in a list of an object': (s) => [
    get('/a', s),
    get('/b', z.strictObject({ c: z.array(s) })),
  ],
  'whole and as a list': (s) => [get('/a', s), get('/b', z.array(s))],
  nested: (s) => [get('/a', z.strictObject({ c: s }))],
  'as a list': (s) => [get('/a', z.array(s))],
  'body and response': (s) => [post('/a', s), get('/b', s)],
  'whole and as a described copy': (s) => [get('/a', s), get('/b', s.describe('copy'))],
  'as a described copy': (s) => [get('/a', s.describe('copy'))],
};

/** The compiler's complaints about each source, by name. */
function compile(sources: ReadonlyMap<string, string>): string[] {
  const files = new Map(
    [...sources].map(([name, text]) => [join(import.meta.dirname, `${name}.ts`), text]),
  );
  const options: ts.CompilerOptions = {
    noEmit: true,
    strict: true,
    target: ts.ScriptTarget.ES2024,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowImportingTsExtensions: true,
    skipLibCheck: true,
    lib: ['lib.es2024.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'],
    types: [],
    paths: { '@setu-ts/sdk': [join(import.meta.dirname, '../../../sdk/src/index.ts')] },
  };
  const host = ts.createCompilerHost(options);
  const { readFile, fileExists, getSourceFile } = host;
  host.fileExists = (file) => files.has(file) || fileExists(file);
  host.readFile = (file) => files.get(file) ?? readFile(file);
  host.getSourceFile = (file, version) => {
    const text = files.get(file);
    return text === undefined
      ? getSourceFile(file, version)
      : ts.createSourceFile(file, text, version, true);
  };
  const program = ts.createProgram([...files.keys()], options, host);
  return [...files.keys()].flatMap((file) =>
    [
      ...program.getSyntacticDiagnostics(program.getSourceFile(file)),
      ...program.getSemanticDiagnostics(program.getSourceFile(file)),
    ].map(({ messageText }) => `${file}: ${ts.flattenDiagnosticMessageText(messageText, ' ')}`),
  );
}

describe('a schema that refers to itself', () => {
  const rows = Object.entries(shapes).flatMap(([shape, make]) =>
    Object.entries(uses).flatMap(([use, routes]) =>
      [{ id: 'Cat' }, { title: 'A cat' }].map((meta) => ({
        name: `${shape}, ${use}, ${'id' in meta ? 'with' : 'without'} an id`,
        document: (): OpenApiDocument =>
          new OpenApiGenerator({ title: 't', version: '1' }).generate(routes(make(meta))),
      })),
    ),
  );

  it('has a row for each shape, use and kind of name', () => {
    expect(rows).toHaveLength(260);
  });

  it.each(rows)('has no broken reference: $name', ({ document }) => {
    expect(brokenReferences(document())).toEqual([]);
  });

  it('generates clients that compile', () => {
    const sources = new Map(
      rows.map(({ document }, index) => [
        `client-${index}`,
        generateOpenApiClient(document() as unknown as SdkOpenApiDocument),
      ]),
    );
    expect(compile(sources)).toEqual([]);
  }, 60_000);
});
