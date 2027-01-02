import { expect, it, vi } from 'vitest';
import * as diagnostics from '../../src/diagnostics/diagnose.ts';
import { runCli } from '../../src/cli.ts';
import { renderCheckFindings } from '../../src/diagnostics/render.ts';
import { findingId } from '../../src/diagnostics/ids.ts';
import { CHECK_FINDINGS } from '../fixtures/check-findings.ts';
import { createFakeFs, createRecorder } from '../fixtures/fake-fs.ts';
import { CONTROLLERS_SEAM } from '../../src/seams/http.ts';
import { PLUGINS_SEAM } from '../../src/seams/plugins.ts';
import { renderModuleBarrel } from '../../src/schematics/module-barrel.ts';
import { renderBrief } from '../../src/agents/render.ts';
import { gatherFacts } from '../../src/agents/facts.ts';

function harness(seed: Readonly<Record<string, string>> = { '/app/package.json': '{}' }) {
  const fs = createFakeFs(seed);
  const err = createRecorder();
  const log = createRecorder();
  return {
    fs,
    err,
    log,
    run: (args: readonly string[]) =>
      runCli(args, { fs, cwd: '/app', now: () => 0, log: log.sink, error: err.sink }),
  };
}

it('V12-59 renders W006, fails only in strict mode, and supports silencing', async () => {
  const seed = {
    '/app/package.json': JSON.stringify({ dependencies: { '@setu-ts/mcp-plugin': '^0.12.0' } }),
    '/app/setu.config.ts': 'export function createApp() {}',
  };
  const h = harness(seed);
  expect(await h.run(['check'])).toBe(0);
  expect(h.err.text()).toContain('setu.W006');
  expect(h.err.text()).toContain('McpPlugin({ … })');
  expect(h.err.text()).toContain('setu.config.ts');
  expect(await h.run(['check', '--strict'])).toBe(1);
  const silent = harness({
    ...seed,
    '/app/.setu-ts/check.json': JSON.stringify({ silence: ['setu.W006'] }),
  });
  expect(await silent.run(['check', '--strict'])).toBe(0);
  expect(silent.err.text()).not.toContain('setu.W006');
  expect(silent.log.text()).toContain('1 silenced');
});

it.each(['rest', 'full-stack'])(
  'checks a %s Worker that uses the runner without registering CloudflarePlugin',
  async (template) => {
    const h = harness();
    expect(
      await h.run(['new', 'worker', '--template', template, '--runtime', 'cloudflare-workers']),
    ).toBe(0);
    expect(h.fs.read('/app/worker/package.json')).toContain('@setu-ts/cloudflare-plugin');
    expect(h.fs.read('/app/worker/setu.config.ts')).not.toContain('CloudflarePlugin');
    expect(await h.run(['check', '--strict', '--dir', '/app/worker']), h.err.text()).toBe(0);
    expect(h.err.text()).not.toContain('setu.W006');
  },
);

it('ignores valid and invalid silence files with --no-silence and documents the flag', async () => {
  const seed = {
    '/app/package.json': JSON.stringify({ dependencies: { '@setu-ts/mcp-plugin': '^0.12.0' } }),
    '/app/setu.config.ts': 'export function createApp() {}',
    '/app/.setu-ts/check.json': JSON.stringify({ silence: ['setu.W006'] }),
  };
  const silenced = harness(seed);
  expect(await silenced.run(['check', '--strict'])).toBe(0);
  const unsilenced = harness(seed);
  expect(await unsilenced.run(['check', '--strict', '--no-silence'])).toBe(1);
  expect(unsilenced.err.text()).toContain('setu.W006');
  expect(unsilenced.log.text()).toContain('0 silenced');

  const invalid = harness({ ...seed, '/app/.setu-ts/check.json': '{' });
  expect(await invalid.run(['check', '--no-silence'])).toBe(0);
  expect(invalid.err.text()).not.toContain('setu.E011');

  const help = harness();
  expect(await help.run(['check', '--help'])).toBe(0);
  expect(help.log.text()).toContain('--no-silence');
});

it.each(['--no-silence=true', '--no-silence=1', '--no-silence=false'])(
  'refuses %s with exit 2 rather than keeping the silences',
  async (flag) => {
    const h = harness({
      '/app/package.json': JSON.stringify({ dependencies: { '@setu-ts/mcp-plugin': '^0.12.0' } }),
      '/app/setu.config.ts': 'export function createApp() {}',
      '/app/.setu-ts/check.json': JSON.stringify({ silence: ['setu.W006'] }),
    });
    expect(await h.run(['check', '--strict', flag])).toBe(2);
    expect(h.err.text()).toContain('--no-silence takes no value');
    expect(h.log.text()).not.toContain('silenced');
  },
);

it('applies --no-silence to every workspace member', async () => {
  const member = {
    '/app/apps/api/package.json': JSON.stringify({
      dependencies: { '@setu-ts/mcp-plugin': '^0.12.0' },
    }),
    '/app/apps/api/setu.config.ts': 'export function createApp() {}',
    '/app/apps/api/.setu-ts/check.json': JSON.stringify({ silence: ['setu.W006'] }),
  };
  const workspace = {
    '/app/setu.workspace.json': JSON.stringify({
      version: 1,
      runtime: 'node',
      basePort: 3000,
      transport: 'http',
      members: [{ name: 'api', port: 3000 }],
    }),
    ...member,
  };
  const h = harness(workspace);
  expect(await h.run(['check', '--strict'])).toBe(0);
  expect(h.log.text()).toContain('1 silenced');
  const unsilenced = harness(workspace);
  expect(await unsilenced.run(['check', '--strict', '--no-silence'])).toBe(1);
  expect(unsilenced.err.text()).toContain('setu.W006');
  expect(unsilenced.log.text()).toContain('0 silenced');
});

it('fails E019 and silences it by bare id or config path', async () => {
  const seed = {
    '/app/package.json': JSON.stringify({
      dependencies: {
        '@setu-ts/rest-starter': '^0.13.0',
        '@setu-ts/config-plugin': '^0.13.0',
      },
    }),
    '/app/setu.config.ts':
      `import { createRestApp } from '@setu-ts/rest-starter';\n` +
      "import { ConfigPlugin } from '@setu-ts/config-plugin';\n" +
      'const app = createRestApp({});\n' +
      'app.register(ConfigPlugin());',
  };
  const h = harness(seed);
  expect(await h.run(['check'])).toBe(1);
  expect(h.err.text()).toContain('setu.E019');

  for (const silence of [['setu.E019'], [{ id: 'setu.E019', path: 'setu.config.ts' }]]) {
    const silent = harness({
      ...seed,
      '/app/.setu-ts/check.json': JSON.stringify({ silence }),
    });
    expect(await silent.run(['check'])).toBe(0);
    expect(silent.err.text()).not.toContain('setu.E019');
    expect(silent.log.text()).toContain('1 silenced');
  }
});

it.each([
  ['setu.config.ts', 'sync never edits setu.config.ts'],
  ['src/modules/orders/orders.module.ts', 'that moved within the module'],
  ['src/modules/orders/index.ts', "if it starts with setu's CLI-owned marker line"],
  ['src/controllers/index.ts', 'Run `setu sync` to rewrite it from the files present, or point'],
  ['src/modules/index.ts', 'Run `setu sync` to rewrite it from the files present, or point'],
])('names what setu sync can rewrite in the setu.E015 remedy for %s', (path, remedy) => {
  const printed: string[] = [];
  renderCheckFindings([{ kind: 'unresolved-import', path, specifier: './gone.ts' }], (line) =>
    printed.push(line),
  );
  expect(printed.join('\n')).toContain(remedy);
});

it('tells the user to restore a missing functional module index', async () => {
  const h = harness({
    '/app/package.json': '{}',
    '/app/src/modules/orders/orders.controller.ts': 'export function registerOrdersRoutes() {}',
  });
  expect(await h.run(['check'])).toBe(1);
  expect(h.err.lines).toContain(
    'error setu.E007: src/modules/orders is missing its CLI-owned index.ts; run setu sync to restore it.',
  );
});

it('prints E007 and the refused sibling link for a module its token recognises', async () => {
  // A module recognised by a regular `orders.token.ts` beside it — evidence
  // that is not refused — keeps its missing-index finding even when the walk
  // below it refuses a sibling link: the token is what the E007 row names as
  // functional recognition evidence, so the refusal must not silence the
  // index behind an unknown activation.
  const assets = '/app/src/modules/orders/assets';
  const base = createFakeFs({
    '/app/package.json': '{}',
    '/app/src/modules/orders/orders.token.ts': 'export const ORDERS = true;',
    [`${assets}/.keep`]: '',
  });
  // The fake always installs realPath (it resolves a path to itself when it
  // exists), so the binding cannot be undefined.
  const realRealPath = base.realPath!.bind(base);
  const fs = {
    ...base,
    realPath: (path: string) =>
      path === assets ? Promise.resolve('/outside/assets') : realRealPath(path),
  };
  const err = createRecorder();
  const log = createRecorder();
  expect(
    await runCli(['check'], { fs, cwd: '/app', now: () => 0, log: log.sink, error: err.sink }),
  ).toBe(1);
  const printed = err.text();
  // E007 for the module's own missing index, and E013 for the refused link,
  // which reports through the artifact scan on its own.
  expect(printed).toContain('setu.E007');
  expect(printed).toContain('src/modules/orders is missing its CLI-owned index.ts');
  expect(printed).toContain('setu.E013');
  expect(printed).toContain('src/modules/orders/assets');
});

