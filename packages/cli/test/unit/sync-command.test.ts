import { describe, expect, it, vi } from 'vitest';
import { runCli } from '../../src/cli.ts';
import { scanSeamSpecs } from '../../src/seams/registry.ts';
import { deriveNames } from '../../src/utils/names.ts';
import { formatForTarget } from '../../src/utils/prettier-format.ts';

// The real formatter, observed: a dry run interrupted before the root pass must skip it.
vi.mock('../../src/utils/prettier-format.ts', async (original) => {
  const actual = await original<typeof import('../../src/utils/prettier-format.ts')>();
  return { ...actual, formatForTarget: vi.fn(actual.formatForTarget) };
});
import { createFakeFs, createRecorder } from '../fixtures/fake-fs.ts';
import { renderModuleBarrel } from '../../src/schematics/module-barrel.ts';
import {
  MODULE_INDEX_MARKER,
  renderFunctionalModuleBarrel,
  renderFunctionalModuleIndex,
} from '../../src/seams/modules.ts';

function harness(seed: Readonly<Record<string, string>> = {}) {
  const fs = createFakeFs({ '/app/package.json': '{}', ...seed });
  const log = createRecorder();
  const err = createRecorder();
  return {
    fs,
    log,
    err,
    run: (args: readonly string[], interrupt?: AbortSignal) =>
      runCli(args, {
        fs,
        cwd: '/app',
        now: () => 0,
        log: log.sink,
        error: err.sink,
        ...(interrupt === undefined ? {} : { interrupt }),
      }),
  };
}

it('renders every family with its owning schematic renderer, includes functional services and creates no empty absent barrels', async () => {
  for (const installed of [
    new Set(['queue-plugin', 'cqrs-plugin', 'events-plugin']),
    new Set(['decorator-plugin', 'di-plugin', 'cqrs-plugin', 'events-plugin']),
  ]) {
    const seed: Record<string, string> = {
      '/app/package.json': JSON.stringify({
        dependencies: Object.fromEntries(
          [...installed].map((name) => [`@setu-ts/${name}`, '^0.10.0']),
        ),
      }),
    };
    const specs = scanSeamSpecs(installed);
    const artifacts: Record<string, readonly string[]> = {};
    for (const spec of specs) {
      artifacts[spec.schematic] = ['example'];
      seed[`/app/${spec.dir}/example${spec.suffix}`] = spec
        .importSymbols(deriveNames('example'))
        .map((symbol) => `export const ${symbol} = {};`)
        .join('\n');
    }
    // Every host symbol wired; per-artifact symbols are absent from this config.
    seed['/app/setu.config.ts'] = specs.flatMap((spec) => spec.exports).join(';');
    const h = harness(seed);
    expect(await h.run(['sync']), h.err.text()).toBe(0);
    for (const spec of specs) {
      const formatted = await formatForTarget(
        [{ path: `/app/${spec.barrel}`, managed: true, contents: spec.renderBarrel(artifacts) }],
        'node',
        '/app',
        () => {},
      );
      expect(h.fs.read(`/app/${spec.barrel}`)).toBe(formatted[0].contents);
    }
    expect(await h.run(['sync'])).toBe(0);
    expect(
      h.log.lines
        .slice(-new Set(specs.map((spec) => spec.barrel)).size)
        .every((line) => line.startsWith('unchanged ')),
    ).toBe(true);
  }
  const empty = harness();
  expect(await empty.run(['sync'])).toBe(0);
  expect(empty.fs.projectWrites).toEqual([]);
});

