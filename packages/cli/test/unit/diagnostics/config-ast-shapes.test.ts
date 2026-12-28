import { describe, expect, it } from 'vitest';
import {
  loadConfigParser,
  parseConfigAst,
  parseFile,
  type ConfigParser,
  type ConfigParserLoader,
} from '../../../src/diagnostics/config-ast.ts';

import { indexConfigBindings } from '../../../src/diagnostics/config-bindings.ts';
import { findDelegatedCreateApp } from '../../../src/diagnostics/delegated-create-app.ts';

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

describe('parseConfigAst createApp built by another module', () => {
  it.each([
    'const build = kernel.createApplication;\nexport const createApp = () => build();',
    'const { createApplication } = kernel;\nexport const createApp = () => createApplication();',
  ])('does not take a builder read from its namespace for another module: %s', async (body) => {
    const source = `import * as kernel from '@setu-ts/kernel';\n${body}`;
    expect((await parseConfigAst(source)).delegatedCreateApp).toBeUndefined();
  });

  const BUILD = "import { build } from './src/app.ts';\n";
  const delegated = async (source: string) => (await parseConfigAst(source)).delegatedCreateApp;

  it.each([
    ['export const createApp = build;', 'a createApp that is build from ./src/app.ts'],
    ['const createApp = build;\nexport { createApp };', 'that is build from ./src/app.ts'],
    ['const start = build;\nexport const createApp = start as Factory;', 'that is build from'],
    ['export const createApp = build.createApp;', 'that is build from ./src/app.ts'],
    ['export default build;', 'a default export of build from ./src/app.ts but no export named'],
  ])('reads an alias as the whole application: %s', async (body, reason) => {
    const found = await delegated(BUILD + body);
    expect(found?.reason).toContain(reason);
    expect(found?.whole).toBe(true);
  });

  it.each([
    'export function createApp() { return build(); }',
    'export async function createApp() { return await build(); }',
    'export const createApp = () => build();',
    'export const createApp = async () => (await build())!;',
    'export const createApp = async function () { const app = await build(); app.register(A()); return app; };',
    'export async function createApp() { let app; app = await build(); return app; }',
    'export async function createApp() { const { app } = await build(); return app; }',
    'export async function createApp() { const [first, ...rest] = await build(); return rest; }',
    'export async function createApp() { const { app = other } = await build(); return app; }',
    'export function createApp() { if (dev) { return build(); } return createApplication(); }',
    'export function createApp() { return dev ? createApplication() : build(); }',
    'export function createApp() { return cached ?? build(); }',
    'function compose() { return build(); }\nexport function createApp() { return compose(); }',
    'const compose = () => build();\nexport { compose as createApp };',
    'export function createApp() { return build.create(); }',
    'export async function createApp() { const built = await build(); return built.app; }',
    'export async function createApp() { return (await build()).app; }',
    'export function createApp() { return build().then((app) => app); }',
  ])('reads a returned call: %s', async (body) => {
    const found = await delegated(BUILD + body);
    expect(found).toEqual({
      reason: 'a createApp that returns build() from ./src/app.ts',
      line: expect.any(Number) as number,
      whole: false,
    });
  });

  it('names the returned value, its line and a default export', async () => {
    expect(await delegated(`${BUILD}export function createApp() {\n  return build;\n}`)).toEqual({
      reason: 'a createApp that returns build from ./src/app.ts',
      line: 3,
      whole: false,
    });
    expect((await delegated(`${BUILD}export default () => build();`))?.reason).toBe(
      'a default export of build() from ./src/app.ts but no export named createApp (plugin commands load only that name)',
    );
  });

  it.each([
    // The framework composes; the configuration is what calls it.
    `import { createRestApp } from '@setu-ts/rest-starter';\nexport function createApp() { return createRestApp({}); }`,
    `import { createRestApp } from '@setu-ts/rest-starter';\nexport const createApp = createRestApp;`,
    // Used on the way, not returned.
    `${BUILD}export function createApp() { const app = createApplication(); build(app); return app; }`,
    `${BUILD}export function createApp() { const app = createApplication({ plugins: build() }); return app; }`,
    // A nested function's result, a name defined by itself, and nothing returned.
    `${BUILD}export function createApp() { const later = () => build(); return createApplication(later); }`,
    `${BUILD}export function createApp() { let app = app ?? app; return app; }`,
    `${BUILD}export function createApp() { return; }`,
    `${BUILD}export function other() { return build(); }`,
    // A named export decides, whatever the default is.
    `${BUILD}export default build;\nexport function createApp() { return createApplication(); }`,
    `${BUILD}export function createApp() { return createApplication().start(); }`,
    `${BUILD}export function createApp() { const own = { app: createApplication() }; return own.app; }`,
    `${BUILD}export function createApp() { return (() => 1)(); }`,
    'export let createApp;',
  ])('leaves a configuration that composes its own application alone: %s', async (source) => {
    expect(await delegated(source)).toBeUndefined();
  });

  it.each([
    'let app; function write() { app = build(); } export function createApp() { return app; }',
    'let app = build(); export function createApp() { return (app &&= own()); }',
    'let app; export function createApp() { return (app ||= build()); }',
    'let app; export function createApp() { return (app = build()); }',
    'let app; const get = () => app; export function createApp() { app ??= build(); return get(); }',
    'let app; function put() { app = build(); } export { app as createApp };',
  ])('follows assignments that supply the application: %s', async (body) => {
    expect((await delegated(BUILD + body))?.reason).toContain('build() from ./src/app.ts');
  });

  it.each([
    'function other(app) { app = build(); }',
    'function other() { var app; function nested() { app = build(); } }',
    'function other() { function app() {} app = build(); }',
    'class Example { constructor(private app: unknown) { app = build(); } }',
    'class Example { static { var app; app = build(); } }',
    'function other() { class app {} app = build(); }',
    'function other() { { const app = 1; app = build(); } }',
    'function other() { try {} catch (app) { app = build(); } }',
  ])('keeps assignments to shadowing names local: %s', async (body) => {
    const source = BUILD + `let app = own(); ${body} export function createApp() { return app; }`;
    expect(await delegated(source)).toBeUndefined();
    expect((await delegated(source.replace('app = own()', 'app = build()')))?.reason).toContain(
      'build()',
    );
  });

  it('reads a shared assignment list only once across many returns', async () => {
    const assignments = Array.from(
      { length: 16_000 },
      (_, i) => `function assign${i}(flag) { if (flag) app = own(); }\n`,
    );
    const source =
      BUILD +
      'let app;\n' +
      assignments.join('') +
      `export function createApp() { ${'if (flag) return app;'.repeat(9_000)} return build(); }`;
    const parser = await loadConfigParser();
    const parsed = parseFile(parser, source)!;
    const index = indexConfigBindings(parsed.program);
    const app = index.top.get('app')!;
    let reads = 0;
    const counted = {
      ...app,
      values: new Proxy(app.values, {
        get(target, property): unknown {
          if (typeof property === 'string' && /^[0-9]+$/.test(property)) reads++;
          return Reflect.get(target, property);
        },
      }),
    };
    const bindings = new Map(index.bindings);
    for (const [node, binding] of bindings) if (binding === app) bindings.set(node, counted);

    expect(findDelegatedCreateApp(parsed.program, { ...index, bindings })?.reason).toContain(
      'build() from ./src/app.ts',
    );
    expect(reads).toBe(assignments.length);
  }, 15_000);

  it('reads a long chain of reused names once', async () => {
    const chain = Array.from({ length: 200 }, (_, i) => `const a${i + 1} = a${i} ?? a${i};`);
    const source = `const a0 = 1;\n${chain.join('\n')}\nexport const createApp = a200;`;
    expect(await delegated(source)).toBeUndefined();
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
