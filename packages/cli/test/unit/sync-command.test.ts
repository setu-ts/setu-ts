import { describe, expect, it, vi } from 'vitest';
import { runCli } from '../../src/cli.ts';
import { scanSeamSpecs } from '../../src/seams/registry.ts';
import { deriveNames } from '../../src/utils/names.ts';
import { MAX_EXISTING_FILE_BYTES } from '../../src/utils/file-writer.ts';
import { formatForTarget } from '../../src/utils/prettier-format.ts';
import { heldRemedy } from '../../src/commands/sync.ts';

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

it('reports the same findings and exit code from a dry run as from the sync that follows', async () => {
  const h = harness({
    '/app/src/controllers/good.controller.ts': 'export function registerGoodRoutes() {}',
    '/app/src/controllers/bad.controller.ts': '',
    '/app/setu.config.ts': 'registerGeneratedRoutes;',
  });
  expect(await h.run(['sync', '--dry-run'])).toBe(1);
  expect(h.log.text()).toContain('would create /app/src/controllers/index.ts');
  expect(h.fs.projectWrites).toEqual([]);
  expect([...h.fs.projectWrites, ...h.fs.mkdirs].some((path) => path.includes('/.setu-ts/'))).toBe(
    false,
  );
  const dry = [...h.err.lines];
  expect(dry.join('\n')).toContain('setu.E001');
  // The barrel the plan would create is absent on disk, and the sync repairs that.
  expect(dry.join('\n')).not.toContain('setu.E003');
  expect(await h.run(['sync'])).toBe(1);
  expect(h.err.lines.slice(dry.length)).toEqual(dry);
  expect(h.fs.read('/app/src/controllers/index.ts')).toContain('./good.controller.ts');
  expect(h.fs.read('/app/src/controllers/bad.controller.ts')).toBe('');
});