it('renders both activation modes and functional internal barrels while preserving class indexes', async () => {
  for (const mode of ['functional', 'class-based']) {
    const h = harness({
      '/app/package.json': JSON.stringify({
        dependencies: mode === 'class-based' ? { '@setu-ts/decorator-plugin': '^0.10.0' } : {},
      }),
      '/app/setu.config.ts': 'registerModules(app.router, app.services); MODULES;',
    });
    expect(await h.run(['generate', 'module', 'orders'])).toBe(0);
    const index = h.fs.read('/app/src/modules/orders/index.ts');
    await h.fs.writeFile('/app/src/modules/index.ts', new TextEncoder().encode(''));
    if (mode === 'functional')
      await h.fs.writeFile(
        '/app/src/modules/orders/index.ts',
        new TextEncoder().encode(
          `${MODULE_INDEX_MARKER}\nexport function registerOrdersModule() {}`,
        ),
      );
    expect(await h.run(['sync']), h.err.text()).toBe(0);
    const expected =
      mode === 'functional'
        ? renderFunctionalModuleBarrel(['orders'])
        : renderModuleBarrel(['orders'], []);
    const files = await formatForTarget(
      [{ path: '/app/src/modules/index.ts', contents: expected }],
      'node',
      '/app',
      () => {},
    );
    expect(h.fs.read('/app/src/modules/index.ts')).toBe(files[0].contents);
    if (mode === 'class-based') expect(h.fs.read('/app/src/modules/orders/index.ts')).toBe(index);
    else {
      const internal = await formatForTarget(
        [
          {
            path: '/app/src/modules/orders/index.ts',
            contents: renderFunctionalModuleIndex(deriveNames('orders'), {
              controller: ['orders'],
            }),
          },
        ],
        'node',
        '/app',
        () => {},
      );
      expect(h.fs.read('/app/src/modules/orders/index.ts')).toBe(internal[0].contents);
    }
  }
});

it('prints a dry-run plan without writing, then fixes drift and leaves non-barrel findings visible', async () => {
  const h = harness({
    '/app/src/controllers/good.controller.ts': 'export function registerGoodRoutes() {}',
    '/app/src/controllers/bad.controller.ts': '',
    '/app/setu.config.ts': 'registerGeneratedRoutes;',
  });
  expect(await h.run(['sync', '--dry-run'])).toBe(0);
  expect(h.log.text()).toContain('would create /app/src/controllers/index.ts');
  expect(h.fs.projectWrites).toEqual([]);
  expect([...h.fs.writes, ...h.fs.mkdirs].some((path) => path.includes('/.setu-ts/'))).toBe(false);
  expect(await h.run(['sync'])).toBe(1);
  expect(h.err.text()).toContain('setu.E001');
  expect(h.fs.read('/app/src/controllers/index.ts')).toContain('./good.controller.ts');
  expect(h.fs.read('/app/src/controllers/bad.controller.ts')).toBe('');
});

it('uses member scope for workspaces and reports write refusals and interruptions', async () => {
  const h = harness({
    '/app/setu.workspace.json': JSON.stringify({
      version: 1,
      runtime: 'node',
      basePort: 3000,
      transport: 'http',
      members: [{ name: 'orders', port: 3000 }],
    }),
    '/app/apps/orders/package.json': '{}',
    '/app/apps/orders/src/controllers/index.ts': 'mine',
    '/app/apps/orders/setu.config.ts': 'registerGeneratedRoutes;',
  });
  expect(await h.run(['sync'])).toBe(0);
  expect(h.log.lines).toContainEqual(
    expect.stringContaining('orders: updated /app/apps/orders/src/controllers/index.ts'),
  );
  // A workspace member's sync also writes its CLI-owned transport module (M138).
  expect(h.log.lines).toContainEqual(
    expect.stringContaining('orders: created /app/apps/orders/src/transport/index.ts'),
  );
  const unsafe = harness({ '/app/src/controllers/index.ts/child': '' });
  expect(await unsafe.run(['sync'])).toBe(1);
  expect(unsafe.err.text()).toContain('Cannot sync /app:');
  const interrupted = harness({
    '/app/src/controllers/good.controller.ts': 'export function registerGoodRoutes() {}',
  });
  const controller = new AbortController();
  const write = interrupted.fs.writeFile;
  interrupted.fs.writeFile = async (path, bytes) => {
    await write(path, bytes);
    controller.abort();
  };
  expect(await interrupted.run(['sync'], controller.signal)).toBe(130);
  expect(interrupted.fs.has('/app/src/controllers/index.ts')).toBe(false);
  expect(interrupted.err.text()).toContain('Interrupted; the files this run wrote were removed.');
});