it('prints the rename and the walk refusal for a non-kebab directory a file recognises', async () => {
  // A non-kebab directory is never admitted, so the artifact scan never walks
  // it: a walk refusal under it — whether the directory is recognised by its
  // token or by a controller the walk finds — must print as its own E013
  // beside the E008 rename finding, instead of going silent.
  for (const extra of [
    { '/app/src/modules/fooBar/fooBar.token.ts': 'export const FOO = true;' },
    {
      '/app/src/modules/fooBar/http/tracking.controller.ts':
        'export function registerTrackingRoutes() {}',
    },
  ]) {
    const assets = '/app/src/modules/fooBar/assets';
    const base = createFakeFs({
      '/app/package.json': '{}',
      ...extra,
      [`${assets}/.keep`]: '',
    });
    // The fake always installs realPath (it resolves a path to itself when it
    // exists), so the binding cannot be undefined.
    const realRealPath = base.realPath!.bind(base);
    const fs = {
      ...base,
      realPath: (path: string) =>
        path === assets ? Promise.resolve('/outside/assets') : realRealPath(path),
    };
    const err = createRecorder();
    const log = createRecorder();
    expect(
      await runCli(['check'], { fs, cwd: '/app', now: () => 0, log: log.sink, error: err.sink }),
    ).toBe(1);
    const printed = err.text();
    expect(printed).toContain('setu.E008');
    expect(printed).toContain('src/modules/fooBar');
    expect(printed).toContain('setu.E013');
    expect(printed).toContain('src/modules/fooBar/assets');
  }
});

it('V12-32 check accepts ordinary template and regex literals without W001', async () => {
  const h = harness();
  expect(await h.run(['new', 'rest', '--template', 'rest'])).toBe(0);
  const path = '/app/rest/setu.config.ts';
  await h.fs.writeFile(
    path,
    new TextEncoder().encode(
      h.fs.read(path) +
        '\nconst label = `ordinary ${1 + 2}`; const patterns = [/literal/]; void label; void patterns;',
    ),
  );
  expect(await h.run(['check', '--dir', '/app/rest']), h.err.text()).toBe(0);
  expect(h.err.text()).not.toContain('setu.W001');
});

it('H1 keeps a missing full-stack module token export at E001', async () => {
  const h = harness();
  expect(await h.run(['new', 'web', '--template', 'full-stack', '--runtime', 'node'])).toBe(0);
  expect(await h.run(['g', 'module', 'inventory', '--dir', '/app/web'])).toBe(0);
  await h.fs.writeFile(
    '/app/web/src/modules/inventory/inventory.token.ts',
    new TextEncoder().encode('const token = 1;'),
  );
  const start = h.err.lines.length;
  expect(await h.run(['check', '--dir', '/app/web'])).toBe(1);
  const output = h.err.lines.slice(start).join('\n');
  expect(output).toContain('setu.E001');
  expect(output).toContain('inventory.token.ts');
  expect(output).not.toContain('setu.W005');
});

it('M1 keeps REST check warning symbols local to its required wiring', async () => {
  const h = harness();
  expect(await h.run(['new', 'rest', '--template', 'rest', '--runtime', 'node'])).toBe(0);
  const path = '/app/rest/setu.config.ts';
  await h.fs.writeFile(
    path,
    new TextEncoder().encode(h.fs.read(path) + '\nconst label = globalThis;'),
  );
  const start = h.err.lines.length;
  expect(await h.run(['check', '--dir', '/app/rest'])).toBe(0);
  const warnings = h.err.lines.slice(start).filter((line) => line.includes('setu.W001'));
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain('registerGeneratedRoutes');
  expect(warnings[0]).not.toContain('registerModules');
});

it('L1 prints the collapsed config warning for g module dry-run', async () => {
  const h = harness({
    '/app/package.json': '{}',
    '/app/setu.config.ts': 'const label = globalThis;',
  });
  const before = h.fs.projectWrites.length;
  expect(await h.run(['g', 'module', 'orders', '--dry-run'])).toBe(0);
  expect(
    h.err.lines.filter((line) => line.includes('could not classify setu.config.ts')),
  ).toHaveLength(1);
  expect(h.fs.projectWrites).toHaveLength(before);
});

it('X91-3 fails import-only config wiring and a registerModules value that is never called', async () => {
  for (const extra of ['', 'const pending = registerModules;']) {
    const h = harness({
      '/app/package.json': '{}',
      '/app/src/modules/index.ts': 'export function registerModules() {}',
      '/app/setu.config.ts': "import { registerModules } from './src/modules/index.ts';\n" + extra,
    });
    expect(await h.run(['check'])).toBe(1);
    expect(h.err.text()).toContain('setu.E006');
    if (extra === '') expect(h.err.text()).toContain('imports registerModules but never uses it');
    else expect(h.err.text()).toContain('does not call registerModules');
  }
});

it('X91-3 distinguishes unused imports from missing symbols in the same barrel finding', async () => {
  const h = harness({
    '/app/package.json': '{"dependencies":{"@setu-ts/decorator-plugin":"^0.11.0"}}',
    '/app/src/controllers/index.ts': '',
    '/app/setu.config.ts': "import { APP_CONTROLLERS } from './src/controllers/index.ts';",
  });
  expect(await h.run(['check'])).toBe(1);
  expect(h.err.text()).toContain(
    'imports APP_CONTROLLERS but never uses it; it does not use registerGeneratedRoutes outside imports',
  );
  expect(h.err.text()).not.toContain('imports APP_CONTROLLERS, registerGeneratedRoutes');
});

it('X91-3 2b detects a deleted module registrar call through check', async () => {
  const h = harness({ '/app/package.json': '{}' });
  expect(await h.run(['g', 'module', 'inventory'])).toBe(0);
  const path = '/app/src/modules/inventory/index.ts';
  await h.fs.writeFile(
    path,
    new TextEncoder().encode(h.fs.read(path).replace('[registerInventoryRoutes]', '[]')),
  );
  expect(await h.run(['check'])).toBe(1);
  expect(h.err.text()).toContain('setu.E003');
  expect(h.err.text()).toContain(
    'imports registerInventoryRoutes but never registers it; run setu sync',
  );
});

it('names the literal rewrite only when Object stopped classification', async () => {
  const hint =
    '. setu check treats the name `Object` in code as reflection, which can change an object without the source showing it; write an `Object.freeze` or `Object.assign` value as a plain literal, such as `{ … } as const`, and rename a key or member called `Object`';
  for (const [construct, label, hinted] of [
    ['const limits = Object.freeze({ max: 5 });', 'Object', true],
    ['const limits = Object.assign({}, { max: 5 });', 'Object', true],
    ['const port = globalThis.PORT;', 'globalThis', false],
  ] as const) {
    const h = harness({
      '/app/package.json': JSON.stringify({
        dependencies: { '@setu-ts/decorator-plugin': '^0.11.0' },
      }),
      '/app/src/controllers/index.ts': CONTROLLERS_SEAM.renderBarrel({}),
      '/app/src/modules/index.ts': renderModuleBarrel([]),
      '/app/setu.config.ts': '// line one\n' + construct,
    });
    expect(await h.run(['check'])).toBe(0);
    const warning = h.err.lines[0]!;
    expect(warning).toContain(`could not classify setu.config.ts at line 2 (\`${label}\`)`);
    if (hinted) expect(warning.endsWith(hint)).toBe(true);
    else expect(warning).not.toContain('as const');
  }
});

it('V11-8 emits one located config warning and silences it by the config path', async () => {
  for (const [construct, label] of [
    ["import process from 'node:process';", 'import node:process'],
    ['const port = globalThis.PORT;', 'globalThis'],
    ['const port = env[key];', 'computed member access'],
  ]) {
    const seed = {
      '/app/package.json': JSON.stringify({
        dependencies: { '@setu-ts/decorator-plugin': '^0.11.0' },
      }),
      '/app/src/controllers/index.ts': CONTROLLERS_SEAM.renderBarrel({}),
      '/app/src/modules/index.ts': renderModuleBarrel([]),
      '/app/setu.config.ts': '// line one\n' + construct,
    };
    const h = harness(seed);
    expect(await h.run(['check'])).toBe(0);
    expect(h.err.lines).toHaveLength(3);
    expect(h.err.lines.slice(1)).toEqual([
      '  Docs: https://setu-ts.dev/packages/cli/check-repairs/#setuw001',
      '  Repair: node_modules/@setu-ts/cli/skills/setu-check/SKILL.md#setuw001',
    ]);
    expect(h.err.text()).toContain(
      'warning setu.W001: could not classify setu.config.ts at line 2',
    );
    expect(h.err.text()).toContain(label);
    expect(h.err.text()).not.toContain('does not reference');
    const silent = harness({
      ...seed,
      '/app/.setu-ts/check.json': JSON.stringify({
        silence: [{ id: 'setu.W001', path: 'setu.config.ts' }],
      }),
    });
    expect(await silent.run(['check'])).toBe(0);
    expect(silent.err.lines).toEqual([]);
    expect(silent.log.text()).toContain('1 silenced');
  }
});

it('says nothing about a hand-written service but refuses a missing registrar', async () => {
  const plain = harness({
    '/app/package.json': '{}',
    '/app/src/services/plain.service.ts': 'export function work() {}',
  });
  expect(await plain.run(['check'])).toBe(0);
  expect(plain.err.lines).toEqual([]);
  // Beside a generated service too, whose barrel lists only that one.
  expect(await plain.run(['g', 'service', 'stock'])).toBe(0);
  expect(plain.err.lines).toEqual([]);
  expect(plain.fs.read('/app/src/services/index.ts')).not.toContain('plain.service');
  const route = harness({
    '/app/package.json': '{}',
    '/app/src/controllers/plain.controller.ts': 'export function work() {}',
  });
  expect(await route.run(['check'])).toBe(1);
  expect(route.err.text()).toContain('setu.E001');
});

it('applies the exit and summary policy to every finding identity through runCli', async () => {
  const base = await diagnostics.diagnoseProject(createFakeFs(), '/app', new Set());
  const spy = vi.spyOn(diagnostics, 'diagnoseProject');
  try {
    for (const finding of CHECK_FINDINGS) {
      spy.mockResolvedValue({ ...base, hasSeams: true, findings: [finding] });
      for (const strict of [false, true]) {
        const h = harness();
        const id = findingId(finding);
        const errors = id.startsWith('setu.E') || strict ? 1 : 0;
        const warnings = errors === 0 ? 1 : 0;
        expect(await h.run(strict ? ['check', '--strict'] : ['check']), id).toBe(errors);
        expect(h.err.lines[0]).toContain(`${id}:`);
        expect(h.log.lines.at(-1)).toBe(
          `setu check: ${errors} error(s), ${warnings} warning(s), 0 silenced in /app.`,
        );
        expect(h.fs.writes).toEqual([]);
      }
    }
  } finally {
    spy.mockRestore();
  }
});

