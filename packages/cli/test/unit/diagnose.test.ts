import { expect, it } from 'vitest';
import { renderCheckFindings } from '../../src/diagnostics/render.ts';
import { diagnoseProject, readSnapshot } from '../../src/diagnostics/diagnose.ts';
import { moduleActive, moduleSymbol } from '../../src/diagnostics/modules.ts';
import { runCli } from '../../src/cli.ts';
import { createFakeFs } from '../fixtures/fake-fs.ts';
import { findingId } from '../../src/diagnostics/ids.ts';
import {
  renderFunctionalModuleBarrel,
  renderFunctionalModuleIndex,
} from '../../src/seams/modules.ts';
import { FUNCTIONAL_CONTROLLERS_SEAM } from '../../src/seams/http.ts';
import { deriveNames } from '../../src/utils/names.ts';
import { MODULE_INDEX_MARKER } from '../../src/seams/modules.ts';
import { flatArtifactFiles } from '../../src/utils/project-layout.ts';

it('V12-59 includes the warning id in serialized findings and skips unreadable configs', async () => {
  const fs = createFakeFs({ '/app/setu.config.ts': 'export function createApp() {}' });
  const diagnosis = await diagnoseProject(fs, '/app', new Set(['mcp-plugin']));
  const json = JSON.stringify(
    diagnosis.findings.map((finding) => ({ id: findingId(finding), ...finding })),
  );
  expect(JSON.parse(json)).toContainEqual({
    id: 'setu.W006',
    kind: 'plugin-unregistered',
    pkg: 'mcp-plugin',
    symbol: 'McpPlugin',
  });
  for (const source of ['const unclassifiable = globalThis;']) {
    await fs.writeFile('/app/setu.config.ts', new TextEncoder().encode(source));
    expect(
      (await diagnoseProject(fs, '/app', new Set(['mcp-plugin']))).findings.some(
        (finding) => finding.kind === 'plugin-unregistered',
      ),
    ).toBe(false);
  }
});

it('M1 L1 keeps each collapsed warning scoped to its own diagnostic group', async () => {
  const fs = createFakeFs({
    '/app/setu.config.ts': 'const label = globalThis;',
    '/app/src/modules/orders/index.ts': 'export function registerOrdersModule() {}',
    '/app/src/modules/index.ts': 'registerOrdersModule();',
  });
  const diagnosis = await diagnoseProject(fs, '/app', new Set(), { module: 'orders' });
  for (const group of [diagnosis.findings, diagnosis.generateWiring]) {
    expect(
      group.filter((finding) => finding.kind === 'unwired' && finding.stop !== undefined),
    ).toHaveLength(1);
  }
  // check's warning names only what check requires; generate's names generate's own sites.
  expect(diagnosis.findings.find((finding) => finding.kind === 'unwired')).toMatchObject({
    symbols: ['registerModules'],
  });
  expect(diagnosis.generateWiring).toMatchObject([{ symbols: ['registerModules'] }]);
  // generate's groups keep their own barrel-scoped findings, each carrying the stop.
  expect(diagnosis.moduleWiring).toMatchObject([
    { barrel: 'src/modules/index.ts', symbols: ['registerModules'], stop: { line: 1 } },
  ]);
});

it('returns typed scanner findings, legacy notices and raw generator inputs without writes', async () => {
  const fs = createFakeFs({
    '/app/src/controllers/bad.controller.ts': '',
    '/app/src/controllers/Bad.controller.ts': '',
    '/app/src/controllers/manual.controller.ts': 'export function registerManualRoutes() {}',
    '/app/src/modules/Bad/Bad.controller.ts': '',
    '/app/src/modules/missing/missing.controller.ts': '',
    '/app/src/routes/old.routes.ts': '',
    '/app/setu.config.ts': 'registerManualRoutes(app.router); registerGeneratedRoutes(app.router);',
  });
  const result = await diagnoseProject(fs, '/app', new Set());
  expect(result.findings.map((f) => f.kind)).toEqual([
    'module-rejected',
    'module-skipped',
    'artifact-skipped',
    'artifact-invalid',
    'manual-registration',
    'legacy-layout',
    'legacy-registrar',
    'module-inactive',
    'artifact-skipped',
    'mixed-layout',
  ]);
  expect(result.modules).toEqual(['missing']);
  expect(fs.writes).toEqual([]);
});

it('opens the capped config only once across every family and module scan', async () => {
  const fs = createFakeFs({
    '/app/setu.config.ts': 'registerModules;',
    '/app/src/modules/orders/orders.controller.ts': 'export function registerOrdersRoutes() {}',
    '/app/src/modules/orders/index.ts': 'export function registerOrdersModule() {}',
  });
  let reads = 0;
  await diagnoseProject(
    {
      ...fs,
      readFile: (path) => {
        if (path === '/app/setu.config.ts') reads++;
        return fs.readFile(path);
      },
    },
    '/app',
    new Set(),
  );
  expect(reads).toBe(1);
});