it('regenerates the root managed files at the workspace root, once per run', async () => {
  const manifestText = JSON.stringify({
    version: 2,
    runtime: 'node',
    basePort: 3000,
    broker: 'memory',
    members: [{ name: 'orders', port: 3000 }],
  });
  const h = harness({
    '/app/setu.workspace.json': manifestText,
    '/app/package.json': '{}',
    '/app/apps/orders/package.json': '{}',
    '/app/apps/orders/src/orders.ts': 'mine',
    '/app/apps/orders/setu.config.ts': 'registerGeneratedRoutes;',
  });
  expect(await h.run(['sync'])).toBe(0);
  expect(h.fs.has('/app/docker/Dockerfile')).toBe(true);
  expect(h.fs.has('/app/docker/compose.yaml')).toBe(true);
  expect(h.fs.has('/app/.dockerignore')).toBe(true);
  expect(h.fs.has('/app/k8s/members.yaml')).toBe(true);
  expect(h.fs.has('/app/k8s/README.md')).toBe(true);
  expect(h.fs.has('/app/apps/orders/src/discovery/services.ts')).toBe(true);
  // The manifest is input only: left byte for byte, so an edit saved during the run is never
  // overwritten, and no line reports it.
  expect(h.fs.read('/app/setu.workspace.json')).toBe(manifestText);
  expect(h.log.lines.some((line) => line.includes('setu.workspace.json'))).toBe(false);
  // The member's own source is not owned by the root pass, so it is left alone.
  expect(h.fs.read('/app/apps/orders/src/orders.ts')).toBe('mine');
  expect(h.log.lines.some((line) => line.includes('k8s/members.yaml'))).toBe(true);

  // A second run is an unchanged no-op: every file it reports is unchanged.
  const firstRunLines = h.log.lines.length;
  expect(await h.run(['sync']), h.err.text()).toBe(0);
  const secondRun = h.log.lines.slice(firstRunLines);
  expect(secondRun.length).toBeGreaterThan(0);
  expect(secondRun.filter((line) => !/^(?:[^:]+: )?unchanged /.test(line))).toEqual([]);
  expect(secondRun).toEqual(
    expect.arrayContaining([
      'unchanged /app/docker/Dockerfile',
      'unchanged /app/docker/compose.yaml',
      'unchanged /app/.dockerignore',
      'unchanged /app/k8s/members.yaml',
      'unchanged /app/k8s/README.md',
      'unchanged /app/apps/orders/src/discovery/services.ts',
      'orders: unchanged /app/apps/orders/src/transport/index.ts',
    ]),
  );

  // An unknown deploy key warns once.
  const warned = harness({
    '/app/setu.workspace.json': JSON.stringify({
      version: 2,
      runtime: 'node',
      basePort: 3000,
      broker: 'memory',
      members: [{ name: 'orders', port: 3000, deploy: { replias: 2 } }],
    }),
    '/app/package.json': '{}',
    '/app/apps/orders/package.json': '{}',
  });
  expect(await warned.run(['sync'])).toBe(0);
  expect(warned.err.text()).toContain(
    'warning: member "orders" has unknown deploy key "replias"; it is ignored and kept in setu.workspace.json until you fix or remove it',
  );
  expect(warned.err.text()).toContain('warning:');
  expect(warned.err.text().split('warning:').length - 1).toBe(1);

  // A dry run plans the managed files and writes nothing.
  const dry = harness({
    '/app/setu.workspace.json': JSON.stringify({
      version: 2,
      runtime: 'node',
      basePort: 3000,
      broker: 'memory',
      members: [{ name: 'orders', port: 3000 }],
    }),
    '/app/package.json': '{}',
    '/app/apps/orders/package.json': '{}',
  });
  expect(await dry.run(['sync', '--dry-run'])).toBe(0);
  expect(dry.fs.has('/app/k8s/members.yaml')).toBe(false);
  expect(dry.log.lines.some((line) => line.includes('would create /app/k8s/members.yaml'))).toBe(
    true,
  );
});

