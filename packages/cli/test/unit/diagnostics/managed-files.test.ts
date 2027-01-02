import { format } from 'prettier';
import { expect, it } from 'vitest';
import {
  createConfigParseBudget,
  type ConfigParseBudget,
} from '../../../src/diagnostics/config-ast.ts';
import { compareManagedFiles, rewriteLosses } from '../../../src/diagnostics/managed-files.ts';

const RENDER = `import type { IRouterApi, IServiceRegistry } from '@setu-ts/common';

export function registerOrdersRoutes(router: IRouterApi, services: IServiceRegistry): void {
  registerOne(router, services);
  registerTwo(router, services);
}
`;

function budget(): ConfigParseBudget {
  return createConfigParseBudget();
}

it('ignores Prettier and deno-style formatting, quotes and trailing commas', async () => {
  const prettier = await format(RENDER, {
    parser: 'typescript',
    singleQuote: false,
    printWidth: 60,
  });
  const denoStyle = `import type {
  IRouterApi,
  IServiceRegistry,
} from "@setu-ts/common";

export function registerOrdersRoutes(router: IRouterApi, services: IServiceRegistry): void {
  registerOne(router,services);
  registerTwo(router, services);
}
`;
  expect(await compareManagedFiles(prettier, RENDER, budget())).toEqual({
    kind: 'same',
    removed: [],
  });
  expect(await compareManagedFiles(denoStyle, RENDER, budget())).toEqual({
    kind: 'same',
    removed: [],
  });
});

it('compares import declarations as a set', async () => {
  const expected = `import { one } from './one.ts';
import { two } from './two.ts';
export const values = [one, two];
`;
  const actual = `import { two } from './two.ts';
import { one } from './one.ts';
export const values = [one, two];
`;
  expect(await compareManagedFiles(actual, expected, budget())).toEqual({
    kind: 'same',
    removed: [],
  });
});

it('names a removed service registration and an added statement as edits', async () => {
  const expected = `export function registerOrdersModule(router: IRouterApi, services: IServiceRegistry): void {
  services.register(ORDERS_TOKEN, requestService(OrdersService));
  registerOrdersRoutes(router, services);
}
`;
  const removed = expected.replace(
    '  services.register(ORDERS_TOKEN, requestService(OrdersService));\n',
    '',
  );
  expect(await compareManagedFiles(removed, expected, budget())).toMatchObject({
    kind: 'edited',
    statements: [
      { side: 'render', line: 'services.register(ORDERS_TOKEN, requestService(OrdersService));' },
    ],
    removed: [],
  });

  const added = `${expected}export const extra = true;\n`;
  expect(await compareManagedFiles(added, expected, budget())).toMatchObject({
    kind: 'edited',
    statements: [{ side: 'disk', line: 'export const extra = true;' }],
    removed: ['export const extra = true;'],
  });
});

it('names only what a rewrite loses: not a moved statement, but a dropped comment', async () => {
  const expected = `export function registerRoutes(): void {
  first();
  second();
}
`;
  const swapped = expected.replace('  first();\n  second();', '  // mine\n  second();\n  first();');
  const comparison = await compareManagedFiles(swapped, expected, budget());
  expect(comparison).toMatchObject({ kind: 'edited', removed: ['// mine'] });
  expect(rewriteLosses(comparison)).toEqual(['// mine']);
  const commented = await compareManagedFiles(`${expected}// note\n`, expected, budget());
  expect(commented).toEqual({ kind: 'same', removed: ['// note'] });
  expect(rewriteLosses({ kind: 'unparsable', reason: 'unclassifiable' })).toEqual([]);
});

it('keeps registrar statement order and does not join statements on one line', async () => {
  const expected = `export function registerRoutes(): void {
  first();
  second();
}
`;
  const swapped = expected.replace('  first();\n  second();', '  second();\n  first();');
  expect(await compareManagedFiles(swapped, expected, budget())).toMatchObject({ kind: 'edited' });

  const joined = expected.replace('  first();\n  second();', '  first(); second();');
  expect(await compareManagedFiles(joined, expected, budget())).toEqual({
    kind: 'same',
    removed: [],
  });
});

it('returns unparsable for syntax and stack failures', async () => {
  expect(await compareManagedFiles('const = ;', RENDER, budget())).toEqual({
    kind: 'unparsable',
    reason: 'unclassifiable',
  });
  const nested = `const value = ${'['.repeat(500)}0${']'.repeat(500)};`;
  expect(await compareManagedFiles(nested, RENDER, budget())).toEqual({
    kind: 'unparsable',
    reason: 'unclassifiable',
  });
});

it('counts both parsed inputs against the shared budget', async () => {
  const small: ConfigParseBudget = { usedBytes: 0, limitBytes: 1 };
  expect(await compareManagedFiles(RENDER, RENDER, small)).toEqual({
    kind: 'unparsable',
    reason: 'too-large',
  });
});

it('compares a non-exported registrar by its statements and ignores an empty comment', async () => {
  const expected = `function registerRoutes(): void {
  first();
  second();
}
`;
  expect(await compareManagedFiles(`//\n${expected}`, expected, budget())).toEqual({
    kind: 'same',
    removed: [],
  });
  const dropped = expected.replace('  second();\n', '');
  expect(await compareManagedFiles(dropped, expected, budget())).toMatchObject({
    kind: 'edited',
    statements: [{ side: 'render', line: 'second();' }],
  });
});

it('returns unparsable when the render itself cannot be parsed', async () => {
  expect(await compareManagedFiles(RENDER, 'const = ;', budget())).toEqual({
    kind: 'unparsable',
    reason: 'unclassifiable',
  });
});

