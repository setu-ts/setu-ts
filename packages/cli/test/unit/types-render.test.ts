import type { HttpMethod, RouteInfo } from '@setu-ts/common';
import { resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';

import { generateTypesFile, renderRouteNames, TYPES_MARKER } from '../../src/types/render.ts';

/** One registered route, as the router lists it. */
const route = (path: string, name?: string, method: HttpMethod = 'GET'): RouteInfo => ({
  method,
  path,
  definition: {
    handler: (ctx) => ctx.response.json({}),
    ...(name === undefined ? {} : { name }),
  },
});

const REPOSITORY = resolve(import.meta.dirname, '../../../..');

/** Type-checks the files together under the repository's own compiler settings. */
function typeErrors(files: Readonly<Record<string, string>>): readonly string[] {
  const config = ts.getParsedCommandLineOfConfigFile(
    resolve(REPOSITORY, 'tsconfig.check.json'),
    { types: ['node'] },
    { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} },
  )!;
  const sources = new Map(
    Object.entries(files).map(([name, text]) => [resolve(import.meta.dirname, name), text]),
  );
  const host = ts.createCompilerHost(config.options);
  const { fileExists, readFile, getSourceFile } = host;
  host.fileExists = (path) => sources.has(path) || fileExists(path);
  host.readFile = (path) => sources.get(path) ?? readFile(path);
  host.getSourceFile = (path, options, ...rest) =>
    sources.has(path)
      ? ts.createSourceFile(path, sources.get(path)!, options)
      : getSourceFile(path, options, ...rest);
  const program = ts.createProgram([...sources.keys()], config.options, host);
  return [...sources.keys()].flatMap((path) =>
    program.getSemanticDiagnostics(program.getSourceFile(path)).map((problem) => {
      const line = problem.file!.getLineAndCharacterOfPosition(problem.start!).line + 1;
      return `${line}: ${ts.flattenDiagnosticMessageText(problem.messageText, ' ')}`;
    }),
  );
}

describe('renderRouteNames', () => {
  it('writes the named routes in name order', () => {
    const routes = [route('/z/:id', 'z'), route('/plain'), route('/B', 'B'), route('/a', 'a')];
    expect(renderRouteNames(routes, 'node')).toBe(
      [
        TYPES_MARKER,
        'export {};',
        '',
        "declare module '@setu-ts/common' {",
        '  interface AppRoutes {',
        '    "B": "/B";',
        '    "a": "/a";',
        '    "z": "/z/:id";',
        '  }',
        '}',
        '',
      ].join('\n'),
    );
  });

  it('keeps deno fmt away from the file', () => {
    expect(renderRouteNames([], 'deno')).toBe(
      `${TYPES_MARKER}\n// deno-fmt-ignore-file\nexport {};\n`,
    );
  });

  it('declares nothing when no route is named', () => {
    expect(renderRouteNames([route('/plain')], 'bun')).toBe(`${TYPES_MARKER}\nexport {};\n`);
  });

  it('cannot be broken out of by a name or a pattern', () => {
    const names = [
      'a"b',
      "it's",
      'x\\y',
      'n\nl',
      'r\u202Eevil',
      'p\u2028q',
      '*/ }',
      '`${x}`',
      '__proto__',
      '\u0085',
      'é',
    ];
    const text = renderRouteNames(
      names.map((name) => route(`/${name}`, name)),
      'node',
    );
    expect(text).not.toMatch(/[\u0085\u2028\u202E]/);
    const source = ts.createSourceFile('types.ts', text, ts.ScriptTarget.Latest, true);
    const read: [string, string][] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isPropertySignature(node)) {
        const literal = (node.type as ts.LiteralTypeNode).literal as ts.StringLiteral;
        read.push([(node.name as ts.StringLiteral).text, literal.text]);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(source.statements).toHaveLength(2);
    expect(read.sort()).toEqual(names.map((name) => [name, `/${name}`]).sort());
  });
});