it('stops before the root pass when the member pass was interrupted', async () => {
  const h = harness({
    '/app/setu.workspace.json': JSON.stringify({
      version: 2,
      runtime: 'node',
      basePort: 3000,
      broker: 'memory',
      members: [{ name: 'orders', port: 3000 }],
    }),
    '/app/package.json': '{}',
    '/app/apps/orders/package.json': '{}',
    '/app/apps/orders/setu.config.ts': 'registerGeneratedRoutes;',
  });
  const controller = new AbortController();
  // The signal fires during the member pass's first read, after it has started.
  const read = h.fs.readFile;
  h.fs.readFile = (path) => {
    if (path.startsWith('/app/apps/orders/')) controller.abort();
    return read(path);
  };
  expect(await h.run(['sync'], controller.signal)).toBe(130);
  expect(h.fs.has('/app/docker/Dockerfile')).toBe(false);
  expect(h.fs.has('/app/k8s/members.yaml')).toBe(false);
  // One interruption line: a root pass after it would report a second.
  expect(h.err.text().match(/Interrupted/g)?.length).toBe(1);
});

it('stops a dry run before the root plan when Ctrl-C arrives during the member pass', async () => {
  const h = harness({
    '/app/setu.workspace.json': JSON.stringify({
      version: 2,
      runtime: 'node',
      basePort: 3000,
      broker: 'memory',
      members: [{ name: 'orders', port: 3000 }],
    }),
    '/app/package.json': '{}',
    '/app/apps/orders/package.json': '{}',
    '/app/apps/orders/setu.config.ts': 'registerGeneratedRoutes;',
  });
  const controller = new AbortController();
  const read = h.fs.readFile;
  h.fs.readFile = (path) => {
    if (path.startsWith('/app/apps/orders/')) controller.abort();
    return read(path);
  };
  vi.mocked(formatForTarget).mockClear();
  expect(await h.run(['sync', '--dry-run'], controller.signal)).toBe(130);
  expect(h.err.text()).toContain('Interrupted; nothing was written.');
  // The root files were never formatted (the member pass formats its own barrels).
  const rootFormats = vi
    .mocked(formatForTarget)
    .mock.calls.filter(([files]) => files.some((file) => file.path.endsWith('/docker/Dockerfile')));
  expect(rootFormats).toEqual([]);
  expect(h.log.text()).not.toContain('docker/Dockerfile');
});

it('writes Deno workspace YAML in the generated deno fmt form', async () => {
  const h = harness({
    '/app/setu.workspace.json': JSON.stringify({
      version: 2,
      name: 'app',
      runtime: 'deno',
      basePort: 3000,
      broker: 'memory',
      members: [{ name: 'orders', port: 3000 }],
    }),
    '/app/deno.json': JSON.stringify({ workspace: ['./apps/*', './libs/*'] }),
    '/app/apps/orders/deno.json': '{}',
    '/app/apps/orders/src/orders.ts': 'mine',
    '/app/apps/orders/setu.config.ts': 'registerGeneratedRoutes;',
  });
  expect(await h.run(['sync']), h.err.text()).toBe(0);
  const yaml = h.fs.read('/app/k8s/members.yaml');
  const denoDefaultQuotes = yaml
    .replace(/: '([^']*)'/g, ': "$1"')
    .replace(/\['([^']*)'\]/g, '["$1"]');
  expect(denoDefaultQuotes).not.toBe(yaml);
  const formatted = await formatForTarget(
    [{ path: 'k8s/members.yaml', contents: denoDefaultQuotes }],
    'deno',
    '/app',
    () => {},
  );
  expect(yaml).toBe(formatted[0]!.contents);
  expect(yaml).toContain("setu-ts.dev/secret-version: ''");
  expect(h.fs.read('/app/apps/orders/src/orders.ts')).toBe('mine');
});