it('renders each stable id with its severity and strict counts', () => {
  const expected = [
    'Skipped src/controllers/bad.controller.ts: it does not export registerBadRoutes, so it cannot be listed in the generated barrel and nothing registers it.',
    'Skipped src/controllers/Bad.controller.ts: its name is not a kebab-case identifier, so it cannot be listed in the barrel. Rename the file.',
    'src/controllers/index.ts has barrel drift: unlisted src/controllers/extra.controller.ts; stale src/controllers/gone.controller.ts.',
    'Cannot check src/controllers/index.ts: not-a-file.',
    'Skipped src/controllers/manual.controller.ts: registerManualRoutes is already registered by hand in setu.config.ts, so listing it in the generated barrel would register it twice.',
    'setu.config.ts does not reference registerGeneratedRoutes; consume the barrel exports: (src/controllers/index.ts)',
    'Skipped src/modules/orders: it is missing registerOrdersModule, so it cannot be listed in the registerModules activation barrel.',
    'Skipped src/modules/Bad: its name is not a kebab-case identifier, so it cannot be listed in the activation barrel. Rename the directory.',
    'Module "orders" is not activated in src/modules/index.ts, so its routes are unreachable; add:',
    'src/routes/ still holds 1 file(s): old.routes.ts.',
    'Invalid .setu-ts/check.json: invalid JSON. Nothing was silenced.',
    'could not classify setu.config.ts at line 1 (`globalThis`); setu check cannot tell whether it registers registerGeneratedRoutes',
    'No setu.config.ts; cannot check wiring for src/controllers/index.ts.',
    'setu.config.ts calls registerGeneratedRoutes(app.router) without the service registry.',
    'Silence entry "setu.E003" matched no finding.',
    'Cannot read setu.config.ts: not-a-file, so its wiring cannot be checked.',
    'Cannot read src/controllers/huge.controller.ts: too-large, so whether it is wired cannot be checked.',
    'This project has modules and also keeps controllers or services outside them: src/controllers/orders.controller.ts.',
    'src/modules/index.ts imports ./gone/index.ts, which does not resolve to a file inside src/.',
    'Two controller files share a base name and would bind one symbol: src/controllers/a/orders.controller.ts, src/controllers/b/orders.controller.ts.',
    'app/routes/_app/products._index.tsx:7 imports ~kernel/modules/products/products.service.ts by value, which would carry kernel code into the browser bundle.',
    'Cannot read the imports of app/routes/broken.tsx, so whether it imports kernel code by value cannot be checked.',
    'Installed @setu-ts/mcp-plugin has no McpPlugin call in setu.config.ts.',
    "app/routes/_app/products._index.tsx:12 fetches /api/products, the application's own API.",
    'CachePlugin is registered by hand at line 4, and createFullStackAppFromConfig already registers it through its `cache` option; configure it there instead (a second registration is a "Duplicate plugin name" error at startup).',
    'src/modules/orders/index.ts differs from what setu sync writes:',
    'src/controllers/legacy.ts is not a `.controller.ts` file, so no barrel lists it; rename it to `legacy.controller.ts`, the file name its export registerLegacyRoutes matches.',
    'src/modules/orders/x.service.ts: XService is not listed in @Module({ providers }) in src/modules/orders/orders.module.ts; add it there.',
    'AGENTS.md holds a stale setu agents section; this CLI renders different content.',
    'src/controllers/index.ts registers src/controllers/billing.routes.ts, and setu no longer lists `.routes.ts` files: rewriting it would drop its routes.',
    'src/modules/orders/index.ts does not export registerOrdersModule, which src/modules/index.ts imports from it.',
    'setu.config.ts imports nothing from src/transport/index.ts, so `setu workspace broker`, and `setu workspace rpc` for this member or one it calls, can refuse; add:',
    'app/routes/orphan.tsx is not read by app/routes.ts, so it never becomes a route.',
    'SchedulerPlugin (line 12) cannot work on Cloudflare Workers: a Worker has no long-lived timer.',
    'src/gateways/feed.gateway.ts:4 declares the gateway FeedGateway, and no other file names it, so it is never served.',
    'src/modules/orders/orders.service.ts:7 asks for the repository usr, and the Drizzle table map has no such entry.',
  ];
  for (const [index, finding] of CHECK_FINDINGS.entries()) {
    for (const strict of [false, true]) {
      const err = createRecorder();
      const id = findingId(finding);
      const error = id.startsWith('setu.E');
      expect(renderCheckFindings([finding], err.sink, strict)).toEqual({
        errors: error || strict ? 1 : 0,
        warnings: !error && !strict ? 1 : 0,
      });
      expect(err.lines[0]).toBe(
        `${error || strict ? 'error' : 'warning'} ${id}: ${expected[index]}`,
      );
      for (const remedy of err.lines.slice(1)) expect(remedy.startsWith('  ')).toBe(true);
    }
  }
});

it('labels a warning it counts as an error under strict in the text output, as --json does', () => {
  const finding = { kind: 'no-config', barrels: ['src/controllers/index.ts'] } as const;
  const lines: string[] = [];
  const counts = renderCheckFindings([finding], (line) => lines.push(line), true);
  expect(counts).toEqual({ errors: 1, warnings: 0 });
  expect(lines[0]).toBe(
    'error setu.W002: No setu.config.ts; cannot check wiring for src/controllers/index.ts.',
  );
  expect(lines.some((line) => line.startsWith('warning setu.W'))).toBe(false);
});

it('renders sided managed-file edits on separate indented lines', () => {
  const finding = CHECK_FINDINGS.find(
    (candidate) => candidate.kind === 'barrel-drift' && candidate.edited !== undefined,
  )!;
  const lines: string[] = [];
  renderCheckFindings([finding], (line) => lines.push(line));
  expect(lines).toEqual([
    'error setu.E003: src/modules/orders/index.ts differs from what setu sync writes:',
    '  + extra();',
    '  - registerOrdersRoutes(router, services);',
  ]);
});

it('checks without AGENTS.md or mutations, and prints the no-seams and summary lines', async () => {
  const h = harness();
  const remove = vi.spyOn(h.fs, 'rm');
  expect(await h.run(['check'])).toBe(0);
  expect(h.err.lines).toEqual([]);
  expect(h.log.lines).toEqual([
    'No CLI-owned seams in /app; nothing to check.',
    'setu check: 0 error(s), 0 warning(s), 0 silenced in /app.',
  ]);
  expect(h.fs.writes).toEqual([]);
  expect(h.fs.mkdirs).toEqual([]);
  expect(remove).not.toHaveBeenCalled();
});

it('fails on drift, silences exact barrel paths, and counts warnings under strict', async () => {
  const seed = {
    '/app/package.json': '{}',
    '/app/src/controllers/new.controller.ts': 'export function registerNewRoutes() {}',
    '/app/src/controllers/index.ts': '',
    '/app/setu.config.ts': 'const x = globalThis;',
  };
  const h = harness(seed);
  expect(await h.run(['check'])).toBe(1);
  expect(h.err.text()).toContain('error setu.E003:');
  expect(h.err.text()).toContain('new.controller.ts');
  const silenced = harness({
    ...seed,
    '/app/.setu-ts/check.json': JSON.stringify({ silence: ['setu.E003'] }),
  });
  expect(await silenced.run(['check'])).toBe(0);
  expect(silenced.log.lines.at(-1)).toBe(
    'setu check: 0 error(s), 1 warning(s), 1 silenced in /app.',
  );
  expect(await silenced.run(['check', '--strict'])).toBe(1);
  expect(silenced.log.lines.at(-1)).toBe(
    'setu check: 1 error(s), 0 warning(s), 1 silenced in /app.',
  );
});

it('refuses missing and unreadable projects and malformed workspaces', async () => {
  const none = harness({});
  expect(await none.run(['check'])).toBe(1);
  expect(none.err.text()).toBe(
    '/app holds no deno.json, deno.jsonc or package.json — run this inside a project, or pass --dir.',
  );
  const bad = harness({ '/app/package.json': '{' });
  expect(await bad.run(['check'])).toBe(1);
  expect(bad.err.text()).toContain('Cannot read /app/package.json:');
  const workspace = harness({ '/app/setu.workspace.json': '{}' });
  expect(await workspace.run(['check'])).toBe(1);
  expect(workspace.err.text()).toContain('Cannot read /app/setu.workspace.json:');
});

it('walks members in manifest order, prefixes every line, takes the worst code, and stays local when directly addressed', async () => {
  const h = harness({
    '/app/setu.workspace.json': JSON.stringify({
      version: 1,
      runtime: 'node',
      basePort: 3000,
      transport: 'http',
      members: [
        { name: 'good', port: 3000 },
        { name: 'bad', port: 3001 },
        { name: 'missing', port: 3002 },
      ],
    }),
    '/app/apps/good/package.json': '{}',
    '/app/apps/bad/package.json': '{}',
    '/app/apps/bad/src/controllers/bad.controller.ts': '',
    '/app/.setu-ts/check.json': '{',
  });
  expect(await h.run(['check'])).toBe(1);
  expect(h.log.lines[0]).toBe('good: No CLI-owned seams in /app/apps/good; nothing to check.');
  expect(h.err.lines[0]).toContain('bad: error setu.E001:');
  expect(h.err.lines.at(-1)).toContain('missing: /app/apps/missing is not a readable project');
  expect(await h.run(['check', '--dir', 'apps/good'])).toBe(0);
});

