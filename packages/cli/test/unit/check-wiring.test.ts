import { describe, expect, it } from 'vitest';
import { createFakeFs } from '../fixtures/fake-fs.ts';
import { runCli } from '../../src/cli.ts';
import {
  classifyWiring,
  installedProviderPackages,
  strictlyCalledOutsideImports,
  duplicatePluginFindings,
  unregisteredPluginFindings,
  wiringFinding,
  wiringSites,
} from '../../src/diagnostics/wiring.ts';
import { hostSeamSpecs } from '../../src/seams/registry.ts';
import { renderCheckFindings } from '../../src/diagnostics/render.ts';
import { parseConfigAst } from '../../src/diagnostics/config-ast.ts';
import {
  GATED_STARTER_ARMS,
  NAMED_INSTANCE_DEFAULTS,
  STARTER_ARMS,
  STARTER_ARM_FACTORIES,
} from '../../src/utils/starter-arms.ts';

async function classification(
  source: string,
  symbol: string,
): Promise<'wired' | 'unwired' | 'unclassifiable'> {
  return classifyWiring(await parseConfigAst(source), symbol);
}

async function finding(config: string, barrel: string, symbols: readonly string[], site: string) {
  return wiringFinding(config, await parseConfigAst(config), barrel, symbols, site);
}

async function duplicates(source: string) {
  return duplicatePluginFindings(await parseConfigAst(source));
}

async function unregistered(source: string, installed: ReadonlySet<string> | readonly string[]) {
  return unregisteredPluginFindings(await parseConfigAst(source), new Set(installed));
}

it('V12-59 reports installed uncalled providers once and respects starter ownership', async () => {
  const installed = new Set(['queue-plugin', 'mcp-plugin', 'not-a-provider']);
  expect(
    await unregistered("import { QueuePlugin } from '@setu-ts/queue-plugin';", installed),
  ).toEqual([
    { kind: 'plugin-unregistered', pkg: 'queue-plugin', symbol: 'QueuePlugin' },
    { kind: 'plugin-unregistered', pkg: 'mcp-plugin', symbol: 'McpPlugin' },
  ]);
  expect(await unregistered('QueuePlugin({}); McpPlugin({});', installed)).toEqual([]);
  expect(
    await unregistered(
      "import { createMicroserviceApp } from '@setu-ts/microservice-starter'; createMicroserviceApp({}); McpPlugin({});",
      installed,
    ),
  ).toEqual([]);
  expect(await unregistered('const unclassifiable = globalThis;', installed)).toEqual([]);
  expect(
    await unregistered('// QueuePlugin();\nconst text = "McpPlugin()";', installed),
  ).toHaveLength(2);
  expect(await unregistered('', new Set())).toEqual([]);
});

it('accepts a Cloudflare helper dependency without requiring registration', async () => {
  const installed = ['cloudflare-plugin', 'mcp-plugin'];
  const source = 'export function createApp(env = {}, waitUntil?: () => void) {}';
  expect(await unregistered(source, installed)).toEqual([
    { kind: 'plugin-unregistered', pkg: 'mcp-plugin', symbol: 'McpPlugin' },
  ]);
  expect(installedProviderPackages(new Set(installed))).toEqual(['@setu-ts/mcp-plugin']);
});

it('still reports a discarded CloudflarePlugin call', async () => {
  const source =
    "import { CloudflarePlugin } from '@setu-ts/cloudflare-plugin';\nCloudflarePlugin({ env: {} });";
  expect(await unregistered(source, ['cloudflare-plugin'])).toMatchObject([
    { kind: 'plugin-unregistered', pkg: 'cloudflare-plugin', symbol: 'CloudflarePlugin' },
  ]);
});