// M138 §3.7: a workspace member's transport module depends on the manifest and its
// packages, never on setu.config.ts, so sync rewrites it even when the config
// cannot be read — it is what a member migrating to it needs first.
it('writes a member transport module when its config cannot be read, and only then', async () => {
  const seed = {
    '/ws/setu.workspace.json': JSON.stringify({
      version: 2,
      runtime: 'node',
      basePort: 3000,
      broker: 'redis',
      members: [{ name: 'orders', port: 3000 }],
    }),
    '/ws/package.json': '{}',
    '/ws/apps/orders/package.json': JSON.stringify({
      dependencies: { '@setu-ts/messaging-plugin': '^0.11.0' },
    }),
    // A directory where the config should be: unreadable, so E012.
    '/ws/apps/orders/setu.config.ts/child': '',
  };
  const run = async (args: readonly string[]) => {
    const fs = createFakeFs(seed);
    const log = createRecorder();
    const err = createRecorder();
    const code = await runCli(args, {
      fs,
      cwd: '/ws/apps/orders',
      now: () => 0,
      log: log.sink,
      error: err.sink,
    });
    return { fs, code, out: log.text(), err: err.text() };
  };
  const synced = await run(['sync']);
  expect(synced.code).toBe(1);
  expect(synced.err).toContain('setu sync wrote no barrels: setu.config.ts cannot be read');
  expect(synced.fs.read('/ws/apps/orders/src/transport/index.ts')).toContain(
    "broker: 'redis-streams'",
  );
  const dry = await run(['sync', '--dry-run']);
  expect(dry.code).toBe(1);
  expect(() => dry.fs.read('/ws/apps/orders/src/transport/index.ts')).toThrow();

  // Outside a workspace there is no module, and the message says nothing was written.
  const fs = createFakeFs({ '/app/package.json': '{}', '/app/setu.config.ts/child': '' });
  const err = createRecorder();
  expect(
    await runCli(['sync'], { fs, cwd: '/app', now: () => 0, log: () => {}, error: err.sink }),
  ).toBe(1);
  expect(err.text()).toContain('setu sync wrote nothing: setu.config.ts cannot be read');
});