it('refuses extra arguments and unsupported flags before any writes and documents both commands', async () => {
  for (const verb of ['check', 'sync']) {
    const h = harness();
    expect(await h.run([verb, 'extra'])).toBe(2);
    expect(h.fs.writes).toEqual([]);
    if (verb === 'sync') {
      const refused = harness();
      expect(await refused.run(['sync', '--json'])).toBe(2);
      expect(refused.fs.writes).toEqual([]);
    }
    const help = harness();
    expect(await help.run([verb, '--help'])).toBe(0);
    expect(await help.run([verb, '-h'])).toBe(0);
    expect(help.log.text()).toContain(`Usage: setu ${verb}`);
  }
  // --json is check's own flag now; sync still refuses it before any writes.
  const sync = harness();
  expect(await sync.run(['sync', '--json'])).toBe(2);
  expect(sync.fs.writes).toEqual([]);
  const check = harness();
  expect(await check.run(['check', '--json'])).toBe(0);
  expect(check.fs.writes).toEqual([]);
});

it('refuses a page value import as setu.E017 and lets .setu-ts/check.json silence it (M130 §3.7)', async () => {
  const page = 'app/routes/_app/products._index.tsx';
  const seed = {
    '/app/package.json': JSON.stringify({
      dependencies: { '@setu-ts/react-router-plugin': '^0.11.0' },
    }),
    [`/app/${page}`]:
      "import type { Product } from '~kernel/modules/products/products.types.ts';\n" +
      "import { PRODUCTS } from '~kernel/modules/products/products.token.ts';\n" +
      "import { productsService } from '~kernel/modules/products/products.service.ts';\n",
  };
  const refused = harness(seed);
  expect(await refused.run(['check'])).toBe(1);
  expect(refused.err.text()).toContain(
    `error setu.E017: ${page}:3 imports ~kernel/modules/products/products.service.ts by value`,
  );
  // The type import and the token import on lines 1 and 2 are allowed.
  expect(refused.err.text()).not.toContain(`${page}:1`);
  expect(refused.err.text()).not.toContain(`${page}:2`);

  const silenced = harness({
    ...seed,
    '/app/.setu-ts/check.json': JSON.stringify({ silence: ['setu.E017'] }),
  });
  expect(await silenced.run(['check'])).toBe(0);
  expect(silenced.log.lines.at(-1)).toBe(
    'setu check: 0 error(s), 0 warning(s), 1 silenced in /app.',
  );
});

it('warns on a stale agent brief, fails only under --strict, and silences by id', async () => {
  const h = harness();
  expect(await h.run(['agents'])).toBe(0);
  expect(await h.run(['check'])).toBe(0);
  expect(h.err.text()).not.toContain('setu.W008');
  const brief = h.fs.read('/app/AGENTS.md');
  await h.fs.writeFile(
    '/app/AGENTS.md',
    new TextEncoder().encode(brief.replace('## Commands', '## Commands (edited)')),
  );
  const start = h.err.lines.length;
  expect(await h.run(['check'])).toBe(0);
  expect(h.err.lines.slice(start)).toEqual([
    'warning setu.W008: AGENTS.md holds a stale setu agents section; this CLI renders different content.',
    '  Run `setu agents` to rewrite it.',
    '  Docs: https://setu-ts.dev/packages/cli/check-repairs/#setuw008',
    '  Repair: node_modules/@setu-ts/cli/skills/setu-check/SKILL.md#setuw008',
  ]);
  expect(await h.run(['check', '--strict'])).toBe(1);
  await h.fs.mkdir('/app/.setu-ts', { recursive: true });
  await h.fs.writeFile(
    '/app/.setu-ts/check.json',
    new TextEncoder().encode(JSON.stringify({ silence: ['setu.W008'] })),
  );
  const silencedStart = h.err.lines.length;
  expect(await h.run(['check', '--strict'])).toBe(0);
  expect(h.err.lines.slice(silencedStart)).toEqual([]);
  expect(h.log.text()).toContain('1 silenced');
});

it('stays quiet without markers, on unreadable briefs, and on a stamp-only difference', async () => {
  const personal = harness({ '/app/package.json': '{}', '/app/AGENTS.md': '# My notes\n' });
  expect(await personal.run(['check'])).toBe(0);
  expect(personal.err.text()).toBe('');
  const directory = harness({ '/app/package.json': '{}', '/app/AGENTS.md/inner': 'x' });
  expect(await directory.run(['check'])).toBe(0);
  expect(directory.err.text()).toBe('');
  const malformed = harness({
    '/app/package.json': '{}',
    '/app/AGENTS.md':
      '<!-- setu-agents:begin -->\nx\n<!-- setu-agents:begin -->\n<!-- setu-agents:end -->\n',
  });
  expect(await malformed.run(['check'])).toBe(0);
  expect(malformed.err.text()).toBe('');
  // Every refusal of the bounded reader stays quiet too: oversized, not UTF-8,
  // a link, and a half-present marker.
  const oversized = harness({
    '/app/package.json': '{}',
    '/app/AGENTS.md': 'x'.repeat(1024 * 1024 + 1),
  });
  expect(await oversized.run(['check'])).toBe(0);
  expect(oversized.err.text()).toBe('');
  const binary = harness({ '/app/package.json': '{}' });
  await binary.fs.writeFile('/app/AGENTS.md', new Uint8Array([0xff, 0xfe, 0x41]));
  expect(await binary.run(['check'])).toBe(0);
  expect(binary.err.text()).toBe('');
  const linkedBase = createFakeFs({
    '/app/package.json': '{}',
    '/app/AGENTS.md': '<!-- setu-agents:begin -->\nx\n<!-- setu-agents:end -->\n',
  });
  const linkedReal = linkedBase.readFile.bind(linkedBase);
  const linked = {
    ...linkedBase,
    readFile: (path: string) =>
      path === '/app/AGENTS.md'
        ? Promise.reject(new Error(`${path}: is a symbolic link; Setu does not read through links`))
        : linkedReal(path),
  };
  const linkedErr = createRecorder();
  const linkedLog = createRecorder();
  expect(
    await runCli(['check'], {
      fs: linked,
      cwd: '/app',
      now: () => 0,
      log: linkedLog.sink,
      error: linkedErr.sink,
    }),
  ).toBe(0);
  expect(linkedErr.text()).toBe('');
  const halfMarker = harness({
    '/app/package.json': '{}',
    '/app/AGENTS.md': '<!-- setu-agents:begin -->\nx\n',
  });
  expect(await halfMarker.run(['check'])).toBe(0);
  expect(halfMarker.err.text()).toBe('');
  // A version stamp alone is not a finding, not even under --strict.
  const h = harness();
  expect(await h.run(['agents'])).toBe(0);
  const brief = h.fs.read('/app/AGENTS.md');
  await h.fs.writeFile(
    '/app/AGENTS.md',
    new TextEncoder().encode(brief.replace('# Setu-TS ', '# Setu-TS old-')),
  );
  const start = h.err.lines.length;
  expect(await h.run(['check', '--strict'])).toBe(0);
  expect(h.err.lines.slice(start)).toEqual([]);
});

it('renders a member brief with the member flag and checks the root brief only at the root', async () => {
  const h = harness({
    '/app/setu.workspace.json': JSON.stringify({
      version: 1,
      runtime: 'node',
      basePort: 3000,
      members: [{ name: 'api', port: 3000 }],
    }),
    '/app/apps/api/package.json': '{}',
  });
  expect(await h.run(['agents', '--dir', '/app'])).toBe(0);
  // Every brief `setu agents` just wrote is current, at the root and per member.
  expect(await h.run(['check', '--dir', '/app'])).toBe(0);
  expect(h.err.text()).not.toContain('setu.W008');
  // A stale member brief is reported with the member prefix…
  const memberBrief = h.fs.read('/app/apps/api/AGENTS.md');
  await h.fs.writeFile(
    '/app/apps/api/AGENTS.md',
    new TextEncoder().encode(memberBrief.replace('## Commands', '## Commands (edited)')),
  );
  const memberStart = h.err.lines.length;
  expect(await h.run(['check', '--dir', '/app'])).toBe(0);
  expect(h.err.lines.slice(memberStart)).toContain(
    'api: warning setu.W008: AGENTS.md holds a stale setu agents section; this CLI renders different content.',
  );
  // …while the same member, addressed directly, reports it without the prefix.
  const directStart = h.err.lines.length;
  expect(await h.run(['check', '--dir', 'apps/api'])).toBe(0);
  expect(h.err.lines.slice(directStart)).toContain(
    'warning setu.W008: AGENTS.md holds a stale setu agents section; this CLI renders different content.',
  );
  // The root brief is checked only when the run targets the root: restore the
  // member, stale the root, and address the member directly.
  await h.fs.writeFile('/app/apps/api/AGENTS.md', new TextEncoder().encode(memberBrief));
  const rootBrief = h.fs.read('/app/AGENTS.md');
  await h.fs.writeFile(
    '/app/AGENTS.md',
    new TextEncoder().encode(rootBrief.replace('## Commands', '## Commands (edited)')),
  );
  const memberOnly = h.err.lines.length;
  expect(await h.run(['check', '--dir', 'apps/api'])).toBe(0);
  expect(h.err.lines.slice(memberOnly).join('\n')).not.toContain('setu.W008');
  const rootRun = h.err.lines.length;
  expect(await h.run(['check', '--dir', '/app'])).toBe(0);
  expect(h.err.lines.slice(rootRun)).toContain(
    'warning setu.W008: AGENTS.md holds a stale setu agents section; this CLI renders different content.',
  );
});