it('reports an installed logger nothing registers, but not under a starter that registers it', async () => {
  const installed = new Set(['logger-plugin']);
  expect(await unregistered('', installed)).toEqual([
    { kind: 'plugin-unregistered', pkg: 'logger-plugin', symbol: 'LoggerPlugin' },
  ]);
  expect(await unregistered('app.register(LoggerPlugin());', installed)).toEqual([]);
  for (const [pkg, symbol] of [
    ['rest-starter', 'createRestApp'],
    ['microservice-starter', 'createMicroserviceApp'],
    ['full-stack-starter', 'createFullStackAppFromConfig'],
  ]) {
    expect(
      await unregistered(`import { ${symbol} } from '@setu-ts/${pkg}';\n${symbol}({});`, installed),
      pkg,
    ).toEqual([]);
  }
  // Its plugin list registers them too; an unused import or a type registers nothing.
  for (const [source, count] of [
    [
      `import { buildRestPlugins } from '@setu-ts/rest-starter';\n` +
        'createApplication({ plugins: buildRestPlugins({}) });',
      0,
    ],
    [
      `import * as rest from '@setu-ts/rest-starter';\n` +
        'createApplication({ plugins: rest.buildRestPlugins({}) });',
      0,
    ],
    [`import { createRestApp } from '@setu-ts/rest-starter';\ncreateApplication({});`, 1],
    [
      `import type { RestStarterOptions } from '@setu-ts/rest-starter';\n` +
        'const options: RestStarterOptions = {}; createApplication(options);',
      1,
    ],
  ] as const)
    expect(await unregistered(source, installed), source).toHaveLength(count);
});

it('V12-59 recognises a provider called through an aliased import', async () => {
  const installed = new Set(['queue-plugin']);
  const aliased = "import { QueuePlugin as queue } from '@setu-ts/queue-plugin';";
  expect(
    await unregistered(`${aliased}\nconst value = queue({}); app.register(value);`, installed),
  ).toEqual([]);
  expect(
    await unregistered(
      `import { CAPABILITIES, QueuePlugin as q, type QueuePlugin as T } from "@setu-ts/queue-plugin";\n` +
        'const value = q({}); app.register(value);',
      installed,
    ),
  ).toEqual([]);
  // A commented-out aliased import adds no alias, so an unrelated call does not count.
  expect(
    await unregistered(
      "// import { QueuePlugin as init } from '@setu-ts/queue-plugin';\nimport { init } from './init.ts';\ninit();",
      installed,
    ),
  ).toHaveLength(1);
  expect(
    await unregistered(
      "/* import { QueuePlugin as init } from '@setu-ts/queue-plugin'; */\ninit();",
      installed,
    ),
  ).toHaveLength(1);
  // A `$` alias is an ordinary identifier, and `$Name(` is not a call to `Name`.
  expect(
    await unregistered(
      "import { QueuePlugin as $queue } from '@setu-ts/queue-plugin';\n" +
        'const value = $queue({}); app.register(value);',
      installed,
    ),
  ).toEqual([]);
  expect(await unregistered('$QueuePlugin({});', installed)).toHaveLength(1);
  // An alias that is never called, a type-only alias and another package's alias still warn.
  expect(await unregistered(aliased, installed)).toHaveLength(1);
  expect(
    await unregistered(
      "import { type QueuePlugin as queue } from '@setu-ts/queue-plugin';\nqueue({});",
      installed,
    ),
  ).toHaveLength(1);
  expect(
    await unregistered(
      "import { QueuePlugin as queue } from '@setu-ts/cache-plugin';\nqueue({});",
      installed,
    ),
  ).toHaveLength(1);
});

it('X91-3 requires registerModules to be called and consumes values outside imports', async () => {
  for (const source of [
    "import { registerModules } from './index.ts';",
    "import { registerModules } from './index.ts'; const pending = registerModules;",
  ])
    expect(await classification(source, 'registerModules')).toBe('unwired');
  expect(
    await classification(
      "import { GENERATED_PLUGINS } from './index.ts'; const p = [...GENERATED_PLUGINS];",
      'GENERATED_PLUGINS',
    ),
  ).toBe('wired');
});