describe('sync restores and rewrites CLI-owned module files', () => {
  const CONFIG = { '/app/setu.config.ts': 'registerModules(app.router, app.services);' };
  const activation = (h: ReturnType<typeof harness>) => h.fs.read('/app/src/modules/index.ts');

  it('restores a deleted module index and keeps the module activated', async () => {
    const h = harness(CONFIG);
    expect(await h.run(['generate', 'module', 'orders'])).toBe(0);
    const index = h.fs.read('/app/src/modules/orders/index.ts');
    await h.fs.rm('/app/src/modules/orders/index.ts');
    expect(await h.run(['check'])).toBe(1);
    expect(h.err.text()).toContain(
      'src/modules/orders is missing its CLI-owned index.ts; run setu sync to restore it.',
    );
    expect(await h.run(['sync']), h.err.text()).toBe(0);
    expect(h.fs.read('/app/src/modules/orders/index.ts')).toBe(index);
    expect(activation(h)).toContain("from './orders/index.ts'");
  });

  it('restores the index of a module whose only controller has another name', async () => {
    const h = harness({
      ...CONFIG,
      '/app/src/modules/orders/other.controller.ts':
        'export function registerOtherRoutes(router: unknown) { void router; }\n',
    });
    expect(await h.run(['sync']), h.err.text()).toBe(0);
    expect(h.fs.read('/app/src/modules/orders/index.ts')).toContain(
      "import { registerOtherRoutes } from './other.controller.ts';",
    );
    expect(activation(h)).toContain('registerOrdersModule(router, services);');
  });

  it('restores the index of a page-only module with its service registration', async () => {
    const h = harness({
      ...CONFIG,
      '/app/package.json': JSON.stringify({
        dependencies: { '@setu-ts/react-router-plugin': '^0.13.0' },
      }),
      '/app/src/modules/orders/orders.token.ts':
        "import { createToken } from '@setu-ts/common';\nexport const ORDERS = createToken('orders');\n",
      '/app/src/modules/orders/orders.service.ts':
        'export function ordersService() { return {}; }\n',
    });
    expect(await h.run(['sync']), h.err.text()).toBe(0);
    expect(h.fs.read('/app/src/modules/orders/index.ts')).toContain(
      'services.register(ORDERS, requestService(ordersService));',
    );
    expect(activation(h)).toContain('registerOrdersModule(router, services);');
  });

  it('rewrites a marked index that lost its registrar, naming what it removes', async () => {
    const h = harness(CONFIG);
    expect(await h.run(['generate', 'module', 'orders'])).toBe(0);
    const index = h.fs.read('/app/src/modules/orders/index.ts');
    await h.fs.writeFile(
      '/app/src/modules/orders/index.ts',
      new TextEncoder().encode(index.replaceAll('registerOrdersModule', 'registerOrdersModuleX')),
    );
    const before = h.err.lines.length;
    expect(await h.run(['sync']), h.err.text()).toBe(0);
    const warning = h.err.lines.slice(before);
    expect(warning[0]).toBe(
      'warning: src/modules/orders/index.ts differs from what setu sync writes; rewriting it removes:',
    );
    expect(
      warning.some((line) => line.startsWith('    export function registerOrdersModuleX(')),
    ).toBe(true);
    expect(h.fs.read('/app/src/modules/orders/index.ts')).toBe(index);
    expect(activation(h)).toContain('registerOrdersModule(router, services);');
  });

  it('refuses the write when an index loses its marker line after the diagnosis', async () => {
    const h = harness(CONFIG);
    expect(await h.run(['generate', 'module', 'orders'])).toBe(0);
    const path = '/app/src/modules/orders/index.ts';
    const index = h.fs.read(path);
    await h.fs.writeFile(
      path,
      new TextEncoder().encode(
        index.replace(/(registerOrdersRoutes\(router, services\);)/, '$1\n  hand();'),
      ),
    );
    const mine = 'export function registerOrdersModule() {}\n';
    // The rewrite warning prints after the diagnosis and before the write: the
    // developer's edit lands in that window.
    const errors: string[] = [];
    const code = await runCli(['sync'], {
      fs: h.fs,
      cwd: '/app',
      now: () => 0,
      log: () => {},
      error: (line) => {
        errors.push(line);
        if (line.startsWith('warning: src/modules/orders/index.ts'))
          void h.fs.writeFile(path, new TextEncoder().encode(mine));
      },
    });
    expect(code).toBe(1);
    expect(h.fs.read(path)).toBe(mine);
    expect(errors).toContain(
      "setu sync wrote nothing: src/modules/orders/index.ts no longer starts with setu's CLI-owned marker line, so it is the project's own.",
    );
  });

  it('leaves an index without the marker line byte-for-byte and keeps its module listed', async () => {
    const h = harness(CONFIG);
    expect(await h.run(['generate', 'module', 'orders'])).toBe(0);
    const mine = 'export function registerOrdersModuleX() {}\n';
    await h.fs.writeFile('/app/src/modules/orders/index.ts', new TextEncoder().encode(mine));
    expect(await h.run(['sync'])).toBe(1);
    expect(h.fs.read('/app/src/modules/orders/index.ts')).toBe(mine);
    expect(h.err.text()).toContain('it is missing registerOrdersModule');
    expect(h.err.text()).not.toContain('rewriting it removes');
    expect(h.err.text()).not.toContain('src/modules/orders/index.ts differs');
    expect(activation(h)).toContain("from './orders/index.ts'");
  });

  it('warns about an added statement before rewriting, prints it in a dry run, and is quiet when unedited', async () => {
    const h = harness(CONFIG);
    expect(await h.run(['generate', 'module', 'orders'])).toBe(0);
    const index = h.fs.read('/app/src/modules/orders/index.ts');
    const before = h.err.lines.length;
    expect(await h.run(['sync'])).toBe(0);
    expect(h.err.lines.slice(before).join('\n')).not.toContain('rewriting it removes');
    const edited = index.replace(
      /(registerOrdersRoutes\(router, services\);)/,
      "$1\n  console.log('hand');",
    );
    await h.fs.writeFile('/app/src/modules/orders/index.ts', new TextEncoder().encode(edited));
    const writes = h.fs.projectWrites.length;
    const dry = h.err.lines.length;
    expect(await h.run(['sync', '--dry-run'])).toBe(0);
    expect(h.err.lines.slice(dry)).toEqual(
      expect.arrayContaining([
        'warning: src/modules/orders/index.ts differs from what setu sync writes; rewriting it removes:',
        "    console.log('hand');",
      ]),
    );
    expect(h.fs.projectWrites.length).toBe(writes);
    expect(h.fs.read('/app/src/modules/orders/index.ts')).toBe(edited);
    expect(await h.run(['sync'])).toBe(0);
    expect(h.fs.read('/app/src/modules/orders/index.ts')).toBe(index);
  });

  it('restores a deleted class-based module index and keeps the module listed', async () => {
    const h = harness({
      '/app/package.json': JSON.stringify({
        dependencies: { '@setu-ts/decorator-plugin': '^0.13.0' },
      }),
      '/app/setu.config.ts': 'registerModules(app.router, app.services); MODULES;',
    });
    expect(await h.run(['generate', 'module', 'orders'])).toBe(0);
    const index = h.fs.read('/app/src/modules/orders/index.ts');
    await h.fs.rm('/app/src/modules/orders/index.ts');
    expect(await h.run(['sync']), h.err.text()).toBe(0);
    expect(h.fs.read('/app/src/modules/orders/index.ts')).toBe(index);
  });

  it('restores the index of a module whose controllers sit in a subfolder', async () => {
    const h = harness({
      ...CONFIG,
      '/app/src/modules/shipping/controllers/tracking.controller.ts':
        'export function registerTrackingRoutes(router: unknown) { void router; }\n',
    });
    expect(await h.run(['check'])).toBe(1);
    expect(h.err.text()).toContain('src/modules/shipping is missing its CLI-owned index.ts');
    expect(await h.run(['sync']), h.err.text()).toBe(0);
    expect(h.fs.read('/app/src/modules/shipping/index.ts')).toContain('registerTrackingRoutes');
    expect(activation(h)).toContain("from './shipping/index.ts'");
  });

  it('names a hand-added statement even when the index also has set drift', async () => {
    const h = harness(CONFIG);
    expect(await h.run(['generate', 'module', 'orders'])).toBe(0);
    const index = h.fs.read('/app/src/modules/orders/index.ts');
    await h.fs.writeFile(
      '/app/src/modules/orders/index.ts',
      new TextEncoder().encode(`${index}\nexport const handAdded = 1;\n`),
    );
    await h.fs.writeFile(
      '/app/src/modules/orders/extra.controller.ts',
      new TextEncoder().encode(
        'export function registerExtraRoutes(router: unknown) { void router; }\n',
      ),
    );
    const before = h.err.lines.length;
    expect(await h.run(['sync'])).toBe(0);
    expect(h.err.lines.slice(before)).toEqual(
      expect.arrayContaining([
        'warning: src/modules/orders/index.ts differs from what setu sync writes; rewriting it removes:',
        '    export const handAdded = 1;',
      ]),
    );
    expect(h.fs.read('/app/src/modules/orders/index.ts')).toContain('registerExtraRoutes');
  });

  it('lists a dropped comment but not a statement it only moves', async () => {
    const h = harness({
      ...CONFIG,
      '/app/src/modules/orders/orders.controller.ts':
        'export function registerOrdersRoutes(router: unknown) { void router; }\n',
      '/app/src/modules/orders/zeta.controller.ts':
        'export function registerZetaRoutes(router: unknown) { void router; }\n',
    });
    expect(await h.run(['sync'])).toBe(0);
    const index = h.fs.read('/app/src/modules/orders/index.ts');
    const swapped = index
      .replace('  registerOrdersRoutes(router, services);\n', '\u0000')
      .replace(
        '  registerZetaRoutes(router, services);\n',
        '  registerOrdersRoutes(router, services);\n',
      )
      .replace('\u0000', '  // keep me\n  registerZetaRoutes(router, services);\n');
    expect(swapped).not.toBe(index);
    await h.fs.writeFile('/app/src/modules/orders/index.ts', new TextEncoder().encode(swapped));
    expect(await h.run(['check'])).toBe(1);
    const before = h.err.lines.length;
    expect(await h.run(['sync'])).toBe(0);
    const warning = h.err.lines.slice(before);
    expect(warning).toContain('    /* keep me */');
    expect(warning.some((line) => line.includes('registerZetaRoutes'))).toBe(false);
    expect(warning.some((line) => line.includes('registerOrdersRoutes'))).toBe(false);
  });

  it('warns about a comment-only hand edit that setu check passes', async () => {
    const h = harness(CONFIG);
    expect(await h.run(['generate', 'module', 'orders'])).toBe(0);
    const index = h.fs.read('/app/src/modules/orders/index.ts');
    await h.fs.writeFile(
      '/app/src/modules/orders/index.ts',
      new TextEncoder().encode(`${index}// TODO-free note: wire billing next\n`),
    );
    expect(await h.run(['check'])).toBe(0);
    const before = h.err.lines.length;
    expect(await h.run(['sync'])).toBe(0);
    expect(h.err.lines.slice(before)).toContain('    /* TODO-free note: wire billing next */');
  });

  it('gives no warning when the edit only removed statements the rewrite restores', async () => {
    const h = harness(CONFIG);
    expect(await h.run(['generate', 'module', 'orders'])).toBe(0);
    const index = h.fs.read('/app/src/modules/orders/index.ts');
    await h.fs.writeFile(
      '/app/src/modules/orders/index.ts',
      new TextEncoder().encode(index.replace('  registerOrdersRoutes(router, services);\n', '')),
    );
    const before = h.err.lines.length;
    expect(await h.run(['sync'])).toBe(0);
    expect(h.err.lines.slice(before).join('\n')).not.toContain('rewriting it removes');
    expect(h.fs.read('/app/src/modules/orders/index.ts')).toBe(index);
  });
});

