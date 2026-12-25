/**
 * Unit tests for import bindings, module exports and relative-import
 * candidate resolution.
 *
 * @module
 */
import { transformSync } from 'esbuild';
import { describe, expect, it } from 'vitest';
import type { AstNode } from '../../../src/diagnostics/ast.ts';
import { loadConfigParser, parseFile } from '../../../src/diagnostics/config-ast.ts';
import {
  moduleExports,
  resolveCandidates,
  valueImports,
} from '../../../src/diagnostics/import-bindings.ts';

/**
 * Namespace shapes and whether esbuild emits `X` for each, checked against
 * esbuild's own output in the conformance test below.
 */
const NAMESPACE_SHAPES: readonly { name: string; source: string; emits: boolean }[] = [
  { name: 'a value', source: 'export namespace X { export const a = 1; }', emits: true },
  {
    name: 'a dotted name',
    source: 'export namespace X.Inner { export function f() {} }',
    emits: true,
  },
  { name: 'a local value', source: 'export namespace X { const hidden = 1; }', emits: true },
  {
    name: 'an emitting nested namespace',
    source: 'export namespace X { export namespace Inner { export const y = 1; } }',
    emits: true,
  },
  { name: 'a const enum', source: 'export namespace X { export const enum E { A } }', emits: true },
  {
    name: 'an exported declare const',
    source: 'export namespace X { export declare const z: number; }',
    emits: true,
  },
  {
    name: 'an exported declare function',
    source: 'export namespace X { export declare function f(): void; }',
    emits: true,
  },
  {
    name: 'an exported declare class',
    source: 'export namespace X { export declare class C {} }',
    emits: true,
  },
  {
    name: 'an exported import alias',
    source: "import * as M from './m';\nexport namespace X { export import Y = M.a; }",
    emits: true,
  },
  {
    name: 'types only',
    source: 'export namespace X { export interface I {} export type T = I; }',
    emits: false,
  },
  {
    name: 'a type-only export list',
    source: 'export namespace X { interface Shape {} export type { Shape }; }',
    emits: false,
  },
  {
    name: 'a local declare only',
    source: 'export namespace X { declare const z: number; }',
    emits: false,
  },
  {
    name: 'an exported declare namespace',
    source: 'export namespace X { export declare namespace F {} }',
    emits: false,
  },
  {
    name: 'a local import alias only',
    source: "import * as M from './m';\nexport namespace X { import Y = M.a; }",
    emits: false,
  },
  {
    name: 'a nested namespace of types',
    source: 'export namespace X { export namespace Inner { interface J {} } }',
    emits: false,
  },
  { name: 'an empty body', source: 'export namespace X {}', emits: false },
  {
    name: 'a dotted name holding types only',
    source: 'export namespace X.Y { interface A {} }',
    emits: true,
  },
  {
    name: 'a local dotted namespace with an empty body',
    source: 'export namespace X { namespace Y.Z {} }',
    emits: true,
  },
  {
    name: 'an exported declare dotted namespace',
    source: 'export namespace X { export declare namespace Y.Z {} }',
    emits: false,
  },
  {
    name: 'an exported function signature without a body',
    source: 'export namespace X { export function f(): void; }',
    emits: false,
  },
  {
    name: 'a local function signature without a body',
    source: 'export namespace X { function f(): void; }',
    emits: false,
  },
  {
    name: 'a local nested namespace of types',
    source: 'export namespace X { namespace I { interface J {} } }',
    emits: false,
  },
  {
    name: 'a local nested namespace with a value',
    source: 'export namespace X { namespace I { export const y = 1; } }',
    emits: true,
  },
  {
    name: 'a declare namespace',
    source: 'export declare namespace X { const w: number; }',
    emits: false,
  },
];

async function programOf(source: string): Promise<AstNode> {
  const parsed = parseFile(await loadConfigParser(), source);
  if (parsed === undefined) throw new Error(`expected the source to parse:\n${source}`);
  return parsed.program;
}

describe('valueImports', () => {
  it('lists value imports per specifier kind and skips type-only imports', async () => {
    const program = await programOf(
      "import Default from './default.ts';\n" +
        "import * as Namespace from './namespace.ts';\n" +
        'import { Named, Renamed as Alias, "string-name" as StringAlias } from \'./named.ts\';\n' +
        "import type { TypeOnly } from './type-only.ts';\n" +
        "import type DefaultType from './default-type.ts';\n" +
        "import type * as NamespaceType from './namespace-type.ts';\n" +
        "import { type InlineType, Kept } from './mixed.ts';\n",
    );
    expect(valueImports(program)).toEqual([
      { specifier: './default.ts', local: 'Default', imported: 'default' },
      { specifier: './namespace.ts', local: 'Namespace' },
      { specifier: './named.ts', local: 'Named', imported: 'Named' },
      { specifier: './named.ts', local: 'Alias', imported: 'Renamed' },
      { specifier: './named.ts', local: 'StringAlias', imported: 'string-name' },
      { specifier: './mixed.ts', local: 'Kept', imported: 'Kept' },
    ]);
  });

  it('ignores malformed or unknown import nodes', () => {
    const program: AstNode = {
      type: 'Program',
      body: [
        {
          type: 'ImportDeclaration',
          source: { type: 'Identifier', name: 'not-string' },
          specifiers: [],
        },
        {
          type: 'ImportDeclaration',
          importKind: 'value',
          source: { type: 'StringLiteral', value: './m.ts' },
          specifiers: [
            { type: 'ImportSpecifier', imported: { type: 'Identifier', name: 'a' }, local: {} },
            {
              type: 'ImportSpecifier',
              imported: { type: 'StringLiteral', value: 42 },
              local: { type: 'Identifier', name: 'b' },
            },
            {
              type: 'ImportSpecifier',
              importKind: 'type',
              imported: { type: 'Identifier', name: 'c' },
              local: { type: 'Identifier', name: 'C' },
            },
            { type: 'OtherSpecifier', local: { type: 'Identifier', name: 'D' } },
          ],
        },
      ],
    };
    expect(valueImports(program)).toEqual([]);
  });
});