it('exits 0 from a dry run whose only finding the sync repairs, without printing it', async () => {
  const h = harness({
    '/app/src/controllers/good.controller.ts': 'export function registerGoodRoutes() {}',
    '/app/src/controllers/index.ts': 'export function registerGeneratedRoutes() {}',
    '/app/setu.config.ts': 'registerGeneratedRoutes(app.router);',
  });
  expect(await h.run(['check'])).toBe(1);
  expect(h.err.text()).toContain('setu.E003');
  const before = h.err.lines.length;
  expect(await h.run(['sync', '--dry-run'])).toBe(0);
  expect(h.err.lines.slice(before).join('\n')).not.toContain('setu.E003');
  expect(h.fs.projectWrites).toEqual([]);
  expect(await h.run(['sync'])).toBe(0);
  expect(await h.run(['sync', '--dry-run'])).toBe(0);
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

it.each([
  [[], 'does not exist'],
  [['--dry-run'], 'does not exist'],
  [[], 'cannot be inspected'],
] as const)('writes nothing with %j while a member folder %s', async (flags, reason) => {
  const h = harness();
  const root = ['--dir', '/app/ws'];
  expect(await h.run(['new', 'ws', '--workspace']), h.err.text()).toBe(0);
  for (const member of ['orders', 'billing'])
    expect(await h.run(['g', 'app', member, ...root]), h.err.text()).toBe(0);
  // Something for `orders` to repair, which must wait for the refusal to be answered.
  const mapped = '/app/ws/apps/orders/src/discovery/services.ts';
  await h.fs.writeFile(mapped, new TextEncoder().encode('edited'));
  const stat = h.fs.stat.bind(h.fs);
  if (reason === 'does not exist') await h.fs.rm('/app/ws/apps/billing', { recursive: true });
  else
    h.fs.stat = (path) =>
      path === '/app/ws/apps/billing'
        ? Promise.reject(Object.assign(new Error('denied'), { code: 'EACCES' }))
        : stat(path);
  const before = h.fs.projectWrites.length;
  const [logged, failed] = [h.log.lines.length, h.err.lines.length];
  expect(await h.run(['sync', ...root, ...flags])).toBe(1);
  expect(h.err.lines).toHaveLength(failed + 1);
  expect(h.err.text()).toContain(`Member "billing" is in setu.workspace.json but apps/billing`);
  expect(h.err.text()).toContain(reason);
  expect(h.log.lines).toHaveLength(logged);
  expect(h.fs.projectWrites.length).toBe(before);
  expect(h.fs.has('/app/ws/apps/billing/src/discovery/services.ts')).toBe(
    reason !== 'does not exist',
  );
  expect(h.fs.read(mapped)).toBe('edited');
  // One member on its own is still synced.
  expect(await h.run(['sync', '--dir', '/app/ws/apps/orders', ...flags]), h.err.text()).toBe(0);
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
  expect(dry.err).toBe(synced.err);
  expect(dry.out).toContain('would create /ws/apps/orders/src/transport/index.ts');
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

  it('relocates a class-based declaration import when the module index does not parse', async () => {
    // An index that does not parse is rewritten by sync, but it is never the
    // declaration's obstacle: the relocation walk lists and stats the paths
    // under the module — it reads no contents — not the index's text, so a
    // moved controller is still relocated.
    const h = harness({
      '/app/package.json': JSON.stringify({
        dependencies: { '@setu-ts/decorator-plugin': '^0.10.0' },
      }),
      '/app/setu.config.ts': 'registerModules(app.router, app.services); MODULES;',
      '/app/src/modules/index.ts': renderModuleBarrel(['orders']),
      '/app/src/modules/orders/orders.module.ts':
        "import { OrdersController } from './orders.controller.ts';\nexport class OrdersModule {}\n",
      '/app/src/modules/orders/controllers/orders.controller.ts':
        'export class OrdersController {}\n',
      '/app/src/modules/orders/index.ts': `${MODULE_INDEX_MARKER}\nexport {{{ \n`,
    });
    expect(await h.run(['sync']), h.err.text()).toBe(0);
    expect(h.fs.read('/app/src/modules/orders/orders.module.ts')).toContain(
      './controllers/orders.controller.ts',
    );
  });

  it('skips a class-based module relocation when the walk refuses an in-project link, and says so', async () => {
    // A file link to another file INSIDE the project carries no finding — the
    // artifact scan accepts it — but the relocation walk refuses it. One such
    // file must not abort the whole sync: the module's relocation is skipped
    // with one line naming the module, the path that blocked the walk and the
    // remedy, and every other write still happens.
    const h = harness({
      '/app/package.json': JSON.stringify({
        dependencies: { '@setu-ts/decorator-plugin': '^0.10.0' },
      }),
      '/app/setu.config.ts': 'registerModules(app.router, app.services); MODULES;',
      '/app/src/modules/index.ts': renderModuleBarrel(['orders']),
      '/app/src/modules/orders/orders.module.ts':
        "import { OrdersController } from './orders.controller.ts';\nexport class OrdersModule {}\n",
      '/app/src/modules/orders/controllers/orders.controller.ts':
        'export class OrdersController {}\n',
      '/app/src/modules/orders/notes.md': 'notes\n',
      '/app/docs/notes.md': 'notes\n',
    });
    // The fake resolves every path to itself; this one link leaves its name.
    const realPath = h.fs.realPath!.bind(h.fs);
    h.fs.realPath = (path: string) =>
      path === '/app/src/modules/orders/notes.md'
        ? Promise.resolve('/app/docs/notes.md')
        : realPath(path);
    expect(await h.run(['sync']), h.err.text()).toBe(1);
    const printed = h.err.text();
    expect(printed).not.toContain('Cannot sync');
    // The exact line: the module, the project-relative path that blocked the
    // walk and the remedy — never the link's target.
    expect(printed).toContain(
      'setu sync did not relocate the declaration imports of module orders: src/modules/orders/notes.md cannot be read or walked; replace the link or fix the path, then run setu sync again.',
    );
    // The refusal names no link target, and the declaration is left alone.
    expect(printed).not.toContain('/app/docs/notes.md');
    expect(h.fs.read('/app/src/modules/orders/orders.module.ts')).toContain(
      "'./orders.controller.ts'",
    );
    // The rest of the run still writes: the class-based index is restored.
    expect(h.fs.has('/app/src/modules/orders/index.ts')).toBe(true);
  });

  it.each([
    ['link-refused', 'replace the link with the files it points at'],
    ['outside-link', 'replace the link with the files it points at'],
    ['unsafe-directory', 'restore an ordinary readable directory'],
    ['unreadable-directory', 'restore an ordinary readable directory'],
    ['depth-limit', 'move it within the scan limit of 8 subdirectories'],
    ['unsafe-name', 'rename it without the backslash'],
    ['symbolic-link', 'replace the link with the files it points at'],
    ['not-a-file', 'restore a regular file at that path'],
    ['too-large', 'restore a regular, readable file under 1 MiB'],
    ['unclassifiable', 'restore a readable file at that path'],
  ] as const)('gives a held module the remedy its %s finding words', (reason, remedy) => {
    expect(heldRemedy(reason)).toBe(remedy);
  });

  it('prints the self-contained skip line on a dry run, naming no path outside the project', async () => {
    // A refused or silenced run prints no finding for it, so the line carries its
    // own remedy rather than point at one.
    const h = harness({
      '/app/package.json': JSON.stringify({
        dependencies: { '@setu-ts/decorator-plugin': '^0.10.0' },
      }),
      '/app/setu.config.ts': 'registerModules(app.router, app.services); MODULES;',
      '/app/src/modules/index.ts': renderModuleBarrel(['orders']),
      '/app/src/modules/orders/orders.module.ts':
        "import { OrdersController } from './orders.controller.ts';\nexport class OrdersModule {}\n",
      '/app/src/modules/orders/controllers/orders.controller.ts':
        'export class OrdersController {}\n',
      '/app/src/modules/orders/assets/.keep': '',
    });
    const assets = '/app/src/modules/orders/assets';
    const realPath = h.fs.realPath!.bind(h.fs);
    h.fs.realPath = (path: string) =>
      path === assets || path.startsWith(`${assets}/`)
        ? Promise.resolve('/outside/assets')
        : realPath(path);
    await h.run(['sync', '--dry-run']);
    const printed = h.err.text();
    expect(printed).toContain('error setu.E013: Skipped src/modules/orders/assets');
    expect(printed).toContain(
      'setu sync did not relocate the declaration imports of module orders: src/modules/orders/assets cannot be read or walked; replace the link with the files it points at, then run setu sync again.',
    );
    expect(printed).not.toContain('/outside/assets');
  });

  it('names a class-based module held out of relocation by a refused artifact, with the path and the remedy', async () => {
    // An outside link under the module is refused by the artifact walk
    // (setu.E013), which holds the module out of the relocation walk before it
    // runs: the same kind of line as the walk's own refusal names the module,
    // the first refused path under it and the remedy — every module whose
    // declaration imports were not relocated is named exactly once.
    const h = harness({
      '/app/package.json': JSON.stringify({
        dependencies: { '@setu-ts/decorator-plugin': '^0.10.0' },
      }),
      '/app/setu.config.ts': 'registerModules(app.router, app.services); MODULES;',
      '/app/src/modules/index.ts': renderModuleBarrel(['orders']),
      '/app/src/modules/orders/orders.module.ts':
        "import { OrdersController } from './orders.controller.ts';\nexport class OrdersModule {}\n",
      '/app/src/modules/orders/controllers/orders.controller.ts':
        'export class OrdersController {}\n',
      '/app/src/modules/orders/assets/.keep': '',
    });
    const assets = '/app/src/modules/orders/assets';
    const realPath = h.fs.realPath!.bind(h.fs);
    h.fs.realPath = (path: string) =>
      path === assets || path.startsWith(`${assets}/`)
        ? Promise.resolve('/outside/assets')
        : realPath(path);
    expect(await h.run(['sync']), h.err.text()).toBe(1);
    const printed = h.err.text();
    expect(printed).toContain('setu.E013');
    expect(printed).toContain(
      'setu sync did not relocate the declaration imports of module orders: src/modules/orders/assets cannot be read or walked; replace the link with the files it points at, then run setu sync again.',
    );
    // The refusal names no target outside the project, and the declaration is
    // left alone; the run completes rather than aborting — the findings print
    // and the exit code is the diagnosis's. The module's own index is not
    // restored here: the shared barrel-hold rule holds a module's index while
    // a path under it is refused, which is that rule's decision, not a skip.
    expect(printed).not.toContain('/outside/assets');
    expect(h.fs.read('/app/src/modules/orders/orders.module.ts')).toContain(
      "'./orders.controller.ts'",
    );
  });

  it('holds a class-based module whose own index sync cannot read out of relocation', async () => {
    // The index reports as setu.E004 alone, with no setu.E013 beside it, yet a
    // module sync cannot fully read is still never rewritten.
    const h = harness({
      '/app/package.json': JSON.stringify({
        dependencies: { '@setu-ts/decorator-plugin': '^0.10.0' },
      }),
      '/app/setu.config.ts': 'registerModules(app.router, app.services); MODULES;',
      '/app/src/modules/index.ts': renderModuleBarrel(['orders']),
      '/app/src/modules/orders/index.ts': 'x'.repeat(MAX_EXISTING_FILE_BYTES + 1),
      '/app/src/modules/orders/orders.module.ts':
        "import { OrdersController } from './orders.controller.ts';\nexport class OrdersModule {}\n",
      '/app/src/modules/orders/controllers/orders.controller.ts':
        'export class OrdersController {}\n',
    });
    expect(await h.run(['sync']), h.err.text()).toBe(1);
    const printed = h.err.text();
    expect(printed).toContain('setu.E004');
    expect(printed).toContain(
      'setu sync did not relocate the declaration imports of module orders: src/modules/orders/index.ts cannot be read or walked; restore a regular, readable file under 1 MiB, then run setu sync again.',
    );
    expect(h.fs.read('/app/src/modules/orders/orders.module.ts')).toContain(
      "'./orders.controller.ts'",
    );
  });

  it('holds a class-based module whose own index fails to read, and relocates one that only fails to parse', async () => {
    // A failed read is told apart from a parse failure by reading the index
    // directly: the unreadable one holds the module, the unparsable one does not.
    const files = {
      '/app/package.json': JSON.stringify({
        dependencies: { '@setu-ts/decorator-plugin': '^0.10.0' },
      }),
      '/app/setu.config.ts': 'registerModules(app.router, app.services); MODULES;',
      '/app/src/modules/index.ts': renderModuleBarrel(['orders']),
      '/app/src/modules/orders/orders.module.ts':
        "import { OrdersController } from './orders.controller.ts';\nexport class OrdersModule {}\n",
      '/app/src/modules/orders/controllers/orders.controller.ts':
        'export class OrdersController {}\n',
    };
    const index = '/app/src/modules/orders/index.ts';
    const locked = harness({ ...files, [index]: 'export {};\n' });
    const readFile = locked.fs.readFile.bind(locked.fs);
    locked.fs.readFile = (path) =>
      path === index
        ? Promise.reject(Object.assign(new Error('permission denied'), { code: 'EACCES' }))
        : readFile(path);
    await locked.run(['sync']);
    expect(locked.err.text()).toContain(
      'setu sync did not relocate the declaration imports of module orders: src/modules/orders/index.ts cannot be read or walked; restore a readable file at that path, then run setu sync again.',
    );
    expect(locked.fs.read('/app/src/modules/orders/orders.module.ts')).toContain(
      "'./orders.controller.ts'",
    );
    // Marked, so the diagnosis compares it and raises the parse-failure E004
    // the old E004-based hold would have held on.
    const unparsable = harness({ ...files, [index]: `${MODULE_INDEX_MARKER}\nexport {{{ \n` });
    // The diagnosis sync acts on raises the parse-failure E004 for it.
    await unparsable.run(['check']);
    expect(unparsable.err.text()).toContain('setu.E004');
    const afterCheck = unparsable.err.lines.length;
    await unparsable.run(['sync']);
    expect(unparsable.err.lines.slice(afterCheck).join('\n')).not.toContain('did not relocate');
    expect(unparsable.fs.read('/app/src/modules/orders/orders.module.ts')).toContain(
      './controllers/orders.controller.ts',
    );
  });

  it('holds a class-based module with an oversized artifact out of relocation, naming the file and its remedy', async () => {
    // A file sync cannot read leaves the module in an unknown state, so its
    // declaration is left as it is (the rule one-home-rules pins). The line
    // is true for a content refusal: it names the file and the read remedy,
    // never a link, and the file's own setu.E013 prints beside it.
    const h = harness({
      '/app/package.json': JSON.stringify({
        dependencies: { '@setu-ts/decorator-plugin': '^0.10.0' },
      }),
      '/app/setu.config.ts': 'registerModules(app.router, app.services); MODULES;',
      '/app/src/modules/index.ts': renderModuleBarrel(['orders']),
      '/app/src/modules/orders/orders.module.ts':
        "import { OrdersController } from './orders.controller.ts';\nexport class OrdersModule {}\n",
      '/app/src/modules/orders/controllers/orders.controller.ts':
        'export class OrdersController {}\n',
      '/app/src/modules/orders/controllers/huge.controller.ts': 'x'.repeat(
        MAX_EXISTING_FILE_BYTES + 1,
      ),
    });
    expect(await h.run(['sync']), h.err.text()).toBe(1);
    const printed = h.err.text();
    expect(printed).toContain('setu.E013');
    expect(printed).toContain(
      'setu sync did not relocate the declaration imports of module orders: src/modules/orders/controllers/huge.controller.ts cannot be read or walked; restore a regular, readable file under 1 MiB, then run setu sync again.',
    );
    expect(printed).not.toContain('replace the link');
    expect(h.fs.read('/app/src/modules/orders/orders.module.ts')).toContain(
      "'./orders.controller.ts'",
    );
  });

  it('skips the relocation of a class-based module whose walk meets a coded filesystem failure, and says so', async () => {
    // The diagnosis never sees this failure — the artifact walk accepts a file
    // whose stat it refuses — so the relocation walk meets it first: a coded
    // filesystem error skips the module with the line, and the run continues.
    const h = harness({
      '/app/package.json': JSON.stringify({
        dependencies: { '@setu-ts/decorator-plugin': '^0.10.0' },
      }),
      '/app/setu.config.ts': 'registerModules(app.router, app.services); MODULES;',
      '/app/src/modules/index.ts': renderModuleBarrel(['orders']),
      '/app/src/modules/orders/orders.module.ts':
        "import { OrdersController } from './orders.controller.ts';\nexport class OrdersModule {}\n",
      '/app/src/modules/orders/controllers/orders.controller.ts':
        'export class OrdersController {}\n',
      '/app/src/modules/orders/helper.ts': 'export const helper = 1;\n',
    });
    const stat = h.fs.stat.bind(h.fs);
    h.fs.stat = (path: string) =>
      path === '/app/src/modules/orders/helper.ts'
        ? Promise.reject(
            Object.assign(new Error("EACCES: permission denied, stat 'helper.ts'"), {
              code: 'EACCES',
              path: '/app/src/modules/orders/helper.ts',
            }),
          )
        : stat(path);
    expect(await h.run(['sync']), h.err.text()).toBe(1);
    const printed = h.err.text();
    expect(printed).not.toContain('Cannot sync');
    expect(printed).toContain(
      'setu sync did not relocate the declaration imports of module orders: src/modules/orders/helper.ts cannot be read or walked; replace the link or fix the path, then run setu sync again.',
    );
    expect(h.fs.read('/app/src/modules/orders/orders.module.ts')).toContain(
      "'./orders.controller.ts'",
    );
  });

  it('names the module when the filesystem failure carries no path', async () => {
    // A permission refusal can carry a code but no path: the line still names
    // the module and the directory that could not be walked.
    const h = harness({
      '/app/package.json': JSON.stringify({
        dependencies: { '@setu-ts/decorator-plugin': '^0.10.0' },
      }),
      '/app/setu.config.ts': 'registerModules(app.router, app.services); MODULES;',
      '/app/src/modules/index.ts': renderModuleBarrel(['orders']),
      '/app/src/modules/orders/orders.module.ts':
        "import { OrdersController } from './orders.controller.ts';\nexport class OrdersModule {}\n",
      '/app/src/modules/orders/controllers/orders.controller.ts':
        'export class OrdersController {}\n',
      '/app/src/modules/orders/helper.ts': 'export const helper = 1;\n',
    });
    const stat = h.fs.stat.bind(h.fs);
    h.fs.stat = (path: string) =>
      path === '/app/src/modules/orders/helper.ts'
        ? Promise.reject(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }))
        : stat(path);
    expect(await h.run(['sync']), h.err.text()).toBe(1);
    const printed = h.err.text();
    expect(printed).not.toContain('Cannot sync');
    expect(printed).toContain(
      'setu sync did not relocate the declaration imports of module orders: src/modules/orders cannot be read or walked; replace the link or fix the path, then run setu sync again.',
    );
  });

  it('still aborts the whole sync when the relocation walk meets a failure that is not a filesystem refusal', async () => {
    // A plain Error carries no errno code: it is not a filesystem refusal, so
    // it propagates — the run aborts with `Cannot sync` and writes nothing,
    // instead of skipping the module with the line.
    const h = harness({
      '/app/package.json': JSON.stringify({
        dependencies: { '@setu-ts/decorator-plugin': '^0.10.0' },
      }),
      '/app/setu.config.ts': 'registerModules(app.router, app.services); MODULES;',
      '/app/src/modules/index.ts': renderModuleBarrel(['orders']),
      '/app/src/modules/orders/orders.module.ts':
        "import { OrdersController } from './orders.controller.ts';\nexport class OrdersModule {}\n",
      '/app/src/modules/orders/controllers/orders.controller.ts':
        'export class OrdersController {}\n',
      '/app/src/modules/orders/helper.ts': 'export const helper = 1;\n',
    });
    const stat = h.fs.stat.bind(h.fs);
    h.fs.stat = (path: string) =>
      path === '/app/src/modules/orders/helper.ts'
        ? Promise.reject(new Error('the walk met an unplanned failure'))
        : stat(path);
    expect(await h.run(['sync']), h.err.text()).toBe(1);
    const printed = h.err.text();
    expect(printed).toContain('Cannot sync /app: the walk met an unplanned failure');
    expect(printed).not.toContain('did not relocate');
    expect(h.fs.has('/app/src/modules/orders/index.ts')).toBe(false);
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
    expect(warning).toContain('    // keep me');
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
    expect(h.err.lines.slice(before)).toContain('    // TODO-free note: wire billing next');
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

it('holds the activation barrel back when a module index is a link leaving the project', async () => {
  const h = harness({
    '/app/setu.config.ts': 'registerModules(app.router, app.services);',
    '/app/src/modules/orders/index.ts': `${MODULE_INDEX_MARKER}\nexport function registerOrdersModule() {}`,
    '/app/src/modules/orders/orders.controller.ts': 'export function registerOrdersRoutes() {}',
  });
  // The fake always installs realPath (it resolves a path to itself when it
  // exists), so the bind below cannot see undefined.
  const base = h.fs.realPath!.bind(h.fs);
  h.fs.realPath = (path: string) =>
    path === '/app/src/modules/orders/index.ts'
      ? Promise.resolve('/outside/orders-index.ts')
      : base(path);
  expect(await h.run(['sync']), h.err.text()).toBe(1);
  // The module stays listed: the linked index is one E013, never an E007, and
  // sync neither rewrites the activation barrel around an unknown activation
  // nor writes anything at all.
  expect(h.err.text()).toContain(
    'error setu.E013: Skipped src/modules/orders/index.ts: it is a link that does not resolve to a file inside the project, so it is not read.',
  );
  expect(h.err.text()).not.toContain('setu.E007');
  expect(h.log.text()).not.toContain('src/modules/index.ts');
  expect(h.fs.projectWrites).toEqual([]);
});

describe('sync prints the check pointer lines on its findings', () => {
  const DOCS = (id: string): string =>
    `  Docs: https://setu-ts.dev/packages/cli/check-repairs/#${id}`;
  const REPAIR = (id: string): string =>
    `  Repair: node_modules/@setu-ts/cli/skills/setu-check/SKILL.md#${id}`;

  it('prints one id pointer once per run, on the first of its findings', async () => {
    // Two controllers that export nothing are two setu.E001 findings in one
    // run: the pointer lines belong to the first only.
    const h = harness({
      '/app/src/controllers/a.controller.ts': '',
      '/app/src/controllers/b.controller.ts': '',
      '/app/setu.config.ts': 'registerGeneratedRoutes;',
    });
    expect(await h.run(['sync'])).toBe(1);
    const printed = h.err.lines;
    expect(printed.filter((line) => line.startsWith('error setu.E001:')).length).toBe(2);
    expect(printed.filter((line) => line === DOCS('setue001')).length).toBe(1);
    expect(printed.filter((line) => line === REPAIR('setue001')).length).toBe(1);
  });

  it('shares the pointer set across the members of one workspace run', async () => {
    // Both members hold the same setu.E001 finding; the run prints its pointer
    // once, under the first member's finding, and the second member's finding
    // carries none.
    const h = harness({
      '/app/setu.workspace.json': JSON.stringify({
        version: 2,
        runtime: 'node',
        basePort: 3000,
        broker: 'memory',
        members: [
          { name: 'orders', port: 3000 },
          { name: 'billing', port: 3001 },
        ],
      }),
      '/app/apps/orders/package.json': '{}',
      '/app/apps/orders/setu.config.ts': 'registerGeneratedRoutes;',
      '/app/apps/orders/src/controllers/bad.controller.ts': '',
      '/app/apps/billing/package.json': '{}',
      '/app/apps/billing/setu.config.ts': 'registerGeneratedRoutes;',
      '/app/apps/billing/src/controllers/bad.controller.ts': '',
    });
    expect(await h.run(['sync'])).toBe(1);
    const printed = h.err.lines;
    expect(printed.filter((line) => line.startsWith('orders: error setu.E001:')).length).toBe(1);
    expect(printed.filter((line) => line.startsWith('billing: error setu.E001:')).length).toBe(1);
    expect(printed.filter((line) => line === `orders: ${DOCS('setue001')}`).length).toBe(1);
    expect(
      printed.filter((line) => line.startsWith(`orders:   Repair: ../../node_modules/`)).length,
    ).toBe(1);
    expect(printed.some((line) => line.startsWith('billing:   Docs:'))).toBe(false);
    expect(printed.some((line) => line.startsWith('billing:   Repair:'))).toBe(false);
  });

  it('prints a member Repair pointer in the two-levels-up form', async () => {
    const h = harness({
      '/app/setu.workspace.json': JSON.stringify({
        version: 2,
        runtime: 'node',
        basePort: 3000,
        broker: 'memory',
        members: [{ name: 'orders', port: 3000 }],
      }),
      '/app/apps/orders/package.json': '{}',
      '/app/apps/orders/setu.config.ts': 'registerGeneratedRoutes;',
      '/app/apps/orders/src/controllers/bad.controller.ts': '',
    });
    expect(await h.run(['sync'])).toBe(1);
    expect(h.err.lines).toContain(
      'orders:   Repair: ../../node_modules/@setu-ts/cli/skills/setu-check/SKILL.md#setue001',
    );
  });

  it('prints the same pointers on the findings a dry run reports', async () => {
    // When setu.config.ts cannot be read, a dry run prints the findings it has and
    // stops; each id still carries its pointer once, in the project form.
    const h = harness({
      '/app/src/controllers/bad.controller.ts': '',
      '/app/setu.config.ts/child': '',
    });
    expect(await h.run(['sync', '--dry-run'])).toBe(1);
    const printed = h.err.lines;
    expect(printed.some((line) => line.startsWith('error setu.E012:'))).toBe(true);
    expect(printed.some((line) => line.startsWith('error setu.E001:'))).toBe(true);
    expect(printed.filter((line) => line === DOCS('setue012')).length).toBe(1);
    expect(printed.filter((line) => line === REPAIR('setue012')).length).toBe(1);
    expect(printed.filter((line) => line === DOCS('setue001')).length).toBe(1);
    expect(printed.filter((line) => line === REPAIR('setue001')).length).toBe(1);
    expect(h.fs.projectWrites).toEqual([]);
  });

  it('gives each invocation its own set, so a second run prints the pointer again', async () => {
    const h = harness({
      '/app/src/controllers/bad.controller.ts': '',
      '/app/setu.config.ts': 'registerGeneratedRoutes;',
    });
    expect(await h.run(['sync'])).toBe(1);
    const first = h.err.lines.filter((line) => line === DOCS('setue001')).length;
    expect(first).toBe(1);
    expect(await h.run(['sync'])).toBe(1);
    // The set is per invocation, not per process: the second run's finding
    // carries the pointer again, so the two runs print it once each.
    expect(h.err.lines.filter((line) => line === DOCS('setue001')).length).toBe(2);
  });
});