it('reads the workspace manifest through the bounded reader at the root and refuses a linked manifest once', async () => {
  const manifestPath = '/app/setu.workspace.json';
  const base = createFakeFs({
    '/app/package.json': '{}',
    [manifestPath]: JSON.stringify({
      version: 1,
      runtime: 'node',
      basePort: 3000,
      members: [{ name: 'api', port: 3000 }],
    }),
    '/app/apps/api/package.json': '{}',
  });
  // A link AS the manifest: the production bounded reader refuses it with
  // O_NOFOLLOW before reading a byte. Record plain reads to check that neither
  // the project pass nor the root brief follows the link.
  const rawReadFile = base.readFile.bind(base);
  const fileReads: string[] = [];
  const fs = {
    ...base,
    readFile: (path: string) => {
      fileReads.push(path);
      return rawReadFile(path);
    },
    readRegularFile: async (path: string, maxBytes: number) => {
      if (path === manifestPath)
        throw new Error(`${path}: is a symbolic link; Setu does not read through links`);
      const bytes = await rawReadFile(path);
      if (bytes.length > maxBytes)
        throw new Error(`${path}: expected a regular file at most 1 MiB`);
      return bytes;
    },
  };
  const err = createRecorder();
  const log = createRecorder();
  const code = await runCli(['check'], {
    fs,
    cwd: '/app',
    now: () => 0,
    log: log.sink,
    error: err.sink,
  });
  expect(code).toBe(1);
  expect(err.lines).toEqual([
    'Cannot read /app/setu.workspace.json: is a symbolic link; Setu does not read through links',
  ]);
  expect(fileReads).not.toContain(manifestPath);
});

it('fails loudly when rendering the brief section throws unexpectedly', async () => {
  const h = harness({
    '/app/package.json': '{}',
    '/app/AGENTS.md': '<!-- setu-agents:begin -->\nold section\n<!-- setu-agents:end -->\n',
  });
  // gatherFacts probes the devtool entry; a failure there is a programming
  // error or a filesystem failure; either fails the gate loudly instead of
  // silencing W008.
  const realStat = h.fs.stat.bind(h.fs);
  vi.spyOn(h.fs, 'stat').mockImplementation((path) =>
    path.endsWith('main.dev.ts')
      ? Promise.reject(new Error('unexpected devtool probe failure'))
      : realStat(path),
  );
  await expect(h.run(['check'])).rejects.toThrow('unexpected devtool probe failure');
});

it('refuses an AGENTS.md it cannot read with a named error and exit 1, never a stack', async () => {
  const seed = {
    '/app/package.json': '{}',
    '/app/AGENTS.md': '<!-- setu-agents:begin -->\nx\n<!-- setu-agents:end -->\n',
  };
  const deniedError = () =>
    Object.assign(new Error("EACCES: permission denied, open '/app/AGENTS.md'"), {
      code: 'EACCES',
    });
  const refusal = "Cannot read /app/AGENTS.md: EACCES: permission denied, open '/app/AGENTS.md'";
  // The first read is refused with an errno code: a named refusal, not silence and not a throw.
  const deniedBase = createFakeFs(seed);
  const deniedReal = deniedBase.readFile.bind(deniedBase);
  const deniedFs = {
    ...deniedBase,
    readFile: (path: string) =>
      path === '/app/AGENTS.md' ? Promise.reject(deniedError()) : deniedReal(path),
  };
  const deniedErr = createRecorder();
  const deniedLog = createRecorder();
  const deniedCode = await runCli(['check'], {
    fs: deniedFs,
    cwd: '/app',
    now: () => 0,
    log: deniedLog.sink,
    error: deniedErr.sink,
  });
  expect(deniedCode).toBe(1);
  expect(deniedErr.lines).toEqual([refusal]);
  // The rest of the project is still checked and summarized.
  // A failing run never says there is nothing to check.
  expect(deniedLog.lines).toEqual(['setu check: 0 error(s), 0 warning(s), 0 silenced in /app.']);
  // The comparison's own re-read is refused the same way.
  const flakyBase = createFakeFs(seed);
  const flakyReal = flakyBase.readFile.bind(flakyBase);
  let reads = 0;
  const flakyFs = {
    ...flakyBase,
    readFile: (path: string) => {
      if (path !== '/app/AGENTS.md') return flakyReal(path);
      reads += 1;
      return reads === 1 ? flakyReal(path) : Promise.reject(deniedError());
    },
  };
  const flakyErr = createRecorder();
  const flakyCode = await runCli(['check'], {
    fs: flakyFs,
    cwd: '/app',
    now: () => 0,
    log: createRecorder().sink,
    error: flakyErr.sink,
  });
  expect(flakyCode).toBe(1);
  expect(flakyErr.lines).toEqual([refusal]);
  // Under --json the refusal stays on stderr, the document is still written,
  // and the project keeps its entry.
  const jsonErr = createRecorder();
  const jsonLog = createRecorder();
  const jsonCode = await runCli(['check', '--json'], {
    fs: deniedFs,
    cwd: '/app',
    now: () => 0,
    log: jsonLog.sink,
    error: jsonErr.sink,
  });
  expect(jsonCode).toBe(1);
  expect(jsonErr.lines).toEqual([refusal]);
  expect(jsonLog.lines).toHaveLength(1);
  const doc = JSON.parse(jsonLog.lines[0]!) as {
    version: number;
    projects: { dir: string; errors: number; findings: unknown[] }[];
  };
  expect(doc.version).toBe(1);
  expect(doc.projects).toEqual([expect.objectContaining({ dir: '/app', errors: 0, findings: [] })]);
});

it('refuses a setu.workspace.json the filesystem will not read by name, and --json still writes its document', async () => {
  const manifest = '/ws/setu.workspace.json';
  const base = createFakeFs({
    [manifest]: JSON.stringify({
      version: 1,
      runtime: 'node',
      basePort: 3000,
      transport: 'http',
      members: [{ name: 'api', port: 3000 }],
    }),
    '/ws/apps/api/package.json': '{}',
  });
  const real = base.readFile.bind(base);
  const fs = {
    ...base,
    readFile: (path: string) =>
      path === manifest
        ? Promise.reject(
            Object.assign(new Error(`EACCES: permission denied, open '${manifest}'`), {
              code: 'EACCES',
            }),
          )
        : real(path),
  };
  const refusal = 'Cannot read /ws/setu.workspace.json (EACCES).';
  for (const command of ['check', 'sync']) {
    const err = createRecorder();
    const code = await runCli([command], {
      fs,
      cwd: '/ws',
      now: () => 0,
      log: createRecorder().sink,
      error: err.sink,
    });
    expect(code).toBe(1);
    expect(err.lines).toEqual([refusal]);
  }
  const err = createRecorder();
  const log = createRecorder();
  const code = await runCli(['check', '--json'], {
    fs,
    cwd: '/ws',
    now: () => 0,
    log: log.sink,
    error: err.sink,
  });
  expect(code).toBe(1);
  expect(err.lines).toEqual([refusal]);
  expect(log.lines).toHaveLength(1);
  expect(JSON.parse(log.lines[0]!)).toEqual({ version: 1, projects: [] });
});

it('still throws a non-filesystem failure from the brief comparison', async () => {
  const base = createFakeFs({
    '/app/package.json': '{}',
    '/app/AGENTS.md': '<!-- setu-agents:begin -->\nx\n<!-- setu-agents:end -->\n',
  });
  const real = base.readFile.bind(base);
  let reads = 0;
  const fs = {
    ...base,
    readFile: (path: string) => {
      if (path !== '/app/AGENTS.md') return real(path);
      reads += 1;
      // No errno code: a programming error, which must not become a refusal.
      return reads === 1 ? real(path) : Promise.reject(new Error('unexpected comparison failure'));
    },
  };
  await expect(
    runCli(['check'], {
      fs,
      cwd: '/app',
      now: () => 0,
      log: createRecorder().sink,
      error: createRecorder().sink,
    }),
  ).rejects.toThrow('unexpected comparison failure');
});

it('refuses an unreadable workspace-root or member AGENTS.md with a named error and exit 1', async () => {
  const brief = '<!-- setu-agents:begin -->\nx\n<!-- setu-agents:end -->\n';
  const seed = {
    '/ws/setu.workspace.json': JSON.stringify({
      version: 1,
      runtime: 'node',
      basePort: 3000,
      transport: 'http',
      members: [{ name: 'api', port: 3000 }],
    }),
    '/ws/AGENTS.md': brief,
    '/ws/apps/api/package.json': '{}',
    '/ws/apps/api/AGENTS.md': brief,
  };
  const denied = new Set(['/ws/AGENTS.md', '/ws/apps/api/AGENTS.md']);
  const base = createFakeFs(seed);
  const real = base.readFile.bind(base);
  const fs = {
    ...base,
    readFile: (path: string) =>
      denied.has(path)
        ? Promise.reject(
            Object.assign(new Error(`EACCES: permission denied, open '${path}'`), {
              code: 'EACCES',
            }),
          )
        : real(path),
  };
  const memberRefusal =
    "api: Cannot read /ws/apps/api/AGENTS.md: EACCES: permission denied, open '/ws/apps/api/AGENTS.md'";
  const rootRefusal = "Cannot read /ws/AGENTS.md: EACCES: permission denied, open '/ws/AGENTS.md'";
  for (const args of [['check'], ['check', '--json']]) {
    const err = createRecorder();
    const log = createRecorder();
    const code = await runCli(args, {
      fs,
      cwd: '/ws',
      now: () => 0,
      log: log.sink,
      error: err.sink,
    });
    expect(code).toBe(1);
    expect(err.lines).toEqual([memberRefusal, rootRefusal]);
    if (args.includes('--json')) {
      const doc = JSON.parse(log.lines.at(-1)!) as { projects: { member?: string }[] };
      expect(doc.projects.map((project) => project.member)).toEqual(['api']);
    }
  }
});

it('stays quiet when the brief resolves outside the project through a link', async () => {
  const base = createFakeFs({
    '/app/package.json': '{}',
    '/app/AGENTS.md': '<!-- setu-agents:begin -->\nx\n<!-- setu-agents:end -->\n',
  });
  // The file reads as a regular file but resolves outside the project: the
  // staleness comparison refuses it, and the read-only gate stays quiet.
  // The fake always installs realPath (it resolves a path to itself when it
  // exists), so the binding cannot be undefined.
  const realRealPath = base.realPath!.bind(base);
  const fs = {
    ...base,
    realPath: (path: string) =>
      path === '/app/AGENTS.md' ? Promise.resolve('/elsewhere/AGENTS.md') : realRealPath(path),
  };
  const err = createRecorder();
  const log = createRecorder();
  expect(
    await runCli(['check'], { fs, cwd: '/app', now: () => 0, log: log.sink, error: err.sink }),
  ).toBe(0);
  expect(err.text()).toBe('');
  expect(log.text()).not.toContain('setu.W008');
});