it('returns unparsable for a chain the parser accepts but the comparison cannot walk', async () => {
  const deep = `export const value = source${'.next'.repeat(400_000)};\n`;
  expect(await compareManagedFiles(deep, RENDER, budget())).toEqual({
    kind: 'unparsable',
    reason: 'unclassifiable',
  });
});

it('names a comment written twice when the render carries it once', async () => {
  const expected = `// keep\nexport const value = 1;\n`;
  expect(
    await compareManagedFiles(`// keep\n// keep\nexport const value = 1;\n`, expected, budget()),
  ).toEqual({ kind: 'same', removed: ['// keep'] });
});

it('names a removed comment as the file writes it: // for a line, the whole block as is', async () => {
  const expected = `export const value = 1;\n`;
  const line = await compareManagedFiles(`// text\n${expected}`, expected, budget());
  expect(line).toEqual({ kind: 'same', removed: ['// text'] });
  const block = await compareManagedFiles(`/** a */\n${expected}`, expected, budget());
  expect(block).toEqual({ kind: 'same', removed: ['/** a */'] });
  const jsdoc = '/**\n * One.\n * Two.\n */';
  const multi = await compareManagedFiles(`${jsdoc}\n${expected}`, expected, budget());
  expect(multi).toEqual({ kind: 'same', removed: [jsdoc] });
});

it('names each duplicate import a rewrite removes', async () => {
  const expected = "import './setup.ts';\nexport const values = [];\n";
  const actual = "import './setup.ts';\nimport './setup.ts';\nexport const values = [];\n";
  expect(await compareManagedFiles(actual, expected, budget())).toEqual({
    kind: 'same',
    removed: ["import './setup.ts';"],
  });
});

it('keeps a registrar body apart from the module and compares directives', async () => {
  const expected = 'export function registerRoutes(): void {\n  first();\n}\n';
  const movedOut = 'export function registerRoutes(): void {}\nfirst();\n';
  expect(await compareManagedFiles(movedOut, expected, budget())).toMatchObject({
    kind: 'edited',
  });
  const directive = `'use client';\n${expected}`;
  expect(await compareManagedFiles(directive, expected, budget())).toEqual({
    kind: 'edited',
    statements: [{ side: 'disk', line: "'use client';" }],
    removed: ["'use client';"],
  });
  const bodyDirective = expected.replace('{\n', "{\n  'use strict';\n");
  expect(await compareManagedFiles(bodyDirective, expected, budget())).toMatchObject({
    kind: 'edited',
    removed: ["'use strict';"],
  });
});

it('names only the handler line a rewrite adds or drops inside a generated function', async () => {
  const barrel = `import type { IPlugin } from '@setu-ts/common';

export function messageHandlers(): IPlugin {
  return {
    name: 'message-handlers',
    register(ctx: IPluginContext): void {
      ctx.lifecycle.onInit(async () => {
        await firstHandler(broker, ctx.services);
      });
    },
  };
}
`;
  const added = barrel.replace(
    '        await firstHandler(broker, ctx.services);\n',
    '        await firstHandler(broker, ctx.services);\n        await secondHandler(broker, ctx.services);\n',
  );
  const withAdded = await compareManagedFiles(added, barrel, budget());
  expect(withAdded).toMatchObject({
    kind: 'edited',
    removed: ['await secondHandler(broker, ctx.services);'],
  });
  expect(withAdded.kind === 'edited' ? withAdded.statements : []).toEqual([
    { side: 'disk', line: 'await secondHandler(broker, ctx.services);' },
  ]);
  const withDropped = await compareManagedFiles(barrel, added, budget());
  expect(withDropped).toMatchObject({
    kind: 'edited',
    removed: [],
  });
  expect(withDropped.kind === 'edited' ? withDropped.statements : []).toEqual([
    { side: 'render', line: 'await secondHandler(broker, ctx.services);' },
  ]);
});

it.each([
  ['the expression of an arrow function', 'export const f = () => one();', 'two()'],
  ['a default value of a parameter', 'export function f(a = () => { one(); }): void {}', 'two()'],
  [
    'a line in a nested function',
    'export const f = { g() { return () => { one(); }; } };',
    'two()',
  ],
  [
    'a parameter of a method',
    'export const f = { g(one()) {} };'.replace('one()', 'a = one()'),
    'two()',
  ],
])('sees a change in %s', async (_name, source, change) => {
  const edited = source.replace('one()', change);
  expect(await compareManagedFiles(edited, source, budget())).toMatchObject({ kind: 'edited' });
  expect(await compareManagedFiles(source, source, budget())).toMatchObject({ kind: 'same' });
});

it('charges the budget for both inputs together or not at all', async () => {
  const small: ConfigParseBudget = { usedBytes: 0, limitBytes: RENDER.length + 10 };
  expect(await compareManagedFiles(RENDER, RENDER, small)).toEqual({
    kind: 'unparsable',
    reason: 'too-large',
  });
  expect(small.usedBytes).toBe(0);
});

it('sees lines swapped between a getter and its setter', async () => {
  const expected = `export const box = {
  get value() {
    one();
  },
  set value(next) {
    two();
  },
};
`;
  const actual = expected.replace('one()', 'x()').replace('two()', 'one()').replace('x()', 'two()');
  expect((await compareManagedFiles(actual, expected, budget())).kind).not.toBe('same');
});

it('sees a line moved between methods of one name in nested objects', async () => {
  const expected = 'export const o = { a: { run() { one(); } }, b: { run() {} } };\n';
  const actual = 'export const o = { a: { run() {} }, b: { run() { one(); } } };\n';
  expect((await compareManagedFiles(actual, expected, budget())).kind).not.toBe('same');
});