describe('moduleExports', () => {
  it('collects every own value declaration and ignores type declarations', async () => {
    const program = await programOf(
      'export const a = 1;\n' +
        'export let b = 2;\n' +
        'export var c = 3;\n' +
        'export function d() {}\n' +
        'export class E {}\n' +
        'export enum F { X }\n' +
        'const local = 1;\n' +
        'export { local };\n' +
        'export { local as renamed };\n' +
        'export default function g() {}\n' +
        'export const { p, q: r, nested: { s }, t = 1 } = obj;\n' +
        'export const [u, ...rest] = list;\n' +
        'export interface Shape { x: number }\n' +
        'export type Alias = Shape;\n',
    );
    const exports = moduleExports(program);
    expect([...exports.declared].sort()).toEqual([
      'E',
      'F',
      'a',
      'b',
      'c',
      'd',
      'default',
      'local',
      'p',
      'r',
      'renamed',
      'rest',
      's',
      't',
      'u',
    ]);
    expect(exports.reExports).toEqual([]);
  });

  it('collects an exported import alias and skips a local one', async () => {
    const program = await programOf(
      'export namespace Runtime { export const x = 1; }\n' +
        'export import Alias = Runtime.x;\n' +
        'import Local = Runtime.x;\n',
    );
    expect([...moduleExports(program).declared].sort()).toEqual(['Alias', 'Runtime']);
  });

  it.each(NAMESPACE_SHAPES)(
    'agrees with esbuild on whether a namespace is exported: $name',
    async ({ source, emits }) => {
      const ours = moduleExports(await programOf(source)).declared.has('X');
      const emitted = transformSync(source, { loader: 'ts', format: 'esm' }).code;
      const theirs = moduleExports(await programOf(emitted)).declared.has('X');
      expect({ ours, theirs }).toEqual({ ours: emits, theirs: emits });
    },
  );

  it('collects a default export of a local value', async () => {
    const program = await programOf('const localDefault = 1;\nexport default localDefault;\n');
    const exports = moduleExports(program);
    expect([...exports.declared]).toEqual(['default']);
    expect(exports.reExports).toEqual([]);
  });

  it('collects every value re-export form and skips type-only ones', async () => {
    const program = await programOf(
      "export { a as b } from './named.ts';\n" +
        "export * from './star.ts';\n" +
        "export * as ns from './ns.ts';\n" +
        'export { "str" as strOut } from \'./str.ts\';\n' +
        "export { type OnlyType } from './type-specifier.ts';\n" +
        "export type { Typed } from './typed.ts';\n" +
        "export type * from './typed-star.ts';\n" +
        "export type * as TypedNs from './typed-ns.ts';\n" +
        "import { imported as localA } from './local-named.ts';\n" +
        "import defaultImported from './local-default.ts';\n" +
        "import * as localNs from './local-ns.ts';\n" +
        "import type { OnlyType } from './type-only.ts';\n" +
        'export { localA as reLocal };\n' +
        'export { defaultImported as reDefault };\n' +
        'export { localNs as reNs };\n' +
        'export { OnlyType as TypeOnlyOut };\n' +
        'export default defaultImported;\n',
    );
    const exports = moduleExports(program);
    expect(exports.declared).toEqual(new Set());
    expect(exports.reExports).toEqual([
      { specifier: './named.ts', exported: 'b', imported: 'a' },
      { specifier: './star.ts' },
      { specifier: './ns.ts', exported: 'ns' },
      { specifier: './str.ts', exported: 'strOut', imported: 'str' },
      { specifier: './local-named.ts', exported: 'reLocal', imported: 'imported' },
      { specifier: './local-default.ts', exported: 'reDefault', imported: 'default' },
      { specifier: './local-ns.ts', exported: 'reNs' },
      { specifier: './local-default.ts', exported: 'default', imported: 'default' },
    ]);
  });

  it('re-exports a defaulted namespace import as a namespace target', async () => {
    const program = await programOf("import * as ns from './ns.ts';\nexport default ns;\n");
    const exports = moduleExports(program);
    expect(exports.declared).toEqual(new Set());
    expect(exports.reExports).toEqual([{ specifier: './ns.ts', exported: 'default' }]);
  });

  it('skips a default export of a type-only import', async () => {
    const program = await programOf("import type { T } from './t.ts';\nexport default T;\n");
    const exports = moduleExports(program);
    expect(exports.declared).toEqual(new Set());
    expect(exports.reExports).toEqual([]);
  });

  it('ignores malformed or unknown export and import nodes', () => {
    const program: AstNode = {
      type: 'Program',
      body: [
        {
          type: 'ImportDeclaration',
          source: { type: 'Identifier', name: 'bad' },
          specifiers: [
            { type: 'ImportDefaultSpecifier', local: { type: 'Identifier', name: 'D' } },
            { type: 'ImportNamespaceSpecifier', local: { type: 'Identifier', name: 'N' } },
            {
              type: 'ImportSpecifier',
              imported: { type: 'Identifier', name: 'A' },
              local: { type: 'Identifier', name: 'A' },
            },
            { type: 'ImportSpecifier', imported: { type: 'Identifier', name: 'B' } },
            {
              type: 'ImportSpecifier',
              imported: { type: 'Identifier', name: 'C' },
              local: { type: 'Identifier', name: 'C' },
              importKind: 'type',
            },
            { type: 'OtherSpecifier', local: { type: 'Identifier', name: 'O' } },
          ],
        },
        {
          type: 'ExportNamedDeclaration',
          source: { type: 'StringLiteral', value: './m.ts' },
          specifiers: [
            {
              type: 'ExportSpecifier',
              exported: { type: 'StringLiteral', value: 'str' },
              local: { type: 'StringLiteral', value: 'orig' },
            },
            {
              type: 'ExportSpecifier',
              exported: { type: 'Identifier', name: 'missing' },
              local: { type: 'Identifier', name: 'x' },
            },
            {
              type: 'ExportSpecifier',
              exportKind: 'type',
              exported: { type: 'Identifier', name: 'T' },
              local: { type: 'Identifier', name: 'T' },
            },
            { type: 'ExportSpecifier' },
            { type: 'OtherSpecifier' },
          ],
        },
        {
          type: 'ExportNamedDeclaration',
          source: { type: 'StringLiteral', value: './n.ts' },
          specifiers: [{ type: 'ExportSpecifier', exported: { type: 'Identifier', name: 'out' } }],
        },
        { type: 'ExportAllDeclaration' },
        { type: 'ExportAllDeclaration', source: { type: 'Identifier', name: 'bad' } },
        {
          type: 'ExportAllDeclaration',
          source: { type: 'StringLiteral', value: './star.ts' },
          exported: { type: 'StringLiteral', value: 'ns-str' },
        },
        {
          type: 'ExportNamedDeclaration',
          source: { type: 'StringLiteral', value: './decl.ts' },
          declaration: {
            type: 'VariableDeclaration',
            declarations: [{ type: 'VariableDeclarator', id: { type: 'Identifier', name: 'x' } }],
          },
        },
        {
          type: 'ExportNamedDeclaration',
          declaration: { type: 'FunctionDeclaration' },
        },
        { type: 'ExportDefaultDeclaration', exportKind: 'type' },
        { type: 'ExportDefaultDeclaration' },
      ],
    };
    const exports = moduleExports(program);
    expect([...exports.declared].sort()).toEqual(['default', 'x']);
    expect(exports.reExports).toEqual([
      { specifier: './m.ts', exported: 'str', imported: 'orig' },
      { specifier: './m.ts', exported: 'missing', imported: 'x' },
      { specifier: './star.ts', exported: 'ns-str' },
    ]);
  });
});