it('classifies code and imports, masks strings/comments and refuses undecidable source', async () => {
  expect(await classification('use(APP_CONTROLLERS)', 'APP_CONTROLLERS')).toBe('wired');
  expect(
    await classification("import { APP_CONTROLLERS } from './index.ts';", 'APP_CONTROLLERS'),
  ).toBe('unwired');
  expect(
    await classification("// APP_CONTROLLERS\nconst label = 'APP_CONTROLLERS';", 'APP_CONTROLLERS'),
  ).toBe('unwired');
  expect(await classification('const label = `APP_CONTROLLERS`;', 'APP_CONTROLLERS')).toBe(
    'unwired',
  );
});

it('follows value-import aliases when classifying barrel wiring', async () => {
  expect(
    await classification(
      "import { registerModules as rm } from './src/modules/index.ts';\nrm(app.router, app.services);",
      'registerModules',
    ),
  ).toBe('wired');
  expect(
    await classification(
      `import { "registerModules" as rm } from './src/modules/index.ts';\nrm(app.router, app.services);`,
      'registerModules',
    ),
  ).toBe('wired');
  expect(
    await finding(
      "import { registerModules as rm } from './src/modules/index.ts';",
      'src/modules/index.ts',
      ['registerModules'],
      'registerModules',
    ),
  ).toEqual({
    kind: 'unwired',
    barrel: 'src/modules/index.ts',
    symbols: ['registerModules'],
    site: 'registerModules',
    outcome: 'unwired',
    unusedImports: ['registerModules'],
  });
  expect(
    await classification(
      "import { GENERATED_PLUGINS as P } from './src/plugins/index.ts';\nconst value = { ...P };",
      'GENERATED_PLUGINS',
    ),
  ).toBe('wired');
  expect(
    await classification(
      `import type { GENERATED_PLUGINS as P } from './src/plugins/index.ts';\nlet value: P;`,
      'GENERATED_PLUGINS',
    ),
  ).toBe('unwired');
});

it('classifies a config reading env by bracket access, still refusing a computed constructor', async () => {
  const config = [
    "import { registerModules } from './src/modules/index.ts';",
    "const secret = createRuntimeServices().env['JWT_SECRET'] ?? 'demo';",
    'registerModules(app.router, app.services);',
  ].join('\n');
  expect(await classification(config, 'registerModules')).toBe('wired');
  expect(await classification(config, 'GENERATED_PLUGINS')).toBe('unwired');
  expect(
    await classification(config.replace("['JWT_SECRET']", "['constructor']"), 'registerModules'),
  ).toBe('unclassifiable');
});

it('checks every host export and preserves the narrower generator inventory', () => {
  for (const installed of [
    new Set<string>(),
    new Set(['decorator-plugin', 'di-plugin', 'queue-plugin', 'cqrs-plugin', 'events-plugin']),
  ]) {
    const sites = wiringSites(installed, false);
    for (const spec of hostSeamSpecs(installed))
      expect(sites.get(spec.barrel)?.symbols).toEqual(spec.exports);
    expect(sites.get('src/modules/index.ts')?.symbols).toEqual([
      installed.has('decorator-plugin') ? 'MODULES' : 'registerModules',
    ]);
  }
  expect([...wiringSites(new Set(['queue-plugin']), true).keys()]).toEqual([
    'src/jobs/index.ts',
    'src/modules/index.ts',
  ]);
});

it('returns missing symbols only and names the starter decorators arm', async () => {
  expect(await finding('use(A, B)', 'src/index.ts', ['A', 'B'], 'config')).toBeUndefined();
  expect(await finding('use(A)', 'src/index.ts', ['A', 'B'], 'config')).toEqual({
    kind: 'unwired',
    barrel: 'src/index.ts',
    symbols: ['B'],
    site: 'config',
    outcome: 'unwired',
  });
  expect(
    await finding(
      `import { createRestApp } from '@setu-ts/rest-starter';`,
      'src/controllers/index.ts',
      ['APP_CONTROLLERS'],
      'controllers',
    ),
  ).toMatchObject({ starter: 'createRestApp', outcome: 'unwired' });
  expect(await finding('const x = `template`;', 'src/index.ts', ['A'], 'config')).toMatchObject({
    outcome: 'unwired',
  });
});