describe('a project that has the file', () => {
  const names = renderRouteNames(
    [
      route('/todos', 'todos.list'),
      route('/todos/:id', 'todos.show'),
      route('/o/:id?', 'opt'),
      route('/a/*/b', 'mid'),
      route('/n/:x', '1'),
      route('/q/:a/:b', "it's"),
    ],
    'node',
  );

  it('accepts every right call and refuses every wrong one', { timeout: 60_000 }, () => {
    const usage = `
      import type { IRouteUrls, KnownRouteName, RouteName, UrlArguments } from '@setu-ts/common';
      declare const urls: IRouteUrls;
      declare const text: string;
      declare const values: Record<string, string>;
      declare const stored: RouteName;
      urls.urlFor('todos.show', { id: '1' });
      urls.urlFor('todos.show', { id: '1' }, { page: '1' });
      urls.urlFor('todos.list');
      urls.urlFor('todos.list', undefined, { page: '2' });
      urls.urlFor('opt');
      urls.urlFor('mid', { '*': 'x' });
      urls.urlFor('1', { x: '1' });
      urls.urlFor("it's", { a: '1', b: '2' });
      urls.methodFor('todos.show');
      // A name known only at run time is checked there.
      urls.urlFor(text, values);
      urls.urlFor(\`todos.\${text}\`, { id: '1' });
      urls.methodFor(stored);
      const forward = <const N extends string>(name: KnownRouteName<N>, ...args: UrlArguments<N>) =>
        urls.urlFor(name, ...args);
      forward('todos.show', { id: '1' });
      // Limits the guide names: these compile and throw at run time.
      const surplus = { id: '1', extra: '2' };
      urls.urlFor('todos.show', surplus);
      urls.urlFor(stored);
      // @ts-expect-error unknown name
      urls.urlFor('todos.shwo', { id: '1' });
      // @ts-expect-error unknown name
      urls.methodFor('todos.shwo');
      // @ts-expect-error unknown name, through a forwarder
      forward('todos.shwo', { id: '1' });
      // @ts-expect-error missing parameters
      urls.urlFor('todos.show');
      // @ts-expect-error wrong parameter
      urls.urlFor('todos.show', { idd: '1' });
      // @ts-expect-error extra parameter
      urls.urlFor('todos.show', { id: '1', x: '1' });
      // @ts-expect-error missing wildcard
      urls.urlFor('mid', {});
      // @ts-expect-error a route without parameters
      urls.urlFor('todos.list', { id: '1' });
      // @ts-expect-error a loose record may lack the parameter
      urls.urlFor('todos.show', values);
    `;
    expect(typeErrors({ 'setu-types.ts': names, 'usage.ts': usage })).toEqual([]);
    // The control: without the file, the same wrong calls compile.
    expect(typeErrors({ 'usage.ts': usage })).toHaveLength(9);
  });
});

describe('generateTypesFile', () => {
  it('stays valid ASCII when the real Prettier removes quotes', async () => {
    const names = ['k\u2E2Fz', 'a\u200Bb', '\u3164', '\u{E0041}', 'über', 'ok'];
    const file = await generateTypesFile(
      names.map((name) => route(`/${name}`, name)),
      'node',
      '/app',
      '/app/t.ts',
      () => {},
      async () => ({
        ...(await import('prettier')),
        resolveConfigFile: () => Promise.resolve(null),
        resolveConfig: () => Promise.resolve(null),
      }),
    );
    expect(file.contents).toMatch(/^[\n\x20-\x7e]+$/);
    expect(file.contents).toContain('ok: ');
    const source = ts.createSourceFile('t.ts', file.contents, ts.ScriptTarget.Latest, true);
    const read: string[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isPropertySignature(node) && ts.isStringLiteral(node.name)) read.push(node.name.text);
      if (ts.isPropertySignature(node) && ts.isIdentifier(node.name)) read.push(node.name.text);
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(read.sort()).toEqual([...names].sort());
  });

  const prettier = {
    resolveConfigFile: () => Promise.resolve(null),
    resolveConfig: () => Promise.resolve(null),
    format: vi.fn((text: string) => Promise.resolve(text.replaceAll('"', "'"))),
  };

  it('formats with the project Prettier, and leaves a Deno file alone', async () => {
    const load = vi.fn(() => Promise.resolve({ ...prettier }));
    const routes = [route('/a', 'a')];
    const node = await generateTypesFile(routes, 'node', '/app', '/app/t.ts', () => {}, load);
    expect(node).toMatchObject({ path: '/app/t.ts', managed: true });
    expect(node.contents).toContain("'a': '/a';");
    expect(load).toHaveBeenCalledExactlyOnceWith('prettier', '/app');
    const deno = await generateTypesFile(routes, 'deno', '/app', '/app/t.ts', () => {}, load);
    expect(deno.contents).toBe(renderRouteNames(routes, 'deno'));
    expect(load).toHaveBeenCalledOnce();
  });
});