it('follows the config imports once across every family and module scan', async () => {
  const fs = createFakeFs({
    '/app/setu.config.ts':
      "import * as lib from './src/lib.ts';\nregisterModules;\nObject.values(lib);\n",
    '/app/src/lib.ts': "export * from './plugins/audit.plugin.ts';\n",
    '/app/src/plugins/audit.plugin.ts': 'export function AuditPlugin() {}',
    '/app/src/modules/orders/orders.controller.ts': 'export function registerOrdersRoutes() {}',
    '/app/src/modules/orders/index.ts': 'export function registerOrdersModule() {}',
    '/app/src/modules/users/users.controller.ts': 'export function registerUsersRoutes() {}',
    '/app/src/modules/users/index.ts': 'export function registerUsersModule() {}',
  });
  let reads = 0;
  await diagnoseProject(
    {
      ...fs,
      readFile: (path) => {
        if (path === '/app/src/lib.ts') reads++;
        return fs.readFile(path);
      },
    },
    '/app',
    new Set(),
  );
  expect(reads).toBe(1);
});

it('answers a followed read of the config from the diagnosis snapshot', async () => {
  const fs = createFakeFs({
    '/app/setu.config.ts': "import * as lib from './src/lib.ts';\nObject.values(lib);\n",
    '/app/src/lib.ts': "export * from '../setu.config.ts';\n",
    '/app/src/plugins/audit.plugin.ts': 'export function AuditPlugin() {}',
  });
  const opened: string[] = [];
  await diagnoseProject(
    {
      ...fs,
      readRegularFile: async (path: string) => {
        opened.push(path);
        if (path === '/app/setu.config.ts')
          throw new Error('the config must come from the snapshot');
        return await fs.readFile(path);
      },
    },
    '/app',
    new Set(),
  );
  expect(opened).toContain('/app/src/lib.ts');
  expect(opened).not.toContain('/app/setu.config.ts');
});