it('fails --strict at the root on a stale root brief, reports it under --no-silence, and silences it in the root check.json', async () => {
  const h = harness({
    '/app/setu.workspace.json': JSON.stringify({
      version: 1,
      runtime: 'node',
      basePort: 3000,
      members: [{ name: 'api', port: 3000 }],
    }),
    '/app/apps/api/package.json': '{}',
  });
  expect(await h.run(['agents', '--dir', '/app'])).toBe(0);
  // Stale the ROOT brief only; the member's stays current.
  const rootBrief = h.fs.read('/app/AGENTS.md');
  await h.fs.writeFile(
    '/app/AGENTS.md',
    new TextEncoder().encode(rootBrief.replace('## Commands', '## Commands (edited)')),
  );
  // The root warning counts under --strict even though every member passed.
  const strictStart = h.err.lines.length;
  expect(await h.run(['check', '--strict'])).toBe(1);
  expect(h.err.lines.slice(strictStart)).toContain(
    'error setu.W008: AGENTS.md holds a stale setu agents section; this CLI renders different content.',
  );
  // Silencing setu.W008 in the ROOT's own check.json silences it.
  await h.fs.mkdir('/app/.setu-ts', { recursive: true });
  await h.fs.writeFile(
    '/app/.setu-ts/check.json',
    new TextEncoder().encode(JSON.stringify({ silence: ['setu.W008'] })),
  );
  const silencedStart = h.err.lines.length;
  expect(await h.run(['check'])).toBe(0);
  expect(h.err.lines.slice(silencedStart)).toEqual([]);
  expect(h.log.lines).toContain('setu check: 0 error(s), 0 warning(s), 1 silenced in /app.');
  // --no-silence at the root reports it even though the root file silences it.
  const loudStart = h.err.lines.length;
  expect(await h.run(['check', '--no-silence'])).toBe(0);
  expect(h.err.lines.slice(loudStart)).toContain(
    'warning setu.W008: AGENTS.md holds a stale setu agents section; this CLI renders different content.',
  );
  expect(h.log.lines).toContain('setu check: 0 error(s), 1 warning(s), 0 silenced in /app.');
});

it('points a skipped or hand-registered global middleware at setu generate policy', () => {
  const hint =
    '  A middleware used per route or per page (pagePolicies) belongs in src/policies/: run setu generate policy <name>.';
  const render = (finding: Parameters<typeof renderCheckFindings>[0][number]): string[] => {
    const lines: string[] = [];
    renderCheckFindings([finding], (line) => lines.push(line));
    return lines;
  };
  expect(
    render({ kind: 'artifact-skipped', path: 'src/middleware/rate.middleware.ts', missing: ['X'] }),
  ).toContain(hint);
  expect(
    render({
      kind: 'manual-registration',
      path: 'src/middleware/rate.middleware.ts',
      symbol: 'rateMiddleware',
      wiredIn: 'setu.config.ts',
    }),
  ).toContain(hint);
  // Innocent: the same findings on another family carry no policy pointer.
  expect(
    render({ kind: 'artifact-skipped', path: 'src/services/rate.service.ts', missing: ['X'] }),
  ).not.toContain(hint);
  expect(
    render({
      kind: 'manual-registration',
      path: 'src/plugins/rate.plugin.ts',
      symbol: 'RatePlugin',
      wiredIn: 'setu.config.ts',
    }),
  ).not.toContain(hint);
});

it('agrees with setu agents on workspace membership when the bounded reader refuses the workspace manifest', async () => {
  const seed = {
    '/app/setu.workspace.json': JSON.stringify({
      version: 1,
      runtime: 'node',
      basePort: 3000,
      members: [{ name: 'api', port: 3000 }],
    }),
    '/app/apps/api/package.json': '{}',
  };
  // The root manifest is a link: the bounded reader refuses it, exactly as it
  // does for `setu agents`, so both commands must see a standalone project.
  const base = createFakeFs(seed);
  const rawReadFile = base.readFile.bind(base);
  const fs = {
    ...base,
    readRegularFile: async (path: string, maxBytes: number) => {
      if (path === '/app/setu.workspace.json')
        throw new Error(`${path}: is a symbolic link; Setu does not read through links`);
      const bytes = await rawReadFile(path);
      if (bytes.length > maxBytes)
        throw new Error(`${path}: expected a regular file at most 1 MiB`);
      return bytes;
    },
  };
  const err = createRecorder();
  const log = createRecorder();
  const run = (args: readonly string[]) =>
    runCli(args, { fs, cwd: '/app', now: () => 0, log: log.sink, error: err.sink });
  // `setu agents` walks up with the bounded reader: the refused manifest does
  // not make `apps/api` a member, so it writes the standalone brief.
  expect(await run(['agents', '--dir', 'apps/api'])).toBe(0);
  const facts = await gatherFacts(fs, '/app/apps/api');
  expect(fs.read('/app/apps/api/AGENTS.md').replace(/\n+$/, '')).toBe(
    renderBrief(facts).replace(/\n+$/, ''),
  );
  // `setu check` on that member renders the same standalone brief: no W008,
  // even under --strict. Pre-fix the render callback read the manifest through
  // the plain reader, rendered the member variant, and disagreed with agents.
  expect(await run(['check', '--dir', 'apps/api', '--strict'])).toBe(0);
  expect(err.text()).not.toContain('setu.W008');
  // A listed member still renders with the member flag: with the manifest
  // readable, agents writes the member variant and check agrees with it.
  const listed = createFakeFs(seed);
  const listedErr = createRecorder();
  const listedRun = (args: readonly string[]) =>
    runCli(args, {
      fs: listed,
      cwd: '/app',
      now: () => 0,
      log: createRecorder().sink,
      error: listedErr.sink,
    });
  expect(await listedRun(['agents', '--dir', 'apps/api'])).toBe(0);
  const listedFacts = await gatherFacts(listed, '/app/apps/api');
  expect(listed.read('/app/apps/api/AGENTS.md').replace(/\n+$/, '')).toBe(
    renderBrief(listedFacts, true).replace(/\n+$/, ''),
  );
  expect(await listedRun(['check', '--dir', 'apps/api', '--strict'])).toBe(0);
  expect(listedErr.text()).not.toContain('setu.W008');
});

it('prints the pointer lines once for two findings of one id', async () => {
  const base = await diagnostics.diagnoseProject(createFakeFs(), '/app', new Set());
  const spy = vi.spyOn(diagnostics, 'diagnoseProject');
  try {
    spy.mockResolvedValue({
      ...base,
      hasSeams: true,
      findings: [
        {
          kind: 'artifact-skipped',
          path: 'src/controllers/a.controller.ts',
          missing: ['registerARoutes'],
        },
        {
          kind: 'artifact-skipped',
          path: 'src/controllers/b.controller.ts',
          missing: ['registerBRoutes'],
        },
      ],
    });
    const h = harness();
    expect(await h.run(['check'])).toBe(1);
    expect(h.err.lines).toEqual([
      'error setu.E001: Skipped src/controllers/a.controller.ts: it does not export registerARoutes, so it cannot be listed in the generated barrel and nothing registers it.',
      '  Add that export to the file — or rename an existing one — or delete the file and run this schematic again.',
      '  Docs: https://setu-ts.dev/packages/cli/check-repairs/#setue001',
      '  Repair: node_modules/@setu-ts/cli/skills/setu-check/SKILL.md#setue001',
      'error setu.E001: Skipped src/controllers/b.controller.ts: it does not export registerBRoutes, so it cannot be listed in the generated barrel and nothing registers it.',
      '  Add that export to the file — or rename an existing one — or delete the file and run this schematic again.',
    ]);
  } finally {
    spy.mockRestore();
  }
});

it('prints one pointer pair per id when two ids are reported', async () => {
  const base = await diagnostics.diagnoseProject(createFakeFs(), '/app', new Set());
  const spy = vi.spyOn(diagnostics, 'diagnoseProject');
  try {
    spy.mockResolvedValue({
      ...base,
      hasSeams: true,
      findings: [
        {
          kind: 'artifact-skipped',
          path: 'src/controllers/a.controller.ts',
          missing: ['registerARoutes'],
        },
        {
          kind: 'manual-registration',
          path: 'src/controllers/manual.controller.ts',
          symbol: 'registerManualRoutes',
          wiredIn: 'setu.config.ts',
        },
      ],
    });
    const h = harness();
    expect(await h.run(['check'])).toBe(1);
    expect(h.err.lines).toEqual([
      'error setu.E001: Skipped src/controllers/a.controller.ts: it does not export registerARoutes, so it cannot be listed in the generated barrel and nothing registers it.',
      '  Add that export to the file — or rename an existing one — or delete the file and run this schematic again.',
      '  Docs: https://setu-ts.dev/packages/cli/check-repairs/#setue001',
      '  Repair: node_modules/@setu-ts/cli/skills/setu-check/SKILL.md#setue001',
      'error setu.E005: Skipped src/controllers/manual.controller.ts: registerManualRoutes is already registered by hand in setu.config.ts, so listing it in the generated barrel would register it twice.',
      '  Remove the manual registration to let the barrel own it, or leave it as it is.',
      '  Docs: https://setu-ts.dev/packages/cli/check-repairs/#setue005',
      '  Repair: node_modules/@setu-ts/cli/skills/setu-check/SKILL.md#setue005',
    ]);
  } finally {
    spy.mockRestore();
  }
});

