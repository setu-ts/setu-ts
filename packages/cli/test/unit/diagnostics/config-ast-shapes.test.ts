import { describe, expect, it } from 'vitest';
import {
  loadConfigParser,
  parseConfigAst,
  parseFile,
  type ConfigParser,
  type ConfigParserLoader,
} from '../../../src/diagnostics/config-ast.ts';

/** A loader whose parser returns the given file, for shapes Babel itself never produces. */
function crafted(file: unknown): ConfigParserLoader {
  return () => Promise.resolve({ parse: (() => file) as unknown as ConfigParser['parse'] });
}

function throwing(error: unknown): ConfigParserLoader {
  return () =>
    Promise.resolve({
      parse: (() => {
        throw error;
      }) as unknown as ConfigParser['parse'],
    });
}

function program(...body: unknown[]): unknown {
  return { program: { type: 'Program', body }, comments: [] };
}

describe('parseFile', () => {
  it('returns the program and comments, or undefined for every parse failure', async () => {
    const parser = await loadConfigParser();
    const parsed = parseFile(parser, '// note\nconst value = 1;');
    expect(parsed?.program.type).toBe('Program');
    expect(parsed?.comments.map((comment) => comment.value)).toEqual([' note']);
    expect(parseFile(parser, 'const = ;')).toBeUndefined();
    expect(
      parseFile(parser, `const value = ${'['.repeat(500)}0${']'.repeat(500)};`),
    ).toBeUndefined();
  });

  it('reads a result with no program as unparsable and lets a defect propagate', async () => {
    expect(parseFile(await crafted({ program: null })(), '')).toBeUndefined();
    expect(parseFile(await crafted({ program: { type: 'Program', body: [] } })(), '')).toEqual({
      program: { type: 'Program', body: [] },
      comments: [],
    });
    const broken = await throwing(new TypeError('parser defect'))();
    expect(() => parseFile(broken, '')).toThrow('parser defect');
  });
});

describe('parseConfigAst failure boundary', () => {
  it('refuses a source over the budget before parsing', async () => {
    const ast = await parseConfigAst('const value = 1;', { usedBytes: 0, limitBytes: 1 });
    expect(ast.undecidable).toEqual({ reason: 'too-large', line: 1 });
  });

  it('places a syntax error without a location on line 1', async () => {
    const ast = await parseConfigAst('', undefined, throwing(new SyntaxError('no location')));
    expect(ast.undecidable).toEqual({ reason: 'could not parse: no location', line: 1 });
  });

  it('propagates a parser defect and a result with no program', async () => {
    await expect(
      parseConfigAst('', undefined, throwing(new TypeError('parser defect'))),
    ).rejects.toThrow('parser defect');
    await expect(parseConfigAst('', undefined, crafted({ program: null }))).rejects.toThrow(
      'Babel returned no program AST',
    );
  });
});

describe('parseConfigAst on shapes Babel 7 does not produce for a module', () => {
  it('stops at an ImportExpression and a with statement', async () => {
    for (const [node, reason] of [
      [
        { type: 'ImportExpression', source: { type: 'StringLiteral', value: './x.ts' } },
        'dynamic import(',
      ],
      [{ type: 'WithStatement', object: { type: 'Identifier', name: 'scope' } }, 'with'],
    ] as const) {
      const ast = await parseConfigAst('', undefined, crafted(program(node)));
      expect(ast.undecidable?.reason).toBe(reason);
    }
  });

  it('reads an import or re-export with no string source as no framework import', async () => {
    const ast = await parseConfigAst(
      '',
      undefined,
      crafted(
        program(
          {
            type: 'ImportDeclaration',
            source: { type: 'Identifier', name: 'dynamic' },
            specifiers: [{ type: 'ImportSpecifier' }],
          },
          { type: 'ExportAllDeclaration' },
        ),
      ),
    );
    expect(ast.undecidable).toBeUndefined();
    expect(ast.factoryCalls).toEqual([]);
    expect(ast.reexportedCreateApp).toBeUndefined();
  });

  it('reads a bare identifier at the root as a reference', async () => {
    const ast = await parseConfigAst(
      '',
      undefined,
      crafted({ program: { type: 'Identifier', name: 'app' } }),
    );
    expect(ast.references.has('app')).toBe(true);
  });
});