describe('resolveCandidates', () => {
  it.each([
    ['', './src/x.ts', ['src/x.ts']],
    ['', './src/x.tsx', ['src/x.tsx']],
    ['', './src/x.mts', ['src/x.mts']],
    ['', './src/x.cts', ['src/x.cts']],
    ['', './src/x.js', ['src/x.ts', 'src/x.tsx']],
    ['', './src/x.jsx', ['src/x.tsx']],
    ['', './src/x.mjs', ['src/x.mts']],
    ['', './src/x.cjs', ['src/x.cts']],
    ['', './src/x', ['src/x.ts', 'src/x.tsx', 'src/x/index.ts', 'src/x/index.tsx']],
    ['src/plugins/a.ts', './b.ts', ['src/plugins/b.ts']],
    ['src/plugins/a.ts', '../b.ts', ['src/b.ts']],
    ['', './src/./other/../x.ts', ['src/x.ts']],
    ['a.ts', '../x.ts', []],
    ['', '../x.ts', []],
    ['src/a.ts', '../../x.ts', []],
    ['', '@app/x.ts', []],
    ['', '/abs/x.ts', []],
    ['', 'file:///x.ts', []],
    ['', '#internal', []],
    ['', '.', []],
    ['', '..', []],
    ['', './', []],
    ['', './/', []],
    ['', './a//b.ts', ['a/b.ts']],
  ] as const)('resolves %s from %s to %j', (fromFile, specifier, expected) => {
    expect(resolveCandidates(fromFile, specifier)).toEqual(expected);
  });
});