it('V12-32 classifies template substitutions and regex arrays without counting text references', async () => {
  for (const source of [
    'const base = `https://${host}`; use(APP_CONTROLLERS);',
    'const patterns = [/a/, /b/]; use(APP_CONTROLLERS);',
  ])
    expect(await classification(source, 'APP_CONTROLLERS')).toBe('wired');
  expect(await classification('const label = `APP_CONTROLLERS ${other}`;', 'APP_CONTROLLERS')).toBe(
    'unwired',
  );
});

it('matches a dotted or $-named call literally, not as a pattern', () => {
  // `.` and `$` are escaped: `ns.Plugin(` matches only that call, not `nsXPlugin(`.
  expect(strictlyCalledOutsideImports('ns.Plugin();\n', 'ns.Plugin')).toBe(true);
  expect(strictlyCalledOutsideImports('nsXPlugin();\n', 'ns.Plugin')).toBe(false);
  expect(strictlyCalledOutsideImports('$plugin();\n', '$plugin')).toBe(true);
  expect(strictlyCalledOutsideImports('a$plugin();\n', '$plugin')).toBe(false);
  // The lookbehind refuses a `$` before the name: `$transportPlugins()` is another call.
  expect(strictlyCalledOutsideImports('$transportPlugins();\n', 'transportPlugins')).toBe(false);
});

it('reports every always-registered starter arm duplicated by a hand registration', async () => {
  for (const starter of STARTER_ARMS) {
    for (const [pkg, arm] of starter.arms) {
      if (GATED_STARTER_ARMS.has(pkg)) continue;
      const symbol = STARTER_ARM_FACTORIES.get(pkg)!;
      const imports =
        `import { ${starter.symbol} } from '@setu-ts/${starter.pkg}';\n` +
        `import { ${symbol} } from '@setu-ts/${pkg}';\n`;
      const source = `${imports}const app = ${starter.symbol}({});\napp.register(${symbol}());`;
      expect(await duplicates(source), `${starter.symbol} ${pkg}`).toEqual([
        {
          kind: 'plugin-registered-twice',
          pkg,
          symbol,
          line: 4,
          starter: starter.symbol,
          arm,
        },
      ]);
      expect(
        await duplicates(`${imports}app.register(${symbol}());`),
        `${starter.symbol} ${pkg} without starter`,
      ).toEqual([]);
    }
  }
});

it.each(['health', 'metrics', 'openapi'])(
  'accepts a hand registration beside %s: false, but not beside its default',
  async (arm) => {
    const [pkg] = [...STARTER_ARMS[0]!.arms].find(([, name]) => name === arm)!;
    const symbol = STARTER_ARM_FACTORIES.get(pkg)!;
    for (const [value, expected] of [
      ['false', 0],
      ['undefined', 1],
      ['{}', 1],
    ] as const) {
      const source =
        `import { createRestApp } from '@setu-ts/rest-starter';\n` +
        `import { ${symbol} } from '@setu-ts/${pkg}';\n` +
        `const app = createRestApp({ ${arm}: ${value} });\napp.register(${symbol}());`;
      expect(await duplicates(source), value).toHaveLength(expected);
    }
  },
);

it('reports a hand registration only when a gated starter arm is set', async () => {
  for (const [options, expected] of [
    ['{ database: {} }', 1],
    ['{ database: undefined }', 0],
    ['{}', 0],
  ] as const) {
    const source =
      `import { createRestApp } from '@setu-ts/rest-starter';\n` +
      "import { DatabasePlugin } from '@setu-ts/database-plugin';\n" +
      `const app = createRestApp(${options});\n` +
      'app.register(DatabasePlugin());';
    expect(await duplicates(source), options).toHaveLength(expected);
  }
});