describe('parseConfigAst reference and binding positions', () => {
  it('records references, not bindings, labels or property names', async () => {
    const ast = await parseConfigAst(
      [
        "import { cache } from '@setu-ts/cache-plugin/zod';",
        'const options = { 1: first, [key]: second, ...rest, plain: third };',
        'const { name: alias, [picked]: value } = options;',
        'export const { exported } = options;',
        'outer: for (;;) { if (value) continue outer; break outer; }',
        'class Holder {}',
        'try { run(); } catch (failure) { report(); }',
        'declare function declared(): void;',
        'getFactory()();',
      ].join('\n'),
    );
    expect(ast.undecidable).toBeUndefined();
    expect(ast.imports.has('cache')).toBe(true);
    for (const name of ['first', 'key', 'second', 'rest', 'third', 'picked', 'options', 'value'])
      expect(ast.references.has(name), name).toBe(true);
    for (const name of ['plain', 'alias', 'outer', 'Holder', 'failure', 'declared'])
      expect(ast.references.has(name), name).toBe(false);
    expect(ast.calls.has('getFactory')).toBe(true);
  });

  it('reads a waitUntil key in an object or a type literal as a Workers config', async () => {
    for (const source of [
      'const env = { waitUntil: schedule };',
      'const env: { waitUntil: Schedule } = load();',
      'const env = { _waitUntil: schedule };',
    ])
      expect((await parseConfigAst(source)).workers, source).toBe(true);
    expect((await parseConfigAst('const env = { [waitUntil]: schedule };')).workers).toBe(false);
  });
});

describe('parseConfigAst createApp re-exports', () => {
  const reexport = "\nexport * from './elsewhere.ts';";

  it('ignores export * when the config itself binds createApp', async () => {
    for (const declaration of [
      'const [createApp] = factories();',
      'const [...createApp] = factories();',
      'const [createApp = fallback] = factories();',
      'const { createApp } = factories();',
      'const { nested: { createApp } } = factories();',
      'const { ...createApp } = factories();',
      'function createApp() {}',
      'class createApp {}',
      'declare function createApp(): void;',
      'export function createApp() {}',
      'export default function createApp() {}',
      "import { createApp } from './local.ts';",
    ]) {
      const ast = await parseConfigAst(`${declaration}${reexport}`);
      expect(ast.reexportedCreateApp, declaration).toBeUndefined();
    }
    for (const declaration of [
      'const [other] = factories();',
      'export default function () {}',
      'let later;',
    ])
      expect(
        (await parseConfigAst(`${declaration}${reexport}`)).reexportedCreateApp,
        declaration,
      ).toEqual({
        specifier: './elsewhere.ts',
        line: 2,
      });
  });

  it('keeps the first re-export and skips type-only and namespace forms', async () => {
    for (const [source, expected] of [
      ["export * from './a.ts';\nexport * from './b.ts';", { specifier: './a.ts', line: 1 }],
      // An explicit createApp export wins over an export *, as at run time.
      [
        "export * from './a.ts';\nexport { createApp } from './b.ts';",
        { specifier: './b.ts', line: 2 },
      ],
      [
        "function makeApp() {}\nexport { makeApp as createApp };\nexport * from './a.ts';",
        undefined,
      ],
      // An imported binding exported as createApp, aliased or not, wherever the import sits.
      [
        "import { makeApp } from './app.ts';\nexport { makeApp as createApp };",
        { specifier: './app.ts', line: 2 },
      ],
      [
        "import app from './app.ts';\nexport { app as createApp };",
        { specifier: './app.ts', line: 2 },
      ],
      ["export { x as 'createApp' } from './a.ts';", { specifier: './a.ts', line: 1 }],
      ["export * as createApp from './a.ts';", undefined],
      ["export type { createApp } from './a.ts';", undefined],
      ["export { type createApp } from './a.ts';", undefined],
      ["export type * from './a.ts';", undefined],
      ["import type { createApp } from './a.ts';\nexport { createApp };", undefined],
      ["import { type createApp } from './a.ts';\nexport { createApp };", undefined],
      [
        "export { createApp };\nimport { createApp } from './a.ts';",
        { specifier: './a.ts', line: 1 },
      ],
      ['function createApp() {}\nexport { createApp };', undefined],
    ] as const)
      expect((await parseConfigAst(source)).reexportedCreateApp, source).toEqual(expected);
  });
});