it('shares one pointer set across workspace members and prints the member repair path', async () => {
  const base = await diagnostics.diagnoseProject(createFakeFs(), '/app', new Set());
  const spy = vi.spyOn(diagnostics, 'diagnoseProject');
  try {
    spy.mockResolvedValue({
      ...base,
      hasSeams: true,
      findings: [
        {
          kind: 'artifact-skipped',
          path: 'src/controllers/bad.controller.ts',
          missing: ['registerBadRoutes'],
        },
      ],
    });
    const seed = {
      '/app/setu.workspace.json': JSON.stringify({
        version: 1,
        runtime: 'node',
        basePort: 3000,
        members: [
          { name: 'a', port: 3000 },
          { name: 'b', port: 3001 },
        ],
      }),
      '/app/apps/a/package.json': '{}',
      '/app/apps/b/package.json': '{}',
    };
    const h = harness(seed);
    expect(await h.run(['check'])).toBe(1);
    // Member a's first E001 carries the pointer pair in the member form;
    // member b's E001 is the same id in the same invocation: no second pair.
    expect(h.err.lines).toEqual([
      'a: error setu.E001: Skipped src/controllers/bad.controller.ts: it does not export registerBadRoutes, so it cannot be listed in the generated barrel and nothing registers it.',
      'a:   Add that export to the file — or rename an existing one — or delete the file and run this schematic again.',
      'a:   Docs: https://setu-ts.dev/packages/cli/check-repairs/#setue001',
      'a:   Repair: ../../node_modules/@setu-ts/cli/skills/setu-check/SKILL.md#setue001',
      'b: error setu.E001: Skipped src/controllers/bad.controller.ts: it does not export registerBadRoutes, so it cannot be listed in the generated barrel and nothing registers it.',
      'b:   Add that export to the file — or rename an existing one — or delete the file and run this schematic again.',
    ]);
    // A member addressed directly keeps the member repair form, without the prefix.
    const direct = harness(seed);
    expect(await direct.run(['check', '--dir', 'apps/a'])).toBe(1);
    expect(direct.err.lines).toEqual([
      'error setu.E001: Skipped src/controllers/bad.controller.ts: it does not export registerBadRoutes, so it cannot be listed in the generated barrel and nothing registers it.',
      '  Add that export to the file — or rename an existing one — or delete the file and run this schematic again.',
      '  Docs: https://setu-ts.dev/packages/cli/check-repairs/#setue001',
      '  Repair: ../../node_modules/@setu-ts/cli/skills/setu-check/SKILL.md#setue001',
    ]);
  } finally {
    spy.mockRestore();
  }
});

it('a silenced first finding leaves the pointer to the next finding of that id', async () => {
  const base = await diagnostics.diagnoseProject(createFakeFs(), '/app', new Set());
  const spy = vi.spyOn(diagnostics, 'diagnoseProject');
  try {
    spy.mockResolvedValue({
      ...base,
      hasSeams: true,
      findings: [
        {
          kind: 'artifact-skipped',
          path: 'src/controllers/a.controller.ts',
          missing: ['registerARoutes'],
        },
        {
          kind: 'artifact-skipped',
          path: 'src/controllers/b.controller.ts',
          missing: ['registerBRoutes'],
        },
      ],
    });
    const h = harness({
      '/app/package.json': '{}',
      '/app/.setu-ts/check.json': JSON.stringify({
        silence: [{ id: 'setu.E001', path: 'src/controllers/a.controller.ts' }],
      }),
    });
    expect(await h.run(['check'])).toBe(1);
    expect(h.err.lines).toEqual([
      'error setu.E001: Skipped src/controllers/b.controller.ts: it does not export registerBRoutes, so it cannot be listed in the generated barrel and nothing registers it.',
      '  Add that export to the file — or rename an existing one — or delete the file and run this schematic again.',
      '  Docs: https://setu-ts.dev/packages/cli/check-repairs/#setue001',
      '  Repair: node_modules/@setu-ts/cli/skills/setu-check/SKILL.md#setue001',
    ]);
    expect(h.log.lines.at(-1)).toBe('setu check: 1 error(s), 0 warning(s), 1 silenced in /app.');
  } finally {
    spy.mockRestore();
  }
});

it('renderCheckFindings without pointers prints exactly the historic lines', () => {
  const finding = {
    kind: 'module-inactive',
    module: 'orders',
    symbol: 'registerOrdersRoutes',
    mode: 'functional',
  } as const;
  const historic = [
    'error setu.E009: Module "orders" is not activated in src/modules/index.ts, so its routes are unreachable; add:',
    "  import { registerOrdersRoutes } from './orders/index.ts';",
    '  registerOrdersRoutes(router, services);',
  ];
  const without: string[] = [];
  expect(renderCheckFindings([finding], (line) => without.push(line))).toEqual({
    errors: 1,
    warnings: 0,
  });
  expect(without).toEqual(historic);
  const seen = new Set<string>();
  const withPointers: string[] = [];
  expect(
    renderCheckFindings([finding], (line) => withPointers.push(line), false, {
      seen,
      member: false,
    }),
  ).toEqual({ errors: 1, warnings: 0 });
  expect(withPointers).toEqual([
    ...historic,
    '  Docs: https://setu-ts.dev/packages/cli/check-repairs/#setue009',
    '  Repair: node_modules/@setu-ts/cli/skills/setu-check/SKILL.md#setue009',
  ]);
  expect([...seen]).toEqual(['setu.E009']);
});

it('--json exits exactly as the text run and serializes the same findings', async () => {
  const seed = {
    '/app/package.json': '{}',
    '/app/src/controllers/bad.controller.ts': 'export function registerBadRoutes() {}',
    '/app/src/controllers/index.ts': '',
    '/app/setu.config.ts': 'const x = globalThis;',
  };
  const text = harness(seed);
  const textCode = await text.run(['check']);
  expect(textCode).toBe(1);
  const json = harness(seed);
  expect(await json.run(['check', '--json'])).toBe(textCode);
  expect(json.err.lines).toEqual([]);
  expect(json.log.lines).toHaveLength(1);
  expect(json.log.text()).not.toContain('setu check:');
  expect(json.log.text()).not.toContain('No CLI-owned seams');
  const doc = JSON.parse(json.log.lines[0]!) as {
    version: number;
    projects: {
      dir: string;
      member?: string;
      errors: number;
      warnings: number;
      silenced: number;
      findings: {
        id: string;
        severity: string;
        path: string;
        message: string;
        lines: string[];
        docsUrl: string;
        repair: string;
      }[];
    }[];
  };
  expect(doc.version).toBe(1);
  expect(doc.projects).toHaveLength(1);
  const project = doc.projects[0]!;
  expect(Object.keys(project)).toEqual(['dir', 'errors', 'warnings', 'silenced', 'findings']);
  expect(project.dir).toBe('/app');
  expect(project.errors).toBe(1);
  expect(project.warnings).toBe(1);
  expect(project.silenced).toBe(0);
  expect(project.findings).toHaveLength(2);
  expect(project.findings[0]!.id).toBe('setu.W001');
  expect(project.findings[0]!.severity).toBe('warning');
  expect(project.findings[0]!.path).toBe('setu.config.ts');
  expect(project.findings[1]!.id).toBe('setu.E003');
  expect(project.findings[1]!.severity).toBe('error');
  expect(project.findings[1]!.path).toBe('src/controllers/index.ts');
  expect(project.findings[1]!.docsUrl).toBe(
    'https://setu-ts.dev/packages/cli/check-repairs/#setue003',
  );
  expect(project.findings[1]!.repair).toBe(
    'node_modules/@setu-ts/cli/skills/setu-check/SKILL.md#setue003',
  );
  // Rebuilding the text transcript from the JSON fields reproduces the text
  // run's finding lines exactly (the pointer lines are the only addition).
  const rebuilt = project.findings.flatMap((f) => [
    `${f.severity} ${f.id}: ${f.message}`,
    ...f.lines,
  ]);
  expect(rebuilt).toEqual(text.err.lines.filter((line) => !/^ {2}(?:Docs|Repair): /.test(line)));
  // A clean project exits 0 both ways, with an empty findings array.
  const cleanText = harness();
  expect(await cleanText.run(['check'])).toBe(0);
  const cleanJson = harness();
  expect(await cleanJson.run(['check', '--json'])).toBe(0);
  expect(cleanJson.err.lines).toEqual([]);
  expect(cleanJson.log.lines).toHaveLength(1);
  const clean = JSON.parse(cleanJson.log.lines[0]!) as typeof doc;
  expect(clean.projects).toEqual([
    { dir: '/app', errors: 0, warnings: 0, silenced: 0, findings: [] },
  ]);
});

it('--json --strict turns a warning into an error count and exit 1', async () => {
  const seed = {
    '/app/package.json': JSON.stringify({ dependencies: { '@setu-ts/mcp-plugin': '^0.12.0' } }),
    '/app/setu.config.ts': 'export function createApp() {}',
  };
  const lax = harness(seed);
  expect(await lax.run(['check', '--json'])).toBe(0);
  const laxDoc = JSON.parse(lax.log.lines[0]!) as {
    projects: { errors: number; warnings: number; findings: { severity: string }[] }[];
  };
  expect(laxDoc.projects[0]!.errors).toBe(0);
  expect(laxDoc.projects[0]!.warnings).toBe(1);
  expect(laxDoc.projects[0]!.findings[0]!.severity).toBe('warning');
  const strict = harness(seed);
  expect(await strict.run(['check', '--json', '--strict'])).toBe(1);
  const strictDoc = JSON.parse(strict.log.lines[0]!) as typeof laxDoc;
  expect(strictDoc.projects[0]!.errors).toBe(1);
  expect(strictDoc.projects[0]!.warnings).toBe(0);
  expect(strictDoc.projects[0]!.findings[0]!.severity).toBe('error');
});

it.each(['--json=x', '--json=1', '--json=false'])(
  'refuses %s with exit 2 rather than guessing a format',
  async (flag) => {
    const h = harness();
    expect(await h.run(['check', flag])).toBe(2);
    expect(h.err.lines).toEqual(['Option --json takes no value; write the flag alone.']);
    expect(h.log.lines).toEqual([]);
    expect(h.fs.writes).toEqual([]);
  },
);