it('follows aliases, namespace factories, one const hop and register arrays for duplicate registrations', async () => {
  const prefix =
    `import { createRestApp } from '@setu-ts/rest-starter';\n` +
    "import { ConfigPlugin as config } from '@setu-ts/config-plugin';\n" +
    'const app = createRestApp({});\n';
  for (const registration of [
    'app.register(config());',
    'app.register(plugins.ConfigPlugin());',
    'const value = config(); app.register(value);',
    'app.register([config()]);',
  ]) {
    const source =
      (registration.includes('plugins.')
        ? prefix.replace(
            "import { ConfigPlugin as config } from '@setu-ts/config-plugin';",
            "import * as plugins from '@setu-ts/config-plugin';",
          )
        : prefix) + registration;
    expect(await duplicates(source), registration).toMatchObject([
      { kind: 'plugin-registered-twice', pkg: 'config-plugin', symbol: 'ConfigPlugin' },
    ]);
  }
});

it('applies named-instance defaults to hand and starter plugin options', async () => {
  for (const [pkg, defaultName] of NAMED_INSTANCE_DEFAULTS) {
    const symbol = STARTER_ARM_FACTORIES.get(pkg)!;
    const arm = STARTER_ARMS.find((starter) => starter.arms.has(pkg))!.arms.get(pkg)!;
    const imports =
      "import { createFullStackAppFromConfig } from '@setu-ts/full-stack-starter';\n" +
      `import { ${symbol} } from '@setu-ts/${pkg}';\n`;
    const options = (extra: string) => `const app = createFullStackAppFromConfig({ ${extra} });\n`;
    const gated = pkg === 'database-plugin' ? `${arm}: {}, ` : '';

    expect(
      await duplicates(`${imports}${options(gated)}app.register(${symbol}({ name: 'other' }));`),
      `${pkg} non-default hand name`,
    ).toEqual([]);
    expect(
      await duplicates(
        `${imports}${options(gated)}app.register(${symbol}({ name: ${JSON.stringify(defaultName)} }));`,
      ),
      `${pkg} default hand name`,
    ).toHaveLength(1);
    expect(
      await duplicates(
        `${imports}${options(gated)}app.register(${symbol}({ name: process.env.X }));`,
      ),
      `${pkg} opaque hand name`,
    ).toEqual([]);
    expect(
      await duplicates(
        `${imports}${options(`${arm}: { name: 'other' }, `)}app.register(${symbol}());`,
      ),
      `${pkg} named starter arm`,
    ).toEqual([]);
    expect(
      await duplicates(`${imports}${options(gated)}app.register(${symbol}(opts));`),
      `${pkg} opaque hand argument`,
    ).toEqual([]);
  }
});

it('does not report unprovable hand registrations or unknown starter options', async () => {
  const imports =
    "import { createFullStackAppFromConfig } from '@setu-ts/full-stack-starter';\n" +
    "import { CachePlugin } from '@setu-ts/cache-plugin';\n";
  expect(
    await duplicates(
      `${imports}function helper() { return CachePlugin(); }\n` +
        'const app = createFullStackAppFromConfig({});',
    ),
  ).toEqual([]);
  expect(
    await duplicates(
      `${imports}const options = {};\n` +
        'const app = createFullStackAppFromConfig(options);\n' +
        'app.register(CachePlugin());',
    ),
  ).toEqual([]);
  for (const build of ['() => ({ cache: {} })', 'function () { return { cache: {} }; }'])
    expect(
      await duplicates(
        `${imports}const app = createFullStackAppFromConfig(${build});\n` +
          'app.register(CachePlugin());',
      ),
      build,
    ).toHaveLength(1);
});

it('does not report duplicate plugin registrations for a re-exported createApp', async () => {
  const source =
    "import { createFullStackAppFromConfig } from '@setu-ts/full-stack-starter';\n" +
    "import { CachePlugin } from '@setu-ts/cache-plugin';\n" +
    "export { createApp } from './app.ts';\n" +
    'const app = createFullStackAppFromConfig({});\n' +
    'app.register(CachePlugin());';
  expect(await duplicates(source)).toEqual([]);
});