it('compares a workspace member transport module and warns before restoring a hand edit', async () => {
  const h = harness({
    '/app/setu.workspace.json': JSON.stringify({
      version: 1,
      runtime: 'node',
      basePort: 3000,
      transport: 'http',
      members: [{ name: 'orders', port: 3000 }],
    }),
    '/app/apps/orders/package.json': '{}',
    '/app/apps/orders/setu.config.ts': 'transportPlugins();',
  });
  expect(await h.run(['sync'])).toBe(0);
  const transport = h.fs.read('/app/apps/orders/src/transport/index.ts');
  expect(await h.run(['check'])).toBe(0);
  await h.fs.writeFile(
    '/app/apps/orders/src/transport/index.ts',
    new TextEncoder().encode(`${transport}\nexport const handAdded = 1;\n`),
  );
  const before = h.err.lines.length;
  expect(await h.run(['check'])).toBe(1);
  expect(h.err.lines.slice(before)).toEqual(
    expect.arrayContaining([
      'orders: error setu.E003: src/transport/index.ts differs from what setu sync writes:',
      'orders:   + export const handAdded = 1;',
    ]),
  );
  expect(await h.run(['sync'])).toBe(0);
  expect(h.err.lines).toContainEqual(
    'orders: warning: src/transport/index.ts differs from what setu sync writes; rewriting it removes:',
  );
  expect(h.fs.read('/app/apps/orders/src/transport/index.ts')).toBe(transport);
});

it('fails on a workspace root whose manifest cannot be read, writing nothing', async () => {
  const h = harness({ '/app/setu.workspace.json': '{ not json' });
  const writes = h.fs.projectWrites.length;
  expect(await h.run(['sync'])).toBe(1);
  expect(h.fs.projectWrites.length).toBe(writes);
  expect(h.err.text()).toContain('setu.workspace.json');
});