it('workspace --json lists every member with its name and the root brief entry when stale', async () => {
  const seed = {
    '/app/setu.workspace.json': JSON.stringify({
      version: 1,
      runtime: 'node',
      basePort: 3000,
      members: [
        { name: 'a', port: 3000 },
        { name: 'b', port: 3001 },
        { name: 'missing', port: 3002 },
      ],
    }),
    '/app/apps/a/package.json': '{}',
    '/app/apps/b/package.json': '{}',
    '/app/apps/missing/package.json': '{}',
  };
  const h = harness(seed);
  expect(await h.run(['agents', '--dir', '/app'])).toBe(0);
  const rootBrief = h.fs.read('/app/AGENTS.md');
  await h.fs.writeFile(
    '/app/AGENTS.md',
    new TextEncoder().encode(rootBrief.replace('## Commands', '## Commands (edited)')),
  );
  // The third member loses its manifest after the briefs are written: check
  // refuses it before it is checked, and the refusal stays text on stderr.
  await h.fs.rm('/app/apps/missing/package.json');
  const base = await diagnostics.diagnoseProject(createFakeFs(), '/app', new Set());
  const spy = vi.spyOn(diagnostics, 'diagnoseProject');
  try {
    spy.mockImplementation((_fs, dir) =>
      Promise.resolve({
        ...base,
        hasSeams: true,
        findings:
          dir === '/app/apps/a'
            ? [
                {
                  kind: 'artifact-skipped' as const,
                  path: 'src/controllers/bad.controller.ts',
                  missing: ['registerBadRoutes'],
                },
              ]
            : [],
      }),
    );
    const logStart = h.log.lines.length;
    const errStart = h.err.lines.length;
    expect(await h.run(['check', '--json'])).toBe(1);
    // stdout holds exactly one parseable document; the refusal stays text on stderr.
    expect(h.log.lines.slice(logStart)).toHaveLength(1);
    expect(h.err.lines.slice(errStart)).toEqual([
      'missing: /app/apps/missing is not a readable project (none).',
    ]);
    const doc = JSON.parse(h.log.lines.at(-1)!) as {
      version: number;
      projects: {
        dir: string;
        member?: string;
        errors: number;
        warnings: number;
        silenced: number;
        findings: { id: string; repair: string }[];
      }[];
    };
    expect(doc.version).toBe(1);
    expect(doc.projects.map((project) => project.dir)).toEqual([
      '/app/apps/a',
      '/app/apps/b',
      '/app',
    ]);
    expect(doc.projects[0]!.member).toBe('a');
    expect(doc.projects[0]!.errors).toBe(1);
    expect(doc.projects[0]!.findings[0]!.id).toBe('setu.E001');
    expect(doc.projects[0]!.findings[0]!.repair).toBe(
      '../../node_modules/@setu-ts/cli/skills/setu-check/SKILL.md#setue001',
    );
    expect(doc.projects[1]!.member).toBe('b');
    expect(doc.projects[1]!.findings).toEqual([]);
    expect(Object.keys(doc.projects[2]!)).toEqual([
      'dir',
      'errors',
      'warnings',
      'silenced',
      'findings',
    ]);
    expect(doc.projects[2]!.findings[0]!.id).toBe('setu.W008');
    expect(doc.projects[2]!.findings[0]!.repair).toBe(
      'node_modules/@setu-ts/cli/skills/setu-check/SKILL.md#setuw008',
    );
    // A member addressed directly: no member name, but the member repair form.
    const directStart = h.log.lines.length;
    expect(await h.run(['check', '--json', '--dir', 'apps/a'])).toBe(1);
    expect(h.log.lines.slice(directStart)).toHaveLength(1);
    const direct = JSON.parse(h.log.lines.at(-1)!) as typeof doc;
    expect(direct.projects).toHaveLength(1);
    expect(Object.keys(direct.projects[0]!)).toEqual([
      'dir',
      'errors',
      'warnings',
      'silenced',
      'findings',
    ]);
    expect(direct.projects[0]!.findings[0]!.repair).toBe(
      '../../node_modules/@setu-ts/cli/skills/setu-check/SKILL.md#setue001',
    );
    // Under --strict the root brief's warning counts as an error: the root
    // entry carries the effective severity and the run exits 1.
    const strictStart = h.log.lines.length;
    expect(await h.run(['check', '--json', '--strict'])).toBe(1);
    expect(h.log.lines.slice(strictStart)).toHaveLength(1);
    const strict = JSON.parse(h.log.lines.at(-1)!) as typeof doc;
    const root = strict.projects.at(-1)!;
    expect(root.dir).toBe('/app');
    expect(root.errors).toBe(1);
    expect(root.warnings).toBe(0);
    expect(root.findings[0]!.id).toBe('setu.W008');
    expect(strict.projects[0]!.findings[0]!.id).toBe('setu.E001');
  } finally {
    spy.mockRestore();
  }
});

it('applies hand-registration mention shapes to setu.E005', async () => {
  const pluginPath = 'src/plugins/serializable-check.plugin.ts';
  const barrel = PLUGINS_SEAM.renderBarrel({ plugin: ['serializable-check'] });
  expect(barrel).toContain('SerializableCheckPlugin');
  const seed = {
    '/app/package.json': '{}',
    [`/app/${pluginPath}`]: 'export function SerializableCheckPlugin() { return {}; }\n',
    '/app/src/plugins/index.ts': barrel,
  };
  const configWith = (body = '') =>
    "import { GENERATED_PLUGINS } from './src/plugins/index.ts';\n" +
    body +
    'export function createApp() {\n' +
    '  return { plugins: [...GENERATED_PLUGINS] };\n' +
    '}\n';
  const configWithComment = (comment: string, extra = '') => configWith(extra + `${comment}\n`);

  // Proven-harmless shapes leave the generated barrel alone: no E005, and the
  // barrel listing the artifact still matches the scan.
  for (const config of [
    configWithComment('// SerializableCheckPlugin is generated; do not register it by hand.'),
    configWithComment('/* SerializableCheckPlugin is generated; do not register it by hand. */'),
    configWithComment(
      '// SerializableCheckPlugin is generated; do not register it by hand.',
      'const label = `generated`;\n',
    ),
    configWith(`import { SerializableCheckPlugin } from './${pluginPath}';\n`),
    configWith(
      `import type { SerializableCheckPlugin as Type } from './${pluginPath}';\n` +
        `import { type SerializableCheckPlugin as Value } from './${pluginPath}';\n`,
    ),
    configWith(`import { SerializableCheckPlugin as Check } from './${pluginPath}';\n`),
  ]) {
    const h = harness({ ...seed, '/app/setu.config.ts': config });
    expect(await h.run(['check']), config).toBe(0);
    expect(h.err.text(), config).not.toContain('setu.E005');
  }

  // Real registration shapes, a string key read from a module or an imported
  // object, and an unparsable source (raw fallback) still report E005 and name
  // the artifact.
  for (const config of [
    'export function createApp() { app.register(SerializableCheckPlugin()); }\n',
    "import { SerializableCheckPlugin as Check } from './src/plugins/serializable-check.plugin.ts';\n" +
      'export function createApp() { app.register(Check()); }\n',
    'import * as plugins from "./src/plugins/serializable-check.plugin.ts";\n' +
      'const { SerializableCheckPlugin: Check } = plugins;\n' +
      'app.register(Check());\n',
    'import * as plugins from "./src/plugins/serializable-check.plugin.ts";\n' +
      "app.register(plugins['SerializableCheckPlugin']());\n",
    "import { registry } from './src/registry.ts';\n" +
      "app.register(registry['SerializableCheckPlugin']());\n",
    "import { SerializableCheckPlugin } from './src/plugins/serializable-check.plugin.ts';\n" +
      'app.register(\\u0053erializableCheckPlugin());\n',
    'export const = ;\n// SerializableCheckPlugin\n',
  ]) {
    const h = harness({ ...seed, '/app/setu.config.ts': config });
    expect(await h.run(['check']), config).toBe(1);
    expect(h.err.text(), config).toContain('setu.E005');
    expect(h.err.text(), config).toContain(pluginPath);
  }
});

it('reports setu.E005 for module-rule registrations and not for a generated barrel', async () => {
  const pluginPath = 'src/plugins/serializable-check.plugin.ts';
  const pluginSource =
    'export function SerializableCheckPlugin() { return {}; }\n' +
    'export const SERIALIZABLE_DEFAULTS = {};\n';
  const barrel = PLUGINS_SEAM.renderBarrel({ plugin: ['serializable-check'] });
  const seed = {
    '/app/package.json': '{}',
    [`/app/${pluginPath}`]: pluginSource,
    '/app/src/plugins/index.ts': barrel,
  };
  const cases: readonly (readonly [string, string, boolean])[] = [
    [
      'M2',
      "import * as p from './src/plugins/serializable-check.plugin.ts';\n" +
        'for (const f of Object.values(p)) app.register(f());\n',
      true,
    ],
    ['M3', "import { Check as C } from './src/plugins/all.ts';\nC();\n", true],
    [
      'M7',
      "import Check from './src/plugins/serializable-check.plugin.ts';\n" +
        'export function createApp() { app.register(Check()); }\n',
      true,
    ],
    [
      'M30',
      "import { GENERATED_PLUGINS } from './src/plugins/index.ts';\n" +
        'export function createApp() { return { plugins: [...GENERATED_PLUGINS] }; }\n',
      false,
    ],
  ];
  for (const [label, config, reports] of cases) {
    const h = harness({
      ...seed,
      ...(label === 'M3'
        ? {
            '/app/src/plugins/all.ts':
              "export { SerializableCheckPlugin as Check } from './serializable-check.plugin.ts';\n",
          }
        : {}),
      '/app/setu.config.ts': config,
    });
    expect(await h.run(['check']), label).toBe(reports ? 1 : 0);
    if (reports) {
      expect(h.err.text(), label).toContain('setu.E005');
      expect(h.err.text(), label).toContain(pluginPath);
    } else {
      expect(h.err.text(), label).not.toContain('setu.E005');
    }
  }
});