it('warns when every provider call is provably discarded and stays quiet for unknown flow', async () => {
  const imports = "import { ViewPlugin } from '@setu-ts/view-plugin';\n";
  const discarded = await unregistered(`${imports}const value = ViewPlugin();`, ['view-plugin']);
  expect(discarded).toMatchObject([
    { kind: 'plugin-unregistered', pkg: 'view-plugin', symbol: 'ViewPlugin', line: 2 },
  ]);
  const printed: string[] = [];
  renderCheckFindings(discarded, (line) => printed.push(line));
  expect(printed.join('\n')).toContain(
    'ViewPlugin is called but its result is never used (line 2)',
  );
  expect(await unregistered(`${imports}ViewPlugin();`, ['view-plugin'])).toMatchObject([
    { kind: 'plugin-unregistered', pkg: 'view-plugin', symbol: 'ViewPlugin', line: 2 },
  ]);

  for (const body of [
    'const value = ViewPlugin(); app.register(value);',
    'const plugins = [...(flag ? [ViewPlugin()] : [])]; app.register(plugins);',
    'const value = flag ? ViewPlugin() : null; app.register(value);',
    'let value = ViewPlugin(); app.register(value);',
    'const first = ViewPlugin(); const second = first; app.register(second);',
    'function helper() { return ViewPlugin(); } app.register(helper());',
    'const options = { plugin: ViewPlugin() }; app.register(options.plugin);',
  ])
    expect(await unregistered(`${imports}${body}`, ['view-plugin']), body).toEqual([]);
});

it('counts only the factory an arm stands for, not another export of its package', async () => {
  const messaging =
    "import { createMicroserviceApp } from '@setu-ts/microservice-starter';\n" +
    "import { EventsMessagingBridge, MessagingPlugin } from '@setu-ts/messaging-plugin';\n" +
    'const app = createMicroserviceApp({ messaging: { broker: "memory" } });\n';
  expect(await duplicates(`${messaging}app.register(EventsMessagingBridge({}));`)).toEqual([]);
  expect(await duplicates(`${messaging}app.register(MessagingPlugin({}));`)).toHaveLength(1);
  const session =
    `import { createRestApp } from '@setu-ts/rest-starter';\n` +
    "import { SessionStore } from '@setu-ts/session-plugin';\n" +
    "const app = createRestApp({ session: { secret: 's' } });\n" +
    'app.services.register(SessionStore({}));';
  expect(await duplicates(session)).toEqual([]);
});

it('treats a required or optional waitUntil parameter as a Workers config', async () => {
  for (const parameter of [
    'waitUntil: (p: Promise<unknown>) => void',
    '_waitUntil: (p: Promise<unknown>) => void',
    'waitUntil?: (p: Promise<unknown>) => void',
  ])
    expect(
      await unregistered(`export function createApp(env: unknown, ${parameter}) { return env; }`, [
        'cache-plugin',
        'storage-plugin',
      ]),
      parameter,
    ).toEqual([]);
  // Innocent: a waitUntil that is not a parameter does not make a Workers config.
  expect(
    await unregistered('const waitUntil = 1; export function createApp() { return waitUntil; }', [
      'cache-plugin',
    ]),
  ).toHaveLength(1);
});

it('exempts messaging on a Workers config whose CloudflarePlugin call carries the messaging arm', async () => {
  // The scaffold's shape: the messaging key sits past a conditional spread,
  // which the AST walk reads past.
  const workersConfig = (options: string): string =>
    "import { CloudflarePlugin } from '@setu-ts/cloudflare-plugin';\n" +
    'export function createApp(env: unknown, waitUntil?: (p: Promise<unknown>) => void) {\n' +
    `  return createApplication({ plugins: [CloudflarePlugin({ env, ...(waitUntil ? { waitUntil } : {}), ${options} })] });\n` +
    '}\n';
  expect(
    await unregistered(workersConfig("messaging: { binding: 'MESSAGES' }"), ['messaging-plugin']),
  ).toEqual([]);
  // The same config without the messaging key reports W006 as today.
  expect(
    await unregistered(workersConfig("queue: { binding: 'JOBS' }"), ['messaging-plugin']),
  ).toHaveLength(1);
  // A non-Workers config with that call reports W006 as today.
  const notWorkers =
    "import { CloudflarePlugin } from '@setu-ts/cloudflare-plugin';\n" +
    'export function createApp() {\n' +
    "  return createApplication({ plugins: [CloudflarePlugin({ env: {}, messaging: { binding: 'MESSAGES' } })] });\n" +
    '}\n';
  expect(await unregistered(notWorkers, ['messaging-plugin'])).toHaveLength(1);
});