it('answers the config from the snapshot at its real path behind a linked root', async () => {
  const fs = createFakeFs({
    '/app/setu.config.ts': "import * as lib from './src/lib.ts';\nObject.values(lib);\n",
    '/app/src/lib.ts': "export * from '../setu.config.ts';\n",
  });
  // /app is a link to /real/app: every real path answers under /real.
  const toReal = (path: string): string =>
    path === '/app' ? '/real/app' : path.replace(/^\/app\//, '/real/app/');
  const fromReal = (path: string): string => path.replace(/^\/real\/app/, '/app');
  const opened: string[] = [];
  await diagnoseProject(
    {
      ...fs,
      realPath: async (path: string) => toReal(await fs.realPath!(path)),
      readRegularFile: async (path: string) => {
        opened.push(path);
        if (path === '/real/app/setu.config.ts')
          throw new Error('the config must come from the snapshot');
        return await fs.readFile(fromReal(path));
      },
    },
    '/app',
    new Set(),
  );
  expect(opened).toContain('/real/app/src/lib.ts');
  expect(opened).not.toContain('/real/app/setu.config.ts');
});

it('answers the config from the snapshot when realPath answers in Windows form', async () => {
  const fs = createFakeFs({
    '/app/setu.config.ts': "import * as lib from './src/lib.ts';\nObject.values(lib);\n",
    '/app/src/lib.ts': "export * from '../setu.config.ts';\n",
  });
  const toNative = (path: string): string =>
    path === '/app' ? 'C:\\proj' : `C:\\proj${path.slice('/app'.length).replaceAll('/', '\\')}`;
  const fromNative = (path: string): string =>
    `/app${path.slice('C:\\proj'.length).replaceAll('\\', '/')}`;
  const opened: string[] = [];
  await diagnoseProject(
    {
      ...fs,
      realPath: async (path: string) => toNative(await fs.realPath!(path)),
      readRegularFile: async (path: string) => {
        opened.push(path);
        if (!path.startsWith('C:\\proj\\')) throw new Error(`cannot open ${path}`);
        if (path === 'C:\\proj\\setu.config.ts')
          throw new Error('the config must come from the snapshot');
        return await fs.readFile(fromNative(path));
      },
    },
    '/app',
    new Set(),
  );
  expect(opened).toContain('C:\\proj\\src\\lib.ts');
  expect(opened).not.toContain('C:\\proj\\setu.config.ts');
});

it('refuses a snapshot read larger than the caller bound', async () => {
  const bytes = new Uint8Array(5);
  await expect(readSnapshot(bytes, '/app/setu.config.ts', 5)).resolves.toBe(bytes);
  await expect(readSnapshot(bytes, '/app/setu.config.ts', 4)).rejects.toThrow(
    '/app/setu.config.ts: expected a regular file at most 4 bytes',
  );
});

it('diagnoses inactive and internally broken functional modules, including a targeted scan', async () => {
  const fs = createFakeFs({ '/app/package.json': '{}' });
  const run = (args: readonly string[]) =>
    runCli(args, { fs, cwd: '/app', now: () => 0, log: () => {}, error: () => {} });
  expect(await run(['generate', 'module', 'orders'])).toBe(0);
  await fs.writeFile('/app/src/modules/index.ts', new TextEncoder().encode(''));
  await fs.writeFile('/app/src/modules/orders/broken.controller.ts', new TextEncoder().encode(''));
  const result = await diagnoseProject(fs, '/app', new Set());
  expect(result.findings).toContainEqual({
    kind: 'module-inactive',
    module: 'orders',
    symbol: 'registerOrdersModule',
    mode: 'functional',
  });
  expect(result.findings).toContainEqual({
    kind: 'artifact-skipped',
    path: 'src/modules/orders/broken.controller.ts',
    missing: ['registerBrokenRoutes'],
  });
  expect(result.moduleArtifacts.get('orders')).toEqual({ controller: ['orders'] });
  const target = await diagnoseProject(fs, '/app', new Set(), { module: 'orders' });
  expect(target.artifacts).toEqual({ controller: ['orders'] });
  expect(target.findings.filter((f) => f.kind === 'artifact-skipped')).toHaveLength(1);
});

it('diagnoses class modules and preserves legacy migration names', async () => {
  const fs = createFakeFs({
    '/app/src/modules/orders/orders.controller.ts': 'export class OrdersController {}',
    '/app/src/modules/orders/orders.service.ts': 'export class OrdersService {}',
    '/app/src/modules/orders/orders.module.ts': 'export class OrdersModule {}',
    '/app/src/modules/legacy/legacy.controller.ts': 'export class LegacyController {}',
    '/app/src/modules/legacy/legacy.service.ts': 'export class LegacyService {}',
  });
  const result = await diagnoseProject(fs, '/app', new Set(['decorator-plugin']));
  expect(result.legacyModules).toEqual(['legacy']);
  expect(result.findings).toContainEqual({
    kind: 'module-inactive',
    module: 'orders',
    symbol: 'OrdersModule',
    mode: 'class-based',
  });
});

it('collapses all createApp re-export spellings into one located W001', async () => {
  for (const [source, specifier, line] of [
    ["export { createApp } from './app.ts';", './app.ts', 1],
    ["export { x as createApp } from './app.ts';", './app.ts', 1],
    ["export { default as createApp } from './app.ts';", './app.ts', 1],
    ["import { x as createApp } from './app.ts';\nexport { createApp };", './app.ts', 2],
    ["export * from './app.ts';", './app.ts', 1],
  ] as const) {
    const fs = createFakeFs({
      '/app/package.json': JSON.stringify({
        dependencies: {
          '@setu-ts/view-plugin': '^0.13.0',
          '@setu-ts/cache-plugin': '^0.13.0',
        },
      }),
      '/app/setu.config.ts': source,
      '/app/src/modules/index.ts': '',
    });
    const diagnosis = await diagnoseProject(fs, '/app', new Set(['view-plugin', 'cache-plugin']));
    const unwired = diagnosis.findings.filter((finding) => finding.kind === 'unwired');
    expect(unwired, source).toHaveLength(1);
    expect(unwired[0]).toMatchObject({
      kind: 'unwired',
      outcome: 'unclassifiable',
      stop: { reason: `re-exported createApp from ${specifier}`, line },
    });
    expect(findingId(unwired[0]!)).toBe('setu.W001');
    expect(
      diagnosis.findings.some((finding) => finding.kind === 'plugin-unregistered'),
      source,
    ).toBe(false);

    const printed: string[] = [];
    renderCheckFindings(unwired, (text) => printed.push(text));
    expect(printed.join('\n')).toContain('@setu-ts/view-plugin');
    expect(printed.join('\n')).toContain('@setu-ts/cache-plugin');
  }
});

it('reports what a createApp built elsewhere hides, and still what it holds', async () => {
  const fs = createFakeFs({
    '/app/package.json': '{}',
    '/app/setu.config.ts':
      "import { createFullStackAppFromConfig } from '@setu-ts/full-stack-starter';\n" +
      "import { CachePlugin } from '@setu-ts/cache-plugin';\n" +
      "import { build } from './src/app.ts';\n" +
      'export async function createApp() {\n' +
      '  const app = await build(createFullStackAppFromConfig(() => ({ cache: {} })));\n' +
      '  app.register(CachePlugin());\n' +
      '  return app;\n' +
      '}\n',
    '/app/src/modules/index.ts': '',
  });
  const { findings } = await diagnoseProject(fs, '/app', new Set(['view-plugin', 'cache-plugin']));
  const ids = findings.map(findingId);
  expect(ids.filter((id) => id === 'setu.W001')).toHaveLength(1);
  expect(ids).not.toContain('setu.E006');
  expect(ids).not.toContain('setu.W006');
  // Found in the text itself, so it stays.
  expect(ids).toContain('setu.E019');
  const printed: string[] = [];
  renderCheckFindings(findings, (text) => printed.push(text));
  expect(printed.join('\n')).toContain(
    'setu.config.ts has a createApp that returns build() from ./src/app.ts at line 5; ' +
      'setu check cannot tell whether it registers registerModules, and ' +
      'setu check cannot check installed providers @setu-ts/view-plugin.',
  );
});

it('lists no plugin the file registers, and says nothing when none is left', async () => {
  const compose = async (body: string, installed: readonly string[], barrel = {}) =>
    (
      await diagnoseProject(
        createFakeFs({
          '/app/package.json': '{}',
          '/app/setu.config.ts':
            "import { createApplication } from '@setu-ts/kernel';\n" +
            "import { cacheMiddleware, CachePlugin } from '@setu-ts/cache-plugin';\n" +
            "import { buildFullStackPlugins, createFullStackAppFromConfig } from '@setu-ts/full-stack-starter';\n" +
            "import { withErrors } from './src/errors.ts';\n" +
            `export async function createApp() {\n  ${body}\n  return withErrors(app);\n}\n`,
          ...barrel,
        }),
        '/app',
        new Set(installed),
      )
    ).findings.filter((finding) => finding.kind === 'unwired');
  const check = (plugins: string, installed: readonly string[], barrel = {}) =>
    compose(`const app = createApplication({ plugins: [${plugins}] });`, installed, barrel);
  expect(await check('CachePlugin()', ['cache-plugin'])).toEqual([]);
  expect(await check('CachePlugin()', ['cache-plugin', 'view-plugin'])).toMatchObject([
    { uncheckedProviders: ['@setu-ts/view-plugin'] },
  ]);
  expect(await check('', ['cache-plugin'])).toMatchObject([
    { uncheckedProviders: ['@setu-ts/cache-plugin'] },
  ]);
  // A call counts when its value is used; a bare one does not.
  for (const [body, unchecked] of [
    ['const plugins = [CachePlugin()]; const app = createApplication({ plugins });', []],
    ['const c = CachePlugin(); const app = createApplication({ plugins: [c] });', []],
    ['const l = [CachePlugin()]; const app = createApplication({ plugins: [...l] });', []],
    ['CachePlugin(); const app = createApplication({});', ['@setu-ts/cache-plugin']],
    ['const c = CachePlugin(); const app = createApplication({});', ['@setu-ts/cache-plugin']],
    // A helper of the package registers nothing.
    [
      'const app = createApplication({}); app.middleware.add(cacheMiddleware({}));',
      ['@setu-ts/cache-plugin'],
    ],
  ] as const) {
    const found = await compose(body, ['cache-plugin']);
    expect(
      found.flatMap((finding) => finding.uncheckedProviders ?? []),
      body,
    ).toEqual(unchecked);
  }
  // A starter registers its own plugins, and an optional one only when its option is set.
  for (const [options, unchecked] of [
    ['{}', ['@setu-ts/sse-plugin']],
    ['{ realtime: { sse: undefined } }', ['@setu-ts/sse-plugin']],
    ['{ realtime: { sse: {} } }', []],
  ] as const) {
    const found = await compose(
      `const app = await createFullStackAppFromConfig(() => (${options}));`,
      ['full-stack-starter', 'sse-plugin', 'cache-plugin'],
    );
    expect(
      found.flatMap((finding) => finding.uncheckedProviders ?? []),
      options,
    ).toEqual(unchecked);
  }
  // The options of a starter's plugin list are not read, so its optional arms are unknown.
  expect(
    await check('...buildFullStackPlugins({ realtime: { sse: {} } })', [
      'full-stack-starter',
      'cache-plugin',
      'sse-plugin',
    ]),
  ).toMatchObject([{ uncheckedProviders: ['@setu-ts/sse-plugin'] }]);
  // A generated barrel nothing here calls is still named.
  expect(
    await check('CachePlugin()', ['cache-plugin'], { '/app/src/modules/index.ts': '' }),
  ).toMatchObject([{ symbols: ['registerModules'], uncheckedProviders: [] }]);
});

it('keeps a local createApp and unrelated re-export on the normal wiring path', async () => {
  const local = createFakeFs({
    '/app/package.json': '{}',
    '/app/setu.config.ts': "export function createApp() {}\nexport * from './other.ts';",
    '/app/src/modules/index.ts': '',
  });
  const localFindings = (await diagnoseProject(local, '/app', new Set())).findings.filter(
    (finding) => finding.kind === 'unwired',
  );
  expect(localFindings).toMatchObject([{ outcome: 'unwired', barrel: 'src/modules/index.ts' }]);
  expect(localFindings.some((finding) => finding.stop !== undefined)).toBe(false);

  const unrelated = createFakeFs({
    '/app/package.json': '{}',
    '/app/h.ts': 'export const helper = 1;',
    '/app/setu.config.ts':
      "export { helper } from './h.ts';\n" +
      "import { registerModules } from './src/modules/index.ts';\n" +
      'registerModules(app.router, app.services);',
    '/app/src/modules/index.ts': renderFunctionalModuleBarrel([]),
  });
  expect((await diagnoseProject(unrelated, '/app', new Set())).findings).toEqual([]);
});

it('does not report a hand duplicate when createApp is re-exported', async () => {
  const fs = createFakeFs({
    '/app/package.json': '{}',
    '/app/setu.config.ts':
      "import { createFullStackAppFromConfig } from '@setu-ts/full-stack-starter';\n" +
      "import { CachePlugin } from '@setu-ts/cache-plugin';\n" +
      "export { createApp } from './app.ts';\n" +
      'const app = createFullStackAppFromConfig({});\n' +
      'app.register(CachePlugin());',
  });
  const diagnosis = await diagnoseProject(fs, '/app', new Set());
  expect(diagnosis.findings.some((finding) => finding.kind === 'plugin-registered-twice')).toBe(
    false,
  );
});

it('uses calls and MODULES elements rather than imports, exports or another array as activation', () => {
  for (const mode of ['functional', 'class-based'] as const) {
    const symbol = moduleSymbol('orders', mode);
    expect(moduleActive(`import { ${symbol} } from './orders/index.ts';`, symbol, mode)).toBe(
      false,
    );
    expect(moduleActive(`export const other = [${symbol}];`, symbol, mode)).toBe(false);
    expect(moduleActive('const label = `template`;', symbol, mode)).toBe(false);
    expect(
      moduleActive(
        mode === 'functional'
          ? `${symbol}(router, services);`
          : `export const MODULES = [${symbol}];`,
        symbol,
        mode,
      ),
    ).toBe(true);
  }
});

it('exposes the composing starter and its arms from the single bounded config snapshot', async () => {
  const fs = createFakeFs({
    '/app/setu.config.ts':
      "import { createFullStackAppFromConfig } from '@setu-ts/full-stack-starter';",
  });
  let reads = 0;
  const result = await diagnoseProject(
    {
      ...fs,
      readFile: (path) => {
        if (path === '/app/setu.config.ts') reads++;
        return fs.readFile(path);
      },
    },
    '/app',
    new Set(),
  );
  expect(reads).toBe(1);
  expect(result.starter?.symbol).toBe('createFullStackAppFromConfig');
  expect(result.starter?.arms.get('queue-plugin')).toBe('queue');
});

it('renders owned functional config arms and keeps non-starter advice', () => {
  for (const [barrel, symbols, arm] of [
    ['src/events/index.ts', ['EVENT_HANDLERS'], 'events: { handlers: EVENT_HANDLERS }'],
    [
      'src/cqrs/index.ts',
      ['COMMAND_HANDLERS', 'QUERY_HANDLERS'],
      'cqrs: { commandHandlers: COMMAND_HANDLERS, queryHandlers: QUERY_HANDLERS }',
    ],
  ] as const) {
    const finding = {
      kind: 'unwired',
      barrel,
      symbols,
      site: 'config',
      outcome: 'unwired',
    } as const;
    const lines: string[] = [];
    renderCheckFindings([{ ...finding, starter: 'createFullStackAppFromConfig' }], (line) =>
      lines.push(line),
    );
    expect(lines.join('\n')).toContain(arm);
    lines.length = 0;
    renderCheckFindings([finding, { ...finding, starter: 'createRestApp' }], (line) =>
      lines.push(line),
    );
    expect(lines.join('\n')).toContain('consume the barrel exports:');
    expect(lines.join('\n')).not.toContain(arm);
  }
});

it('reports every functional module whose index is missing', async () => {
  const fs = createFakeFs({
    '/app/src/modules/orders/orders.controller.ts': 'export function registerOrdersRoutes() {}',
    '/app/src/modules/inventory/other.controller.ts': 'export function registerOtherRoutes() {}',
    '/app/src/modules/products/products.token.ts': 'export const PRODUCTS = Symbol();',
    '/app/src/modules/products/products.service.ts': 'export class ProductsService {}',
  });
  const diagnosis = await diagnoseProject(fs, '/app', new Set());
  expect(diagnosis.modules).toEqual(['inventory', 'orders', 'products']);
  for (const module of diagnosis.modules)
    expect(diagnosis.findings).toContainEqual({
      kind: 'module-skipped',
      path: `src/modules/${module}`,
      missing: 'index.ts',
      legacy: false,
      mode: 'functional',
    });
});

it('compares a marked module index and reports a clean structural edit', async () => {
  const rendered = renderFunctionalModuleIndex(deriveNames('orders'), { controller: ['orders'] });
  const edited = rendered.replace(
    '  registerOrdersRoutes(router, services);',
    '  extra();\n  registerOrdersRoutes(router, services);',
  );
  const fs = createFakeFs({
    '/app/src/modules/orders/orders.controller.ts': 'export function registerOrdersRoutes() {}',
    '/app/src/modules/orders/index.ts': edited,
  });
  const diagnosis = await diagnoseProject(fs, '/app', new Set());
  expect(diagnosis.findings).toContainEqual({
    kind: 'barrel-drift',
    barrel: 'src/modules/orders/index.ts',
    unlisted: [],
    stale: [],
    uncalled: [],
    edited: [{ side: 'disk', line: 'extra();' }],
  });
});

it('reports a marked index without its registrar as edited and an unmarked one as missing only', async () => {
  const marker =
    '/** CLI-owned; regenerated by setu generate module or setu generate … --module <name>. */';
  for (const marked of [true, false]) {
    const fs = createFakeFs({
      '/app/src/modules/orders/orders.controller.ts': 'export function registerOrdersRoutes() {}',
      '/app/src/modules/orders/index.ts': `${marked ? marker + '\n' : ''}export const value = 1;\n`,
    });
    const diagnosis = await diagnoseProject(fs, '/app', new Set());
    expect(diagnosis.findings).toContainEqual({
      kind: 'module-skipped',
      path: 'src/modules/orders',
      missing: 'registerOrdersModule',
      legacy: false,
      mode: 'functional',
    });
    const drift = diagnosis.findings.find(
      (finding) =>
        finding.kind === 'barrel-drift' && finding.barrel === 'src/modules/orders/index.ts',
    );
    if (marked) expect(drift).toMatchObject({ kind: 'barrel-drift', edited: expect.any(Array) });
    else expect(drift).toBeUndefined();
  }
});

it('keeps a module that lost its registrar in the activation barrel comparison', async () => {
  const marker =
    '/** CLI-owned; regenerated by setu generate module or setu generate … --module <name>. */';
  for (const marked of [true, false]) {
    const fs = createFakeFs({
      '/app/src/modules/orders/orders.controller.ts': 'export function registerOrdersRoutes() {}',
      '/app/src/modules/orders/index.ts': `${marked ? marker + '\n' : ''}export const value = 1;\n`,
      '/app/src/modules/index.ts': renderFunctionalModuleBarrel(['orders']),
    });
    const diagnosis = await diagnoseProject(fs, '/app', new Set());
    expect(diagnosis.findings).toContainEqual({
      kind: 'module-skipped',
      path: 'src/modules/orders',
      missing: 'registerOrdersModule',
      legacy: false,
      mode: 'functional',
    });
    expect(
      diagnosis.findings.some(
        (finding) =>
          (finding.kind === 'barrel-drift' || finding.kind === 'barrel-unreadable') &&
          finding.barrel === 'src/modules/index.ts',
      ),
    ).toBe(false);
    const moduleDrift = diagnosis.findings.find(
      (finding) =>
        finding.kind === 'barrel-drift' && finding.barrel === 'src/modules/orders/index.ts',
    );
    if (marked) expect(moduleDrift).toMatchObject({ edited: expect.any(Array) });
    else expect(moduleDrift).toBeUndefined();
  }
});

it('reports unlisted registrars in flat and module layouts but not helpers, imports or tests', async () => {
  const flat = createFakeFs({
    '/app/src/controllers/legacy.ts': 'export function registerLegacyRoutes() {}',
  });
  expect((await diagnoseProject(flat, '/app', new Set())).findings).toContainEqual({
    kind: 'artifact-unlisted',
    path: 'src/controllers/legacy.ts',
    registrars: ['registerLegacyRoutes'],
  });

  const module = createFakeFs({
    '/app/src/modules/orders/orders.controller.ts': 'export function registerOrdersRoutes() {}',
    '/app/src/modules/orders/index.ts': renderFunctionalModuleIndex(deriveNames('orders'), {
      controller: ['orders'],
    }),
    '/app/src/modules/orders/legacy.ts': 'export const registerLegacyRoutes = () => {};',
  });
  expect((await diagnoseProject(module, '/app', new Set())).findings).toContainEqual({
    kind: 'artifact-unlisted',
    path: 'src/modules/orders/legacy.ts',
    registrars: ['registerLegacyRoutes'],
  });

  const helper = createFakeFs({
    '/app/src/controllers/helper.ts': 'export function helper() {}',
  });
  expect(
    (await diagnoseProject(helper, '/app', new Set())).findings.some(
      (finding) => finding.kind === 'artifact-unlisted',
    ),
  ).toBe(false);

  const imported = createFakeFs({
    '/app/src/controllers/legacy.ts': 'export function registerLegacyRoutes() {}',
    '/app/src/controllers/helper.ts':
      "import { registerLegacyRoutes } from './legacy.ts'; export function helper() {}",
  });
  expect(
    (await diagnoseProject(imported, '/app', new Set())).findings.some(
      (finding) => finding.kind === 'artifact-unlisted' && finding.path.endsWith('legacy.ts'),
    ),
  ).toBe(false);

  const base = createFakeFs({
    '/app/src/controllers/legacy.test.ts': 'const = ;',
  });
  let testReads = 0;
  await diagnoseProject(
    {
      ...base,
      readFile: (path) => {
        if (path.endsWith('legacy.test.ts')) testReads++;
        return base.readFile(path);
      },
    },
    '/app',
    new Set(),
  );
  expect(testReads).toBe(0);
});

it('keeps deleted artifacts as stale only and reports absent or unparsable barrels correctly', async () => {
  const stale = createFakeFs({
    '/app/src/controllers/index.ts': FUNCTIONAL_CONTROLLERS_SEAM.renderBarrel({
      controller: ['orders'],
    }),
  });
  const staleFinding = (await diagnoseProject(stale, '/app', new Set())).findings.find(
    (finding) => finding.kind === 'barrel-drift',
  );
  expect(staleFinding).toMatchObject({
    stale: ['src/controllers/orders.controller.ts'],
    unlisted: [],
    uncalled: [],
  });
  expect(staleFinding).not.toHaveProperty('edited');

  expect(
    (await diagnoseProject(createFakeFs(), '/app', new Set())).findings.some(
      (finding) => finding.kind === 'barrel-drift' || finding.kind === 'barrel-unreadable',
    ),
  ).toBe(false);

  const broken = createFakeFs({ '/app/src/controllers/index.ts': 'const = ;' });
  expect((await diagnoseProject(broken, '/app', new Set())).findings).toContainEqual({
    kind: 'barrel-unreadable',
    barrel: 'src/controllers/index.ts',
    reason: 'unclassifiable',
  });
});

it('does not compare a barrel whose family has an unsafe-directory holdback', async () => {
  const base = createFakeFs({
    '/app/src/controllers/index.ts': 'const = ;',
    '/app/src/controllers/linked/orders.controller.ts': 'export function registerOrdersRoutes() {}',
  });
  const diagnosis = await diagnoseProject(
    {
      ...base,
      realPath: (path) =>
        path === '/app/src/controllers/linked' ? Promise.resolve('/outside') : base.realPath!(path),
    },
    '/app',
    new Set(),
  );
  expect(diagnosis.findings).toContainEqual({
    kind: 'artifact-unreadable',
    path: 'src/controllers/linked',
    reason: 'link-refused',
  });
  expect(
    diagnosis.findings.some(
      (finding) =>
        finding.kind === 'barrel-unreadable' ||
        (finding.kind === 'barrel-drift' && finding.edited !== undefined),
    ),
  ).toBe(false);
});

it('counts managed comparisons against an injected shared parse budget', async () => {
  const fs = createFakeFs({
    '/app/src/controllers/index.ts': FUNCTIONAL_CONTROLLERS_SEAM.renderBarrel({}),
  });
  const diagnosis = await diagnoseProject(fs, '/app', new Set(), {
    parseBudget: { usedBytes: 0, limitBytes: 1 },
  });
  expect(diagnosis.findings).toContainEqual({
    kind: 'barrel-unreadable',
    barrel: 'src/controllers/index.ts',
    reason: 'too-large',
  });
});

it('does not warn about a registrar setu.config.ts imports, or a sibling imports by its .js name', async () => {
  const fromConfig = createFakeFs({
    '/app/src/controllers/health.ts': 'export function registerHealthRoutes() {}',
    '/app/setu.config.ts':
      "import { registerHealthRoutes } from './src/controllers/health.ts';\nregisterHealthRoutes(app.router);",
  });
  expect(
    (await diagnoseProject(fromConfig, '/app', new Set())).findings.some(
      (finding) => finding.kind === 'artifact-unlisted',
    ),
  ).toBe(false);
  const jsName = createFakeFs({
    '/app/src/controllers/legacy.ts': 'export function registerLegacyRoutes() {}',
    '/app/src/controllers/helper.ts':
      "import { registerLegacyRoutes } from './legacy.js'; export function helper() {}",
  });
  expect(
    (await diagnoseProject(jsName, '/app', new Set())).findings.some(
      (finding) => finding.kind === 'artifact-unlisted',
    ),
  ).toBe(false);
});

it('says why a marked module index missing its registrar is held back from the rewrite', async () => {
  const base = createFakeFs({
    '/app/package.json': '{}',
    '/app/src/modules/orders/index.ts': `${MODULE_INDEX_MARKER}\nexport const nothing = 1;\n`,
    '/app/src/modules/orders/orders.controller.ts': 'export function registerOrdersRoutes() {}',
    '/app/src/modules/orders/linked/extra.controller.ts':
      'export function registerExtraRoutes() {}',
  });
  const diagnosis = await diagnoseProject(
    {
      ...base,
      realPath: (path) =>
        path === '/app/src/modules/orders/linked'
          ? Promise.resolve('/outside')
          : base.realPath!(path),
    },
    '/app',
    new Set(),
  );
  expect(diagnosis.findings).toContainEqual(
    expect.objectContaining({ kind: 'module-skipped', path: 'src/modules/orders' }),
  );
  expect(diagnosis.findings).toContainEqual({
    kind: 'artifact-unreadable',
    path: 'src/modules/orders/linked',
    reason: 'link-refused',
  });
  expect(diagnosis.managedRenders.has('src/modules/orders/index.ts')).toBe(false);
});

it('reports no unlisted registrar when setu.config.ts exists but cannot be read', async () => {
  const findings = (
    await diagnoseProject(
      createFakeFs({
        '/app/package.json': '{}',
        '/app/setu.config.ts/inside.ts': '',
        '/app/src/controllers/legacy.ts': 'export function registerLegacyRoutes() {}',
      }),
      '/app',
      new Set(),
    )
  ).findings;
  expect(findings.some((finding) => finding.kind === 'config-unreadable')).toBe(true);
  expect(findings.some((finding) => finding.kind === 'artifact-unlisted')).toBe(false);
});

it('says a deleted module index waits for an unreadable file in its module', async () => {
  const base = createFakeFs({
    '/app/package.json': '{}',
    '/app/src/modules/orders/orders.controller.ts': 'export function registerOrdersRoutes() {}',
    '/app/src/modules/orders/linked/extra.controller.ts':
      'export function registerExtraRoutes() {}',
  });
  const diagnosis = await diagnoseProject(
    {
      ...base,
      realPath: (path) =>
        path === '/app/src/modules/orders/linked'
          ? Promise.resolve('/outside')
          : base.realPath!(path),
    },
    '/app',
    new Set(),
  );
  const skipped = diagnosis.findings.find(
    (finding) => finding.kind === 'module-skipped' && finding.missing === 'index.ts',
  );
  expect(skipped).toMatchObject({ path: 'src/modules/orders', held: true });
  const lines: string[] = [];
  renderCheckFindings([skipped!], (line) => lines.push(line));
  expect(lines.join('\n')).toContain(
    'A file in it cannot be read (setu.E013), so setu sync holds the index back until that file is fixed.',
  );
  expect(diagnosis.managedRenders.has('src/modules/orders/index.ts')).toBe(false);
});

it('names the symbols a re-exported createApp leaves unchecked', () => {
  const lines: string[] = [];
  renderCheckFindings(
    [
      {
        kind: 'unwired',
        barrel: 'setu.config.ts',
        symbols: ['registerModules'],
        site: 'config',
        outcome: 'unclassifiable',
        stop: { reason: 're-exported createApp from ./app.ts', line: 1 },
        uncheckedProviders: [],
      },
    ],
    (line) => lines.push(line),
  );
  expect(lines.join('\n')).toContain(
    'setu.config.ts has re-exported createApp from ./app.ts at line 1; setu check cannot tell whether it registers registerModules, and setu check cannot check its installed provider wiring.',
  );
});

it('reports ~180,000 unresolved imports from three 1 MiB barrels without overflowing the stack', async () => {
  // A spread push of this many findings throws RangeError: Maximum call stack size exceeded.
  const barrel = (prefix: string): string => {
    const lines: string[] = [];
    let bytes = 0;
    for (let i = 0; ; i++) {
      const line = `import './${prefix}${i}';\n`;
      if (bytes + line.length > 1024 * 1024) break;
      lines.push(line);
      bytes += line.length;
    }
    return lines.join('');
  };
  const fs = createFakeFs({
    '/app/setu.config.ts': 'export function createApp() {}',
    '/app/src/controllers/index.ts': barrel('c'),
    '/app/src/services/index.ts': barrel('s'),
    '/app/src/modules/index.ts': barrel('m'),
  });
  const diagnosis = await diagnoseProject(fs, '/app', new Set());
  const unresolved = diagnosis.findings.filter((finding) => finding.kind === 'unresolved-import');
  expect(unresolved.length).toBeGreaterThan(150_000);
  expect(() => renderCheckFindings(diagnosis.findings, () => {})).not.toThrow();
}, 120_000);

it('scans ~180,000 files in one artifact folder without overflowing the stack', async () => {
  // Each invalid name is one skipped entry; a spread push of them all overflows the stack.
  const files: Record<string, string> = {
    '/app/setu.config.ts': 'export function createApp() {}',
  };
  for (let i = 0; i < 180_000; i++) files[`/app/src/controllers/B${i}.controller.ts`] = '';
  const fs = createFakeFs(files);
  const diagnosis = await diagnoseProject(fs, '/app', new Set());
  expect(
    diagnosis.findings.filter((finding) => finding.kind === 'artifact-invalid').length,
  ).toBeGreaterThan(150_000);
  expect((await flatArtifactFiles(fs, '/app')).length).toBe(180_000);
}, 120_000);
