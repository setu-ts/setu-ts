import { execFile } from 'node:child_process';
import { globSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { calledOutsideImports } from '../../fixtures/legacy-wiring.ts';
import { describe, expect, it } from 'vitest';
import { OptionalDependencyUnavailableError } from '@setu-ts/common';
import {
  CONFIG_PARSER_OPTIONS,
  createConfigParseBudget,
  loadConfigParser,
  parseConfigAst,
  type ConfigParser,
} from '../../../src/diagnostics/config-ast.ts';
import {
  classifyWiring,
  referencedOutsideImports,
  strictlyCalledOutsideImports,
  strictlyReferencedOutsideImports,
} from '../../../src/diagnostics/wiring.ts';
import { FRAMEWORK_PACKAGES } from '../../../src/framework-packages.ts';
import { UNDECIDABLE_IDENTIFIERS } from '../../../src/devtool/sources.ts';
import { hostSeamSpecs } from '../../../src/seams/registry.ts';

interface ParityRow {
  readonly sourceTest: string;
  readonly source: string;
  readonly symbol: string;
}

const FULL_STACK_IMPORT =
  "import { createFullStackAppFromConfig, type FullStackStarterOptions } from '@setu-ts/full-stack-starter';";

function fullStack(returned: string, after = ''): string {
  return `${FULL_STACK_IMPORT}
export async function createApp() {
  const app = await createFullStackAppFromConfig(
    (config): FullStackStarterOptions => {
      return {
        ${returned}
      };
    },
    { env },
  );
  ${after}
  return app;
}
`;
}

function legacyWiring(source: string, symbol: string): 'wired' | 'unwired' | 'unclassifiable' {
  const used =
    symbol === 'registerModules'
      ? calledOutsideImports(source, symbol)
      : referencedOutsideImports(source, symbol);
  return used === undefined ? 'unclassifiable' : used ? 'wired' : 'unwired';
}

const PARITY: readonly ParityRow[] = [
  {
    sourceTest: 'check-wiring.test.ts — X91-3 requires registerModules to be called',
    source: "import { registerModules } from './index.ts';",
    symbol: 'registerModules',
  },
  {
    sourceTest: 'check-wiring.test.ts — X91-3 requires registerModules to be called',
    source: "import { registerModules } from './index.ts'; const pending = registerModules;",
    symbol: 'registerModules',
  },
  {
    sourceTest: 'check-wiring.test.ts — X91-3 requires registerModules to be called',
    source: "import { GENERATED_PLUGINS } from './index.ts'; const p = [...GENERATED_PLUGINS];",
    symbol: 'GENERATED_PLUGINS',
  },
  {
    sourceTest: 'check-wiring.test.ts — classifies code and imports',
    source: 'use(APP_CONTROLLERS)',
    symbol: 'APP_CONTROLLERS',
  },
  {
    sourceTest: 'check-wiring.test.ts — classifies code and imports',
    source: "import { APP_CONTROLLERS } from './index.ts';",
    symbol: 'APP_CONTROLLERS',
  },
  {
    sourceTest: 'check-wiring.test.ts — classifies code and imports',
    source: "// APP_CONTROLLERS\nconst label = 'APP_CONTROLLERS';",
    symbol: 'APP_CONTROLLERS',
  },
  {
    sourceTest: 'check-wiring.test.ts — classifies code and imports',
    source: 'const label = `APP_CONTROLLERS`;',
    symbol: 'APP_CONTROLLERS',
  },
  {
    sourceTest: 'check-wiring.test.ts — classifies a config reading env by bracket access',
    source: [
      "import { registerModules } from './src/modules/index.ts';",
      "const secret = createRuntimeServices().env['JWT_SECRET'] ?? 'demo';",
      'registerModules(app.router, app.services);',
    ].join('\n'),
    symbol: 'registerModules',
  },
  {
    sourceTest: 'check-wiring.test.ts — classifies a config reading env by bracket access',
    source: [
      "import { registerModules } from './src/modules/index.ts';",
      "const secret = createRuntimeServices().env['JWT_SECRET'] ?? 'demo';",
      'registerModules(app.router, app.services);',
    ].join('\n'),
    symbol: 'GENERATED_PLUGINS',
  },
  {
    sourceTest: 'check-wiring.test.ts — classifies a config reading env by bracket access',
    source: [
      "import { registerModules } from './src/modules/index.ts';",
      "const secret = createRuntimeServices().env['constructor'] ?? 'demo';",
      'registerModules(app.router, app.services);',
    ].join('\n'),
    symbol: 'registerModules',
  },
  {
    sourceTest: 'check-wiring.test.ts — returns missing symbols only',
    source: 'use(A, B)',
    symbol: 'B',
  },
  {
    sourceTest: 'check-wiring.test.ts — returns missing symbols only',
    source: 'use(A)',
    symbol: 'B',
  },
  {
    sourceTest: 'check-wiring.test.ts — returns missing symbols only',
    source: "import { createRestApp } from '@setu-ts/rest-starter';",
    symbol: 'APP_CONTROLLERS',
  },
  {
    sourceTest: 'check-wiring.test.ts — returns missing symbols only',
    source: 'const x = `template`;',
    symbol: 'A',
  },
  {
    sourceTest: 'check-wiring.test.ts — V12-32 template substitutions',
    source: 'const base = `https://${host}`; use(APP_CONTROLLERS);',
    symbol: 'APP_CONTROLLERS',
  },
  {
    sourceTest: 'check-wiring.test.ts — V12-32 regex arrays',
    source: 'const patterns = [/a/, /b/]; use(APP_CONTROLLERS);',
    symbol: 'APP_CONTROLLERS',
  },
  {
    sourceTest: 'check-wiring.test.ts — V12-32 template text',
    source: 'const label = `APP_CONTROLLERS ${other}`;',
    symbol: 'APP_CONTROLLERS',
  },
  {
    sourceTest: 'starter-arm-wiring.test.ts — treats undefined, null and false as unset',
    source: fullStack('graphql: undefined,'),
    symbol: 'createFullStackAppFromConfig',
  },
  {
    sourceTest: 'starter-arm-wiring.test.ts — counts a registration beside the starter',
    source: `${FULL_STACK_IMPORT}\nconst app = createFullStackAppFromConfig({});`,
    symbol: 'createFullStackAppFromConfig',
  },
  {
    sourceTest: 'seam-wiring.test.ts — emits a setup call only for call sites',
    source: 'registerGeneratedRoutes(app.router, app.services);',
    symbol: 'registerGeneratedRoutes',
  },
  {
    sourceTest: 'seam-wiring.test.ts — spreads generated middleware',
    source: 'for (const generated of GENERATED_MIDDLEWARE) {}',
    symbol: 'GENERATED_MIDDLEWARE',
  },
  {
    sourceTest: 'seam-wiring.test.ts — full-stack setup calls',
    source: 'registerModules(app.router, app.services);',
    symbol: 'registerModules',
  },
  {
    sourceTest: 'seam-wiring.test.ts — registers generated plugins through app.register',
    source: 'for (const generated of GENERATED_PLUGINS) app.register(generated);',
    symbol: 'GENERATED_PLUGINS',
  },
  {
    sourceTest: 'namespace and optional members — namespace member reference',
    source:
      "import * as p from './src/plugins/index.ts';\n" +
      'for (const x of p.GENERATED_PLUGINS) app.register(x);',
    symbol: 'GENERATED_PLUGINS',
  },
  {
    sourceTest: 'namespace and optional members — namespace member call',
    source:
      "import * as m from './src/modules/index.ts';\n" +
      'm.registerModules(app.router, app.services);',
    symbol: 'registerModules',
  },
  {
    sourceTest: 'namespace and optional members — optional member reference',
    source:
      "import * as p from './src/plugins/index.ts';\n" + 'const plugins = p?.GENERATED_PLUGINS;',
    symbol: 'GENERATED_PLUGINS',
  },
  {
    sourceTest: 'export-from specifiers — unrecognised export-all specifier',
    source: "export * from 'zod';",
    symbol: 'GENERATED_PLUGINS',
  },
  {
    sourceTest: 'export-from specifiers — unrecognised named-export specifier',
    source: "export { x } from 'node:path';",
    symbol: 'GENERATED_PLUGINS',
  },
  {
    sourceTest: 'dynamic import — any import( stops classification',
    source:
      "import { registerModules } from './src/modules/index.ts';\nregisterModules(app.router, app.services);\nconst lazy = () => import('./x.ts');",
    symbol: 'registerModules',
  },
];

const STRICT_EXPECTATIONS = [
  [false, false],
  [true, false],
  [true, false],
  [true, false],
  [false, false],
  [false, false],
  [undefined, undefined],
  [true, true],
  [false, false],
  [undefined, undefined],
  [true, false],
  [false, false],
  [false, false],
  [undefined, undefined],
  [undefined, undefined],
  [undefined, undefined],
  [undefined, undefined],
  [true, true],
  [true, true],
  [true, true],
  [true, false],
  [true, true],
  [true, false],
  [true, false],
  [true, true],
  [true, false],
  [undefined, undefined],
  [undefined, undefined],
  [undefined, undefined],
] as const;

it('keeps existing config classification answers in a source-named parity table', async () => {
  for (const row of PARITY) {
    const ast = await parseConfigAst(row.source);
    expect(classifyWiring(ast, row.symbol), row.sourceTest).toBe(
      legacyWiring(row.source, row.symbol),
    );
  }
});

it('keeps strict lexer answers unchanged across parity inputs', () => {
  for (const [index, row] of PARITY.entries()) {
    expect(strictlyReferencedOutsideImports(row.source, row.symbol), row.sourceTest).toBe(
      STRICT_EXPECTATIONS[index]![0],
    );
    expect(strictlyCalledOutsideImports(row.source, row.symbol), row.sourceTest).toBe(
      STRICT_EXPECTATIONS[index]![1],
    );
  }
});

it('counts namespace and optional member names as references and member callees as calls', async () => {
  for (const [source, symbol] of [
    [
      "import * as p from './src/plugins/index.ts';\n" +
        'for (const x of p.GENERATED_PLUGINS) app.register(x);',
      'GENERATED_PLUGINS',
    ],
    [
      "import * as m from './src/modules/index.ts';\n" +
        'm.registerModules(app.router, app.services);',
      'registerModules',
    ],
    [
      "import * as p from './src/plugins/index.ts';\nconst plugins = p?.GENERATED_PLUGINS;",
      'GENERATED_PLUGINS',
    ],
    [
      "import * as m from './src/modules/index.ts';\n" +
        'm?.registerModules(app.router, app.services);',
      'registerModules',
    ],
  ] as const)
    expect(classifyWiring(await parseConfigAst(source), symbol), source).toBe('wired');

  expect(
    classifyWiring(
      await parseConfigAst('const options = { GENERATED_PLUGINS: 1 };'),
      'GENERATED_PLUGINS',
    ),
  ).toBe('unwired');
  expect(
    classifyWiring(
      await parseConfigAst('const options = { GENERATED_PLUGINS };'),
      'GENERATED_PLUGINS',
    ),
  ).toBe('wired');
  expect((await parseConfigAst("const value = p?.['JWT_SECRET'];")).undecidable).toBeUndefined();
  expect((await parseConfigAst('const value = p?.[name];')).undecidable).toMatchObject({
    reason: 'computed member access',
    line: 1,
  });
});

it('refuses unrecognised export-from specifiers and accepts recognised ones', async () => {
  for (const [source, specifier] of [
    ["export * from 'zod';", 'zod'],
    ["export { x } from 'node:path';", 'node:path'],
  ] as const)
    expect((await parseConfigAst(source)).undecidable, source).toMatchObject({
      reason: `import ${specifier}`,
      line: 1,
    });

  for (const source of ["export * from './x.ts';", "export { x } from '@setu-ts/cache-plugin';"])
    expect((await parseConfigAst(source)).undecidable, source).toBeUndefined();
});

it('matches legacy wiring answers for every repository app config and host symbol', async () => {
  const testDir = new URL('.', import.meta.url);
  const paths = globSync('../../../../../apps/*/setu.config.ts', { cwd: testDir });
  expect(paths.length).toBeGreaterThan(0);
  const symbols = [
    ...new Set([
      ...hostSeamSpecs(FRAMEWORK_PACKAGES).flatMap((spec) => spec.exports),
      'registerModules',
      'MODULES',
    ]),
  ];
  const differences: string[] = [];
  for (const path of paths) {
    const source = readFileSync(new URL(path, testDir), 'utf8');
    const ast = await parseConfigAst(source);
    for (const symbol of symbols) {
      const oldAnswer = legacyWiring(source, symbol);
      const newAnswer = classifyWiring(ast, symbol);
      if (oldAnswer !== newAnswer)
        differences.push(`${path} ${symbol}: old=${oldAnswer} new=${newAnswer}`);
    }
  }
  expect(differences).toEqual([]);
});

it('records computed-key and createApp re-export answers that change on purpose', async () => {
  const computed = 'const ROUTE_ID = "root"; const pagePolicies = { [ROUTE_ID]: policy };';
  for (const [symbol, expected] of [
    ['ROUTE_ID', 'wired'],
    ['MISSING', 'unwired'],
  ] as const) {
    const ast = await parseConfigAst(computed);
    expect(ast.undecidable).toBeUndefined();
    expect(classifyWiring(ast, symbol)).toBe(expected);
  }

  for (const [source, specifier, line] of [
    ["export { createApp } from './app.ts';", './app.ts', 1],
    ["export { x as createApp } from './app.ts';", './app.ts', 1],
    ["export { default as createApp } from './app.ts';", './app.ts', 1],
    ["import { x as createApp } from './app.ts';\nexport { createApp };", './app.ts', 2],
    ["export * from './app.ts';", './app.ts', 1],
  ] as const) {
    const ast = await parseConfigAst(source);
    expect(ast.reexportedCreateApp).toEqual({ specifier, line });
  }
});

it('makes every undecidable identifier W001 data without refusing strings or comments', async () => {
  for (const name of UNDECIDABLE_IDENTIFIERS) {
    for (const source of [
      `const value = ${name};`,
      `const value = { ['${name}']: true };`,
      `const value = x['${name}'];`,
    ]) {
      const ast = await parseConfigAst(source);
      expect(ast.undecidable, `${name}: ${source}`).toMatchObject({ reason: name, line: 1 });
      expect(classifyWiring(ast, 'registerModules')).toBe('unclassifiable');
    }
    const innocent = await parseConfigAst(`const text = '${name}'; // ${name}`);
    expect(innocent.undecidable, name).toBeUndefined();
  }
});

it('keeps literal indexes decidable and refuses dynamic or dangerous keys', async () => {
  for (const source of [
    "const value = env['JWT_SECRET'];",
    'const value = argv[2];',
    'const value = list[0];',
  ])
    expect((await parseConfigAst(source)).undecidable, source).toBeUndefined();

  for (const [source, reason] of [
    ["const value = x['constructor'];", 'constructor'],
    ['const value = barrels[name];', 'computed member access'],
  ] as const) {
    const ast = await parseConfigAst(source);
    expect(ast.undecidable).toMatchObject({ reason, line: 1 });
    expect(classifyWiring(ast, 'registerModules')).toBe('unclassifiable');
  }
});

it('refuses unrecognised imports but accepts relative and known framework imports', async () => {
  const refused = await parseConfigAst(
    "import { z } from 'zod';\nimport path from 'node:path';\nimport nope from '@setu-ts/nope';\nregisterModules();",
  );
  expect(refused.undecidable).toMatchObject({ reason: 'import zod', line: 1 });
  expect(classifyWiring(refused, 'registerModules')).toBe('unclassifiable');

  const accepted = await parseConfigAst(
    "import { registerModules } from './src/modules/index.ts';\nimport { CachePlugin } from '@setu-ts/cache-plugin';\nregisterModules();",
  );
  expect(accepted.undecidable).toBeUndefined();
  expect(classifyWiring(accepted, 'registerModules')).toBe('wired');
});

it('parses TC39 decorators and source and deferred imports', async () => {
  const parser = await loadConfigParser();
  for (const source of [
    '@Decorator() class X {}',
    "import source x from 'y';",
    "import defer * as x from 'y';",
  ])
    expect(() => parser.parse(source, CONFIG_PARSER_OPTIONS), source).not.toThrow();
});

it('turns syntax, parse-stack and walk-stack failures into located W001 data', async () => {
  const syntax = await parseConfigAst('const = ;');
  const nested = await parseConfigAst(`const value = ${'['.repeat(500)}0${']'.repeat(500)};`);

  let deep: unknown = {
    type: 'Identifier',
    name: 'value',
    start: 0,
    end: 5,
    loc: { line: 1, column: 0 },
  };
  for (let i = 0; i < 20_000; i++)
    deep = {
      type: 'ArrayExpression',
      elements: [deep],
      start: 0,
      end: 5,
      loc: { line: 1, column: 0 },
    };
  const parser = {
    parse: (() =>
      ({
        type: 'File',
        program: { type: 'Program', body: [deep], sourceType: 'module' },
        comments: [],
        errors: null,
      }) as unknown) as ConfigParser['parse'],
  };
  const walked = await parseConfigAst('', undefined, () => Promise.resolve(parser));

  for (const ast of [syntax, nested, walked]) {
    expect(ast.undecidable?.reason).toMatch(/^could not parse: /);
    expect(ast.undecidable?.line).toBeGreaterThanOrEqual(1);
    expect(classifyWiring(ast, 'registerModules')).toBe('unclassifiable');
  }
});

it('wraps an injected parser loader failure and imports Babel', async () => {
  await expect(
    loadConfigParser(() => Promise.reject(new Error('injected parser failure'))),
  ).rejects.toBeInstanceOf(OptionalDependencyUnavailableError);

  const parser = await loadConfigParser();
  expect(() => parser.parse('export function createApp() {}', CONFIG_PARSER_OPTIONS)).not.toThrow();
});

it('parses 1 MiB of distinct statements in under two seconds at the fastest interleaved sample', async () => {
  const parts: string[] = [];
  let bytes = 0;
  for (let i = 0; ; i++) {
    const statement = `const value${i} = ${i};\n`;
    if (bytes + new TextEncoder().encode(statement).length > 1024 * 1024) break;
    parts.push(statement);
    bytes += new TextEncoder().encode(statement).length;
  }
  const source = parts.join('').padEnd(1024 * 1024, ' ');
  expect(new TextEncoder().encode(source).length).toBe(1024 * 1024);
  await parseConfigAst('const warmup = true;');

  const samples: number[] = [];
  for (let i = 0; i < 5; i++) {
    await parseConfigAst(`const small${i} = true;`);
    const started = performance.now();
    const ast = await parseConfigAst(source);
    samples.push(performance.now() - started);
    expect(ast.undecidable).toBeUndefined();
  }
  expect(Math.min(...samples)).toBeLessThan(2000);
}, 15_000);

it('tracks parse bytes without reparsing per symbol', async () => {
  const budget = createConfigParseBudget();
  const source = 'const value = 1;';
  const first = await parseConfigAst(source, budget);
  const second = await parseConfigAst(source, budget);
  expect(budget.usedBytes).toBe(new TextEncoder().encode(source).length * 2);
  expect(first.references).toEqual(second.references);
});

it('loads the parser from the CLI install, never from a project-local @babel/parser', async () => {
  const project = await mkdtemp(join(tmpdir(), 'setu-parser-isolation-'));
  try {
    const parserDir = join(project, 'node_modules', '@babel', 'parser');
    await mkdir(parserDir, { recursive: true });
    await writeFile(
      join(parserDir, 'package.json'),
      '{"name":"@babel/parser","version":"0.0.0","main":"index.js"}',
    );
    await writeFile(
      join(parserDir, 'index.js'),
      "throw new Error('project-local parser loaded');\n",
    );
    const script = (specifier: string) =>
      `const m = await import(${JSON.stringify(specifier)});\n` +
      `const ast = await m.parseConfigAst("import { registerModules } from './src/modules/index.ts';\\nregisterModules(a, b);");\n` +
      'console.log(JSON.stringify({ undecidable: ast.undecidable ?? null, calls: [...ast.calls] }));';
    const run = (source: string) =>
      new Promise<{ code: number | null; output: string }>((resolve) => {
        execFile(
          process.execPath,
          ['--input-type=module', '-e', source],
          { cwd: project },
          (error, stdout, stderr) =>
            resolve({ code: error === null ? 0 : (error.code as number), output: stdout + stderr }),
        );
      });
    const configAst = fileURLToPath(
      new URL('../../../src/diagnostics/config-ast.ts', import.meta.url),
    );
    const isolated = await run(script(pathToFileURL(configAst).href));
    expect(isolated.code, isolated.output).toBe(0);
    expect(JSON.parse(isolated.output.trim().split('\n').at(-1)!)).toEqual({
      undecidable: null,
      calls: ['registerModules'],
    });
    // Positive control: an import resolved from the project does reach the planted parser.
    const planted = await run("await import('@babel/parser');");
    expect(planted.code).not.toBe(0);
    expect(planted.output).toContain('project-local parser loaded');
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

it('records the CloudflarePlugin messaging arm past a conditional spread', async () => {
  // The Workers scaffold's shape: `{ env, ...(waitUntil ? { waitUntil } : {}),
  // messaging: { … }, queue: { … } }` — a literal-entries reader refuses the
  // spread; the AST walk skips it and still finds the key.
  const scaffold =
    "import { CloudflarePlugin } from '@setu-ts/cloudflare-plugin';\n" +
    'export function createApp(env: unknown, waitUntil?: (p: Promise<unknown>) => void) {\n' +
    '  return createApplication({\n' +
    '    plugins: [\n' +
    '      CloudflarePlugin({\n' +
    '        env,\n' +
    '        ...(waitUntil ? { waitUntil } : {}),\n' +
    "        messaging: { binding: 'MESSAGES', rpc: { binding: 'REPLY_INBOX' } },\n" +
    "        queue: { binding: 'JOBS' },\n" +
    '      }),\n' +
    '    ],\n' +
    '  });\n' +
    '}\n';
  expect((await parseConfigAst(scaffold)).cloudflareMessaging).toBe(true);
  // Without the key, and with the key behind a computed property or a spread
  // only, the fact is false: the exemption is decided by a literal property.
  const without = scaffold.replace(
    "        messaging: { binding: 'MESSAGES', rpc: { binding: 'REPLY_INBOX' } },\n",
    '',
  );
  expect((await parseConfigAst(without)).cloudflareMessaging).toBe(false);
  const computed = scaffold.replace(
    "        messaging: { binding: 'MESSAGES', rpc: { binding: 'REPLY_INBOX' } },\n",
    "        ['messaging']: { binding: 'MESSAGES' },\n",
  );
  expect((await parseConfigAst(computed)).cloudflareMessaging).toBe(false);
  // Another package's factory with the same key is not CloudflarePlugin's arm.
  const other = scaffold
    .replace(
      "import { CloudflarePlugin } from '@setu-ts/cloudflare-plugin';",
      "import { QueuePlugin } from '@setu-ts/queue-plugin';",
    )
    .replace('CloudflarePlugin(', 'QueuePlugin(');
  expect((await parseConfigAst(other)).cloudflareMessaging).toBe(false);
});

it('answers the auth signedValues state from a direct AuthPlugin call', async () => {
  const call = (argument: string): string =>
    "import { AuthPlugin } from '@setu-ts/auth-plugin';\n" +
    `const app = { plugins: [AuthPlugin(${argument})] };\n`;

  for (const [argument, state, source] of [
    ['{ signedValues: {} }', 'set', 'call'],
    ["{ 'signedValues': {} }", 'set', 'call'],
    ['{ jwt: {}, signedValues }', 'set', 'call'],
    ['{ jwt: {}, signedValues() { return {}; } }', 'set', 'call'],
    ['{ jwt: {}, *signedValues() { yield 1; } }', 'set', 'call'],
    ['{ jwt: {}, async signedValues() { return {}; } }', 'set', 'call'],
    ['{ jwt: {}, get signedValues() { return {}; } }', 'set', 'call'],
    ['{ jwt: {} }', 'absent', 'call'],
    ['{ jwt: {} } as const', 'absent', 'call'],
    ['{ jwt: {} } satisfies X', 'absent', 'call'],
    ['{ jwt: {} }!', 'absent', 'call'],
    ['({ jwt: {} })', 'absent', 'call'],
    ['{ jwt: {}, foo() {} }', 'absent', 'call'],
    ['{ jwt: { signedValues: {} } }', 'absent', 'call'],
    // A bare call runs the plugin on its defaults, so the option reads absent.
    ['', 'absent', 'call'],
    // A spread, a computed key or an argument that is not an object literal
    // means the registration cannot be read: the CLI never guesses.
    ['{ ...base, signedValues: {} }', 'unknown', 'unconfirmed'],
    ['{ ...base }', 'unknown', 'unconfirmed'],
    ['{ [k]: {} }', 'unknown', 'unconfirmed'],
    ['options', 'unknown', 'unconfirmed'],
    ['...args', 'unknown', 'unconfirmed'],
  ] as const) {
    const fact = await parseConfigAst(call(argument));
    expect(fact.authSignedValues, argument).toBe(state);
    expect(fact.authSignedValuesSource, argument).toBe(source);
  }
});

it('keeps unrelated source shapes out of the auth signedValues fact', async () => {
  const source =
    "import { AuthPlugin } from '@setu-ts/auth-plugin';\n" +
    'const text = `hello`;\n' +
    'const made = make<A, signedValues, B>();\n' +
    'const app = { plugins: [AuthPlugin({ jwt: {} })] };\n';
  const fact = await parseConfigAst(source);
  expect(fact.authSignedValues).toBe('absent');
  expect(fact.authSignedValuesSource).toBe('call');
});

it('answers unconfirmed for two direct AuthPlugin calls and none for no registration', async () => {
  const two =
    "import { AuthPlugin } from '@setu-ts/auth-plugin';\n" +
    'const app = { plugins: [AuthPlugin({ jwt: {} }), AuthPlugin({ signedValues: {} })] };\n';
  const twoFact = await parseConfigAst(two);
  expect(twoFact.authSignedValues).toBe('unknown');
  expect(twoFact.authSignedValuesSource).toBe('unconfirmed');
  const none = await parseConfigAst('const value = 1;\n');
  expect(none.authSignedValues).toBe('absent');
  expect(none.authSignedValuesSource).toBe('none');
});

it('reads the auth signedValues state from the starter auth arm', async () => {
  const starter = (options: string): string =>
    "import { createFullStackAppFromConfig } from '@setu-ts/full-stack-starter';\n" +
    `createFullStackAppFromConfig(${options});\n`;

  for (const [options, state, source] of [
    ['{ auth: { jwt: {}, signedValues: {} } }', 'set', 'arm'],
    ["{ auth: { 'signedValues': {} } }", 'set', 'arm'],
    ['{ auth: { jwt: {} } }', 'absent', 'arm'],
    ['{ auth: { jwt: {} } as const }', 'absent', 'arm'],
    // A spread or a non-literal arm means the registration cannot be read.
    ['{ auth: { ...shared } }', 'unknown', 'unconfirmed'],
    ['{ auth: authOptions }', 'unknown', 'unconfirmed'],
    ['{ ...shared }', 'unknown', 'unconfirmed'],
    ['options', 'unknown', 'unconfirmed'],
  ] as const) {
    const fact = await parseConfigAst(starter(options));
    expect(fact.authSignedValues, options).toBe(state);
    expect(fact.authSignedValuesSource, options).toBe(source);
  }
});

it('reads a starter arm set to undefined as unset, so a direct call beside it is read', async () => {
  const fact = await parseConfigAst(
    "import { createRestApp } from '@setu-ts/rest-starter';\n" +
      "import { AuthPlugin } from '@setu-ts/auth-plugin';\n" +
      'const app = createRestApp({ auth: undefined });\n' +
      'app.register(AuthPlugin({ jwt: {} }));\n',
  );
  expect(fact.authSignedValues).toBe('absent');
  expect(fact.authSignedValuesSource).toBe('call');
});

it('counts a registration only where it is written directly', async () => {
  const importLine = "import { AuthPlugin } from '@setu-ts/auth-plugin';\n";
  // A bare direct call runs the plugin on its defaults: the option reads absent
  // and the source names the call.
  const bare = await parseConfigAst(`${importLine}const app = { plugins: [AuthPlugin()] };\n`);
  expect(bare.authSignedValues).toBe('absent');
  expect(bare.authSignedValuesSource).toBe('call');
  // `app.register(...)` is a direct registration site too.
  const registered = await parseConfigAst(
    `${importLine}const app = { register(_plugin: unknown): void {} };\n` +
      'app.register(AuthPlugin({ signedValues: {} }));\n',
  );
  expect(registered.authSignedValues).toBe('set');
  expect(registered.authSignedValuesSource).toBe('call');
  // A `const` binding and a helper are not read: the plugin is registered
  // somewhere the CLI cannot follow, so the answer is unconfirmed.
  const bound = await parseConfigAst(
    `${importLine}const auth = AuthPlugin({ signedValues: {} });\n` +
      'const app = { plugins: [auth] };\n',
  );
  expect(bound.authSignedValues).toBe('unknown');
  expect(bound.authSignedValuesSource).toBe('unconfirmed');
  const helper = await parseConfigAst(
    `${importLine}export function legacy() {\n  return AuthPlugin({ signedValues: {} });\n}\n`,
  );
  expect(helper.authSignedValues).toBe('unknown');
  expect(helper.authSignedValuesSource).toBe('unconfirmed');
});

it('answers unconfirmed for a spread starter and a const-bound session call', async () => {
  const auth =
    "import { createRestApp } from '@setu-ts/rest-starter';\n" +
    "import { AuthPlugin } from '@setu-ts/auth-plugin';\n" +
    'const app = createRestApp({ ...shared });\n' +
    'app.register(AuthPlugin({ jwt: {} }));\n';
  const authFact = await parseConfigAst(auth);
  expect(authFact.authSignedValuesSource).toBe('unconfirmed');
  expect(authFact.authSignedValues).toBe('unknown');

  const unused =
    "import { SessionPlugin } from '@setu-ts/session-plugin';\n" +
    'const session = SessionPlugin({ maxAge: 1800 });\n';
  const unusedFact = await parseConfigAst(unused);
  expect(unusedFact.sessionOptions.source).toBe('unconfirmed');
  expect(unusedFact.sessionOptions.rememberMaxAge).toEqual({ kind: 'unknown' });
});

it('answers unknown when the parse fails', async () => {
  expect((await parseConfigAst('const = ;')).authSignedValues).toBe('unknown');
  expect((await parseConfigAst('const = ;')).authSignedValuesSource).toBe('unconfirmed');
  expect((await parseConfigAst('const = ;')).sessionOptions).toEqual({
    maxAge: { kind: 'unknown' },
    rememberMaxAge: { kind: 'unknown' },
    source: 'unconfirmed',
  });
  expect(
    (await parseConfigAst('const value = 1;', { usedBytes: 0, limitBytes: 1 })).authSignedValues,
  ).toBe('unknown');
  expect(
    (await parseConfigAst('const value = 1;', { usedBytes: 0, limitBytes: 1 })).sessionOptions,
  ).toEqual({
    maxAge: { kind: 'unknown' },
    rememberMaxAge: { kind: 'unknown' },
    source: 'unconfirmed',
  });
});

it('reads the session numbers from a direct SessionPlugin call', async () => {
  const call = (argument: string): string =>
    "import { SessionPlugin } from '@setu-ts/session-plugin';\n" +
    `const app = { plugins: [SessionPlugin(${argument})] };\n`;

  for (const [argument, expected] of [
    [
      '{ maxAge: 1800, rememberMaxAge: 3600 }',
      {
        maxAge: { kind: 'seconds', seconds: 1800 },
        rememberMaxAge: { kind: 'seconds', seconds: 3600 },
      },
    ],
    [
      '{ maxAge: 1_800 }',
      { maxAge: { kind: 'seconds', seconds: 1800 }, rememberMaxAge: { kind: 'absent' } },
    ],
    [
      '{ maxAge: 0x10 }',
      { maxAge: { kind: 'seconds', seconds: 16 }, rememberMaxAge: { kind: 'absent' } },
    ],
    [
      '{ maxAge: 1800 as number }',
      { maxAge: { kind: 'seconds', seconds: 1800 }, rememberMaxAge: { kind: 'absent' } },
    ],
    // A key present with a value that is not a positive integer literal.
    ['{ maxAge: 60 * 60 }', { maxAge: { kind: 'present' }, rememberMaxAge: { kind: 'absent' } }],
    ['{ maxAge: _7200 }', { maxAge: { kind: 'present' }, rememberMaxAge: { kind: 'absent' } }],
    ['{ maxAge: 0 }', { maxAge: { kind: 'present' }, rememberMaxAge: { kind: 'absent' } }],
    ['{ maxAge: 1.5 }', { maxAge: { kind: 'present' }, rememberMaxAge: { kind: 'absent' } }],
    [
      '{ maxAge: 9007199254740992 }',
      { maxAge: { kind: 'present' }, rememberMaxAge: { kind: 'absent' } },
    ],
    [
      '{ rememberMaxAge: REMEMBER }',
      { maxAge: { kind: 'absent' }, rememberMaxAge: { kind: 'present' } },
    ],
    [
      '{ secret: process.env.SESSION_SECRET }',
      { maxAge: { kind: 'absent' }, rememberMaxAge: { kind: 'absent' } },
    ],
    ['{}', { maxAge: { kind: 'absent' }, rememberMaxAge: { kind: 'absent' } }],
  ] as const) {
    const fact = await parseConfigAst(call(argument));
    expect(fact.sessionOptions, argument).toEqual({ ...expected, source: 'call' });
  }

  // A spread, a computed key or an argument that is not an object literal means
  // the registration cannot be read: every key is unknown and the source says so.
  for (const argument of [
    '{ ...base }',
    '{ ...base, maxAge: 1800 }',
    '{ maxAge: 1800, ...base }',
    '{ [key]: 1 }',
    "{ rememberMaxAge: 86400, ['rememberMaxAge']: 60 }",
    '{ maxAge: 1800, [k]: 1 }',
    'sessionOptions',
    'getSessionOptions()',
    '...args',
  ]) {
    const fact = await parseConfigAst(call(argument));
    expect(fact.sessionOptions, argument).toEqual({
      maxAge: { kind: 'unknown' },
      rememberMaxAge: { kind: 'unknown' },
      source: 'unconfirmed',
    });
  }
});

it('answers unconfirmed for two direct SessionPlugin calls and absent for none or a bare call', async () => {
  const two =
    "import { SessionPlugin } from '@setu-ts/session-plugin';\n" +
    'const app = { plugins: [SessionPlugin({ maxAge: 1800 }), SessionPlugin({ rememberMaxAge: 3600 })] };\n';
  expect((await parseConfigAst(two)).sessionOptions).toEqual({
    maxAge: { kind: 'unknown' },
    rememberMaxAge: { kind: 'unknown' },
    source: 'unconfirmed',
  });
  expect((await parseConfigAst('const value = 1;\n')).sessionOptions).toEqual({
    maxAge: { kind: 'absent' },
    rememberMaxAge: { kind: 'absent' },
    source: 'none',
  });
  const bare =
    "import { SessionPlugin } from '@setu-ts/session-plugin';\n" +
    'const app = { plugins: [SessionPlugin()] };\n';
  expect((await parseConfigAst(bare)).sessionOptions).toEqual({
    maxAge: { kind: 'absent' },
    rememberMaxAge: { kind: 'absent' },
    source: 'call',
  });
});

it('reads the session numbers from the starter session arm', async () => {
  const starter = (symbol: string, pkg: string, options: string): string =>
    `import { ${symbol} } from '@setu-ts/${pkg}';\n${symbol}(${options});\n`;

  for (const [source, expected] of [
    [
      starter(
        'createFullStackAppFromConfig',
        'full-stack-starter',
        '{ session: { maxAge: 86400, rememberMaxAge: 604800 } }',
      ),
      {
        maxAge: { kind: 'seconds', seconds: 86400 },
        rememberMaxAge: { kind: 'seconds', seconds: 604800 },
        source: 'arm',
      },
    ],
    [
      starter('createRestApp', 'rest-starter', '{ session: { ...base, maxAge: 1800 } }'),
      {
        maxAge: { kind: 'unknown' },
        rememberMaxAge: { kind: 'unknown' },
        source: 'unconfirmed',
      },
    ],
    [
      starter('createMicroserviceApp', 'microservice-starter', '{ session: sessionOptions }'),
      { maxAge: { kind: 'unknown' }, rememberMaxAge: { kind: 'unknown' }, source: 'unconfirmed' },
    ],
    [
      starter('createFullStackAppFromConfig', 'full-stack-starter', '{ session: {} }'),
      { maxAge: { kind: 'absent' }, rememberMaxAge: { kind: 'absent' }, source: 'arm' },
    ],
    // A starter without the arm decides nothing: the session keys are not set,
    // and with no direct call beside it there is no registration to read.
    [
      starter('createFullStackAppFromConfig', 'full-stack-starter', '{ auth: {} }'),
      { maxAge: { kind: 'absent' }, rememberMaxAge: { kind: 'absent' }, source: 'none' },
    ],
    [
      starter('createFullStackAppFromConfig', 'full-stack-starter', '{ ...shared }'),
      { maxAge: { kind: 'unknown' }, rememberMaxAge: { kind: 'unknown' }, source: 'unconfirmed' },
    ],
    [
      starter('createFullStackAppFromConfig', 'full-stack-starter', 'options'),
      { maxAge: { kind: 'unknown' }, rememberMaxAge: { kind: 'unknown' }, source: 'unconfirmed' },
    ],
  ] as const)
    expect((await parseConfigAst(source)).sessionOptions, source).toEqual(expected);
});

it('reads a direct SessionPlugin call when the starter session arm is unset', async () => {
  const source =
    "import { createRestApp } from '@setu-ts/rest-starter';\n" +
    "import { SessionPlugin } from '@setu-ts/session-plugin';\n" +
    'const app = createRestApp({ logger: {} });\n' +
    'app.register(SessionPlugin({ maxAge: 86400 }));\n' +
    'export function createApp() {\n  return app;\n}\n';
  // The session arm is gated and unset, so the starter registers nothing: the
  // direct call beside it is the registration that counts, and the fact says so.
  expect((await parseConfigAst(source)).sessionOptions).toEqual({
    maxAge: { kind: 'seconds', seconds: 86400 },
    rememberMaxAge: { kind: 'absent' },
    source: 'call',
  });
});

it('reads a direct AuthPlugin call when the starter auth arm is unset', async () => {
  const source =
    "import { createRestApp } from '@setu-ts/rest-starter';\n" +
    "import { AuthPlugin } from '@setu-ts/auth-plugin';\n" +
    'const app = createRestApp({ logger: {} });\n' +
    'app.register(AuthPlugin({ jwt: {}, signedValues: {} }));\n' +
    'export function createApp() {\n  return app;\n}\n';
  expect((await parseConfigAst(source)).authSignedValues).toBe('set');
  expect((await parseConfigAst(source)).authSignedValuesSource).toBe('call');
});

describe('the transportPlugins argument fact', () => {
  const config = (body: string): string =>
    `import { transportPlugins } from './src/transport/index.ts';\n${body}\n`;

  it.each([
    [
      'a call with no argument reads none',
      'none',
      config('export const config = { plugins: [...transportPlugins()] };'),
    ],
    [
      'an argument on the call line reads some',
      'some',
      config('export const config = { plugins: [...transportPlugins({ grpc: { a: 1 } })] };'),
    ],
    [
      'an argument that starts on the next line reads some',
      'some',
      config(
        'export const config = { plugins: [...transportPlugins(\n  { grpc: { a: 1 } },\n)] };',
      ),
    ],
    [
      'an aliased binding passing options reads some',
      'some',
      "import { transportPlugins, transportPlugins as tp } from './src/transport/index.ts';\n" +
        'export const config = { plugins: [...transportPlugins(), ...tp({ grpc: { a: 1 } })] };\n',
    ],
    [
      'a namespace member call passing options reads some',
      'some',
      "import * as transport from './src/transport/index.ts';\n" +
        'export const config = { plugins: [...transport.transportPlugins({ grpc: { a: 1 } })] };\n',
    ],
    [
      'the name inside a string reads none',
      'none',
      `${config("export const config = { plugins: [...transportPlugins()] };\nconst note = 'transportPlugins({ grpc: { a: 1 } })';")}`,
    ],
    [
      'a same-named export of another module passing options reads some',
      'some',
      "import { transportPlugins } from './other/module.ts';\n" +
        'export const config = { plugins: [...transportPlugins({ grpc: { a: 1 } })] };\n',
    ],
    [
      'a same-named export of another module with no argument reads none',
      'none',
      "import { transportPlugins } from './other/module.ts';\n" +
        'export const config = { plugins: [...transportPlugins()] };\n',
    ],
    [
      'a type-only import reads none',
      'none',
      "import type { transportPlugins } from './src/transport/index.ts';\n" +
        'export const config = { plugins: [] };\n',
    ],
    [
      'a call with no import binding passing options reads some',
      'some',
      'export const config = { plugins: [...transportPlugins({ grpc: { a: 1 } })] };\n',
    ],
    [
      'the .js specifier of the transport module passing options reads some',
      'some',
      "import { transportPlugins } from './src/transport/index.js';\n" +
        'export const config = { plugins: [...transportPlugins({ grpc: { a: 1 } })] };\n',
    ],
    [
      'the directory specifier of the transport module passing options reads some',
      'some',
      "import { transportPlugins } from './src/transport';\n" +
        'export const config = { plugins: [...transportPlugins({ grpc: { a: 1 } })] };\n',
    ],
    [
      'the extensionless specifier of the transport module passing options reads some',
      'some',
      "import { transportPlugins } from './src/transport/index';\n" +
        'export const config = { plugins: [...transportPlugins({ grpc: { a: 1 } })] };\n',
    ],
    [
      'a const alias of the binding reads unknown',
      'unknown',
      "import { transportPlugins } from './src/transport/index.ts';\n" +
        'const tp = transportPlugins;\n' +
        'export const config = { plugins: [...transportPlugins(), ...tp({ grpc: { a: 1 } })] };\n',
    ],
    [
      'a const alias with no argument call still reads unknown',
      'unknown',
      "import { transportPlugins } from './src/transport/index.ts';\n" +
        'const tp = transportPlugins;\n' +
        'export const config = { plugins: [...transportPlugins()] };\n',
    ],
    [
      'a computed member keyed by the name reads unknown',
      'unknown',
      "import * as transport from './src/transport/index.ts';\n" +
        'export const config = { plugins: [...transportPlugins(), ...transport["transportPlugins"]({ grpc: { a: 1 } })] };\n',
    ],
    [
      'a dynamic import of the module reads unknown',
      'unknown',
      "const { transportPlugins } = await import('./src/transport/index.ts');\n" +
        'export const config = { plugins: [...transportPlugins()] };\n',
    ],
    [
      'the first with-argument call decides, and a later one adds nothing',
      'some',
      "import { transportPlugins } from './src/transport/index.ts';\n" +
        'export const config = { plugins: [...transportPlugins({ grpc: { a: 1 } }), ...transportPlugins({ grpc: { b: 2 } })] };\n',
    ],
  ] as const)('%s', async (_label, expected, source) => {
    expect((await parseConfigAst(source)).transportPluginsArgument.state).toBe(expected);
  });

  it('carries the first with-argument call line', async () => {
    const source = config(
      'export const config = {\n  plugins: [...transportPlugins({ grpc: { a: 1 } })],\n};',
    );
    const ast = await parseConfigAst(source);
    expect(ast.transportPluginsArgument).toEqual({ state: 'some', line: 3 });
  });

  it('reads unknown when the config does not parse', async () => {
    const ast = await parseConfigAst(`${config('export const config = {};')}\nconst broken = {;\n`);
    expect(ast.transportPluginsArgument).toEqual({ state: 'unknown' });
    expect(ast.undecidable).toBeDefined();
  });
});