// Auth is not in this table: W006 does not apply to auth-plugin, so a row for it
// could never fail.
describe('no W006 after each written registration', () => {
  // The plain `createApp` the rest and microservice scaffolds emit.
  const PLAIN =
    "import { createApplication } from '@setu-ts/kernel';\n\nexport function createApp() {\n  return createApplication({\n    plugins: [\n      ...(devtool?.plugins ?? []),\n    ],\n  });\n}\n";

  async function added(argv: readonly string[]): Promise<string> {
    const fs = createFakeFs({ '/app/package.json': '{}', '/app/setu.config.ts': PLAIN });
    expect(
      await runCli(['add', ...argv], {
        fs,
        cwd: '/app',
        now: () => 0,
        log: () => {},
        error: () => {},
      }),
    ).toBe(0);
    return fs.read('/app/setu.config.ts');
  }

  for (const [name, argv, pkg] of [
    ['database', ['database'], 'database-plugin'],
    ['database --type memory', ['database', '--type', 'memory'], 'database-plugin'],
    ['mail --provider smtp', ['mail', '--provider', 'smtp'], 'mail-plugin'],
    ['mail --provider ses', ['mail', '--provider', 'ses'], 'mail-plugin'],
    ['telemetry', ['telemetry'], 'telemetry-plugin'],
  ] as const) {
    it(`add ${name} leaves no W006 for ${pkg}`, async () => {
      expect(await unregistered(await added(argv), [pkg])).toEqual([]);
    });
  }

  // The per-package Workers rule writes telemetry and websocket there, so
  // neither leaves an installed-but-uncalled plugin (W006) on a Workers
  // config. The mail arms print on Workers instead — the SES reachability
  // probe cannot answer without AWS credentials — and would leave one, so
  // they are not rows here.
  const WORKERS_PLAIN =
    "import { createApplication } from '@setu-ts/kernel';\nimport { GENERATED_PLUGINS } from './src/plugins/index.ts';\n\nexport function createApp() {\n  return createApplication({\n    plugins: [\n      ...GENERATED_PLUGINS,\n    ],\n  });\n}\n";

  async function addedOnWorkers(argv: readonly string[]): Promise<string> {
    const fs = createFakeFs({
      '/app/package.json': '{}',
      '/app/wrangler.toml': 'name = "app"\n',
      '/app/setu.config.ts': WORKERS_PLAIN,
    });
    expect(
      await runCli(['add', ...argv], {
        fs,
        cwd: '/app',
        now: () => 0,
        log: () => {},
        error: () => {},
      }),
    ).toBe(0);
    return fs.read('/app/setu.config.ts');
  }

  for (const [name, argv, pkg] of [
    ['telemetry', ['telemetry'], 'telemetry-plugin'],
    ['websocket', ['websocket'], 'websocket-plugin'],
  ] as const) {
    it(`add ${name} on a Workers config leaves no W006 for ${pkg}`, async () => {
      expect(await unregistered(await addedOnWorkers(argv), [pkg])).toEqual([]);
    });
  }
});

it('reports cloudflare-plugin without a call only when the config imports CloudflarePlugin', async () => {
  const app =
    "import { createApplication } from '@setu-ts/kernel';\nexport const createApp = () => createApplication({ plugins: [] });\n";
  const imported = "import { CloudflarePlugin } from '@setu-ts/cloudflare-plugin';\n" + app;
  expect(await unregistered(app, ['cloudflare-plugin'])).toEqual([]);
  expect(await unregistered(imported, ['cloudflare-plugin'])).toMatchObject([
    { kind: 'plugin-unregistered', symbol: 'CloudflarePlugin' },
  ]);
});
