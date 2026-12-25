import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { build } from 'esbuild';
import { resolve } from 'node:path';
import type { BuildOptions, BuildResult, Metafile } from 'esbuild';
import { bundleExternals, runBuildCommand } from '../../src/commands/build.ts';
import { runCli } from '../../src/cli.ts';
import { createFakeFs, createRecorder } from '../fixtures/fake-fs.ts';
import * as diagnostics from '../../src/diagnostics/diagnose.ts';
import { CHECK_FINDINGS } from '../fixtures/check-findings.ts';

beforeEach(() => {
  // commands/build.ts reads SETU_SOURCE_MAPS from process.env directly, so a
  // developer or CI shell that exports the documented production switch would
  // otherwise flip every expectation in this file.
  delete process.env['SETU_SOURCE_MAPS'];
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it('V12-12 includes task entries and lists their outputs without writing', async () => {
  const h = harness({
    '/app/main.ts': "import './setu.config.ts';",
    '/app/setu.config.ts':
      "const task = new URL('./src/tasks/hash.task.ts', import.meta.url); void task;",
    '/app/src/tasks/hash.task.ts': 'export const hash = 1;',
  });
  expect(await h.run({ 'dry-run': true }), h.error.text()).toBe(0);
  expect(h.log.text()).toContain('src/tasks/hash.task.ts -> dist/src/tasks/hash.task.js');
  expect(await h.run(), h.error.text()).toBe(0);
  expect(h.bundle.mock.calls.map(([options]) => options.entryPoints)).toEqual([
    ['main.ts'],
    ['src/tasks/hash.task.ts'],
  ]);
  expect(h.bundle.mock.calls[0]?.[0].plugins?.[0]?.name).toBe('setu-worker-tasks');
});

it('V12-12 relocates a shared helper separately for main, migrations and task outputs', async () => {
  const h = harness({
    '/app/main.ts':
      "import { target } from './shared.ts'; console.log(target, new URL('./src/tasks/a.task.ts', import.meta.url));",
    '/app/src/migrations/run.ts': "import { target } from '../../shared.ts'; console.log(target);",
    '/app/src/tasks/a.task.ts': "import { target } from '../../shared.ts'; console.log(target);",
    '/app/shared.ts':
      "export const target = new URL('./src/tasks/b.task.ts', import.meta.url).href;",
    '/app/src/tasks/b.task.ts': 'console.log(1);',
  });
  expect(await h.run({ 'dry-run': true }), h.error.text()).toBe(0);
  for (const entry of ['main', 'src/migrations/run', 'src/tasks/a.task', 'src/tasks/b.task'])
    expect(h.log.text()).toContain(`${entry}.ts -> dist/${entry}.js`);
  expect(h.fs.writes).toEqual([]);
  h.bundle.mockImplementation((options) =>
    build({
      ...options,
      plugins: [
        ...(options.plugins ?? []),
        {
          name: 'fake-files',
          setup(api) {
            api.onResolve({ filter: /.*/ }, ({ path, resolveDir }) => ({
              path: resolve(resolveDir || '/app', path),
            }));
            // The fake fs stands in for the disk esbuild reads itself.
            api.onLoad({ filter: /.*/ }, ({ path }) => ({
              contents: h.fs.read(path),
              loader: 'ts',
            }));
          },
        },
      ],
    }),
  );
  expect(await h.run(), h.error.text()).toBe(0);
  expect(h.fs.read('/app/dist/src/tasks/a.task.js')).toContain('new URL("./b.task.js"');
  expect(h.fs.read('/app/dist/main.js')).toContain('new URL("./src/tasks/b.task.js"');
  expect(h.fs.read('/app/dist/src/migrations/run.js')).toContain('new URL("../tasks/b.task.js"');
  expect(h.bundle.mock.calls.map(([options]) => options.entryPoints)).toEqual([
    ['main.ts'],
    ['src/migrations/run.ts'],
    ['src/tasks/a.task.ts'],
    ['src/tasks/b.task.ts'],
  ]);
});

it.each(['development import', 'bundle failure'])(
  'V12-12 keeps every output in memory when a task build has a %s',
  async (failure) => {
    const h = harness({
      '/app/main.ts': "console.log(new URL('./hash.task.ts', import.meta.url));",
      '/app/hash.task.ts': '',
      '/app/src/migrations/run.ts': '',
      '/app/package.json': '{"devDependencies":{"dev-only":"*"}}',
      '/app/dist/main.js': 'previous build',
    });
    const original = h.bundle.getMockImplementation()!;
    h.bundle.mockImplementation(async (options) => {
      expect(options.write).toBe(false);
      expect(h.fs.read('/app/dist/main.js')).toBe('previous build');
      const result = await original(options);
      if (JSON.stringify(options.entryPoints) !== '["hash.task.ts"]') return result;
      if (failure === 'bundle failure') throw new Error('task build failed');
      return {
        ...result,
        metafile: {
          inputs: {
            'hash.task.ts': {
              bytes: 1,
              imports: [{ path: 'dev-only', kind: 'import-statement', external: true }],
            },
          },
          outputs: {},
        },
      };
    });
    const remove = vi.spyOn(h.fs, 'rm');
    expect(await h.run(), h.error.text()).toBe(1);
    expect(h.error.text()).toContain(
      failure === 'bundle failure' ? 'task build failed' : 'runtime import of devDependency',
    );
    expect(h.fs.read('/app/dist/main.js')).toBe('previous build');
    expect(h.fs.writes).toEqual([]);
    expect(remove).not.toHaveBeenCalled();
  },
);

it('V12-12 refuses nonliteral task references before touching dist', async () => {
  const h = harness({ '/app/main.ts': '\nnew URL(`./src/${name}.task.ts`, import.meta.url);' });
  expect(await h.run()).toBe(1);
  expect(h.error.text()).toContain('main.ts:2: worker task references must use');
  expect(h.fs.writes).toEqual([]);
});

function harness(seed: Record<string, string> = {}, meta: Metafile = { inputs: {}, outputs: {} }) {
  const fs = createFakeFs({ '/app/package.json': '{}', '/app/main.ts': '', ...seed });
  const log = createRecorder();
  const error = createRecorder();
  const bundle = vi.fn((options: BuildOptions): Promise<BuildResult> =>
    Promise.resolve({
      errors: [],
      warnings: [],
      metafile: meta,
      outputFiles: [
        {
          path: `${options.absWorkingDir}/dist/main.js`,
          contents: new TextEncoder().encode('compiled'),
          hash: '',
          text: 'compiled',
        },
      ],
      mangleCache: undefined,
    }),
  );
  const deps = {
    warnAboutAncestorManifest: () => {},
    fs,
    cwd: '/app',
    log: log.sink,
    error: error.sink,
    bundle,
  };
  return {
    fs,
    log,
    error,
    bundle,
    deps,
    run: (flags: Record<string, string | boolean> = {}) =>
      runBuildCommand({ positionals: [], flags }, deps),
  };
}

it('externalizes manifest dependencies including optional peers, except library names', () => {
  expect(
    bundleExternals(
      { dependencies: { '@local/lib': '*', prod: '*' }, devDependencies: { dev: '*' } },
      [
        {
          name: '@local/lib',
          dependencies: { third: '*' },
          optionalDependencies: { optional: '*' },
          peerDependencies: { peer: '*' },
        },
        { name: 42 },
      ],
    ),
  ).toEqual(['dev', 'optional', 'peer', 'prod', 'third']);
  expect(bundleExternals({})).toEqual([]);
});

it('runs help without a project; dispatcher rejects extras and unknown flags', async () => {
  const h = harness();
  for (const flag of ['help', 'h']) expect(await h.run({ [flag]: true })).toBe(0);
  expect(h.log.text()).toContain('--dry-run');
  for (const args of [
    ['build', 'extra'],
    ['build', '--typo'],
  ]) {
    expect(await runCli(args, { ...h.deps, now: () => 0 })).toBe(2);
  }
  expect(h.bundle).not.toHaveBeenCalled();
});

it('refuses workspace roots, nonprojects and malformed manifests before bundling', async () => {
  const h = harness({ '/ws/package.json': '{"workspaces":[]}', '/bad/package.json': '{' });
  expect(await h.run({ dir: '/ws' })).toBe(2);
  expect(h.error.text()).toContain('--dir apps/<member>');
  expect(await h.run({ dir: '/missing' })).toBe(1);
  expect(h.error.text()).toContain('holds no deno.json');
  expect(await h.run({ dir: '/bad' })).toBe(1);
  expect(h.error.text()).toContain('Cannot read');
  expect(h.bundle).not.toHaveBeenCalled();
});

it.each([
  [{ '/app/deno.json': '{}', '/app/package.json': '{}' }, 'deno task start'],
  [{ '/app/package.json': '{"scripts":{"start":"bun run main.ts"}}' }, 'bun run start'],
  [{ '/app/wrangler.toml': '' }, 'wrangler deploy'],
])('refuses other runtime targets with their own command', async (seed, command) => {
  const h = harness(seed);
  expect(await h.run()).toBe(2);
  expect(h.error.text()).toContain(command);
  expect(h.bundle).not.toHaveBeenCalled();
});

it.each([false, true])(
  'refuses setu build in a fresh Bun scaffold (custom env file %s)',
  async (customEnvFile) => {
    const flags = customEnvFile ? ['--dotenv', 'local.env'] : [];
    const fs = createFakeFs();
    const error = createRecorder();
    const deps = { fs, cwd: '/work', now: () => 0, log: () => {}, error: error.sink };
    expect(
      await runCli(['new', 'shop', '--template', 'rest', '--runtime', 'bun', ...flags], deps),
      error.text(),
    ).toBe(0);
    const writes = fs.projectWrites.length;
    expect(await runCli(['build', '--dir', '/work/shop'], deps)).toBe(2);
    expect(error.text()).toContain(
      'setu build supports Node projects; for bun, run bun run start.',
    );
    expect(fs.projectWrites).toHaveLength(writes);
  },
);

it('plans main and migrations, never main.dev, without any mutation', async () => {
  const h = harness({
    '/app/src/migrations/run.ts': '',
    '/app/main.dev.ts': '',
    '/app/dist/old.js': '',
  });
  const remove = vi.spyOn(h.fs, 'rm');
  expect(await h.run({ 'dry-run': true })).toBe(0);
  expect(h.log.text()).toContain('src/migrations/run.ts -> dist/src/migrations/run.js');
  expect(h.log.text()).not.toContain('main.dev');
  expect(h.fs.writes).toEqual([]);
  expect(h.fs.mkdirs).toEqual([]);
  expect(remove).not.toHaveBeenCalled();
  expect(h.bundle).not.toHaveBeenCalled();
});

it('writes a bundle with the production options and removes old real dist first', async () => {
  const h = harness({ '/app/dist/old.js': '', '/app/src/migrations/run.ts': '' });
  const remove = vi.spyOn(h.fs, 'rm');
  expect(await h.run()).toBe(0);
  expect(remove).toHaveBeenCalledWith('/app/dist', { recursive: true });
  expect(h.bundle).toHaveBeenCalledWith(
    expect.objectContaining({
      absWorkingDir: '/app',
      entryPoints: ['main.ts'],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node22',
      // A map names files and lines; the source text stays out of dist/.
      sourcemap: true,
      sourcesContent: false,
      outdir: 'dist',
      outbase: '.',
      logLevel: 'silent',
      write: false,
      metafile: true,
    }),
  );
  expect(h.fs.read('/app/dist/main.js')).toBe('compiled');
  expect(h.log.text()).toContain('built dist/main.js');
  expect(h.log.text()).toContain('built dist/src/migrations/run.js');
});

it('writes no map with SETU_SOURCE_MAPS=off and removes stale ones inside the project', async () => {
  const h = harness({
    '/app/build/server/index.js': '',
    '/app/build/server/index.js.map': '',
    '/app/build/server/assets/page.js': '',
    '/app/build/server/assets/deep/page.js.map': '',
    '/app/dist/old.map': '',
    '/outside/kept.map': '',
  });
  vi.stubEnv('SETU_SOURCE_MAPS', 'off');
  expect(await h.run(), h.error.text()).toBe(0);
  expect(h.bundle).toHaveBeenCalledWith(expect.objectContaining({ sourcemap: false }));
  expect(h.bundle.mock.calls[0]?.[0]).not.toHaveProperty('sourcesContent');
  expect(h.fs.has('/app/build/server/index.js')).toBe(true);
  expect(h.fs.has('/app/build/server/index.js.map')).toBe(false);
  expect(h.fs.has('/app/build/server/assets/deep/page.js.map')).toBe(false);
  // Only maps go, and only inside the project.
  expect(h.fs.has('/app/build/server/assets/page.js')).toBe(true);
  expect(h.fs.has('/outside/kept.map')).toBe(true);
  // No server build at all: the sweep has nothing to walk and says nothing.
  const noServerBuild = harness();
  expect(await noServerBuild.run(), noServerBuild.error.text()).toBe(0);
});

it('refuses a stale map reached through a link instead of removing outside it', async () => {
  const h = harness({ '/app/build/server/escaped.map': '', '/outside/escaped.map': '' });
  vi.stubEnv('SETU_SOURCE_MAPS', 'off');
  h.fs.realPath = (path) =>
    Promise.resolve(path === '/app/build/server/escaped.map' ? '/outside/escaped.map' : path);
  const remove = vi.spyOn(h.fs, 'rm');
  expect(await h.run()).toBe(1);
  expect(h.error.text()).toContain('symbolic link');
  expect(remove).not.toHaveBeenCalledWith('/app/build/server/escaped.map');
  expect(h.fs.has('/outside/escaped.map')).toBe(true);
});

it('treats an empty SETU_SOURCE_MAPS like no value and keeps the maps', async () => {
  const h = harness({ '/app/dist/old.js': '' });
  vi.stubEnv('SETU_SOURCE_MAPS', '');
  expect(await h.run(), h.error.text()).toBe(0);
  expect(h.bundle).toHaveBeenCalledWith(
    expect.objectContaining({ sourcemap: true, sourcesContent: false }),
  );
  expect(h.log.text()).toContain('built dist/main.js');
});

it('refuses an unknown SETU_SOURCE_MAPS value before building', async () => {
  for (const value of ['on', 'false', 'OFF']) {
    const h = harness({ '/app/dist/old.js': '' });
    vi.stubEnv('SETU_SOURCE_MAPS', value);
    const remove = vi.spyOn(h.fs, 'rm');
    expect(await h.run()).toBe(2);
    // The echoed value in the assertion, not any substring: 'on' occurs inside
    // "only", so dropping the echo would pass for that row.
    expect(h.error.text()).toContain(`SETU_SOURCE_MAPS accepts only 'off' (or no value)`);
    expect(h.error.text()).toContain(`got '${value}'`);
    expect(h.bundle).not.toHaveBeenCalled();
    expect(h.fs.writes).toEqual([]);
    expect(remove).not.toHaveBeenCalled();
  }
});

it('gates error findings, but prints warnings and continues', async () => {
  const h = harness();
  const base = await diagnostics.diagnoseProject(h.fs, '/app', new Set());
  const spy = vi.spyOn(diagnostics, 'diagnoseProject');
  spy.mockResolvedValue({ ...base, findings: [CHECK_FINDINGS[2]!] });
  expect(await h.run()).toBe(1);
  expect(h.bundle).not.toHaveBeenCalled();
  spy.mockResolvedValue({ ...base, findings: [CHECK_FINDINGS[11]!] });
  expect(await h.run()).toBe(0);
  expect(h.error.text()).toContain('warning');
});

it('refuses a symlinked dist or a file without removing it', async () => {
  const h = harness({ '/app/dist/existing': '' });
  h.fs.realPath = (path) => Promise.resolve(path === '/app/dist' ? '/elsewhere' : path);
  const remove = vi.spyOn(h.fs, 'rm');
  expect(await h.run()).toBe(1);
  expect(h.error.text()).toContain('dist');
  expect(h.error.text()).toContain('symbolic link');
  expect(remove).not.toHaveBeenCalled();
  expect(await harness({ '/app/dist': 'file' }).run()).toBe(1);
});

it('reports esbuild locations, plain failures and filesystem failures', async () => {
  const h = harness();
  h.bundle.mockRejectedValueOnce({
    errors: [{ text: 'Cannot resolve bad', location: { file: 'main.ts', line: 3 } }],
  });
  expect(await h.run()).toBe(1);
  expect(h.error.text()).toContain('main.ts:3: Cannot resolve bad');
  h.bundle.mockRejectedValueOnce({ errors: [{ text: 'bad option' }] });
  expect(await h.run()).toBe(1);
  // No location: the text alone, never a leading `:` or `::`.
  expect(h.error.lines.at(-1)).toBe('bad option');
  h.bundle.mockRejectedValueOnce({ errors: [{ text: 'no file', location: { line: 3 } }] });
  expect(await h.run()).toBe(1);
  expect(h.error.lines.at(-1)).toBe('no file');
  h.bundle.mockRejectedValueOnce({
    errors: [{ text: 'empty file', location: { file: '', line: 2 } }],
  });
  expect(await h.run()).toBe(1);
  expect(h.error.lines.at(-1)).toBe('empty file');
  h.bundle.mockRejectedValueOnce({
    errors: [{ text: 'file only', location: { file: 'main.ts' } }],
  });
  expect(await h.run()).toBe(1);
  expect(h.error.lines.at(-1)).toBe('main.ts: file only');
  // A plugin throw carries the plugin's name and a location in esbuild's own
  // lib/main.js, relative to `absWorkingDir`, which resolves inside the project
  // when esbuild is installed there. The text is what the reader needs; the
  // internal frame is not.
  h.bundle.mockRejectedValueOnce({
    errors: [
      {
        text: '/app/main.ts:1: worker task target is outside the project',
        pluginName: 'setu-worker-tasks',
        location: {
          file: 'node_modules/.pnpm/esbuild@0.28.2/node_modules/esbuild/lib/main.js',
          line: 1552,
        },
      },
    ],
  });
  expect(await h.run()).toBe(1);
  expect(h.error.lines.at(-1)).toBe('/app/main.ts:1: worker task target is outside the project');
  // A plugin error is printed without a frame whatever its location.
  h.bundle.mockRejectedValueOnce({
    errors: [
      {
        text: 'plugin says no',
        pluginName: 'setu-worker-tasks',
        location: { file: 'main.ts', line: 4 },
      },
    ],
  });
  expect(await h.run()).toBe(1);
  expect(h.error.lines.at(-1)).toBe('plugin says no');
  // A parse error in a source outside the project keeps its location.
  h.bundle.mockRejectedValueOnce({
    errors: [
      {
        text: 'Unexpected "}"',
        pluginName: '',
        location: { file: '../libs/shared/src/x.ts', line: 1 },
      },
    ],
  });
  expect(await h.run()).toBe(1);
  expect(h.error.lines.at(-1)).toBe('../libs/shared/src/x.ts:1: Unexpected "}"');
  // An unknown option name has an EMPTY plugin name and an absolute location in
  // that same esbuild file, which is still not the project's.
  h.bundle.mockRejectedValueOnce({
    errors: [
      {
        text: 'Invalid option in build() call: "unknownOption"',
        pluginName: '',
        location: {
          file: '/home/dev/project/node_modules/.pnpm/esbuild@0.28.2/node_modules/esbuild/lib/main.js',
          line: 540,
        },
      },
    ],
  });
  expect(await h.run()).toBe(1);
  expect(h.error.lines.at(-1)).toBe('Invalid option in build() call: "unknownOption"');
  h.bundle.mockRejectedValueOnce('plain failure');
  expect(await h.run()).toBe(1);
  expect(h.error.text()).toContain('plain failure');
  const stat = h.fs.stat;
  h.fs.stat = (path) => {
    if (path === '/app/src/migrations/run.ts') return Promise.reject(new Error('EACCES'));
    return stat(path);
  };
  expect(await h.run()).toBe(1);
  expect(h.error.text()).toContain('EACCES');
});

it('rejects a runtime import of a devDependency before writing any output', async () => {
  const h = harness(
    {
      '/app/package.json': '{"devDependencies":{"dev-only":"*"}}',
      // The previous good build (M120 audit F5): a refusal must leave it in place.
      '/app/dist/main.js': 'previous build',
    },
    {
      inputs: {
        'main.ts': {
          bytes: 1,
          imports: [{ path: 'dev-only/subpath', kind: 'import-statement', external: true }],
        },
      },
      outputs: {},
    },
  );
  const remove = vi.spyOn(h.fs, 'rm');
  expect(await h.run()).toBe(1);
  expect(h.error.text()).toContain('main.ts: runtime import of devDependency "dev-only"');
  expect(h.fs.writes).toEqual([]);
  expect(remove).not.toHaveBeenCalled();
});

it('uses the importing library manifest for development imports and production exceptions', async () => {
  // M120 audit F7: only what `npm ci --omit=dev` installs counts as production. A
  // package in devDependencies AND peerDependencies is omitted there, so it is
  // refused like a plain devDependency; dependencies/optionalDependencies clear it.
  for (const [also, production] of [
    [undefined, false],
    ['peerDependencies', false],
    ['dependencies', true],
    ['optionalDependencies', true],
  ] as const) {
    const h = harness(
      {
        '/ws/setu.workspace.json': '{}',
        '/ws/apps/api/package.json': '{}',
        '/ws/apps/api/main.ts': '',
        '/ws/libs/shared/package.json': JSON.stringify({
          name: '@ws/shared',
          devDependencies: { '@third/peer': '*' },
          ...(also === undefined ? {} : { [also]: { '@third/peer': '*' } }),
        }),
        '/ws/libs/readme': 'ignored',
        '/ws/libs/empty/file': '',
      },
      {
        inputs: {
          '../../libs/shared/src/index.ts': {
            bytes: 1,
            imports: [{ path: '@third/peer/sub', kind: 'dynamic-import', external: true }],
          },
        },
        outputs: {},
      },
    );
    expect(await h.run({ dir: '/ws/apps/api' })).toBe(production ? 0 : 1);
    expect(h.bundle.mock.calls[0]?.[0].external).toEqual(['@third/peer']);
  }
});

it('accepts a workspace without libraries and ignores nonexternal imports', async () => {
  const h = harness(
    { '/ws/package.json': '{"workspaces":["apps/*"]}', '/ws/apps/api/package.json': '{}' },
    {
      inputs: {
        'main.ts': { bytes: 1, imports: [{ path: './local.ts', kind: 'import-statement' }] },
      },
      outputs: {},
    },
  );
  expect(await h.run({ dir: '/ws/apps/api' })).toBe(0);
});
