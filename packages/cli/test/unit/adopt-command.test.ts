import { Buffer } from 'node:buffer';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import * as nodeFs from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createNodeRuntimeServices } from '@setu-ts/runtime';
import { withRegularFileReads } from '../../src/utils/node-regular-file.ts';
import * as runtimeDetector from '../../src/utils/runtime-detector.ts';
import type { IFileSystem } from '@setu-ts/common';
import { createFakeFs, createRecorder, type FakeFs } from '../fixtures/fake-fs.ts';
import { tempDir } from '../../../../test/node-helpers.ts';
import { parseArgs } from '../../src/args.ts';
import { runAdoptCommand } from '../../src/commands/adopt.ts';
import {
  moveFile,
  planAdoption,
  pruneAdoptedDirectories,
  rewriteEntryPort,
  walkProjectFiles,
} from '../../src/workspace/adopt.ts';
import { WORKSPACE_MANIFEST } from '../../src/workspace/manifest.ts';
import { DISCOVERY_MODULE } from '../../src/workspace/discovery-module.ts';
import { COMPOSE_FILE, DOCKERFILE } from '../../src/workspace/compose.ts';
import { BUN_WORKSPACE_CONFIG } from '../../src/workspace/library.ts';
import { FRAMEWORK_PACKAGES } from '../../src/framework-packages.ts';
import {
  renderReleaseAgeBunInstall,
  renderReleaseAgeNpmrc,
} from '../../src/templates/root-settings.ts';
import { InterruptedError } from '../../src/utils/interruption.ts';
import {
  fullStackDevEntryVariants,
  renderFullStackDevEntry,
} from '../../src/templates/full-stack-build-files.ts';
import { formatForTarget, type PrettierApi } from '../../src/utils/prettier-format.ts';

it('prints no dev.ts note for a full-stack project without dev.ts (CodeRabbit #560)', async () => {
  const h = harness({
    ...NODE_PROJECT,
    '/work/svc/package.json': JSON.stringify({
      dependencies: { '@setu-ts/react-router-plugin': '^0.11.0' },
      scripts: { start: 'tsx main.ts' },
    }),
  });
  expect(await h.run(['--name', 'web']), h.err.text()).toBe(0);
  expect(h.out.text()).not.toContain('development port lines');
  expect(JSON.parse(h.fs.read('/work/svc/setu.workspace.json')).members[0]).toHaveProperty(
    'vitePort',
  );
});

it('L3 refuses a Workers project, writing nothing and printing the reason', async () => {
  const h = harness({
    ...NODE_PROJECT,
    '/work/svc/wrangler.toml': 'name = "worker"',
    '/work/svc/package.json': JSON.stringify({
      dependencies: { '@setu-ts/react-router-plugin': '^0.11.0' },
      scripts: { dev: 'wrangler dev' },
    }),
  });
  expect(await h.run(['--name', 'worker']), h.err.text()).toBe(1);
  expect(h.err.text()).toContain('A Cloudflare Workers project cannot be a workspace member');
  expect(h.err.text()).toContain('own deploy unit');
  expect(h.err.text()).toContain('; keep this project standalone.');
  // Nothing was written, moved or deleted.
  expect(h.fs.projectWrites).toEqual([]);
  expect(h.fs.read('/work/svc/wrangler.toml')).toBe('name = "worker"');
  expect(h.fs.has('/work/svc/setu.workspace.json')).toBe(false);
});

it('L3 refuses a Workers project under --dry-run the same way, promising nothing', async () => {
  const h = harness({
    ...NODE_PROJECT,
    '/work/svc/wrangler.toml': 'name = "worker"',
    '/work/svc/package.json': JSON.stringify({
      dependencies: { '@setu-ts/react-router-plugin': '^0.11.0' },
      scripts: { dev: 'wrangler dev' },
    }),
  });
  expect(await h.run(['--name', 'worker', '--dry-run']), h.err.text()).toBe(1);
  expect(h.err.text()).toContain('A Cloudflare Workers project cannot be a workspace member');
  expect(h.err.text()).toContain('; keep this project standalone.');
  expect(h.out.text()).toBe('');
  expect(h.fs.projectWrites).toEqual([]);
});

it('moves the member tooling files into the member and skips the ones absent', async () => {
  const h = harness({
    ...NODE_PROJECT,
    '/work/svc/instrumentation.mjs': 'export {};\n',
    '/work/svc/eslint.config.js': 'export default [];\n',
    '/work/svc/.prettierrc.json': '{ "singleQuote": true }\n',
    '/work/svc/.prettierignore': 'dist/\n',
  });
  expect(await h.run(['--name', 'web']), h.err.text()).toBe(0);
  expect(h.fs.read('/work/svc/apps/web/instrumentation.mjs')).toBe('export {};\n');
  expect(h.fs.read('/work/svc/apps/web/eslint.config.js')).toBe('export default [];\n');
  expect(h.fs.read('/work/svc/apps/web/.prettierrc.json')).toBe('{ "singleQuote": true }\n');
  expect(h.fs.read('/work/svc/apps/web/.prettierignore')).toBe('dist/\n');
  expect(h.fs.has('/work/svc/instrumentation.mjs')).toBe(false);
  expect(h.fs.has('/work/svc/eslint.config.js')).toBe(false);
  expect(h.fs.has('/work/svc/.prettierrc.json')).toBe(false);
  expect(h.fs.has('/work/svc/.prettierignore')).toBe(false);

  // Nothing at the root carries them, and a project that lacks the files skips them.
  expect(h.fs.has('/work/svc/instrumentation.mjs')).toBe(false);
  expect(h.fs.has('/work/svc/eslint.config.js')).toBe(false);
});

it('skips the member tooling files a project does not have', async () => {
  const h = harness(NODE_PROJECT);
  expect(await h.run(['--name', 'web']), h.err.text()).toBe(0);
  // The preload is always there: the Dockerfile copies it, so a project that
  // lacks it gets it back.
  expect(h.fs.has('/work/svc/apps/web/instrumentation.mjs')).toBe(true);
  expect(h.fs.has('/work/svc/apps/web/eslint.config.js')).toBe(false);
  expect(h.fs.has('/work/svc/apps/web/.prettierrc.json')).toBe(false);
  expect(h.fs.has('/work/svc/apps/web/.prettierignore')).toBe(false);
});

it("a signal during the transaction's formatter load cuts the wait and rolls the adoption back", async () => {
  // A real (non-dry) adoption loads the PROJECT's Prettier configuration inside
  // its file transaction — project code that can hang (a config with a
  // top-level await) — and the whole phase holds the write-phase claim, so the
  // load is raced against the interrupt: the first signal rejects the wait,
  // the rollback restores the tree, and the never-settling load is left
  // observed but unawaited.
  const controller = new AbortController();
  const fs = createFakeFs(NODE_PROJECT);
  const out = createRecorder();
  const err = createRecorder();
  let loadCalled = false;
  let loadSettled = false;
  const never = new Promise<PrettierApi>(() => {});
  void never.then(() => {
    loadSettled = true;
  });
  const run = runAdoptCommand(parseArgs(['--name', 'web']), {
    fs,
    cwd: '/work/svc',
    log: out.sink,
    error: err.sink,
    interrupt: controller.signal,
    loadPrettier: () => {
      loadCalled = true;
      return never;
    },
  });
  for (let turn = 0; turn < 50 && !loadCalled; turn++)
    await new Promise<void>((r) => setImmediate(r));
  expect(loadCalled, 'the transaction reached the formatter load').toBe(true);
  controller.abort('SIGINT');
  expect(await run, err.text()).toBe(130);
  expect(loadSettled, 'the never-settling load was not awaited further').toBe(false);
  // The rollback restored the tree: every seed file is back byte for byte, and
  // nothing of the workspace was left behind.
  for (const [path, contents] of Object.entries(NODE_PROJECT))
    expect(fs.read(path), path).toBe(contents);
  expect(fs.has('/work/svc/setu.workspace.json')).toBe(false);
  expect(fs.has('/work/svc/apps/web/setu.config.ts')).toBe(false);
});

// V13-121: a Node project that lacks the preload gets it, and the command says
// so. A project that carries one keeps it byte for byte.
it('reports the preload it writes and leaves an existing one alone', async () => {
  const h = harness(NODE_PROJECT);
  expect(await h.run(['--name', 'web']), h.err.text()).toBe(0);
  expect(h.out.text()).toContain(
    'Wrote apps/web/instrumentation.mjs: the Dockerfile starts Node with it.',
  );
  // Listed among the "created" lines, and on a dry run under "would create".
  expect(h.out.text()).toContain('created /work/svc/apps/web/instrumentation.mjs');

  const kept = harness({
    ...NODE_PROJECT,
    '/work/svc/instrumentation.mjs': '// mine\n',
  });
  expect(await kept.run(['--name', 'web']), kept.err.text()).toBe(0);
  expect(kept.fs.read('/work/svc/apps/web/instrumentation.mjs')).toBe('// mine\n');
  expect(kept.out.text()).not.toContain('the Dockerfile starts Node with it');
});

// V13-121: Bun and Deno projects never get a preload.
it('gives a Bun or Deno project no preload', async () => {
  const deno = harness();
  expect(await deno.run(['--port', '4000']), deno.err.text()).toBe(0);
  expect(deno.fs.has('/work/svc/apps/svc/instrumentation.mjs')).toBe(false);

  const bun = harness({
    ...NODE_PROJECT,
    '/work/svc/bun.lock': '',
    '/work/svc/package.json': JSON.stringify({
      scripts: { start: 'bun main.ts' },
    }),
  });
  expect(await bun.run(['--name', 'web']), bun.err.text()).toBe(0);
  expect(bun.fs.has('/work/svc/apps/web/instrumentation.mjs')).toBe(false);
});

// V13-121: the dry run lists the preload under "would create", and does not
// re-promise a move's own landing path.
it('lists the preload in a dry run when it is absent', async () => {
  const h = harness(NODE_PROJECT);
  expect(await h.run(['--name', 'web', '--dry-run']), h.err.text()).toBe(0);
  expect(h.out.text()).toContain('would create /work/svc/apps/web/instrumentation.mjs');
});

// V13-121: a root preload is moved, so the dry run promises the move and not a
// duplicate create at the same path.
it('does not re-promise the preload as a create when a move lands there', async () => {
  const h = harness({
    ...NODE_PROJECT,
    '/work/svc/instrumentation.mjs': '// mine\n',
  });
  expect(await h.run(['--name', 'web', '--dry-run']), h.err.text()).toBe(0);
  expect(h.out.text()).toContain('would move instrumentation.mjs -> apps/web/instrumentation.mjs');
  expect(h.out.text()).not.toContain('would create /work/svc/apps/web/instrumentation.mjs');
});

it.each(['package.json', 'dev.ts'])(
  'L4 aborts adoption and rolls back when rewriting %s fails',
  async (file) => {
    for (const failure of [
      new Error('development write refused'),
      'development scalar refused',
      new InterruptedError(),
    ]) {
      const standalone = renderFullStackDevEntry().contents;
      const manifest = JSON.stringify({
        dependencies: { '@setu-ts/react-router-plugin': '^0.11.0' },
        scripts: { 'start:debug': 'node --inspect dev.ts' },
      });
      const fs = createFakeFs({
        ...NODE_PROJECT,
        '/work/svc/package.json': manifest,
        '/work/svc/dev.ts': standalone,
      });
      const err = createRecorder();
      const failing = {
        ...fs,
        writeFile: (path: string, data: Uint8Array) => {
          const source = new TextDecoder().decode(data);
          const rewritten =
            file === 'package.json'
              ? source.includes('--inspect=127.0.0.1:')
              : source.includes('const vitePort = VITE_PORT;');
          return path === '/work/svc/apps/web/' + file && rewritten
            ? Promise.reject(failure)
            : fs.writeFile(path, data);
        },
      };
      expect(
        await runAdoptCommand(parseArgs(['--name', 'web']), {
          fs: failing,
          cwd: '/work/svc',
          log: () => {},
          error: err.sink,
        }),
      ).toBe(failure instanceof InterruptedError ? 130 : 1);
      if (failure instanceof InterruptedError) expect(err.text()).toContain('Interrupted');
      else {
        expect(err.text()).toContain(failure instanceof Error ? failure.message : failure);
        expect(err.text()).toContain('Nothing was changed: every move was undone.');
      }
      expect(fs.read('/work/svc/package.json')).toBe(manifest);
      expect(fs.read('/work/svc/dev.ts')).toBe(standalone);
    }
  },
);

it('L3 refuses an unknown target runtime before allocating development ports', async () => {
  for (const failure of [new Error('runtime probe refused'), 'runtime probe refused']) {
    const probe = vi.spyOn(runtimeDetector, 'detectTargetRuntime').mockRejectedValue(failure);
    try {
      const h = harness(NODE_PROJECT);
      expect(await h.run(['--name', 'worker'])).toBe(1);
      expect(h.err.text()).toContain('runtime probe refused');
      expect(h.fs.projectWrites).toEqual([]);
    } finally {
      probe.mockRestore();
    }
  }
});

it('X87-2 X87-6 adoption records dev ports and rewrites only canonical entries and inspector tokens', async () => {
  for (const variant of ['raw', 'formatted', 'edited']) {
    const edited = variant === 'edited';
    const standalone = renderFullStackDevEntry();
    const h = harness({
      ...NODE_PROJECT,
      '/work/svc/package.json': JSON.stringify({
        dependencies: { '@setu-ts/react-router-plugin': '^0.11.0' },
        scripts: {
          'start:debug': edited ? 'node --inspect --inspect dev.ts' : 'node --inspect dev.ts',
        },
      }),
      '/work/svc/dev.ts':
        variant === 'formatted'
          ? (await formatForTarget([standalone], 'node', '/work/svc', () => {}))[0]!.contents
          : standalone.contents + (edited ? '\n// hand edit\n' : ''),
    });
    expect(await h.run(['--name', 'web'], new AbortController().signal), h.err.text()).toBe(0);
    const manifest = JSON.parse(h.fs.read('/work/svc/setu.workspace.json'));
    expect(manifest.members[0]).toMatchObject({ inspectPort: 5000, vitePort: 5001 });
    const debug = JSON.parse(h.fs.read('/work/svc/apps/web/package.json')).scripts['start:debug'];
    if (edited) {
      expect(debug).toBe('node --inspect --inspect dev.ts');
      expect(h.out.text()).toContain('Set the two development port lines');
    } else {
      expect(debug).toBe('node --inspect=127.0.0.1:5000 dev.ts');
      expect(h.fs.read('/work/svc/apps/web/dev.ts')).toContain('const vitePort = VITE_PORT;');
    }
  }
});

it('M139d review L7 rewrites a 0.12.0 full-stack dev.ts, recognised from its real rendering', async () => {
  // Rendered by the 0.12.0 template (develop 4ec5eaa01), before M139d's Vite
  // listen guard and startup line; the recognition variant must equal it,
  // nullish port reads included (M140b changed them to logical-or).
  const previous = readFileSync(
    new URL('../fixtures/full-stack-dev-entry-0.12.0-node.txt', import.meta.url),
    'utf8',
  );
  expect(fullStackDevEntryVariants('node')[1]!.contents).toBe(previous);
  expect(fullStackDevEntryVariants('bun')[1]!.contents).toBe(
    readFileSync(
      new URL('../fixtures/full-stack-dev-entry-0.12.0-bun.txt', import.meta.url),
      'utf8',
    ),
  );
  const h = harness({
    ...NODE_PROJECT,
    '/work/svc/package.json': JSON.stringify({
      dependencies: { '@setu-ts/react-router-plugin': '^0.12.0' },
      scripts: { 'start:debug': 'node --inspect dev.ts' },
    }),
    '/work/svc/dev.ts': previous,
  });
  expect(await h.run(['--name', 'web'], new AbortController().signal), h.err.text()).toBe(0);
  expect(h.fs.read('/work/svc/apps/web/dev.ts')).toContain('const vitePort = VITE_PORT;');
  expect(h.out.text()).not.toContain('Set the two development port lines');
});

it('M140b rewrites the guarded full-stack dev.ts develop wrote with nullish port reads', async () => {
  // Rendered by develop 8f4f226f2's own renderFullStackDevEntry (M139d's guarded
  // layout, before M140b turned its port reads into logical-or).
  const develop = (runtime: 'node' | 'bun'): string =>
    readFileSync(
      new URL(`../fixtures/full-stack-dev-entry-develop-${runtime}.txt`, import.meta.url),
      'utf8',
    );
  for (const runtime of ['node', 'bun'] as const) {
    expect(develop(runtime)).not.toContain('pageRoutes:');
    expect(develop(runtime)).not.toContain('matchRoutes');
    expect(fullStackDevEntryVariants(runtime)[2]!.contents).toBe(develop(runtime));
  }
  const guardedNullish = { path: 'dev.ts', contents: develop('node') };
  const [written] = await formatForTarget([guardedNullish], 'node', undefined, () => {});
  const h = harness({
    ...NODE_PROJECT,
    '/work/svc/package.json': JSON.stringify({
      dependencies: { '@setu-ts/react-router-plugin': '^0.12.0' },
      scripts: { 'start:debug': 'node --inspect dev.ts' },
    }),
    '/work/svc/dev.ts': written!.contents,
  });
  expect(await h.run(['--name', 'web'], new AbortController().signal), h.err.text()).toBe(0);
  expect(h.fs.read('/work/svc/apps/web/dev.ts')).toContain('const vitePort = VITE_PORT;');
  expect(h.out.text()).not.toContain('Set the two development port lines');
});

it('recognises and adopts the 0.13.0 full-stack dev.ts (current layout, X85 Vite comment)', async () => {
  // Frozen bytes of the file v0.13.0's own renderer wrote: today's layout, the
  // X85 Vite comment, and the stop loop AFTER `boot()`. A recognition variant
  // must equal that exact file; the current render cannot stand in for it,
  // because it installs the loop before start() instead.
  const previous = readFileSync(
    new URL('../fixtures/full-stack-dev-entry-0.13.0-node.txt', import.meta.url),
    'utf8',
  );
  expect(previous).toContain('(X85-2, X85-3)');
  expect(previous).not.toContain('Installed before start()');
  expect(fullStackDevEntryVariants('node').some((variant) => variant.contents === previous)).toBe(
    true,
  );
  const h = harness({
    ...NODE_PROJECT,
    '/work/svc/package.json': JSON.stringify({
      dependencies: { '@setu-ts/react-router-plugin': '^0.13.0' },
      scripts: { 'start:debug': 'node --inspect dev.ts' },
    }),
    '/work/svc/dev.ts': previous,
  });
  expect(await h.run(['--name', 'web'], new AbortController().signal), h.err.text()).toBe(0);
  expect(h.fs.read('/work/svc/apps/web/dev.ts')).toContain('const vitePort = VITE_PORT;');
  expect(h.out.text()).not.toContain('Set the two development port lines');
});

it.each(['node', 'deno'] as const)('recognises the %s dev.ts 0.14.1 wrote', (runtime) => {
  // Frozen bytes of the file v0.14.1's own renderer wrote.
  const previous = readFileSync(
    new URL(`../fixtures/full-stack-dev-entry-0.14.1-${runtime}.txt`, import.meta.url),
    'utf8',
  );
  expect(fullStackDevEntryVariants(runtime).map((variant) => variant.contents)).toContain(previous);
});

it('adopts a 0.14.1 dev.ts without the public files its createApp does not accept', async () => {
  const h = harness({
    ...NODE_PROJECT,
    '/work/svc/package.json': JSON.stringify({
      dependencies: { '@setu-ts/react-router-plugin': '^0.14.1' },
      scripts: { 'start:debug': 'node --inspect dev.ts' },
    }),
    '/work/svc/dev.ts': readFileSync(
      new URL('../fixtures/full-stack-dev-entry-0.14.1-node.txt', import.meta.url),
      'utf8',
    ),
  });
  expect(await h.run(['--name', 'web']), h.err.text()).toBe(0);
  expect(h.fs.read('/work/svc/apps/web/dev.ts')).toContain('const vitePort = VITE_PORT;');
  expect(h.fs.read('/work/svc/apps/web/dev.ts')).not.toContain('assetsDir');
  expect(h.out.text()).toContain('does not serve apps/web/public yet');
  expect(h.out.text()).toContain("'assetsDir' | 'loadRequestHandler' | 'mode'");
});

it('keeps the public files of a dev.ts that already serves them', async () => {
  const h = harness({
    ...NODE_PROJECT,
    '/work/svc/package.json': JSON.stringify({
      dependencies: { '@setu-ts/react-router-plugin': '^0.15.0' },
      scripts: { 'start:debug': 'node --inspect dev.ts' },
    }),
    '/work/svc/dev.ts': renderFullStackDevEntry().contents,
  });
  expect(await h.run(['--name', 'web']), h.err.text()).toBe(0);
  expect(h.fs.read('/work/svc/apps/web/dev.ts')).toContain("assetsDir: './public/assets'");
  expect(h.out.text()).not.toContain('does not serve');
});

it.each(['node', 'bun'] as const)(
  'recognizes and adopts a pre-pageRoutes %s entry with runtimeEnvRead port reads',
  async (runtime) => {
    // Frozen bytes of the file develop wrote in that layout, at the commit
    // before M141 (`d4c475b8e^1`): no pageRoutes option, the X85 Vite
    // comment, the logical-or port reads, and the stop loop AFTER `boot()`.
    const previous = readFileSync(
      new URL(`../fixtures/full-stack-dev-entry-pre-pageroutes-${runtime}.txt`, import.meta.url),
      'utf8',
    );
    expect(previous).toContain('(X85-2, X85-3)');
    expect(previous).toContain("runtime.env.PORT || '3000'");
    expect(previous).not.toContain('pageRoutes');
    expect(previous).not.toContain('Installed before start()');
    const h = harness({
      ...NODE_PROJECT,
      ...(runtime === 'bun' ? { '/work/svc/bun.lock': '' } : {}),
      '/work/svc/package.json': JSON.stringify({
        dependencies: { '@setu-ts/react-router-plugin': '^0.12.0' },
        scripts: { 'start:debug': 'node --inspect dev.ts' },
      }),
      '/work/svc/dev.ts': previous,
    });
    expect(await h.run(['--name', 'web'], new AbortController().signal), h.err.text()).toBe(0);
    expect(h.fs.read('/work/svc/apps/web/dev.ts')).toContain('const vitePort = VITE_PORT;');
    expect(h.out.text()).not.toContain('Set the two development port lines');
    expect(fullStackDevEntryVariants(runtime)[3]?.contents).toBe(previous);
  },
);

it('X87-2 refuses an exhausted development range before moving any project files', async () => {
  const h = harness(NODE_PROJECT);
  expect(await h.run(['--name', 'web', '--port', '65535'])).toBe(1);
  expect(h.err.text()).toContain('No development ports remain');
  expect(h.fs.projectWrites).toEqual([]);
  expect(h.fs.read('/work/svc/main.ts')).toBe(NODE_PROJECT['/work/svc/main.ts']);
});

/** A scaffolded project, plus the repository files that must NOT move. */
const PROJECT: Readonly<Record<string, string>> = {
  '/work/svc/deno.json': '{ "tasks": { "start": "deno run main.ts" } }\n',
  '/work/svc/setu.config.ts': 'export function createApp() {}\n',
  '/work/svc/main.ts':
    `import { createApp } from './setu.config.ts';\n` +
    `\nconst app = await createApp();\n\nawait app.start({ port: 3000 });\n`,
  '/work/svc/README.md': '# svc\n',
  '/work/svc/.gitignore': 'coverage/\n',
  '/work/svc/src/controllers/index.ts': 'export const routes = [];\n',
  '/work/svc/src/plugins/index.ts': 'export const GENERATED_PLUGINS = [];\n',
  // Repository-level files. A workspace has ONE lockfile and ONE history, both at
  // the top, so a conversion that moved these would break the checkout.
  '/work/svc/deno.lock': '{}\n',
  '/work/svc/.git/HEAD': 'ref: refs/heads/main\n',
  '/work/svc/.github/workflows/ci.yml': 'name: ci\n',
};

/**
 * The same project on the npm toolchain.
 *
 * Its root manifest is `package.json` and it carries an `.npmrc` — both of which
 * the workspace root ALSO emits, and both of which move into the member. A
 * conversion that exempts only `deno.json` from the overwrite check therefore
 * refuses every npm and Bun project, which is what shipped.
 */
const NODE_PROJECT: Readonly<Record<string, string>> = {
  '/work/svc/package.json':
    '{ "scripts": { "start": "tsx main.ts" }, "dependencies": { "hono": "^4.6.0" } }\n',
  '/work/svc/.npmrc': '@jsr:registry=https://npm.jsr.io\n',
  '/work/svc/tsconfig.json': '{}\n',
  '/work/svc/setu.config.ts': 'export function createApp() {}\n',
  '/work/svc/main.ts':
    `import { createApp } from './setu.config.ts';\n` +
    `\nconst app = await createApp();\n\nawait app.start({ port: 3000 });\n`,
  '/work/svc/README.md': '# svc\n',
  '/work/svc/src/controllers/index.ts': 'export const routes = [];\n',
  '/work/svc/package-lock.json': '{}\n',
};

/**
 * The same project on Bun.
 *
 * The manifest is identical to Node's — only the lockfile tells the toolchains
 * apart, which is why the lockfile probe is the one that decides the runtime.
 */
const BUN_PROJECT: Readonly<Record<string, string>> = {
  ...NODE_PROJECT,
  '/work/svc/bun.lock': '',
};

/** A Bun project whose lockfile is the legacy binary one. */
const BUN_LOCKB_PROJECT: Readonly<Record<string, string>> = {
  ...NODE_PROJECT,
  '/work/svc/bun.lockb': '',
};

interface Harness {
  readonly fs: FakeFs;
  readonly out: ReturnType<typeof createRecorder>;
  readonly err: ReturnType<typeof createRecorder>;
  run(argv: readonly string[], interrupt?: AbortSignal): Promise<number>;
}

/**
 * Builds a harness over a project at `/work/svc`.
 *
 * @param seed - Files the project starts with
 * @returns The harness
 */
function harness(seed: Readonly<Record<string, string>> = PROJECT): Harness {
  return harnessOver(createFakeFs(seed));
}

/**
 * Builds a harness around an already-created filesystem.
 *
 * @param fs - The filesystem to run the command against
 * @returns The harness
 */
function harnessOver(fs: FakeFs): Harness {
  const out = createRecorder();
  const err = createRecorder();
  return {
    fs,
    out,
    err,
    run: (argv, interrupt) =>
      runAdoptCommand(parseArgs(argv), {
        fs,
        cwd: '/work/svc',
        log: out.sink,
        error: err.sink,
        ...(interrupt === undefined ? {} : { interrupt }),
      }),
  };
}

/** The Node message text for the errno codes these tests simulate. */
const ERRNO_MESSAGES = {
  EACCES: 'permission denied',
  ENOENT: 'no such file or directory',
  ELOOP: 'too many symbolic links encountered',
} as const;

/**
 * The rejection a real filesystem call produces for an errno.
 *
 * @param call - The syscall name Node puts in the message
 * @param path - The path it was called with
 * @param code - The errno to report
 * @returns A rejected promise carrying the error
 */
function errnoFailure(
  call: string,
  path: string,
  code: keyof typeof ERRNO_MESSAGES,
): Promise<never> {
  // Node's filesystem errors carry both the errno code and the path they were
  // called with; the refusal names the file from that pair.
  return Promise.reject(
    Object.assign(new Error(`${code}: ${ERRNO_MESSAGES[code]}, ${call} '${path}'`), { code, path }),
  );
}

/**
 * An in-memory project whose `stat` fails for exactly one path.
 *
 * The rest of the filesystem behaves normally, so a command that inspects the
 * denied path can only refuse or collapse the failure into "absent".
 *
 * @param seed - Files the project starts with
 * @param path - The only path whose `stat` fails
 * @param code - The failure to report for it
 * @returns The filesystem to run the command against
 */
function fsRefusingStat(
  seed: Readonly<Record<string, string>>,
  path: string,
  code: keyof typeof ERRNO_MESSAGES,
): FakeFs {
  const fs = createFakeFs(seed);
  const stat = fs.stat.bind(fs);
  fs.stat = (probe) => (probe === path ? errnoFailure('stat', probe, code) : stat(probe));
  return fs;
}

/**
 * An in-memory project whose `readFile` fails for exactly one path.
 *
 * `stat` still succeeds, as it does for a file that exists but cannot be read:
 * the inspection that matters is the contents, not the metadata.
 *
 * @param seed - Files the project starts with
 * @param path - The only path whose `readFile` fails
 * @param code - The failure to report for it
 * @returns The filesystem to run the command against
 */
function fsRefusingReadFile(
  seed: Readonly<Record<string, string>>,
  path: string,
  code: keyof typeof ERRNO_MESSAGES,
): FakeFs {
  const fs = createFakeFs(seed);
  const readFile = fs.readFile.bind(fs);
  fs.readFile = (probe) =>
    probe === path ? errnoFailure('readFile', probe, code) : readFile(probe);
  return fs;
}

/**
 * An in-memory project whose `stat` succeeds a fixed number of times for one
 * path and fails afterwards.
 *
 * That is the shape of a target that changes under a running conversion: the
 * collision check's `stat` still answers for it, and a later inspection call is
 * the one that fails. Only an error carrying its own `path` can be named, as
 * Node's are.
 *
 * @param seed - Files the project starts with
 * @param path - The one path whose `stat` starts failing
 * @param code - The failure to report for it
 * @param successes - How many `stat` calls for `path` succeed first
 * @returns The filesystem to run the command against
 */
function fsFailingAfter(
  seed: Readonly<Record<string, string>>,
  path: string,
  code: keyof typeof ERRNO_MESSAGES,
  successes: number,
): FakeFs {
  const fs = createFakeFs(seed);
  const stat = fs.stat.bind(fs);
  let seen = 0;
  fs.stat = (probe) => {
    if (probe !== path) return stat(probe);
    seen += 1;
    return seen > successes ? errnoFailure('stat', probe, code) : stat(probe);
  };
  return fs;
}

/**
 * An in-memory project whose `readFile` succeeds a fixed number of times for one
 * path and fails afterwards.
 *
 * That is the same shape for contents: the up-front classification reads the
 * target, and the dry run's classification of the formatted bytes is the call
 * that fails.
 *
 * @param seed - Files the project starts with
 * @param path - The one path whose `readFile` starts failing
 * @param code - The failure to report for it
 * @param successes - How many `readFile` calls for `path` succeed first
 * @returns The filesystem to run the command against
 */
function fsFailingReadAfter(
  seed: Readonly<Record<string, string>>,
  path: string,
  code: keyof typeof ERRNO_MESSAGES,
  successes: number,
): FakeFs {
  const fs = createFakeFs(seed);
  const readFile = fs.readFile.bind(fs);
  let seen = 0;
  fs.readFile = (probe) => {
    if (probe !== path) return readFile(probe);
    seen += 1;
    return seen > successes ? errnoFailure('readFile', probe, code) : readFile(probe);
  };
  return fs;
}

/**
 * An in-memory project whose `readFile` fails for one numbered call to a path.
 *
 * That is a file that vanishes (ENOENT) for exactly one read and is back for the
 * next: the failing read has a caller that must treat it as absence, while the
 * move that follows still copies it.
 *
 * @param seed - Files the project starts with
 * @param path - The path whose numbered read fails
 * @param code - The failure to report for it
 * @param call - The 1-based call to fail
 * @returns The filesystem to run the command against
 */
function fsFailingReadAt(
  seed: Readonly<Record<string, string>>,
  path: string,
  code: keyof typeof ERRNO_MESSAGES,
  call: number,
): FakeFs {
  const fs = createFakeFs(seed);
  const readFile = fs.readFile.bind(fs);
  let seen = 0;
  fs.readFile = (probe) => {
    if (probe !== path) return readFile(probe);
    seen += 1;
    return seen === call ? errnoFailure('readFile', probe, code) : readFile(probe);
  };
  return fs;
}

describe('planAdoption', () => {
  it('refuses a directory with no config module', async () => {
    const fs = createFakeFs({ '/work/svc/main.ts': 'x' });
    const plan = await planAdoption(fs, '/work/svc', 'apps/svc');
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.message).toContain('setu.config.ts');
  });

  it('walks an adopted directory so nested source moves with it', async () => {
    const fs = createFakeFs(PROJECT);
    const plan = await planAdoption(fs, '/work/svc', 'apps/svc');
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    const froms = plan.files.map((f) => f.from);
    expect(froms).toContain('src/controllers/index.ts');
    expect(froms).toContain('src/plugins/index.ts');
    // Every move lands under the member root.
    for (const file of plan.files) expect(file.to.startsWith('apps/svc/')).toBe(true);
  });

  // This is the correctness property, not caution: a workspace has one lockfile
  // and one history, at the top. Moving them would relocate the repository.
  it('leaves the repository-level files where they are', async () => {
    const fs = createFakeFs(PROJECT);
    const plan = await planAdoption(fs, '/work/svc', 'apps/svc');
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    const froms = plan.files.map((f) => f.from);
    expect(froms).not.toContain('deno.lock');
    expect(froms.some((from) => from.startsWith('.git'))).toBe(false);
  });

  it('skips an entry the project does not have', async () => {
    const fs = createFakeFs(PROJECT);
    const plan = await planAdoption(fs, '/work/svc', 'apps/svc');
    expect(plan.ok).toBe(true);
    // No template emits all of them, so an absent entry is normal.
    if (plan.ok) expect(plan.files.map((f) => f.from)).not.toContain('wrangler.toml');
  });
});

describe('moveFile', () => {
  it('copies then removes, leaving the file only at its destination', async () => {
    const fs = createFakeFs({ '/work/svc/main.ts': 'body' });
    const outcome = await moveFile(fs, '/work/svc', { from: 'main.ts', to: 'apps/svc/main.ts' });
    expect(outcome.ok).toBe(true);
    expect(fs.read('/work/svc/apps/svc/main.ts')).toBe('body');
    await expect(fs.readFile('/work/svc/main.ts')).rejects.toThrow();
  });

  // The order is what a failure hangs on: the original is deleted LAST, so a crash
  // leaves the file in both places rather than in neither.
  it('reports a failure without removing the original', async () => {
    const fs = createFakeFs({ '/work/svc/main.ts': 'body' });
    const broken: typeof fs = {
      ...fs,
      writeFile: () => Promise.reject(new Error('disk full')),
    };
    const outcome = await moveFile(broken, '/work/svc', {
      from: 'main.ts',
      to: 'apps/svc/main.ts',
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.message).toContain('disk full');
    // Still there.
    expect(fs.read('/work/svc/main.ts')).toBe('body');
  });

  it('refuses to delete the original when the copy is short', async () => {
    const fs = createFakeFs({ '/work/svc/main.ts': 'a longer body' });
    const truncating: typeof fs = {
      ...fs,
      readFile: (path: string) =>
        path.includes('apps/svc') ? Promise.resolve(new Uint8Array(2)) : fs.readFile(path),
    };
    const outcome = await moveFile(truncating, '/work/svc', {
      from: 'main.ts',
      to: 'apps/svc/main.ts',
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.message).toContain('the original is untouched');
    expect(fs.read('/work/svc/main.ts')).toBe('a longer body');
  });
});

describe('pruneAdoptedDirectories', () => {
  it('removes a directory whose files have all moved', async () => {
    const fs = createFakeFs({ '/work/svc/src/a.ts': 'x' });
    await fs.rm('/work/svc/src/a.ts');
    expect(await pruneAdoptedDirectories(fs, '/work/svc', ['src'])).toEqual([]);
    await expect(fs.stat('/work/svc/src')).rejects.toThrow();
  });

  // The directory is still there and holds no file, which is what the move
  // leaves when the filesystem keeps an emptied directory: it is removed.
  it('removes an empty directory that is still present', async () => {
    const fs = createFakeFs({});
    await fs.mkdir('/work/svc/src');
    expect(await pruneAdoptedDirectories(fs, '/work/svc', ['src'])).toEqual([]);
    await expect(fs.stat('/work/svc/src')).rejects.toThrow();
  });

  // A file left behind means something this command did not move, so the directory
  // stays and is reported rather than deleted recursively on an assumption.
  it('keeps and reports a directory that still holds a file', async () => {
    const fs = createFakeFs({ '/work/svc/src/kept.ts': 'x' });
    expect(await pruneAdoptedDirectories(fs, '/work/svc', ['src'])).toEqual(['src']);
    expect((await fs.stat('/work/svc/src')).isDirectory).toBe(true);
  });
});

describe('rewriteEntryPort', () => {
  const entry =
    `import { createApp } from './setu.config.ts';\n` +
    `\nconst app = await createApp();\n\nawait app.start({ port: 3000 });\n`;

  it('binds the allocated port through the discovery module', () => {
    const result = rewriteEntryPort(entry, 'SERVICE_PORT', './src/discovery/services.ts');
    expect(result).toContain(`import { SERVICE_PORT } from './src/discovery/services.ts';`);
    expect(result).toContain('await app.start({ port: SERVICE_PORT });');
    expect(result).not.toContain('3000');
  });

  // A developer may have changed the entry; guessing at an edit there would be
  // worse than reporting the two lines to change.
  it('declines an entry that no longer carries the literal', () => {
    expect(
      rewriteEntryPort('await app.start({ port: Number(x) });', 'P', './p.ts'),
    ).toBeUndefined();
  });
});

describe('runAdoptCommand', () => {
  it('prints its usage under --help and exits 0', async () => {
    const h = harness();
    expect(await h.run(['--help'])).toBe(0);
    expect(h.out.text()).toContain('setu adopt');
  });

  it('refuses a directory that is already a workspace', async () => {
    const h = harness({
      ...PROJECT,
      [`/work/svc/${WORKSPACE_MANIFEST}`]:
        '{"version":1,"basePort":3000,"transport":"http","members":[]}',
    });
    expect(await h.run([])).toBe(1);
    expect(h.err.text()).toContain('already exists');
    expect(h.fs.projectWrites).toEqual([]);
  });

  describe('probe support recorded from the project dependencies', () => {
    /** Runs adopt over the project with the given `@setu-ts` imports declared. */
    const adoptWith = async (imports: Readonly<Record<string, string>>): Promise<Harness> => {
      const h = harness({
        ...PROJECT,
        '/work/svc/deno.json': JSON.stringify({ tasks: {}, imports }),
      });
      expect(await h.run([])).toBe(0);
      return h;
    };

    /** The member record the command persisted. */
    const member = (h: Harness): { healthProbes?: boolean; metricsEndpoint?: boolean } =>
      (
        JSON.parse(h.fs.read(`/work/svc/${WORKSPACE_MANIFEST}`)) as {
          members: { healthProbes?: boolean; metricsEndpoint?: boolean }[];
        }
      ).members[0]!;

    it('records both when the project declares a starter', async () => {
      const h = await adoptWith({ '@setu-ts/rest-starter': 'npm:@setu-ts/rest-starter@^0.9.0' });

      expect(member(h)).toMatchObject({ healthProbes: true, metricsEndpoint: true });
      const yaml = h.fs.read('/work/svc/k8s/members.yaml');
      expect(yaml).toMatch(/readinessProbe:\n\s+httpGet:/);
      expect(yaml).toContain('prometheus.io/scrape');
    });

    it('records health support alone from health-plugin', async () => {
      const h = await adoptWith({ '@setu-ts/health-plugin': 'npm:@setu-ts/health-plugin@^0.9.0' });

      expect(member(h)).toMatchObject({ healthProbes: true, metricsEndpoint: false });
      const yaml = h.fs.read('/work/svc/k8s/members.yaml');
      expect(yaml).toMatch(/readinessProbe:\n\s+httpGet:/);
      expect(yaml).not.toContain('prometheus.io/scrape');
    });

    it('records the metrics endpoint alone from metrics-plugin', async () => {
      const h = await adoptWith({
        '@setu-ts/metrics-plugin': 'npm:@setu-ts/metrics-plugin@^0.9.0',
      });

      expect(member(h)).toMatchObject({ healthProbes: false, metricsEndpoint: true });
      const yaml = h.fs.read('/work/svc/k8s/members.yaml');
      expect(yaml).toMatch(/readinessProbe:\n\s+tcpSocket:/);
      expect(yaml).toContain('prometheus.io/scrape');
    });

    it('records neither when the project declares no supporting package', async () => {
      const h = await adoptWith({ '@setu-ts/logger-plugin': 'npm:@setu-ts/logger-plugin@^0.9.0' });

      expect(member(h)).toMatchObject({ healthProbes: false, metricsEndpoint: false });
      const yaml = h.fs.read('/work/svc/k8s/members.yaml');
      expect(yaml).toMatch(/readinessProbe:\n\s+tcpSocket:/);
      expect(yaml).not.toContain('prometheus.io/scrape');
    });
  });

  describe('an interrupted adoption re-reads the moved manifest (V10-10)', () => {
    const interrupted = (manifest: Readonly<Record<string, string>>) =>
      harness({
        '/work/svc/setu.config.ts': 'export function createApp() {}\n',
        ...manifest,
      });
    const memberOf = (h: Harness) =>
      (
        JSON.parse(h.fs.read(`/work/svc/${WORKSPACE_MANIFEST}`)) as {
          runtime: string;
          members: { healthProbes?: boolean; metricsEndpoint?: boolean }[];
        }
      ).members[0]!;

    it('records support declared by a package.json already under the member', async () => {
      const h = interrupted({
        '/work/svc/apps/svc/package.json': JSON.stringify({
          dependencies: {
            '@setu-ts/health-plugin': '^0.9.0',
            '@setu-ts/metrics-plugin': '^0.9.0',
          },
        }),
      });
      expect(await h.run([])).toBe(0);
      expect(memberOf(h)).toMatchObject({ healthProbes: true, metricsEndpoint: true });
      expect(h.fs.read('/work/svc/k8s/members.yaml')).toContain('prometheus.io/scrape');
    });

    it('never reads a manifest through a link planted at the member root', async () => {
      const fs = createFakeFs({
        '/work/svc/setu.config.ts': 'export function createApp() {}\n',
        '/work/svc/apps/svc/package.json': JSON.stringify({
          dependencies: { '@setu-ts/health-plugin': '^0.9.0' },
        }),
      });
      const member = '/work/svc/apps/svc';
      const read: string[] = [];
      const linked: IFileSystem = {
        ...fs,
        readFile: (path) => {
          read.push(path);
          return fs.readFile(path);
        },
        realPath: (path) =>
          path === member || path.startsWith(`${member}/`)
            ? Promise.resolve(`/elsewhere${path.slice(member.length)}`)
            : fs.realPath!(path),
      };
      await runAdoptCommand(parseArgs([]), {
        fs: linked,
        cwd: '/work/svc',
        log: () => {},
        error: () => {},
      });
      expect(read).not.toContain(`${member}/package.json`);
    });

    it('never reads a member manifest that is itself a link out of the project', async () => {
      const fs = createFakeFs({
        '/work/svc/setu.config.ts': 'export function createApp() {}\n',
        '/work/svc/apps/svc/package.json': JSON.stringify({
          dependencies: { '@setu-ts/health-plugin': '^0.9.0' },
        }),
      });
      const manifest = '/work/svc/apps/svc/package.json';
      const linked: IFileSystem = {
        ...fs,
        realPath: (path) =>
          path === manifest ? Promise.resolve('/elsewhere/package.json') : fs.realPath!(path),
      };
      await runAdoptCommand(parseArgs([]), {
        fs: linked,
        cwd: '/work/svc',
        log: () => {},
        error: () => {},
      });
      // Later steps (unchanged by M119h) may still touch the moved file; what the
      // probes must not do is let a foreign manifest decide the persisted support.
      const written = fs.has(`/work/svc/${WORKSPACE_MANIFEST}`)
        ? (JSON.parse(fs.read(`/work/svc/${WORKSPACE_MANIFEST}`)) as {
            members: { healthProbes?: boolean }[];
          })
        : undefined;
      expect(written?.members[0]?.healthProbes ?? false).toBe(false);
    });

    it('keeps a Deno workspace Deno when the manifest already moved', async () => {
      const h = interrupted({
        '/work/svc/apps/svc/deno.json': '{ "tasks": {} }\n',
      });
      expect(await h.run([])).toBe(0);
      const persisted = JSON.parse(h.fs.read(`/work/svc/${WORKSPACE_MANIFEST}`)) as {
        runtime: string;
      };
      expect(persisted.runtime).toBe('deno');
    });
  });

  describe('the configured dotenv pair (V9-39)', () => {
    /** A config naming one env path, plus the files the pair needs. */
    const withEnv = (envFilePath: string, files: Readonly<Record<string, string>>) =>
      harness({
        ...PROJECT,
        '/work/svc/setu.config.ts':
          "import { createApplication } from '@setu-ts/kernel';\n" +
          "import { ConfigPlugin } from '@setu-ts/config-plugin';\n" +
          `export function createApp() { return createApplication({ plugins: [ConfigPlugin({ envFilePath: '${envFilePath}', envFileOptional: true })] }); }\n`,
        ...files,
      });

    it('moves the default pair with the member, so the member reads its own env', async () => {
      const h = withEnv('.env', {
        '/work/svc/.env': 'SECRET=1\n',
        '/work/svc/.env.example': 'SECRET=\n',
      });

      expect(await h.run([])).toBe(0);

      expect(h.fs.has('/work/svc/.env')).toBe(false);
      expect(h.fs.has('/work/svc/.env.example')).toBe(false);
      expect(h.fs.read('/work/svc/apps/svc/.env')).toBe('SECRET=1\n');
      expect(h.fs.read('/work/svc/apps/svc/.env.example')).toBe('SECRET=\n');
      expect(h.out.text()).toContain('moved .env -> apps/svc/.env');
    });

    it('moves a custom single-segment name', async () => {
      const h = withEnv('name.env', {
        '/work/svc/name.env': 'SECRET=1\n',
        '/work/svc/name.env.example': 'SECRET=\n',
      });

      expect(await h.run([])).toBe(0);

      expect(h.fs.has('/work/svc/name.env')).toBe(false);
      expect(h.fs.read('/work/svc/apps/svc/name.env')).toBe('SECRET=1\n');
    });

    // A root rule such as `/.env` is anchored to the repository root, so it stops
    // matching once the file moves under apps/. A nested .gitignore is anchored to
    // its own directory and keeps the secret ignored (F1).
    it('writes a member .gitignore anchored to the moved dotenv file', async () => {
      const h = withEnv('.env', {
        '/work/svc/.env': 'SECRET=1\n',
        '/work/svc/.env.example': 'SECRET=\n',
      });

      expect(await h.run([])).toBe(0);

      const ignore = h.fs.read('/work/svc/apps/svc/.gitignore');
      expect(ignore).toContain('/.env');
      // The example is committed, so it is deliberately absent from the rules.
      expect(ignore).not.toContain('/.env.example');
    });

    it('anchors a custom single-segment dotenv name in the member .gitignore', async () => {
      const h = withEnv('local.env', { '/work/svc/local.env': 'SECRET=1\n' });

      expect(await h.run([])).toBe(0);

      expect(h.fs.read('/work/svc/apps/svc/.gitignore')).toContain('/local.env');
    });

    it('writes no member .gitignore when no dotenv file moves', async () => {
      const h = withEnv('.env', {});

      expect(await h.run([])).toBe(0);

      expect(h.fs.has('/work/svc/apps/svc/.gitignore')).toBe(false);
    });

    // The member directory is new, so this cannot happen in practice — but the
    // rule is appended rather than replacing whatever is already there.
    it('appends to a member .gitignore that already exists', async () => {
      for (const existing of ['coverage/', 'coverage/\n']) {
        const fs = createFakeFs({
          ...PROJECT,
          '/work/svc/setu.config.ts':
            "import { createApplication } from '@setu-ts/kernel';\n" +
            "import { ConfigPlugin } from '@setu-ts/config-plugin';\n" +
            `export function createApp() { return createApplication({ plugins: [ConfigPlugin({ envFilePath: '.env', envFileOptional: true })] }); }\n`,
          '/work/svc/.env': 'SECRET=1\n',
          '/work/svc/apps/svc/.gitignore': existing,
        });
        const plan = await planAdoption(fs, '/work/svc', 'apps/svc');

        expect(plan.ok).toBe(true);
        if (!plan.ok) continue;
        const created = plan.creates?.find((file) => file.path === 'apps/svc/.gitignore');
        expect(created?.contents).toBe('coverage/\n/.env\n');
      }
    });

    // A directory, a FIFO or a link is not something the conversion wrote, and
    // reading one is how a committed special file hangs or exhausts the run.
    it('refuses a member .gitignore that is a directory, before moving anything', async () => {
      const h = withEnv('.env', {
        '/work/svc/.env': 'SECRET=1\n',
        '/work/svc/apps/svc/.gitignore/keep.txt': 'not a file\n',
      });

      expect(await h.run([])).toBe(1);

      expect(h.err.text()).toContain('apps/svc/.gitignore');
      expect(h.err.text()).toContain('not a regular file');
      expect(h.fs.projectWrites).toEqual([]);
      expect(h.fs.has('/work/svc/.env')).toBe(true);
      expect(h.fs.has('/work/svc/main.ts')).toBe(true);
    });

    // The bound is checked from `stat`, so an oversized file is refused rather
    // than read: the fake records every read so this cannot pass by luck.
    it('refuses a member .gitignore larger than 64 KiB without reading it', async () => {
      const target = '/work/svc/apps/svc/.gitignore';
      const fs = createFakeFs({
        ...PROJECT,
        '/work/svc/setu.config.ts':
          "import { createApplication } from '@setu-ts/kernel';\n" +
          "import { ConfigPlugin } from '@setu-ts/config-plugin';\n" +
          `export function createApp() { return createApplication({ plugins: [ConfigPlugin({ envFilePath: '.env', envFileOptional: true })] }); }\n`,
        '/work/svc/.env': 'SECRET=1\n',
        [target]: 'x'.repeat(64 * 1024 + 1),
      });
      const reads: string[] = [];
      const readFile = fs.readFile.bind(fs);
      fs.readFile = (path) => {
        reads.push(path);
        return readFile(path);
      };
      const out = createRecorder();
      const err = createRecorder();
      const code = await runAdoptCommand(parseArgs([]), {
        fs,
        cwd: '/work/svc',
        log: out.sink,
        error: err.sink,
      });

      expect(code).toBe(1);
      expect(err.text()).toContain('larger than the 64 KiB');
      expect(reads).not.toContain(target);
      expect(fs.projectWrites).toEqual([]);
      expect(fs.has('/work/svc/.env')).toBe(true);
    });

    // The generated .dockerignore covers .env and .env.* only, so a custom name is
    // recorded on the member and listed in the managed root file (M140a F9).
    it('lists only a name the generic rules miss in the managed .dockerignore', async () => {
      const covered = withEnv('.env', { '/work/svc/.env': 'SECRET=1\n' });
      expect(await covered.run([])).toBe(0);
      expect(covered.fs.read('/work/svc/.dockerignore')).not.toContain('apps/svc/');

      const custom = withEnv('local.env', { '/work/svc/local.env': 'SECRET=1\n' });
      expect(await custom.run([])).toBe(0);
      expect(custom.fs.read('/work/svc/.dockerignore').split('\n')).toContain('apps/svc/local.env');
      expect(custom.out.text()).not.toContain('to .dockerignore');
    });

    it('does not move a multi-segment path, and prints the step to take', async () => {
      const h = withEnv('config/.env', {
        '/work/svc/config/.env': 'SECRET=1\n',
        '/work/svc/config/.env.example': 'SECRET=\n',
      });

      expect(await h.run([])).toBe(0);

      // A root ignore pattern containing a slash is anchored, so moving the file
      // would silently stop ignoring it; the developer is told to move it by hand.
      expect(h.fs.read('/work/svc/config/.env')).toBe('SECRET=1\n');
      expect(h.fs.has('/work/svc/apps/svc/config/.env')).toBe(false);
      expect(h.out.text()).toContain('spans directories, so it was not moved');
      expect(h.out.text()).toContain('move it into apps/svc/config/.env by hand');
    });

    it.each([
      [
        "'app.' + 'env'",
        'The CLI cannot tell which dotenv file setu.config.ts loads: move each one the application loads that is still at the root into apps/svc by hand, and list it in apps/svc/.gitignore.',
      ],
      [
        "['.env.local', 'src/.env', '.env.test']",
        'setu.config.ts names several dotenv files. Move those you have of .env.local into apps/svc by hand, and list .env.local, src/.env in apps/svc/.gitignore.',
      ],
      [
        "['conf/.env.test', '.env.test', 'src/.env.test']",
        'setu.config.ts names several dotenv files. Move those you have of conf/.env.test into apps/svc by hand.',
      ],
      [
        "['conf/.env.test', '.env.local', 'src/.env.test']",
        'setu.config.ts names several dotenv files. Move those you have of conf/.env.test, .env.local into apps/svc by hand, and list .env.local in apps/svc/.gitignore.',
      ],
      [
        "['src/.env', '.env.test']",
        'setu.config.ts names several dotenv files. List src/.env in apps/svc/.gitignore.',
      ],
    ])('leaves the dotenv file for envFilePath: %s, and prints the step', async (value, note) => {
      const h = harness({
        ...PROJECT,
        '/work/svc/setu.config.ts':
          "import { createApplication } from '@setu-ts/kernel';\n" +
          "import { ConfigPlugin } from '@setu-ts/config-plugin';\n" +
          `export function createApp() { return createApplication({ plugins: [ConfigPlugin({ envFilePath: ${value} })] }); }\n`,
        '/work/svc/.env.local': 'SECRET=1\n',
        '/work/svc/conf/.env.test': 'ISOLATED=1\n',
        '/work/svc/src/.env.test': 'ISOLATED=2\n',
        '/work/svc/src/.env': 'OTHER=1\n',
      });

      expect(await h.run([]), h.err.text()).toBe(0);

      expect(h.fs.read('/work/svc/.env.local')).toBe('SECRET=1\n');
      expect(h.fs.read('/work/svc/apps/svc/src/.env')).toBe('OTHER=1\n');
      expect(h.fs.read('/work/svc/conf/.env.test')).toBe('ISOLATED=1\n');
      expect(h.fs.read('/work/svc/apps/svc/src/.env.test')).toBe('ISOLATED=2\n');
      expect(h.out.text()).toContain(note);
    });

    it('prints the by-hand note only after the conversion succeeds', async () => {
      const h = withEnv('config/.env', {
        '/work/svc/config/.env': 'SECRET=1\n',
        '/work/svc/config/.env.example': 'SECRET=\n',
      });

      expect(await h.run([])).toBe(0);

      const output = h.out.text();
      const converted = output.indexOf('Converted into a workspace');
      const note = output.indexOf('spans directories, so it was not moved');
      expect(converted).toBeGreaterThanOrEqual(0);
      expect(note).toBeGreaterThan(converted);
    });

    it('prints no by-hand note when the conversion fails after planning', async () => {
      const h = withEnv('config/.env', {
        '/work/svc/config/.env': 'SECRET=1\n',
        '/work/svc/config/.env.example': 'SECRET=\n',
      });
      // Planning has already produced the note by now; the first move fails.
      h.fs.writeFile = () => Promise.reject(new Error('disk full'));

      expect(await h.run([])).toBe(1);
      expect(h.err.text()).toContain('disk full');
      expect(h.out.text()).not.toContain('spans directories');
    });

    it('moves nothing, and does not fail, when neither file exists', async () => {
      const h = withEnv('.env', {});

      expect(await h.run([])).toBe(0);

      expect(h.fs.has('/work/svc/apps/svc/.env')).toBe(false);
    });

    it('leaves a configured path that is a directory where it is', async () => {
      // `src` passes the path validation, but adopting it as the dotenv file
      // would list the whole directory as one move rather than walk it.
      const fs = createFakeFs({
        ...PROJECT,
        '/work/svc/setu.config.ts':
          "import { createApplication } from '@setu-ts/kernel';\n" +
          "import { ConfigPlugin } from '@setu-ts/config-plugin';\n" +
          `export function createApp() { return createApplication({ plugins: [ConfigPlugin({ envFilePath: 'src', envFileOptional: true })] }); }\n`,
      });
      const plan = await planAdoption(fs, '/work/svc', 'apps/svc');

      expect(plan.ok).toBe(true);
      if (plan.ok) expect(plan.files.map((file) => file.from)).not.toContain('src');
    });

    it('does not plan a configured path a static entry already moved', async () => {
      // `README.md` is a legal dotenv name and is also in the adopted entry set.
      // A second move would list the same destination twice.
      const fs = createFakeFs({
        ...PROJECT,
        '/work/svc/setu.config.ts':
          "import { createApplication } from '@setu-ts/kernel';\n" +
          "import { ConfigPlugin } from '@setu-ts/config-plugin';\n" +
          `export function createApp() { return createApplication({ plugins: [ConfigPlugin({ envFilePath: 'README.md', envFileOptional: true })] }); }\n`,
      });
      const plan = await planAdoption(fs, '/work/svc', 'apps/svc');

      expect(plan.ok).toBe(true);
      if (plan.ok) {
        expect(plan.files.filter((file) => file.from === 'README.md')).toHaveLength(1);
      }
    });

    it('refuses a configured path that resolves outside the project', async () => {
      const fs = createFakeFs({
        ...PROJECT,
        '/work/svc/setu.config.ts':
          "import { createApplication } from '@setu-ts/kernel';\n" +
          "import { ConfigPlugin } from '@setu-ts/config-plugin';\n" +
          `export function createApp() { return createApplication({ plugins: [ConfigPlugin({ envFilePath: '.env', envFileOptional: true })] }); }\n`,
        '/work/svc/.env': 'SECRET=1\n',
      });
      const realPath = fs.realPath?.bind(fs);
      expect(realPath).toBeDefined();
      if (realPath === undefined) return;
      fs.realPath = (path) =>
        path === '/work/svc/.env' ? Promise.resolve('/outside/.env') : realPath(path);
      const plan = await planAdoption(fs, '/work/svc', 'apps/svc');

      expect(plan.ok).toBe(false);
      if (!plan.ok) expect(plan.message).toContain('symbolic link');
    });

    it('refuses when the config cannot be read', async () => {
      // Only a missing config means "no configured dotenv path". The config was
      // stat-able before planning, so a read failure now is an inspection failure:
      // skipping the pair would leave a file the rest of the conversion believes
      // it has read.
      const fs = createFakeFs({
        ...PROJECT,
        '/work/svc/setu.config.ts':
          "import { createApplication } from '@setu-ts/kernel';\n" +
          "import { ConfigPlugin } from '@setu-ts/config-plugin';\n" +
          `export function createApp() { return createApplication({ plugins: [ConfigPlugin({ envFilePath: '.env', envFileOptional: true })] }); }\n`,
        '/work/svc/.env': 'SECRET=1\n',
      });
      const readFile = fs.readFile.bind(fs);
      fs.readFile = (path) =>
        path === '/work/svc/setu.config.ts'
          ? Promise.reject(new Error('read refused'))
          : readFile(path);
      const plan = await planAdoption(fs, '/work/svc', 'apps/svc');

      expect(plan.ok).toBe(false);
      if (!plan.ok) {
        expect(plan.message).toContain('/work/svc/setu.config.ts');
        expect(plan.message).toContain('read refused');
      }
    });
  });

  it('refuses a directory with no Setu project in it', async () => {
    const h = harness({ '/work/svc/main.ts': 'x' });
    expect(await h.run([])).toBe(1);
    expect(h.err.text()).toContain('not a Setu project');
    expect(h.fs.projectWrites).toEqual([]);
  });

  it('writes and moves nothing under --dry-run', async () => {
    const h = harness();
    expect(await h.run(['--dry-run'])).toBe(0);
    expect(h.fs.projectWrites).toEqual([]);
    expect(h.out.text()).toContain('would move main.ts -> apps/svc/main.ts');
    expect(h.out.text()).toContain('would create /work/svc/setu.workspace.json');
  });

  it('returns 130 without moving anything when already interrupted', async () => {
    const fs = createFakeFs(PROJECT);
    const controller = new AbortController();
    controller.abort();
    const err = createRecorder();
    expect(
      await runAdoptCommand(parseArgs([]), {
        fs,
        cwd: '/work/svc',
        log: () => {},
        error: err.sink,
        interrupt: controller.signal,
      }),
    ).toBe(130);
    expect(fs.read('/work/svc/main.ts')).toContain('createApp');
    expect(fs.has('/work/svc/apps/svc/main.ts')).toBe(false);
    expect(err.text()).toContain('Interrupted;');
  });

  // A pre-0.9 project pins the framework from JSR (Deno) or through the JSR npm
  // alias (npm); the workspace root maps neither any more, so adoption moves
  // the member's pins onto the npm names and says which it moved.
  it('moves a Deno project off JSR pins as it adopts it', async () => {
    const h = harness({
      ...PROJECT,
      '/work/svc/deno.json': JSON.stringify({
        tasks: { start: 'deno run main.ts' },
        // A subpath key is a package specifier too, and the plugin detection
        // records only the bare package name.
        imports: {
          '@setu-ts/kernel': 'jsr:@setu-ts/kernel@^0.8.0',
          '@setu-ts/common/breaker-window': 'npm:@setu-ts/common@^0.13.0',
        },
      }),
    });
    expect(await h.run(['--port', '4000'])).toBe(0);
    const manifest = JSON.parse(h.fs.read('/work/svc/apps/svc/deno.json')) as {
      imports: Record<string, string>;
    };
    expect(manifest.imports['@setu-ts/kernel']).toMatch(/^npm:@setu-ts\/kernel@\^/);
    expect(h.out.text()).toContain(
      `moved @setu-ts/kernel from jsr:@setu-ts/kernel@^0.8.0 to ${
        manifest.imports['@setu-ts/kernel']
      }`,
    );
  });

  // A Deno manifest may carry JSONC comments and trailing commas; `JSON.parse`
  // used to skip such a file silently, leaving its JSR pins unmapped. Its pins
  // move and its comments survive, because the rewrite edits values in place.
  it('moves a commented deno.json off JSR pins and keeps its comments', async () => {
    const h = harness({
      ...PROJECT,
      '/work/svc/deno.json': [
        '{',
        '  // framework pins',
        '  "imports": { "@setu-ts/kernel": "jsr:@setu-ts/kernel@^0.8.0", },',
        '}',
        '',
      ].join('\n'),
    });
    expect(await h.run(['--port', '4000'])).toBe(0);
    const manifest = h.fs.read('/work/svc/apps/svc/deno.json');
    expect(manifest).toContain('// framework pins');
    expect(manifest).toMatch(/"@setu-ts\/kernel": "npm:@setu-ts\/kernel@\^/);
    expect(h.out.text()).toContain('moved @setu-ts/kernel from jsr:@setu-ts/kernel@^0.8.0');
  });

  // A `deno.jsonc` project: the manifest moves with the member (it used to stay
  // at the root, beside the workspace's new `deno.json`), its pins move onto npm,
  // and its comments survive.
  it('moves a deno.jsonc manifest into the member and rewrites its pins', async () => {
    const { ['/work/svc/deno.json']: _dropped, ...withoutJson } = PROJECT;
    const h = harness({
      ...withoutJson,
      '/work/svc/deno.jsonc': [
        '{',
        '  // framework pins',
        '  "imports": { "@setu-ts/kernel": "jsr:@setu-ts/kernel@^0.8.0", },',
        '}',
        '',
      ].join('\n'),
    });
    expect(await h.run(['--port', '4000'])).toBe(0);
    const member = h.fs.read('/work/svc/apps/svc/deno.jsonc');
    expect(member).toContain('// framework pins');
    expect(member).toMatch(/"@setu-ts\/kernel": "npm:@setu-ts\/kernel@\^/);
    expect(h.out.text()).toContain('moved deno.jsonc -> apps/svc/deno.jsonc');
    // The root holds the workspace manifest alone.
    expect(h.fs.has('/work/svc/deno.jsonc')).toBe(false);
    expect(JSON.parse(h.fs.read('/work/svc/deno.json'))).toHaveProperty('workspace');
  });

  // A manifest that reads but does not parse is a refusal, not "no plugins":
  // recording `healthProbes:false` and no `vitePort` from a file nobody parsed
  // persists an answer the conversion never saw.
  it('refuses a malformed manifest instead of recording no plugins', async () => {
    const h = harness({ ...PROJECT, '/work/svc/deno.json': '{ "imports": { ' });
    const code = await h.run(['--port', '4000']);
    expect(code, h.err.text()).toBe(1);
    expect(h.err.text()).toContain('/work/svc/deno.json');
    expect(h.err.text()).toContain('not valid JSON');
    expect(h.fs.projectWrites).toEqual([]);
  });

  // The same rule from the other side: `detectPlugins` reads `package.json` only
  // when the Deno manifests declare no package, so this is the file the lenient
  // detector folded into "none" while it declared a starter.
  it('refuses a malformed package.json the Deno manifests fall through to', async () => {
    const h = harness({
      ...PROJECT,
      '/work/svc/deno.json': JSON.stringify({ tasks: { start: 'deno run main.ts' } }),
      '/work/svc/package.json': '{ "dependencies": { "@setu-ts/rest-starter": "^0.13.0" ',
    });
    const code = await h.run(['--port', '4000']);
    expect(code, h.err.text()).toBe(1);
    expect(h.err.text()).toContain('/work/svc/package.json');
    expect(h.err.text()).toContain('not valid JSON');
    expect(h.fs.projectWrites).toEqual([]);
    expect(h.fs.has('/work/svc/setu.workspace.json')).toBe(false);
  });

  // Parsing is not the same as being a manifest: a non-object is no plugin source
  // (the detector reads it as absent), and it cannot carry pins either, so the
  // rewrite says so and the conversion still runs.
  it('warns about a manifest that parses but is not a JSON object', async () => {
    const h = harness({ ...PROJECT, '/work/svc/deno.json': 'null' });

    expect(await h.run(['--port', '4000']), h.err.text()).toBe(0);
    expect(h.err.text()).toContain('to move its framework pins onto npm');
    expect(h.err.text()).toContain('by hand');
  });

  it('moves an npm project off the JSR alias as it adopts it', async () => {
    const h = harness({
      ...NODE_PROJECT,
      '/work/svc/package.json': JSON.stringify({
        scripts: { start: 'tsx main.ts' },
        dependencies: { '@setu-ts/kernel': 'npm:@jsr/setu-ts__kernel@^0.8.0' },
      }),
    });
    expect(await h.run(['--port', '4000'])).toBe(0);
    const manifest = JSON.parse(h.fs.read('/work/svc/apps/svc/package.json')) as {
      dependencies: Record<string, string>;
    };
    expect(manifest.dependencies['@setu-ts/kernel']).toMatch(/^\^\d/);
    expect(h.out.text()).toContain('moved @setu-ts/kernel from npm:@jsr/setu-ts__kernel@^0.8.0');
  });

  it('moves the project under apps/ and writes the workspace above it', async () => {
    const h = harness();
    expect(await h.run(['--port', '4000'])).toBe(0);

    expect(h.fs.read('/work/svc/apps/svc/setu.config.ts')).toContain('createApp');
    expect(h.fs.read('/work/svc/apps/svc/src/controllers/index.ts')).toContain('routes');
    expect(h.fs.has(`/work/svc/${WORKSPACE_MANIFEST}`)).toBe(true);
    expect(h.fs.has(`/work/svc/${DOCKERFILE}`)).toBe(true);
    expect(h.fs.has(`/work/svc/${COMPOSE_FILE}`)).toBe(true);
    // The member is registered on the port it was given, and has the map its
    // future siblings will appear in.
    const manifest = JSON.parse(h.fs.read(`/work/svc/${WORKSPACE_MANIFEST}`)) as {
      name: string;
      members: { name: string; port: number }[];
    };
    // The recorded project name: the root directory's basename slug, so build,
    // deploy and the deploy regex all see a name after the directory is renamed.
    expect(manifest.name).toBe('svc');
    expect(manifest.members).toEqual([
      { name: 'svc', port: 4000, inspectPort: 6000, healthProbes: false, metricsEndpoint: false },
    ]);
    expect(h.fs.read(`/work/svc/apps/svc/${DISCOVERY_MODULE}`)).toContain(
      'export const SERVICE_PORT = 4000;',
    );
  });

  it('adopts through prototype filesystem methods with their original receiver', async () => {
    class PrototypeFs implements IFileSystem {
      constructor(private readonly backing: IFileSystem) {}
      readFile(path: string) {
        return this.backing.readFile(path);
      }
      writeFile(path: string, data: Uint8Array) {
        return this.backing.writeFile(path, data);
      }
      stat(path: string) {
        return this.backing.stat(path);
      }
      readdir(path: string) {
        return this.backing.readdir(path);
      }
      realPath(path: string) {
        return this.backing.realPath!(path);
      }
      mkdir(path: string, options?: { readonly recursive?: boolean }) {
        return this.backing.mkdir(path, options);
      }
      rm(path: string, options?: { readonly recursive?: boolean }) {
        return this.backing.rm(path, options);
      }
    }
    const backing = createFakeFs(PROJECT);
    const err = createRecorder();
    expect(
      await runAdoptCommand(parseArgs([]), {
        fs: new PrototypeFs(backing),
        cwd: '/work/svc',
        log: () => {},
        error: err.sink,
      }),
    ).toBe(0);
    expect(err.text()).toBe('');
    expect(backing.read('/work/svc/apps/svc/setu.config.ts')).toContain('createApp');
    expect(backing.read('/work/svc/apps/svc/main.ts')).toContain('port: SERVICE_PORT');
    expect(backing.has('/work/svc/main.ts')).toBe(false);
  });

  it('returns 130 and names incomplete recovery after nested batch rollback fails', async () => {
    const backing = createFakeFs(PROJECT);
    const controller = new AbortController();
    const err = createRecorder();
    const fs: IFileSystem = {
      ...backing,
      async writeFile(path, data) {
        if (controller.signal.aborted && path === '/work/svc/setu.config.ts') {
          throw new Error('restore denied');
        }
        await backing.writeFile(path, data);
        if (path === `/work/svc/${WORKSPACE_MANIFEST}`) controller.abort();
      },
    };
    expect(
      await runAdoptCommand(parseArgs([]), {
        fs,
        cwd: '/work/svc',
        log: () => {},
        error: err.sink,
        interrupt: controller.signal,
      }),
    ).toBe(130);
    expect(err.text()).toContain('Interrupted; rollback was incomplete:');
    expect(err.text()).toContain('/work/svc/setu.config.ts: restore denied');
    expect(err.text()).not.toContain('files this run wrote were removed');
    expect(backing.read('/work/svc/main.ts')).toBe(PROJECT['/work/svc/main.ts']);
    expect(backing.has('/work/svc/setu.config.ts')).toBe(false);
  });

  // Without this the converted member binds 3000 while every sibling's map names
  // the port the workspace allocated it.
  it('rewrites the entry to bind the allocated port', async () => {
    const h = harness();
    expect(await h.run(['--port', '4000'])).toBe(0);
    const entry = h.fs.read('/work/svc/apps/svc/main.ts');
    expect(entry).toContain(`import { SERVICE_PORT } from './src/discovery/services.ts';`);
    expect(entry).toContain('await app.start({ port: SERVICE_PORT });');
  });

  it('reports the two lines to change when the entry cannot be rewritten', async () => {
    const h = harness({
      ...PROJECT,
      '/work/svc/main.ts':
        `import { createApp } from './setu.config.ts';\n` +
        `const app = await createApp();\nawait app.start({ port: Number(Deno.args[0]) });\n`,
    });
    expect(await h.run([])).toBe(0);
    expect(h.out.text()).toContain('bind the allocated');
    expect(h.out.text()).toContain('SERVICE_PORT');
  });

  it('keeps the repository files at the root and prunes the emptied directories', async () => {
    const h = harness();
    expect(await h.run([])).toBe(0);
    expect(h.fs.read('/work/svc/deno.lock')).toBe('{}\n');
    expect(h.fs.read('/work/svc/.git/HEAD')).toContain('refs/heads/main');
    expect(h.fs.read('/work/svc/.github/workflows/ci.yml')).toContain('name: ci');
    // The developer's own ignore rules stay; the root does not overwrite them.
    expect(h.fs.read('/work/svc/.gitignore')).toBe('coverage/\n');
    // …and the directory the moved files came out of is gone.
    await expect(h.fs.stat('/work/svc/src')).rejects.toThrow();
  });

  // The whole npm path, which nothing exercised: `package.json` and `.npmrc` are
  // both emitted by the root AND owned by the project, so the overwrite check has
  // to run against the post-move state rather than against a list of one filename.
  it('converts an npm project, whose manifest collides with the root it writes', async () => {
    const h = harness(NODE_PROJECT);
    expect(await h.run([])).toBe(0);
    expect(h.err.text()).toBe('');

    // The project's own manifest went into the member…
    expect(h.fs.read('/work/svc/apps/svc/package.json')).toContain('tsx main.ts');
    expect(h.fs.has('/work/svc/apps/svc/.npmrc')).toBe(true);
    // …and the workspace root's took its place at the top.
    const root = JSON.parse(h.fs.read('/work/svc/package.json')) as { workspaces?: string[] };
    expect(root.workspaces).toEqual(['apps/*', 'libs/*']);
    // Recorded as an npm workspace, so every later command reads the right one.
    const manifest = JSON.parse(h.fs.read(`/work/svc/${WORKSPACE_MANIFEST}`)) as {
      runtime?: string;
    };
    expect(manifest.runtime).toBe('node');
  });

  // The generated cooldown files a conversion meets at the root. Inside a
  // workspace npm ignores a MEMBER's `.npmrc` and Bun ignores a MEMBER's
  // `bunfig.toml` — the root file is what applies — so the bytes decide: a file
  // `setu new` wrote stays at the root (or is replaced by the workspace's), and
  // a developer's own file moves, or is refused rather than rewritten.
  describe('the generated cooldown files a conversion meets at the root', () => {
    const GENERATED_NPMRC = renderReleaseAgeNpmrc();
    const GENERATED_BUNFIG = `[install]\n${renderReleaseAgeBunInstall()}`;

    it('keeps a generated root .npmrc at the root and moves nothing for it', async () => {
      const h = harness({ ...NODE_PROJECT, '/work/svc/.npmrc': GENERATED_NPMRC });
      expect(await h.run([]), h.err.text()).toBe(0);
      // The member gets no `.npmrc`, and the root keeps the exact bytes it had.
      expect(h.fs.has('/work/svc/apps/svc/.npmrc')).toBe(false);
      expect(h.fs.read('/work/svc/.npmrc')).toBe(GENERATED_NPMRC);
    });

    it('moves an edited root .npmrc into the member and generates the cooldown at the root', async () => {
      const h = harness(NODE_PROJECT);
      expect(await h.run([]), h.err.text()).toBe(0);
      expect(h.fs.read('/work/svc/apps/svc/.npmrc')).toBe('@jsr:registry=https://npm.jsr.io\n');
      expect(h.fs.read('/work/svc/.npmrc')).toBe(GENERATED_NPMRC);
    });

    it('gives a project with no .npmrc the generated file at the root only', async () => {
      const seed: Record<string, string> = { ...NODE_PROJECT };
      delete seed['/work/svc/.npmrc'];
      const h = harness(seed);
      expect(await h.run([]), h.err.text()).toBe(0);
      expect(h.fs.has('/work/svc/apps/svc/.npmrc')).toBe(false);
      expect(h.fs.read('/work/svc/.npmrc')).toBe(GENERATED_NPMRC);
    });

    it('replaces a generated root bunfig.toml with the workspace config', async () => {
      const h = harness({ ...BUN_PROJECT, '/work/svc/bunfig.toml': GENERATED_BUNFIG });
      expect(await h.run([]), h.err.text()).toBe(0);
      // The workspace root's `[install]` table carries the hoisted linker AND the
      // cooldown keys, and the replacement is a root write only.
      expect(h.fs.read('/work/svc/bunfig.toml')).toBe(BUN_WORKSPACE_CONFIG);
      expect(h.fs.has('/work/svc/apps/svc/bunfig.toml')).toBe(false);
    });

    it('refuses a root bunfig.toml this CLI did not generate, before anything moves', async () => {
      const bunfig = '[install]\nlinker = "isolated"\n';
      const h = harness({ ...BUN_PROJECT, '/work/svc/bunfig.toml': bunfig });
      expect(await h.run([])).toBe(1);
      const refusal = h.err.text();
      expect(refusal).toContain('bunfig.toml');
      expect(refusal).toContain('linker = "hoisted"');
      expect(refusal).toContain('minimumReleaseAge');
      expect(refusal).toContain('minimumReleaseAgeExcludes');
      expect(refusal).toContain('setu adopt again');
      // Nothing moved, nothing written: the refusal precedes every action, and
      // Setu does not rewrite user TOML.
      expect(h.fs.read('/work/svc/package.json')).toBe(NODE_PROJECT['/work/svc/package.json']);
      expect(h.fs.read('/work/svc/bunfig.toml')).toBe(bunfig);
      expect(h.fs.has('/work/svc/apps/svc')).toBe(false);
    });

    it('dry-run reports the bunfig.toml replacement the real run performs', async () => {
      const h = harness({ ...BUN_PROJECT, '/work/svc/bunfig.toml': GENERATED_BUNFIG });
      expect(await h.run(['--dry-run']), h.err.text()).toBe(0);
      expect(h.out.text()).toContain('would update /work/svc/bunfig.toml');
      // A dry run writes nothing: the file is still the scaffold's own.
      expect(h.fs.read('/work/svc/bunfig.toml')).toBe(GENERATED_BUNFIG);
    });

    it('dry-run reports the bunfig.toml refusal without promising moves', async () => {
      const h = harness({
        ...BUN_PROJECT,
        '/work/svc/bunfig.toml': '[install]\nlinker = "isolated"\n',
      });
      expect(await h.run(['--dry-run'])).toBe(1);
      expect(h.err.text()).toContain('WOULD REFUSE');
      expect(h.err.text()).toContain('bunfig.toml');
      // The refusal precedes the plan: no move line is promised for a run that
      // would refuse.
      expect(h.out.text()).not.toContain('would move');
    });

    it('rolls the bunfig.toml replacement back when the write fails', async () => {
      const bunfig = GENERATED_BUNFIG;
      const fs = createFakeFs({ ...BUN_PROJECT, '/work/svc/bunfig.toml': bunfig });
      const err = createRecorder();
      const failing = {
        ...fs,
        writeFile: (path: string, data: Uint8Array) =>
          path === '/work/svc/bunfig.toml'
            ? Promise.reject(new Error('workspace root write refused'))
            : fs.writeFile(path, data),
      };
      expect(
        await runAdoptCommand(parseArgs([]), {
          fs: failing,
          cwd: '/work/svc',
          log: () => {},
          error: err.sink,
        }),
      ).toBe(1);
      expect(err.text()).toContain('Nothing was changed: every move was undone.');
      // Every move undone: the project's own files are back byte for byte…
      expect(fs.read('/work/svc/package.json')).toBe(NODE_PROJECT['/work/svc/package.json']);
      expect(fs.read('/work/svc/.npmrc')).toBe('@jsr:registry=https://npm.jsr.io\n');
      // …and the bunfig.toml is the file the conversion started with, not the
      // half-written workspace config.
      expect(fs.read('/work/svc/bunfig.toml')).toBe(bunfig);
    });

    // A file the developer merged following the refusal's own advice — their
    // own `[install]` keys plus the linker, the age and the full excludes list
    // — carries the workspace settings, so it is kept, not refused again. The
    // TOML parser reads it: quoted keys and a quoted header count, a CRLF
    // checkout of the generated file is still Setu's, and anything short of
    // the three settings is refused with the problem named.
    const fullExcludes = (): string =>
      'minimumReleaseAgeExcludes = [\n' +
      [...FRAMEWORK_PACKAGES].map((name) => `  "@setu-ts/${name}",`).join('\n') +
      '\n]\n';
    const bunfigWithAge = (age: string): string =>
      `[install]\nlinker = "hoisted"\nminimumReleaseAge = ${age}\n${fullExcludes()}`;

    it('keeps a root bunfig.toml that already carries the workspace settings', async () => {
      const merged = `[install]\ncache = true\nlinker = "hoisted"\nminimumReleaseAge = 86400\n${fullExcludes()}`;
      const h = harness({ ...BUN_PROJECT, '/work/svc/bunfig.toml': merged });
      expect(await h.run([]), h.err.text()).toBe(0);
      // Kept byte for byte, the run says so, and no member copy appears.
      expect(h.fs.read('/work/svc/bunfig.toml')).toBe(merged);
      expect(h.out.text()).toContain(
        'kept bunfig.toml at the root: it already carries the workspace settings',
      );
      expect(h.fs.has('/work/svc/apps/svc/bunfig.toml')).toBe(false);
    });

    it('keeps a root bunfig.toml that is already the workspace config', async () => {
      const h = harness({ ...BUN_PROJECT, '/work/svc/bunfig.toml': BUN_WORKSPACE_CONFIG });
      expect(await h.run([]), h.err.text()).toBe(0);
      expect(h.fs.read('/work/svc/bunfig.toml')).toBe(BUN_WORKSPACE_CONFIG);
      expect(h.out.text()).toContain(
        'kept bunfig.toml at the root: it already carries the workspace settings',
      );
    });

    it('keeps a bunfig.toml with quoted keys and a quoted header', async () => {
      const quoted = `["install"]\n"cache" = true\n"linker" = "hoisted"\n"minimumReleaseAge" = 86400\n"minimumReleaseAgeExcludes" = [\n${[...FRAMEWORK_PACKAGES].map((name) => `  "@setu-ts/${name}",`).join('\n')}\n]\n`;
      const h = harness({ ...BUN_PROJECT, '/work/svc/bunfig.toml': quoted });
      expect(await h.run([]), h.err.text()).toBe(0);
      expect(h.fs.read('/work/svc/bunfig.toml')).toBe(quoted);
      expect(h.out.text()).toContain(
        'kept bunfig.toml at the root: it already carries the workspace settings',
      );
    });

    it('dry-run reports the kept bunfig.toml and writes nothing', async () => {
      const merged = `[install]\ncache = true\nlinker = "hoisted"\nminimumReleaseAge = 86400\n${fullExcludes()}`;
      const h = harness({ ...BUN_PROJECT, '/work/svc/bunfig.toml': merged });
      expect(await h.run(['--dry-run']), h.err.text()).toBe(0);
      expect(h.out.text()).toContain(
        'would keep bunfig.toml at the root: it already carries the workspace settings',
      );
      // The kept file leaves the plan: no update is promised for it.
      expect(h.out.text()).not.toContain('would update /work/svc/bunfig.toml');
      expect(h.fs.read('/work/svc/bunfig.toml')).toBe(merged);
    });

    it('replaces a generated root bunfig.toml that uses CRLF line endings', async () => {
      const crlf = `[install]\r\n${renderReleaseAgeBunInstall().replace(/\n/g, '\r\n')}`;
      const h = harness({ ...BUN_PROJECT, '/work/svc/bunfig.toml': crlf });
      expect(await h.run([]), h.err.text()).toBe(0);
      // Recognised as Setu's own after normalising to LF, replaced, and its line endings kept.
      expect(h.fs.read('/work/svc/bunfig.toml')).toBe(BUN_WORKSPACE_CONFIG.replace(/\n/g, '\r\n'));
    });

    // Every refusal names what is wrong, so the developer's fix is obvious.
    it('refuses a root bunfig.toml that is not valid TOML', async () => {
      const bunfig = '[install\nlinker = "hoisted"\n';
      const h = harness({ ...BUN_PROJECT, '/work/svc/bunfig.toml': bunfig });
      expect(await h.run([])).toBe(1);
      expect(h.err.text()).toContain('Invalid TOML document');
      expect(h.fs.read('/work/svc/bunfig.toml')).toBe(bunfig);
      expect(h.fs.has('/work/svc/apps/svc')).toBe(false);
    });

    it('refuses a duplicated minimumReleaseAge', async () => {
      const bunfig = `[install]\nlinker = "hoisted"\nminimumReleaseAge = 86400\nminimumReleaseAge = 86401\n${fullExcludes()}`;
      const h = harness({ ...BUN_PROJECT, '/work/svc/bunfig.toml': bunfig });
      expect(await h.run([])).toBe(1);
      expect(h.err.text()).toContain('redefine');
    });

    it.each(['0', 'inf', 'nan', '"1 day"'])('refuses a minimumReleaseAge of %s', async (age) => {
      const h = harness({ ...BUN_PROJECT, '/work/svc/bunfig.toml': bunfigWithAge(age) });
      expect(await h.run([])).toBe(1);
      expect(h.err.text()).toContain('not a finite positive number');
    });

    it('refuses a bunfig.toml with no minimumReleaseAgeExcludes', async () => {
      const bunfig = '[install]\nlinker = "hoisted"\nminimumReleaseAge = 86400\n';
      const h = harness({ ...BUN_PROJECT, '/work/svc/bunfig.toml': bunfig });
      expect(await h.run([])).toBe(1);
      expect(h.err.text()).toContain('minimumReleaseAgeExcludes');
    });

    it('refuses an excludes list missing a framework package', async () => {
      const [first, ...rest] = [...FRAMEWORK_PACKAGES];
      const excludes =
        'minimumReleaseAgeExcludes = [\n' +
        rest.map((name) => `  "@setu-ts/${name}",`).join('\n') +
        '\n]\n';
      const h = harness({
        ...BUN_PROJECT,
        '/work/svc/bunfig.toml': `[install]\nlinker = "hoisted"\nminimumReleaseAge = 86400\n${excludes}`,
      });
      expect(await h.run([])).toBe(1);
      expect(h.err.text()).toContain('missing');
      expect(h.err.text()).toContain(`@setu-ts/${first}`);
    });

    it('refuses a linker that is not hoisted even with the cooldown present', async () => {
      const h = harness({
        ...BUN_PROJECT,
        '/work/svc/bunfig.toml': `[install]\nlinker = "isolated"\nminimumReleaseAge = 86400\n${fullExcludes()}`,
      });
      expect(await h.run([])).toBe(1);
      expect(h.err.text()).toContain('linker');
      expect(h.err.text()).toContain('"isolated"');
    });

    it('refuses a table where each workspace setting belongs, naming it', async () => {
      const cases: readonly (readonly [string, string])[] = [
        ['[install]\nlinker = { kind = "hoisted" }\n', '{"kind":"hoisted"}'],
        [bunfigWithAge('{ days = 1 }'), '{"days":1}'],
        [
          '[install]\nlinker = "hoisted"\nminimumReleaseAge = 86400\nminimumReleaseAgeExcludes = { all = true }\n',
          'minimumReleaseAgeExcludes is {"all":true}, not an array',
        ],
      ];
      for (const [bunfig, named] of cases) {
        const h = harness({ ...BUN_PROJECT, '/work/svc/bunfig.toml': bunfig });
        expect(await h.run([])).toBe(1);
        expect(h.err.text()).toContain(named);
        expect(h.fs.read('/work/svc/bunfig.toml')).toBe(bunfig);
      }
    });

    it('refuses a bunfig.toml that sets no linker', async () => {
      const h = harness({
        ...BUN_PROJECT,
        '/work/svc/bunfig.toml': `[install]\nminimumReleaseAge = 86400\n${fullExcludes()}`,
      });
      expect(await h.run([])).toBe(1);
      expect(h.err.text()).toContain('It sets no [install] linker.');
    });

    it('names three missing framework packages and counts the rest', async () => {
      const names = [...FRAMEWORK_PACKAGES].map((name) => `@setu-ts/${name}`);
      const h = harness({
        ...BUN_PROJECT,
        '/work/svc/bunfig.toml': `[install]\nlinker = "hoisted"\nminimumReleaseAge = 86400\nminimumReleaseAgeExcludes = []\n`,
      });
      expect(await h.run([])).toBe(1);
      expect(h.err.text()).toContain(
        `missing ${names.slice(0, 3).join(', ')} and ${names.length - 3} more.`,
      );
    });

    // The keep decision needs all three workspace settings: the linker and
    // age without the excludes, the cooldown key in another table, or a
    // commented-out key are all refused.
    it('refuses a root bunfig.toml with the linker but no cooldown', async () => {
      const bunfig = '[install]\nlinker = "hoisted"\n';
      const h = harness({ ...BUN_PROJECT, '/work/svc/bunfig.toml': bunfig });
      expect(await h.run([])).toBe(1);
      expect(h.err.text()).toContain('setu adopt again');
      expect(h.fs.read('/work/svc/bunfig.toml')).toBe(bunfig);
      expect(h.fs.has('/work/svc/apps/svc')).toBe(false);
    });

    it('refuses a bunfig.toml whose cooldown lives in another table', async () => {
      const bunfig = '[install]\nlinker = "hoisted"\n\n[test]\nminimumReleaseAge = 86400\n';
      const h = harness({ ...BUN_PROJECT, '/work/svc/bunfig.toml': bunfig });
      expect(await h.run([])).toBe(1);
      expect(h.err.text()).toContain('setu adopt again');
      expect(h.fs.read('/work/svc/bunfig.toml')).toBe(bunfig);
    });

    it('refuses a bunfig.toml whose cooldown is commented out', async () => {
      const bunfig = '[install]\nlinker = "hoisted"\n# minimumReleaseAge = 86400\n';
      const h = harness({ ...BUN_PROJECT, '/work/svc/bunfig.toml': bunfig });
      expect(await h.run([])).toBe(1);
      expect(h.err.text()).toContain('setu adopt again');
      expect(h.fs.read('/work/svc/bunfig.toml')).toBe(bunfig);
    });
  });

  // A dry run that prints a clean plan for a conversion the real run refuses is
  // worse than no dry run at all: the real run returns before it moves a single
  // file, so the plan promises no move and no write — only the refusals, on the
  // error sink like every refused run's output.
  it('reports a collision under --dry-run instead of promising it would work', async () => {
    const h = harness({ ...PROJECT, [`/work/svc/apps/svc/${DISCOVERY_MODULE}`]: 'left over\n' });
    expect(await h.run(['--dry-run'])).toBe(1);
    expect(h.err.text()).toContain('WOULD REFUSE');
    expect(h.out.text()).not.toContain('WOULD REFUSE');
    expect(h.out.text()).not.toContain('would move');
    expect(h.out.text()).not.toContain('would create');
    expect(h.out.text()).not.toContain('would update');
    expect(h.fs.projectWrites).toEqual([]);
  });

  it.each([
    ['transport module', 'src/transport/index.ts', 'apps/svc/src/transport/index.ts'],
    ['discovery map', 'src/discovery/services.ts', 'apps/svc/src/discovery/services.ts'],
  ])(
    'refuses a project %s that a move would place under a planned write, in both run modes',
    async (_kind, source, destination) => {
      const original = '// MY OWN PROJECT FILE\n';
      for (const dryRun of [true, false]) {
        const h = harness({ ...PROJECT, [`/work/svc/${source}`]: original });
        expect(await h.run(dryRun ? ['--dry-run'] : []), h.err.text()).toBe(1);
        expect(h.err.text()).toContain(
          `${source} (would move to ${destination}, which adopt writes): Move or rename the project's file`,
        );
        expect(h.fs.read(`/work/svc/${source}`)).toBe(original);
        expect(h.fs.has(`/work/svc/${destination}`)).toBe(false);
        expect(h.fs.projectWrites).toEqual([]);
        expect(h.out.text()).not.toContain('moved ');
      }
    },
  );

  it('adopts a project with no move/write overlap in either run mode', async () => {
    for (const dryRun of [true, false]) {
      const h = harness(PROJECT);
      expect(await h.run(dryRun ? ['--dry-run'] : []), h.err.text()).toBe(0);
      expect(h.err.text()).not.toContain('Move or rename');
      if (dryRun) {
        expect(h.out.text()).toContain('would move src/controllers/index.ts');
        expect(h.out.text()).toContain('would create /work/svc/apps/svc/src/transport/index.ts');
        expect(h.fs.projectWrites).toEqual([]);
      } else {
        expect(h.fs.read('/work/svc/apps/svc/src/controllers/index.ts')).toBe(
          PROJECT['/work/svc/src/controllers/index.ts'],
        );
        expect(h.fs.read('/work/svc/apps/svc/src/transport/index.ts')).toContain(
          'export function transportPlugins(options: TransportOptions = {}): readonly IPlugin[]',
        );
      }
    }
  });

  // A ROOT file the conversion writes is not part of the planner's `creates`
  // list, so it used to escape the up-front containment check: the dry run
  // printed a clean plan and the real run refused only after moving files.
  it('refuses a planned root file that resolves outside the project before moving', async () => {
    const fs = createFakeFs(PROJECT);
    const realPath = fs.realPath?.bind(fs);
    expect(realPath).toBeDefined();
    if (realPath === undefined) return;
    fs.realPath = (path) =>
      path === '/work/svc/.dockerignore'
        ? Promise.resolve('/outside/.dockerignore')
        : realPath(path);
    const out = createRecorder();
    const err = createRecorder();
    const code = await runAdoptCommand(parseArgs([]), {
      fs,
      cwd: '/work/svc',
      log: out.sink,
      error: err.sink,
    });

    expect(code).toBe(1);
    expect(err.text()).toContain('symbolic link');
    expect(out.text()).not.toContain('moved ');
    expect(fs.projectWrites).toEqual([]);
    expect(fs.has('/work/svc/main.ts')).toBe(true);
    expect(fs.has('/work/svc/apps/svc/main.ts')).toBe(false);
  });

  // The member's `.gitignore` is appended to when it already exists, so its
  // containment is checked in planning — a repository can commit that path as a
  // link, and following it would append outside the project.
  it('refuses an existing member .gitignore that resolves outside the project', async () => {
    const fs = createFakeFs({
      ...DOTENV_PROJECT,
      '/work/svc/apps/svc/.gitignore': 'dist/\n',
    });
    const realPath = fs.realPath?.bind(fs);
    expect(realPath).toBeDefined();
    if (realPath === undefined) return;
    fs.realPath = (path) =>
      path === '/work/svc/apps/svc/.gitignore'
        ? Promise.resolve('/outside/.gitignore')
        : realPath(path);
    const out = createRecorder();
    const err = createRecorder();
    const code = await runAdoptCommand(parseArgs(['--name', 'svc']), {
      fs,
      cwd: '/work/svc',
      log: out.sink,
      error: err.sink,
    });

    expect(code, err.text()).toBe(1);
    expect(err.text()).toContain('symbolic link');
    expect(out.text()).not.toContain('moved ');
    expect(fs.projectWrites).toEqual([]);
    expect(fs.has('/work/svc/main.ts')).toBe(true);
    expect(fs.has('/work/svc/apps/svc/main.ts')).toBe(false);
  });

  // The member file does not exist yet, so `memberGitignore` sees no path to
  // check; the planned create's own containment check is what refuses. Without it
  // the transaction would follow the link and write outside the project.
  it('refuses a planned member file whose path resolves outside the project', async () => {
    const fs = createFakeFs(DOTENV_PROJECT);
    const realPath = fs.realPath?.bind(fs);
    expect(realPath).toBeDefined();
    if (realPath === undefined) return;
    fs.realPath = (path) =>
      path === '/work/svc/apps/svc/.gitignore'
        ? Promise.resolve('/outside/.gitignore')
        : realPath(path);
    const out = createRecorder();
    const err = createRecorder();
    const code = await runAdoptCommand(parseArgs(['--name', 'svc']), {
      fs,
      cwd: '/work/svc',
      log: out.sink,
      error: err.sink,
    });

    expect(code, err.text()).toBe(1);
    expect(err.text()).toContain('symbolic link');
    expect(out.text()).not.toContain('moved ');
    expect(fs.projectWrites).toEqual([]);
    expect(fs.has('/work/svc/apps/svc/.gitignore')).toBe(false);
  });

  // A MOVE's destination is not a generated file, so the up-front loop used to
  // skip it: `moveFile` refused after the earlier moves had run and the
  // transaction rolled them back, which is a real run disagreeing with a clean
  // dry run.
  it('refuses a planned move destination that resolves outside the project before moving', async () => {
    const fs = createFakeFs(PROJECT);
    const realPath = fs.realPath?.bind(fs);
    expect(realPath).toBeDefined();
    if (realPath === undefined) return;
    fs.realPath = (path) =>
      path === '/work/svc/apps/svc/README.md'
        ? Promise.resolve('/outside/README.md')
        : realPath(path);
    const out = createRecorder();
    const err = createRecorder();
    const code = await runAdoptCommand(parseArgs([]), {
      fs,
      cwd: '/work/svc',
      log: out.sink,
      error: err.sink,
    });

    expect(code).toBe(1);
    expect(err.text()).toContain('symbolic link');
    expect(out.text()).not.toContain('moved ');
    expect(fs.projectWrites).toEqual([]);
    expect(fs.has('/work/svc/README.md')).toBe(true);
    expect(fs.has('/work/svc/apps/svc/README.md')).toBe(false);
  });

  it.each([
    {
      label: 'refuses an unreadable workspace manifest by name before moving files',
      deniedPath: `/work/svc/${WORKSPACE_MANIFEST}`,
      message: 'Cannot read /work/svc/setu.workspace.json: inspection denied',
    },
    {
      label: 'reports an inspection failure before moving project files',
      deniedPath: '/work/svc/README.md',
      message: 'Failed to inspect existing files: /work/svc/README.md (inspection denied)',
    },
  ])('$label', async ({ deniedPath, message }) => {
    const fs = createFakeFs(PROJECT);
    const out = createRecorder();
    const err = createRecorder();
    const result = await runAdoptCommand(parseArgs([]), {
      fs: {
        ...fs,
        stat(path) {
          if (path === deniedPath) {
            return Promise.reject(new Error('inspection denied'));
          }
          return fs.stat(path);
        },
      },
      cwd: '/work/svc',
      log: out.sink,
      error: err.sink,
    });

    expect(result).toBe(1);
    expect(err.lines).toEqual([message]);
    expect(out.text()).not.toContain('moved ');
    expect(fs.projectWrites).toEqual([]);
  });

  it('takes the member name from --name over the directory', async () => {
    const h = harness();
    expect(await h.run(['--name', 'orders'])).toBe(0);
    expect(h.fs.has('/work/svc/apps/orders/setu.config.ts')).toBe(true);
  });

  it('refuses a non-ASCII member name with the accent-free suggestion', async () => {
    const h = harness();
    expect(await h.run(['--name', 'café'])).toBe(2);
    expect(h.err.text()).toContain(' `é` is not ASCII; try `cafe`. Pass --name <member>.');
    expect(h.fs.projectWrites).toEqual([]);
  });

  it('refuses a member name that cannot form an identifier', async () => {
    const h = harness();
    expect(await h.run(['--name', '2fa'])).toBe(2);
    expect(h.err.text()).toContain('--name');
    expect(h.fs.projectWrites).toEqual([]);
  });

  it.each(['orders-pods', 'a'.repeat(59)])(
    'refuses a member name that would collide with or overrun its pods Service: %s',
    async (name) => {
      const h = harness();
      expect(await h.run(['--name', name])).toBe(2);
      expect(h.err.text()).toContain('-pods');
      expect(h.err.text()).toContain('58 characters');
      expect(h.fs.projectWrites).toEqual([]);
    },
  );

  it('accepts an innocent 58-character member name', async () => {
    const h = harness();
    const name = 'a'.repeat(58);
    expect(await h.run(['--name', name]), h.err.text()).toBe(0);
    expect(JSON.parse(h.fs.read('/work/svc/setu.workspace.json')).members[0].name).toBe(name);
  });

  // `--dir .` is the obvious way to name the current directory, and the member
  // name is DERIVED from that path — so with the dot left unresolved the last
  // segment was literally `.`, which produced `apps/.` and died part-way through
  // the conversion on a bare `mkdir` errno. It now names the directory it means.
  it('converts through --dir . exactly as it does with no --dir at all', async () => {
    const dotted = harness();
    expect(await dotted.run(['--dir', '.'])).toBe(0);
    expect(dotted.fs.read('/work/svc/apps/svc/setu.config.ts')).toContain('createApp');
    // No stray `/./` anywhere in what it reports, either.
    expect(dotted.out.text()).not.toContain('/./');

    const plain = harness();
    expect(await plain.run([])).toBe(0);
    expect([...plain.fs.projectWrites].sort()).toEqual([...dotted.fs.projectWrites].sort());
  });

  it('refuses a port no service can bind, through the shared reader', async () => {
    const h = harness();
    expect(await h.run(['--port', '99999'])).toBe(2);
    expect(h.err.text()).toContain('Invalid --port "99999"');
    expect(h.fs.projectWrites).toEqual([]);
  });

  // A leftover from a half-finished run: `apps/svc/` already holding the module
  // this would write. The Compose and Kubernetes files are exempt because they are
  // `managed` — the CLI owns and regenerates those — and the project's own
  // `deno.json` is exempt because it MOVES out of the way first.
  it('refuses when a planned file already exists', async () => {
    const h = harness({
      ...PROJECT,
      [`/work/svc/apps/svc/${DISCOVERY_MODULE}`]: 'left over\n',
    });
    expect(await h.run([])).toBe(1);
    expect(h.err.text()).toContain('Refusing to overwrite');
    expect(h.fs.projectWrites).toEqual([]);
  });

  // A failure after the first move must undo it: the transaction rolls back a
  // throw, so the command reports the refusal instead of returning one.
  it('stops and rolls the failed conversion back when a move fails', async () => {
    const fs = createFakeFs(PROJECT);
    const err = createRecorder();
    const failing = {
      ...fs,
      writeFile: (path: string, data: Uint8Array) =>
        path.includes('apps/svc/src/')
          ? Promise.reject(new Error('disk full'))
          : fs.writeFile(path, data),
    };
    const code = await runAdoptCommand(parseArgs([]), {
      fs: failing,
      cwd: '/work/svc',
      log: createRecorder().sink,
      error: err.sink,
    });
    expect(code).toBe(1);
    expect(err.text()).toContain('disk full');
    expect(err.text()).toContain('Nothing was changed: every move was undone.');
    expect(err.text()).not.toContain('Stopped part-way');
    // The files that moved before the refusing one are back where they started.
    expect(failing.has('/work/svc/deno.json')).toBe(true);
    expect(failing.has('/work/svc/main.ts')).toBe(true);
    expect(failing.has('/work/svc/apps/svc/deno.json')).toBe(false);
    expect(failing.has('/work/svc/apps/svc/main.ts')).toBe(false);
  });

  // The guard exists for a file that appears AFTER the plan was made — an editor
  // writing into `src/` mid-run. An adopted directory is walked wholesale, so
  // nothing present at plan time is ever left behind; what must never happen is a
  // recursive delete of something this command did not move.
  // The reported failure used to happen AFTER every move, with no rollback: the
  // project's `.env` stayed under apps/ and could be staged. A root target that
  // refuses its write must leave the starting tree in place.
  it('restores every moved file when a root target cannot be written', async () => {
    const fs = createFakeFs(PROJECT);
    const err = createRecorder();
    const failing = {
      ...fs,
      writeFile: (path: string, data: Uint8Array) =>
        path === '/work/svc/.dockerignore'
          ? Promise.reject(new Error('read-only root'))
          : fs.writeFile(path, data),
    };
    const code = await runAdoptCommand(parseArgs([]), {
      fs: failing,
      cwd: '/work/svc',
      log: createRecorder().sink,
      error: err.sink,
    });
    expect(code).toBe(1);
    expect(err.text()).toContain('read-only root');
    expect(err.text()).toContain('Nothing was changed: every move was undone.');
    expect(err.text()).not.toContain('Stopped part-way');
    // Every source path is back, and the member tree is gone.
    for (const path of Object.keys(PROJECT)) {
      expect(failing.has(path)).toBe(true);
    }
    expect(failing.has('/work/svc/apps/svc/deno.json')).toBe(false);
    expect(failing.has('/work/svc/apps/svc/main.ts')).toBe(false);
    expect(failing.has('/work/svc/setu.workspace.json')).toBe(false);
  });

  it('undoes a completed move when the next one fails', async () => {
    const fs = createFakeFs(PROJECT);
    const err = createRecorder();
    const failing = {
      ...fs,
      writeFile: (path: string, data: Uint8Array) =>
        // The second move is `main.ts`: its source is still at the root.
        path === '/work/svc/apps/svc/main.ts' && fs.has('/work/svc/main.ts')
          ? Promise.reject(new Error('disk full'))
          : fs.writeFile(path, data),
    };
    const code = await runAdoptCommand(parseArgs([]), {
      fs: failing,
      cwd: '/work/svc',
      log: createRecorder().sink,
      error: err.sink,
    });
    expect(code).toBe(1);
    expect(err.text()).toContain('disk full');
    expect(err.text()).toContain('Nothing was changed: every move was undone.');
    // The first move, `deno.json`, is back at the root.
    expect(failing.read('/work/svc/deno.json')).toBe(PROJECT['/work/svc/deno.json']);
    expect(failing.has('/work/svc/apps/svc/deno.json')).toBe(false);
    expect(failing.has('/work/svc/main.ts')).toBe(true);
  });

  it('keeps and reports a directory that gained a file after the plan', async () => {
    const fs = createFakeFs(PROJECT);
    const out = createRecorder();
    let moved = false;
    const racing = {
      ...fs,
      writeFile: async (path: string, data: Uint8Array) => {
        await fs.writeFile(path, data);
        // A real file, written into the directory mid-run, the way an editor
        // saving would: a fake that only reported the NAME would be caught by the
        // walk's own stat and prove nothing.
        if (path.includes('apps/svc/src/') && !moved) {
          moved = true;
          await fs.writeFile('/work/svc/src/appeared.ts', new TextEncoder().encode('later\n'));
        }
      },
    };
    const code = await runAdoptCommand(parseArgs([]), {
      fs: racing,
      cwd: '/work/svc',
      log: out.sink,
      error: createRecorder().sink,
    });
    expect(code).toBe(0);
    expect(out.text()).toContain('kept src/');
  });

  // The workspace root's own README documents the install command, the ports and
  // the transport. The project's copy MOVES into the member, so suppressing the
  // root's because "the project already has one" left the workspace with none.
  it('leaves the root a README of its own, since the project takes its copy along', async () => {
    const h = harness();
    expect(await h.run([])).toBe(0);
    expect(h.fs.read('/work/svc/apps/svc/README.md')).toBe('# svc\n');
    const root = h.fs.read('/work/svc/README.md');
    expect(root).not.toBe('# svc\n');
    expect(root).toContain('workspace');
  });

  it('names the toolchain the converted project actually uses in its next step', async () => {
    const deno = harness();
    expect(await deno.run([])).toBe(0);
    expect(deno.out.text()).toContain('deno task dev');

    const node = harness(NODE_PROJECT);
    expect(await node.run([])).toBe(0);
    expect(node.out.text()).toContain('npm run dev');
    expect(node.out.text()).not.toContain('deno task');
  });

  it('reports a write failure rather than throwing', async () => {
    const fs = createFakeFs(PROJECT);
    const err = createRecorder();
    const failing = {
      ...fs,
      writeFile: (path: string, data: Uint8Array) =>
        path.endsWith(WORKSPACE_MANIFEST)
          ? Promise.reject(new Error('read-only volume'))
          : fs.writeFile(path, data),
    };
    const code = await runAdoptCommand(parseArgs([]), {
      fs: failing,
      cwd: '/work/svc',
      log: createRecorder().sink,
      error: err.sink,
    });
    expect(code).toBe(1);
    expect(err.text()).toContain('read-only volume');
  });
});

it('reports scalar failures while planning top-level and nested adoption paths', async () => {
  for (const nested of [false, true]) {
    const fs = createFakeFs(PROJECT);
    if (nested) fs.readdir = () => Promise.reject('cannot enumerate');
    else fs.realPath = () => Promise.reject('path unavailable');
    const result = await planAdoption(fs, '/work/svc', 'apps/svc');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toContain(nested ? 'cannot enumerate' : 'path unavailable');
    }
  }
});

it('reports an Error from walking a nested directory', async () => {
  const fs = createFakeFs(PROJECT);
  fs.readdir = () => Promise.reject(new Error('cannot enumerate'));
  const result = await planAdoption(fs, '/work/svc', 'apps/svc');
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.message).toContain('cannot enumerate');
});

it('prunes only directories and preserves ordinary top-level files', async () => {
  const fs = createFakeFs({ '/root/config.ts': 'keep' });
  expect(await pruneAdoptedDirectories(fs, '/root', ['config.ts', 'absent'])).toEqual([]);
  expect(fs.read('/root/config.ts')).toBe('keep');
});

it('reports scalar move failures without deleting the original', async () => {
  const fs = createFakeFs({ '/work/file': 'original' });
  fs.writeFile = () => Promise.reject('write refused');
  const result = await moveFile(fs, '/work', { from: 'file', to: 'apps/file' });
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.message).toContain('write refused');
  expect(fs.has('/work/file')).toBe(true);
});

it('reports write and entry-read failures without throwing scalar errors', async () => {
  for (const stage of ['workspace-write', 'entry-read', 'entry-write']) {
    const h = harness();
    const read = h.fs.readFile.bind(h.fs);
    const write = h.fs.writeFile.bind(h.fs);
    let entryReads = 0;
    let entryWrites = 0;
    h.fs.readFile = (path) => {
      if (path === '/work/svc/apps/svc/main.ts' && ++entryReads === 2 && stage === 'entry-read') {
        return Promise.reject('read refused');
      }
      return read(path);
    };
    h.fs.writeFile = (path, bytes) => {
      if (stage === 'workspace-write' && path === '/work/svc/setu.workspace.json') {
        return Promise.reject('write refused');
      }
      if (path === '/work/svc/apps/svc/main.ts' && ++entryWrites === 2 && stage === 'entry-write') {
        return Promise.reject('rewrite refused');
      }
      return write(path, bytes);
    };
    expect(await h.run(['adopt'])).toBe(1);
    expect(h.err.text()).toContain('refused');
  }
});

it('rethrows an interruption raised while rewriting the entry', async () => {
  const h = harness();
  const write = h.fs.writeFile.bind(h.fs);
  let entryWrites = 0;
  h.fs.writeFile = (path, bytes) => {
    // The move wrote the entry once; the port rewrite is the second write.
    if (path === '/work/svc/apps/svc/main.ts' && ++entryWrites === 2) {
      return Promise.reject(new InterruptedError());
    }
    return write(path, bytes);
  };

  expect(await h.run(['adopt'])).toBe(130);
  expect(h.err.text()).toContain('Interrupted;');
});

it('reports a scalar failure from the application log and refuses an unnamed root project', async () => {
  const h = harness();
  expect(
    await runAdoptCommand(parseArgs(['adopt']), {
      fs: h.fs,
      cwd: '/work/svc',
      log: () => {
        throw 'log refused';
      },
      error: h.err.sink,
    }),
  ).toBe(1);
  expect(h.err.text()).toContain('Failed to adopt: log refused');
  expect(
    await runAdoptCommand(parseArgs(['adopt']), {
      fs: createFakeFs(),
      cwd: '/',
      log: () => {},
      error: h.err.sink,
    }),
  ).toBe(1);
});

it('moves a root-directory file without trying to create an empty parent path', async () => {
  const fs = createFakeFs({ '/file': 'kept' });
  expect(await moveFile(fs, '/', { from: 'file', to: 'a' })).toEqual({ ok: true });
  expect(fs.read('/a')).toBe('kept');
  expect(fs.has('/file')).toBe(false);
  expect(fs.mkdirs).not.toContain('');
});

it('reports an Error while resolving an adoption path', async () => {
  const fs = createFakeFs(PROJECT);
  fs.realPath = () => Promise.reject(new Error('path unavailable'));
  const result = await planAdoption(fs, '/work/svc', 'apps/svc');
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.message).toContain('path unavailable');
});

describe('the transport module an adopted project carries (OD1 B)', () => {
  it('writes the transport module for a plugin-list project', async () => {
    const h = harness(NODE_PROJECT);
    expect(await h.run(['--name', 'web']), h.err.text()).toBe(0);
    const module = h.fs.read('/work/svc/apps/web/src/transport/index.ts');
    expect(module).toContain('export function runtimeOptions()');
    expect(module).toContain(
      'export function transportPlugins(options: TransportOptions = {}): readonly IPlugin[]',
    );
    // Broker memory and RPC http: no messaging, queue, CSRF or gRPC arms.
    expect(module).not.toContain('export function messagingOptions()');
    expect(module).not.toContain('export function queueOptions()');
    expect(module).not.toContain('export function csrfExclusions()');
    expect(module).not.toContain('GrpcPlugin');
  });

  it('writes the transport module for a full-stack project, through the starter host', async () => {
    const h = harness({
      ...NODE_PROJECT,
      '/work/svc/package.json': JSON.stringify({
        dependencies: { '@setu-ts/full-stack-starter': '^0.13.0' },
        scripts: { start: 'tsx main.ts' },
      }),
    });
    expect(await h.run(['--name', 'web']), h.err.text()).toBe(0);
    const module = h.fs.read('/work/svc/apps/web/src/transport/index.ts');
    expect(module).toContain('export function runtimeOptions()');
    expect(module).toContain('export function messagingOptions(');
    expect(module).toContain('export function queueOptions(');
    // A starter factory always registers CSRF exclusions, even for HTTP.
    expect(module).toContain('export function csrfExclusions()');
  });

  it('prints the missing lines once, under the broker/RPC header', async () => {
    const h = harness(NODE_PROJECT);
    expect(await h.run(['--name', 'web']), h.err.text()).toBe(0);
    const output = h.out.text();
    const header =
      'Add to apps/web/setu.config.ts; without these lines the service keeps its own connections, and a broker or RPC switch can refuse:';
    expect(output.split(header)).toHaveLength(2);
    const section = output.slice(output.indexOf(header));
    expect(section).toContain(
      "import { runtimeOptions, transportPlugins } from './src/transport/index.ts';",
    );
    expect(section).toContain('RuntimePlugin({ ...runtimeOptions(), <its existing options> }),');
    expect(section).toContain('...transportPlugins(),  // in the plugins array');
    // This project registers no discovery, so there is no call to replace.
    expect(section).not.toContain('discoveryOptions');
  });

  it('prints the app-factory missing lines for a full-stack project', async () => {
    const h = harness({
      ...NODE_PROJECT,
      '/work/svc/package.json': JSON.stringify({
        dependencies: { '@setu-ts/full-stack-starter': '^0.13.0' },
        scripts: { start: 'tsx main.ts' },
      }),
    });
    expect(await h.run(['--name', 'web']), h.err.text()).toBe(0);
    const output = h.out.text();
    const header =
      'Add to apps/web/setu.config.ts; without these lines the service keeps its own connections, and a broker or RPC switch can refuse:';
    expect(output.split(header)).toHaveLength(2);
    const section = output.slice(output.indexOf(header));
    expect(section).toContain('runtime: runtimeOptions(),');
    expect(section).toContain('messaging: messagingOptions(config),');
    expect(section).toContain('queue: { ...queueOptions(config) },');
    expect(section).toContain('for (const plugin of transportPlugins()) app.register(plugin);');
    expect(section).toContain(
      'csrf: { <its existing options>, exclude: [<its existing entries>, ...csrfExclusions()] },  // in the session option, when it has csrf',
    );
    expect(section).toContain('serviceDiscovery: discoveryOptions(),');
    expect(section).toContain("import { discoveryOptions } from './src/discovery/services.ts';");
  });

  it('does not edit the project config', async () => {
    const h = harness(NODE_PROJECT);
    expect(await h.run(['--name', 'web']), h.err.text()).toBe(0);
    expect(h.fs.read('/work/svc/apps/web/setu.config.ts')).toBe(
      NODE_PROJECT['/work/svc/setu.config.ts'],
    );
  });
});

describe('walkProjectFiles on a large folder', () => {
  it('lists ~130,000 files in one subfolder without overflowing the stack', async () => {
    // A spread push of this many files throws RangeError: Maximum call stack size exceeded.
    const seed: Record<string, string> = {};
    for (let i = 0; i < 130_000; i++) seed[`/app/src/lib/f${i}.txt`] = '';
    const files = await walkProjectFiles(createFakeFs(seed), '/app', 'src');
    expect(files).toHaveLength(130_000);
  });
});

/** A project whose own config moves a dotenv pair with the member. */
const DOTENV_PROJECT: Readonly<Record<string, string>> = {
  ...PROJECT,
  '/work/svc/setu.config.ts':
    "import { createApplication } from '@setu-ts/kernel';\n" +
    "import { ConfigPlugin } from '@setu-ts/config-plugin';\n" +
    `export function createApp() { return createApplication({ plugins: [ConfigPlugin({ envFilePath: '.env', envFileOptional: true })] }); }\n`,
  '/work/svc/.env': 'SECRET=1\n',
  '/work/svc/.env.example': 'SECRET=\n',
};

/**
 * An adoption interrupted after the Deno manifest moved into the member.
 *
 * The member's `deno.json` declares no `@setu-ts` package, so the plugin
 * detector falls through to the member's `package.json` — the file whose read
 * this seed is used to deny.
 */
const RESUMED_MEMBER_PROJECT: Readonly<Record<string, string>> = {
  '/work/svc/setu.config.ts': 'export function createApp() {}\n',
  '/work/svc/main.ts':
    `import { createApp } from './setu.config.ts';\n` +
    `\nconst app = await createApp();\n\nawait app.start({ port: 3000 });\n`,
  '/work/svc/src/controllers/index.ts': 'export const routes = [];\n',
  '/work/svc/apps/svc/deno.json': '{ "tasks": { "start": "deno run main.ts" } }\n',
  '/work/svc/apps/svc/package.json': JSON.stringify({
    dependencies: {
      '@setu-ts/rest-starter': '^0.13.0',
      '@setu-ts/react-router-plugin': '^0.13.0',
    },
  }),
};

/**
 * One path per inspection `adopt` performs before it writes, with a project that
 * has it.
 *
 * Every one of these fails closed: only a missing path means "absent", so a
 * `stat` or `readFile` that fails any other way refuses the conversion. A `stat`
 * error used to read as "absent" — the entry was dropped from the plan, the
 * member probe was skipped, and the command wrote a workspace around a project
 * it could not fully see.
 */
const INSPECTED_PATHS: readonly (readonly [string, Readonly<Record<string, string>>])[] = [
  ['/work/svc/.npmrc', NODE_PROJECT],
  ['/work/svc/deno.jsonc', PROJECT],
  ['/work/svc/main.ts', PROJECT],
  ['/work/svc/src', PROJECT],
  ['/work/svc/apps/svc/package.json', NODE_PROJECT],
  ['/work/svc/.gitignore', PROJECT],
  ['/work/svc/setu.config.ts', PROJECT],
  ['/work/svc/.env.example', DOTENV_PROJECT],
  ['/work/svc/apps/svc/.gitignore', DOTENV_PROJECT],
  // The root lockfiles are inspected only by the runtime probe: a project whose
  // lockfile cannot be read is not a project proven to be Node.
  ['/work/svc/bun.lock', BUN_PROJECT],
  ['/work/svc/bun.lockb', BUN_LOCKB_PROJECT],
  // Planned write targets, managed ones included: every one is classified
  // (metadata AND contents) before the first move, not left to surface as a write
  // failure after it.
  ['/work/svc/scripts/dev.mjs', NODE_PROJECT],
  ['/work/svc/.dockerignore', NODE_PROJECT],
];

/**
 * The same paths where absence is a normal state: no template has all of them,
 * and the member directory is new.
 */
const OPTIONAL_PATHS: readonly (readonly [string, Readonly<Record<string, string>>])[] = [
  ['/work/svc/.npmrc', NODE_PROJECT],
  ['/work/svc/deno.jsonc', PROJECT],
  ['/work/svc/main.ts', PROJECT],
  ['/work/svc/src', NODE_PROJECT],
  ['/work/svc/apps/svc/package.json', NODE_PROJECT],
  ['/work/svc/.gitignore', PROJECT],
  ['/work/svc/.env.example', DOTENV_PROJECT],
  ['/work/svc/apps/svc/.gitignore', DOTENV_PROJECT],
  ['/work/svc/bun.lock', NODE_PROJECT],
  ['/work/svc/bun.lockb', NODE_PROJECT],
  ['/work/svc/scripts/dev.mjs', NODE_PROJECT],
  ['/work/svc/.dockerignore', NODE_PROJECT],
];

/** A lockfile the runtime probe cannot inspect, and the loop it may report instead. */
const UNREADABLE_LOCKFILES: readonly [
  string,
  Readonly<Record<string, string>>,
  keyof typeof ERRNO_MESSAGES,
][] = [
  ['/work/svc/bun.lock', BUN_PROJECT, 'ELOOP'],
  ['/work/svc/bun.lockb', BUN_LOCKB_PROJECT, 'ELOOP'],
];

/** A file whose contents the conversion reads to decide what it records. */
const UNREADABLE_CONTENTS: readonly [string, Readonly<Record<string, string>>, string][] = [
  ['the config contents', DOTENV_PROJECT, '/work/svc/setu.config.ts'],
  ['the interrupted member manifest', RESUMED_MEMBER_PROJECT, '/work/svc/apps/svc/package.json'],
];

describe('an inspection failure refuses the conversion', () => {
  it.each(INSPECTED_PATHS)('refuses when %s cannot be inspected', async (path, seed) => {
    const h = harnessOver(fsRefusingStat(seed, path, 'EACCES'));

    expect(await h.run(['--name', 'svc']), h.err.text()).toBe(1);
    expect(h.err.text()).toContain('Failed to inspect existing files:');
    expect(h.err.text()).toContain(path);
    expect(h.err.text()).toContain('EACCES');
    // Nothing was written or moved.
    expect(h.fs.projectWrites).toEqual([]);
    expect(h.fs.has('/work/svc/apps/svc/main.ts')).toBe(false);
    expect(h.fs.read('/work/svc/main.ts')).toBe(seed['/work/svc/main.ts']);
  });

  it.each(OPTIONAL_PATHS)(
    'treats a missing %s as absent and converts as before',
    async (path, seed) => {
      const h = harnessOver(fsRefusingStat(seed, path, 'ENOENT'));

      expect(await h.run(['--name', 'svc']), h.err.text()).toBe(0);
      expect(h.err.text()).not.toContain('Failed to inspect existing files:');
    },
  );

  it.each(UNREADABLE_LOCKFILES)(
    'refuses when %s is a link loop instead of reading it as absent',
    async (path, seed, code) => {
      const h = harnessOver(fsRefusingStat(seed, path, code));

      expect(await h.run(['--name', 'svc']), h.err.text()).toBe(1);
      expect(h.err.text()).toContain('Failed to inspect existing files:');
      expect(h.err.text()).toContain(`${path} (${code})`);
      expect(h.fs.projectWrites).toEqual([]);
    },
  );

  it('adopts a Bun project as Bun when the lockfile is readable', async () => {
    const h = harness(BUN_PROJECT);

    expect(await h.run(['--name', 'svc']), h.err.text()).toBe(0);
    expect(h.fs.read('/work/svc/setu.workspace.json')).toContain('"runtime": "bun"');
  });

  it.each(UNREADABLE_CONTENTS)(
    'refuses when %s cannot be read, in both run modes',
    async (_label, seed, path) => {
      for (const argv of [[], ['--dry-run']]) {
        const h = harnessOver(fsRefusingReadFile(seed, path, 'EACCES'));

        expect(await h.run(['--name', 'svc', ...argv]), h.err.text()).toBe(1);
        expect(h.err.text()).toContain('Failed to inspect existing files:');
        expect(h.err.text()).toContain(path);
        expect(h.err.text()).toContain('EACCES');
        expect(h.fs.projectWrites).toEqual([]);
        expect(h.fs.has('/work/svc/apps/svc/main.ts')).toBe(false);
      }
    },
  );

  it('reads the interrupted member manifest when it is readable', async () => {
    const h = harness(RESUMED_MEMBER_PROJECT);

    expect(await h.run(['--name', 'svc']), h.err.text()).toBe(0);
    expect(h.fs.read('/work/svc/setu.workspace.json')).toContain('"healthProbes": true');
  });

  // The member's `.gitignore` is appended to when it exists, so its contents are
  // read during planning — before a single move. A `stat` that succeeds and a
  // read that does not used to be skipped, appending to contents nobody saw.
  it('refuses an existing member .gitignore it cannot read, before any move', async () => {
    const seed: Readonly<Record<string, string>> = {
      ...DOTENV_PROJECT,
      '/work/svc/apps/svc/.gitignore': 'dist/\n',
    };
    const h = harnessOver(fsRefusingReadFile(seed, '/work/svc/apps/svc/.gitignore', 'EACCES'));

    expect(await h.run(['--name', 'svc']), h.err.text()).toBe(1);
    expect(h.err.text()).toContain('/work/svc/apps/svc/.gitignore (EACCES)');
    expect(h.fs.projectWrites).toEqual([]);
    expect(h.out.text()).not.toContain('moved ');
    expect(h.fs.read('/work/svc/main.ts')).toBe(seed['/work/svc/main.ts']);
    expect(h.fs.has('/work/svc/apps/svc/main.ts')).toBe(false);
  });

  // A managed target that exists is written over without a collision check, so
  // only its classification can notice that it cannot be read. Both modes refuse
  // before the first move: a dry run promised a clean plan for it before.
  it('refuses an existing managed target it cannot read, in both run modes', async () => {
    const seed: Readonly<Record<string, string>> = {
      ...NODE_PROJECT,
      '/work/svc/.dockerignore': 'node_modules\n',
    };
    for (const argv of [[], ['--dry-run']]) {
      const h = harnessOver(fsRefusingReadFile(seed, '/work/svc/.dockerignore', 'EACCES'));

      expect(await h.run(['--name', 'svc', ...argv]), h.err.text()).toBe(1);
      expect(h.err.text()).toContain('/work/svc/.dockerignore (EACCES)');
      expect(h.fs.projectWrites).toEqual([]);
      expect(h.out.text()).not.toContain('moved ');
      expect(h.fs.has('/work/svc/apps/svc/main.ts')).toBe(false);
    }
  });

  // A target that changes under the run after the up-front classification: the
  // dry run's classification of the formatted bytes is the call that fails, and
  // the refusal still names the file from the errno rather than escaping.
  it('refuses a dry run whose target becomes unreadable after the up-front check', async () => {
    const seed = { ...NODE_PROJECT, '/work/svc/.dockerignore': 'node_modules\n' };
    const h = harnessOver(fsFailingReadAfter(seed, '/work/svc/.dockerignore', 'EACCES', 1));

    expect(await h.run(['--name', 'svc', '--dry-run']), h.err.text()).toBe(1);
    expect(h.err.text()).toContain('/work/svc/.dockerignore (EACCES)');
    expect(h.fs.projectWrites).toEqual([]);
  });

  // The same race for metadata: the collision check's stat still answers
  // "absent", and the up-front classification's stat is the call that fails. The
  // line names the file, not just the project, so a developer knows which path
  // changed.
  it('names the file when the up-front inspection fails after the collision check', async () => {
    const h = harnessOver(fsFailingAfter(NODE_PROJECT, '/work/svc/scripts/dev.mjs', 'EACCES', 1));

    expect(await h.run(['--name', 'svc']), h.err.text()).toBe(1);
    expect(h.err.text()).toContain('/work/svc/scripts/dev.mjs (EACCES)');
    expect(h.fs.projectWrites).toEqual([]);
    expect(h.out.text()).not.toContain('moved ');
  });

  // A manifest that vanishes between its stat and its read is absent — the one
  // failure that means "declares nothing" — and the conversion still runs.
  it('treats a manifest that vanished before its read as absent', async () => {
    const h = harnessOver(fsFailingReadAt(NODE_PROJECT, '/work/svc/package.json', 'ENOENT', 1));

    expect(await h.run(['--name', 'svc']), h.err.text()).toBe(0);
    expect(h.err.text()).not.toContain('Failed to inspect existing files:');
    expect(h.fs.has('/work/svc/apps/svc/package.json')).toBe(true);
  });

  // The same rule for the config: a missing read means "no configured dotenv
  // path", so the pair is skipped rather than the plan refusing.
  it('treats a config that vanished before its read as having no dotenv path', async () => {
    const h = harnessOver(fsFailingReadAt(DOTENV_PROJECT, '/work/svc/setu.config.ts', 'ENOENT', 1));

    expect(await h.run(['--name', 'svc']), h.err.text()).toBe(0);
    expect(h.fs.has('/work/svc/apps/svc/.gitignore')).toBe(false);
    expect(h.fs.has('/work/svc/apps/svc/setu.config.ts')).toBe(true);
  });

  // A collision is refused whatever its contents are: the overwrite list is
  // built from metadata and printed before any target is read, so an unreadable
  // collision cannot reduce the list to one inspection failure.
  it('reports every collision before inspecting any of them, in both run modes', async () => {
    const seed: Readonly<Record<string, string>> = {
      ...NODE_PROJECT,
      '/work/svc/scripts/dev.mjs': 'mine\n',
      '/work/svc/scripts/test.mjs': 'mine\n',
    };
    for (const argv of [[], ['--dry-run']]) {
      const h = harnessOver(fsRefusingReadFile(seed, '/work/svc/scripts/dev.mjs', 'EACCES'));

      expect(await h.run(['--name', 'svc', ...argv]), h.err.text()).toBe(1);
      expect(h.err.text()).toContain('/work/svc/scripts/dev.mjs');
      expect(h.err.text()).toContain('/work/svc/scripts/test.mjs');
      expect(h.err.text()).not.toContain('Failed to inspect existing files:');
      expect(h.err.text()).toContain(
        argv.length === 0 ? 'Refusing to overwrite existing files:' : 'WOULD REFUSE:',
      );
      expect(h.out.text()).not.toContain('moved ');
      expect(h.fs.projectWrites).toEqual([]);
    }
  });

  // The writer's own refusal is not a filesystem error and carries no path, so
  // the gate classifies one file at a time: the line names the target rather
  // than the project the batch belongs to.
  it('names the target the CLI itself refuses, in both run modes', async () => {
    const shapes: readonly (readonly [string, Readonly<Record<string, string>>])[] = [
      ['a directory', { '/work/svc/.dockerignore/hold': '' }],
      ['over the read bound', { '/work/svc/.dockerignore': 'x'.repeat(1_500_000) }],
    ];
    for (const [label, extra] of shapes) {
      for (const argv of [[], ['--dry-run']]) {
        const h = harnessOver(createFakeFs({ ...NODE_PROJECT, ...extra }));

        expect(
          await h.run(['--name', 'svc', ...argv]),
          `${label} ${argv.join(' ')}: ${h.err.text()}`,
        ).toBe(1);
        expect(h.err.text()).toContain(
          'Failed to inspect existing files: /work/svc/.dockerignore (/work/svc/.dockerignore: expected a regular file at most 1 MiB)',
        );
        expect(h.out.text()).not.toContain('moved ');
        expect(h.fs.projectWrites).toEqual([]);
      }
    }
  });

  // The copy path is the only one that reads its source, so this row — whose
  // fake has no rename capability — pins the copy rule: an unreadable source is
  // refused before the first move, with a tree that has not changed. Where the
  // filesystem renames, an unreadable source moves (rename never reads it).
  it('refuses an unreadable copy-path move source the plugin detector skipped, before any move', async () => {
    const seed: Readonly<Record<string, string>> = {
      ...PROJECT,
      '/work/svc/deno.json': JSON.stringify({
        imports: { '@setu-ts/health-plugin': 'jsr:@setu-ts/health-plugin@^0.9.0' },
      }),
      '/work/svc/package.json': JSON.stringify({
        dependencies: { '@setu-ts/rest-starter': 'npm:@setu-ts/rest-starter@^0.13.0' },
      }),
    };
    const h = harnessOver(fsRefusingReadFile(seed, '/work/svc/package.json', 'EACCES'));

    expect(await h.run(['--name', 'svc']), h.err.text()).toBe(1);
    expect(h.err.text()).toContain(
      'Failed to inspect existing files: /work/svc/package.json (EACCES)',
    );
    expect(h.out.text()).not.toContain('moved ');
    expect(h.fs.projectWrites).toEqual([]);
    expect(h.fs.read('/work/svc/deno.json')).toBe(seed['/work/svc/deno.json']);
    expect(h.fs.has('/work/svc/apps/svc/package.json')).toBe(false);
  });

  // The Workers marker is read by the second runtime probe, not the toolchain
  // probe. A marker that cannot be stat'ed refuses with its own path and errno,
  // like the lockfiles do.
  it('refuses a self-looping wrangler.jsonc by its own path and errno', async () => {
    const h = harnessOver(
      fsRefusingStat(
        { ...PROJECT, '/work/svc/wrangler.jsonc': '{}' },
        '/work/svc/wrangler.jsonc',
        'ELOOP',
      ),
    );

    expect(await h.run(['--name', 'svc']), h.err.text()).toBe(1);
    expect(h.err.text()).toContain(
      'Failed to inspect existing files: /work/svc/wrangler.jsonc (ELOOP)',
    );
    expect(h.out.text()).not.toContain('moved ');
    expect(h.fs.projectWrites).toEqual([]);
  });

  // A collision probe that fails without an errno path still refuses, naming the
  // project: the fallback is reachable, not an assumed shape.
  it('names the project when a collision probe fails without a path', async () => {
    const fs = createFakeFs(NODE_PROJECT);
    const stat = fs.stat.bind(fs);
    fs.stat = (path) =>
      path === '/work/svc/scripts/dev.mjs'
        ? Promise.reject(new Error('collision probe failed'))
        : stat(path);
    const out = createRecorder();
    const err = createRecorder();

    expect(
      await runAdoptCommand(parseArgs(['--name', 'svc']), {
        fs,
        cwd: '/work/svc',
        log: out.sink,
        error: err.sink,
      }),
      err.text(),
    ).toBe(1);
    expect(err.text()).toContain(
      'Failed to inspect existing files: /work/svc (collision probe failed)',
    );
    expect(fs.projectWrites).toEqual([]);
  });

  // The move applies the transaction's own rule, not just readability: where
  // the move is a copy — this fake has no rename capability, as a cross-device
  // fallback does not either — the journal snapshots every source through the
  // writer's checks before it removes anything, so a fixture over the 1 MiB
  // bound refuses here — in both run modes — instead of after earlier files
  // have moved and been rolled back.
  it('refuses a copy-path move source over the read bound, in both run modes', async () => {
    const seed: Readonly<Record<string, string>> = {
      ...PROJECT,
      '/work/svc/test/fixtures/big.json': 'x'.repeat(1_500_000),
    };
    for (const argv of [[], ['--dry-run']]) {
      const h = harness(seed);

      expect(await h.run(['--name', 'svc', ...argv]), h.err.text()).toBe(1);
      expect(h.err.text()).toContain(
        'Failed to inspect existing files: /work/svc/test/fixtures/big.json ' +
          '(/work/svc/test/fixtures/big.json is 1500000 bytes, larger than the 1 MiB',
      );
      expect(h.out.text()).not.toContain('moved ');
      expect(h.fs.projectWrites).toEqual([]);
    }
  });

  // A rename refused with EXDEV — a move across devices — falls back to the
  // copy: a small file still moves, and the copy is bounded. The bound is
  // checked from metadata before anything is read, so an oversized file is not
  // read and written in full before the refusal, and every earlier move is
  // undone.
  const crossDevice = (seed: Readonly<Record<string, string>>): FakeFs => {
    const fs = createFakeFs(seed);
    fs.renameFile = () =>
      Promise.reject(
        Object.assign(new Error('EXDEV: invalid cross-device link'), { code: 'EXDEV' }),
      );
    fs.lstatRegularFile = async (path) => {
      const stat = await fs.stat(path);
      if (!stat.isFile) throw new Error(`${path}: expected a regular file`);
    };
    return fs;
  };

  it('falls back to the copy after an EXDEV refusal, for better and worse', async () => {
    const small = harnessOver(crossDevice(PROJECT));
    expect(await small.run(['--name', 'svc']), small.err.text()).toBe(0);
    expect(small.out.text()).toContain('moved deno.json -> apps/svc/deno.json');
    expect(small.fs.read('/work/svc/apps/svc/deno.json')).toBe(PROJECT['/work/svc/deno.json']);
    // The conversion succeeded, so the root holds the workspace's own manifest.
    expect(JSON.parse(small.fs.read('/work/svc/deno.json'))).toHaveProperty('workspace');

    const oversizedSeed: Readonly<Record<string, string>> = {
      ...PROJECT,
      '/work/svc/test/fixtures/big.json': 'x'.repeat(1_500_000),
    };
    const oversizedFs = crossDevice(oversizedSeed);
    const reads: string[] = [];
    const writes: string[] = [];
    const readFile = oversizedFs.readFile.bind(oversizedFs);
    oversizedFs.readFile = (path) => {
      reads.push(path);
      return readFile(path);
    };
    const writeFile = oversizedFs.writeFile.bind(oversizedFs);
    oversizedFs.writeFile = (path, bytes) => {
      writes.push(path);
      return writeFile(path, bytes);
    };
    const oversized = harnessOver(oversizedFs);
    expect(await oversized.run(['--name', 'svc']), oversized.err.text()).toBe(1);
    expect(oversized.err.text()).toContain('Failed to move test/fixtures/big.json');
    expect(oversized.err.text()).toContain('crosses devices');
    expect(oversized.err.text()).toContain('copies at most 1 MiB');
    // The bound is checked from metadata before anything is read or written.
    expect(reads).not.toContain('/work/svc/test/fixtures/big.json');
    expect(writes).not.toContain('/work/svc/apps/svc/test/fixtures/big.json');
    expect(oversized.out.text()).toContain('moved deno.json -> apps/svc/deno.json');
    expect(oversized.fs.read('/work/svc/deno.json')).toBe(oversizedSeed['/work/svc/deno.json']);
    expect(oversized.fs.has('/work/svc/test/fixtures/big.json')).toBe(true);
    expect(oversized.fs.has('/work/svc/apps/svc/test/fixtures/big.json')).toBe(false);
  });

  // The EXDEV bound is checked from metadata alone, so a source whose type
  // changed after the up-front check is refused before any read too.
  it('refuses a non-regular EXDEV source by metadata alone', async () => {
    const fs = crossDevice(PROJECT);
    fs.lstatRegularFile = () => Promise.resolve();
    const stat = fs.stat.bind(fs);
    fs.stat = async (path) => {
      const resolved = await stat(path);
      return path === '/work/svc/setu.config.ts' ? { ...resolved, isFile: false } : resolved;
    };
    const h = harnessOver(fs);

    expect(await h.run(['--name', 'svc']), h.err.text()).toBe(1);
    expect(h.err.text()).toContain('Failed to move setu.config.ts');
    expect(h.err.text()).toContain('copies only a regular file');
    expect(h.out.text()).not.toContain('moved setu.config.ts');
    expect(h.fs.read('/work/svc/setu.config.ts')).toBe(PROJECT['/work/svc/setu.config.ts']);
  });

  // A source that vanishes between the plan and the move check is a stale plan,
  // not a file to skip: the move would fail on it later anyway.
  it('refuses a move source that vanished before the move check', async () => {
    const fs = createFakeFs(PROJECT);
    const readFile = fs.readFile.bind(fs);
    fs.readFile = (path) =>
      path === '/work/svc/main.ts'
        ? Promise.reject(
            Object.assign(
              new Error("ENOENT: no such file or directory, open '/work/svc/main.ts'"),
              {
                code: 'ENOENT',
              },
            ),
          )
        : readFile(path);
    const h = harnessOver(fs);

    expect(await h.run(['--name', 'svc']), h.err.text()).toBe(1);
    expect(h.err.text()).toContain(
      'Failed to inspect existing files: /work/svc/main.ts (/work/svc/main.ts is no longer there',
    );
    expect(h.out.text()).not.toContain('moved ');
    expect(fs.projectWrites).toEqual([]);
  });
});

// Order on the real filesystem: the link-containment refusal has to run before
// the write-target inspection, because that inspection reads through a committed
// link. The fake filesystem has no links, so this drives the real one.
describe('the pre-move inspection order on a real filesystem', () => {
  /** Whether this host can create a FIFO for the named-pipe row (git never commits one). */
  const CAN_MAKE_FIFO: boolean =
    process.platform !== 'win32' &&
    spawnSync('sh', ['-c', 'command -v mkfifo'], { stdio: 'ignore' }).status === 0;

  let base = '';
  let outside = '';

  beforeEach(async () => {
    base = await nodeFs.realpath(await tempDir({ prefix: 'setu-adopt-order-' }));
    outside = `${base}/outside`;
    await nodeFs.mkdir(outside);
  });

  afterEach(async () => {
    await nodeFs.rm(base, { recursive: true }).catch(() => {});
  });

  it('refuses a write target linked outside before opening the file it points at', async () => {
    const dir = `${base}/app`;
    await nodeFs.mkdir(`${dir}/src`, { recursive: true });
    await nodeFs.writeFile(
      `${dir}/deno.json`,
      JSON.stringify({ tasks: { start: 'deno run -A main.ts' } }),
    );
    await nodeFs.writeFile(`${dir}/setu.config.ts`, 'export function createApp() {}\n');
    await nodeFs.writeFile(`${dir}/main.ts`, "import { createApp } from './setu.config.ts';\n");
    const secret = `${outside}/secret.txt`;
    await nodeFs.writeFile(secret, 'host secret\n');
    await nodeFs.chmod(secret, 0o000);
    await nodeFs.symlink(secret, `${dir}/.dockerignore`);

    // The fake filesystem records writes, not reads; here every read is recorded
    // so the test can prove the linked host file was never opened.
    const fs = createNodeRuntimeServices().fs!;
    const reads: string[] = [];
    const recorded: IFileSystem = {
      ...fs,
      readFile: (path) => {
        reads.push(path);
        return fs.readFile(path);
      },
    };
    for (const argv of [[], ['--dry-run']]) {
      const out = createRecorder();
      const err = createRecorder();

      expect(
        await runAdoptCommand(parseArgs(['--name', 'svc', ...argv]), {
          fs: recorded,
          cwd: dir,
          log: out.sink,
          error: err.sink,
        }),
        `${argv.join(' ')}: ${err.text()}`,
      ).toBe(1);
      expect(err.text()).toContain('through a symbolic link');
      expect(err.text()).not.toContain('EACCES');
      expect(err.text()).not.toContain('larger than the 1 MiB');
      expect(out.text()).not.toContain('moved ');
    }
    expect(reads).not.toContain(`${dir}/.dockerignore`);
    expect(reads).not.toContain(secret);
  });

  // The bunfig.toml decision block reads the root file BEFORE the containment
  // loop below runs (the keep decision must precede the collision check), so
  // it carries its own `assertInsideProject` for the path: a committed link is
  // refused by that check in both run modes, and the read never follows it.
  it('refuses a root bunfig.toml linked outside before opening it', async () => {
    const dir = `${base}/bunfig`;
    await nodeFs.mkdir(`${dir}/src`, { recursive: true });
    await nodeFs.writeFile(`${dir}/bun.lock`, '{}\n');
    await nodeFs.writeFile(
      `${dir}/package.json`,
      JSON.stringify({ name: 'svc', scripts: { start: 'bun main.ts' } }),
    );
    await nodeFs.writeFile(`${dir}/setu.config.ts`, 'export function createApp() {}\n');
    await nodeFs.writeFile(`${dir}/main.ts`, "import { createApp } from './setu.config.ts';\n");
    // A target whose bytes read as the workspace settings: were the read ever
    // to follow the link, the conversion would proceed — the assertions below
    // catch that, and the unreadable target catches an open attempt.
    const target = `${outside}/bunfig-target.toml`;
    await nodeFs.writeFile(target, BUN_WORKSPACE_CONFIG);
    await nodeFs.chmod(target, 0o000);
    await nodeFs.symlink(target, `${dir}/bunfig.toml`);

    // The fake filesystem records writes, not reads; here every read is recorded
    // so the test can prove the linked host file was never opened.
    const fs = createNodeRuntimeServices().fs!;
    const reads: string[] = [];
    const recorded: IFileSystem = {
      ...fs,
      readFile: (path) => {
        reads.push(path);
        return fs.readFile(path);
      },
    };
    for (const argv of [[], ['--dry-run']]) {
      const out = createRecorder();
      const err = createRecorder();

      expect(
        await runAdoptCommand(parseArgs(['--name', 'svc', ...argv]), {
          fs: recorded,
          cwd: dir,
          log: out.sink,
          error: err.sink,
        }),
        `${argv.join(' ')}: ${err.text()}`,
      ).toBe(1);
      expect(err.text()).toContain('through a symbolic link');
      expect(err.text()).not.toContain('EACCES');
      expect(out.text()).not.toContain('moved ');
    }
    expect(reads).not.toContain(`${dir}/bunfig.toml`);
    expect(reads).not.toContain(target);
  });

  // A named pipe under a moved directory is a move source whose OPEN blocks
  // until a writer appears. On the CLI's own filesystem the move renames, so
  // the check takes the type from the leaf's own metadata — `lstat`, never an
  // open — and both run modes refuse it promptly; the short timeout is what
  // turns a blocked open into a failure instead of a hang.
  it.skipIf(!CAN_MAKE_FIFO)(
    'refuses a named pipe under a moved directory without opening it',
    { timeout: 2000 },
    async () => {
      const dir = `${base}/fifo`;
      await nodeFs.mkdir(`${dir}/src`, { recursive: true });
      await nodeFs.mkdir(`${dir}/test`, { recursive: true });
      await nodeFs.writeFile(
        `${dir}/deno.json`,
        JSON.stringify({ tasks: { start: 'deno run -A main.ts' } }),
      );
      await nodeFs.writeFile(`${dir}/setu.config.ts`, 'export function createApp() {}\n');
      await nodeFs.writeFile(`${dir}/main.ts`, "import { createApp } from './setu.config.ts';\n");
      const pipe = `${dir}/test/pipe`;
      expect(spawnSync('mkfifo', [pipe]).status, `mkfifo ${pipe}`).toBe(0);

      const fs = withRegularFileReads(createNodeRuntimeServices().fs!);
      for (const argv of [[], ['--dry-run']]) {
        const out = createRecorder();
        const err = createRecorder();

        expect(
          await runAdoptCommand(parseArgs(['--name', 'svc', ...argv]), {
            fs,
            cwd: dir,
            log: out.sink,
            error: err.sink,
          }),
          `${argv.join(' ')}: ${err.text()}`,
        ).toBe(1);
        expect(err.text()).toContain(
          `Failed to inspect existing files: ${pipe} (${pipe}: expected a regular file`,
        );
        expect(out.text()).not.toContain('moved ');
      }
    },
  );

  // The move renames where the filesystem can: sources over the copy's 1 MiB
  // bound move whole, byte-identical, in both run modes, and the dry run moves
  // nothing.
  it('moves oversized sources by rename, in both run modes', { timeout: 30_000 }, async () => {
    const dir = `${base}/big`;
    await nodeFs.mkdir(`${dir}/src`, { recursive: true });
    await nodeFs.mkdir(`${dir}/test`, { recursive: true });
    await nodeFs.writeFile(
      `${dir}/deno.json`,
      JSON.stringify({ tasks: { start: 'deno run -A main.ts' } }),
    );
    await nodeFs.writeFile(`${dir}/setu.config.ts`, 'export function createApp() {}\n');
    await nodeFs.writeFile(`${dir}/main.ts`, "import { createApp } from './setu.config.ts';\n");
    const fixture = Uint8Array.from({ length: 1_500_000 }, (_, index) => index % 251);
    const asset = Uint8Array.from({ length: 5_000_000 }, (_, index) => (index * 7) % 253);
    await nodeFs.writeFile(`${dir}/test/big.bin`, fixture);
    await nodeFs.writeFile(`${dir}/src/big.bin`, asset);

    const fs = withRegularFileReads(createNodeRuntimeServices().fs!);

    const dryOut = createRecorder();
    const dryErr = createRecorder();
    expect(
      await runAdoptCommand(parseArgs(['--name', 'svc', '--dry-run']), {
        fs,
        cwd: dir,
        log: dryOut.sink,
        error: dryErr.sink,
      }),
      dryErr.text(),
    ).toBe(0);
    expect(dryOut.text()).toContain('would move test/big.bin -> apps/svc/test/big.bin');
    expect(dryOut.text()).toContain('would move src/big.bin -> apps/svc/src/big.bin');
    await expect(nodeFs.stat(`${dir}/apps`)).rejects.toThrow();
    await expect(nodeFs.stat(`${dir}/test/big.bin`)).resolves.toBeTruthy();

    const out = createRecorder();
    const err = createRecorder();
    expect(
      await runAdoptCommand(parseArgs(['--name', 'svc']), {
        fs,
        cwd: dir,
        log: out.sink,
        error: err.sink,
      }),
      err.text(),
    ).toBe(0);
    expect(out.text()).toContain('moved test/big.bin -> apps/svc/test/big.bin');
    expect(out.text()).toContain('moved src/big.bin -> apps/svc/src/big.bin');
    expect(Buffer.from(await nodeFs.readFile(`${dir}/apps/svc/test/big.bin`)).equals(fixture)).toBe(
      true,
    );
    expect(Buffer.from(await nodeFs.readFile(`${dir}/apps/svc/src/big.bin`)).equals(asset)).toBe(
      true,
    );
    await expect(nodeFs.stat(`${dir}/test/big.bin`)).rejects.toThrow();
    await expect(nodeFs.stat(`${dir}/src/big.bin`)).rejects.toThrow();
  });

  // The journal's undo for a rename is the reverse rename: a failure after the
  // oversized file has moved puts it back at its source, byte-identical, with
  // nothing left at the destination.
  it('renames an oversized source back when a later step fails', { timeout: 30_000 }, async () => {
    const dir = `${base}/rename-back`;
    await nodeFs.mkdir(`${dir}/test`, { recursive: true });
    await nodeFs.writeFile(
      `${dir}/deno.json`,
      JSON.stringify({ tasks: { start: 'deno run -A main.ts' } }),
    );
    await nodeFs.writeFile(`${dir}/setu.config.ts`, 'export function createApp() {}\n');
    await nodeFs.writeFile(`${dir}/main.ts`, "import { createApp } from './setu.config.ts';\n");
    const fixture = Uint8Array.from({ length: 1_500_000 }, (_, index) => index % 251);
    await nodeFs.writeFile(`${dir}/test/big.bin`, fixture);

    const baseFs = withRegularFileReads(createNodeRuntimeServices().fs!);
    // Every write refuses, so the transaction fails after the moves and rolls
    // the renames back.
    const failing = {
      ...baseFs,
      writeFile: () => Promise.reject(new Error('every write is refused')),
      writeRegularFile: () => Promise.reject(new Error('every write is refused')),
      createNewFile: () => Promise.reject(new Error('every write is refused')),
    };

    const out = createRecorder();
    const err = createRecorder();
    expect(
      await runAdoptCommand(parseArgs(['--name', 'svc']), {
        fs: failing,
        cwd: dir,
        log: out.sink,
        error: err.sink,
      }),
      err.text(),
    ).toBe(1);
    expect(err.text()).toContain('every write is refused');
    expect(Buffer.from(await nodeFs.readFile(`${dir}/test/big.bin`)).equals(fixture)).toBe(true);
    await expect(nodeFs.stat(`${dir}/apps/svc/test/big.bin`)).rejects.toThrow();
    expect(await nodeFs.readFile(`${dir}/deno.json`, 'utf8')).toBe(
      JSON.stringify({ tasks: { start: 'deno run -A main.ts' } }),
    );
  });

  // Rename never reads the source, so an unreadable one moves on the CLI's own
  // filesystem — the copy path's readability rule does not apply to it. Skipped
  // as root, where no file is unreadable.
  it.skipIf(process.getuid?.() === 0)(
    'moves an unreadable source by rename, in both run modes',
    { timeout: 30_000 },
    async () => {
      const dir = `${base}/locked`;
      await nodeFs.mkdir(`${dir}/src`, { recursive: true });
      await nodeFs.writeFile(
        `${dir}/deno.json`,
        JSON.stringify({ tasks: { start: 'deno run -A main.ts' } }),
      );
      await nodeFs.writeFile(`${dir}/setu.config.ts`, 'export function createApp() {}\n');
      await nodeFs.writeFile(`${dir}/main.ts`, "import { createApp } from './setu.config.ts';\n");
      const locked = `${dir}/src/locked.bin`;
      await nodeFs.writeFile(locked, 'locked body');
      await nodeFs.chmod(locked, 0o000);

      const fs = withRegularFileReads(createNodeRuntimeServices().fs!);
      const dryOut = createRecorder();
      const dryErr = createRecorder();
      expect(
        await runAdoptCommand(parseArgs(['--name', 'svc', '--dry-run']), {
          fs,
          cwd: dir,
          log: dryOut.sink,
          error: dryErr.sink,
        }),
        dryErr.text(),
      ).toBe(0);
      expect(dryOut.text()).toContain('would move src/locked.bin -> apps/svc/src/locked.bin');

      const out = createRecorder();
      const err = createRecorder();
      expect(
        await runAdoptCommand(parseArgs(['--name', 'svc']), {
          fs,
          cwd: dir,
          log: out.sink,
          error: err.sink,
        }),
        err.text(),
      ).toBe(0);
      expect(out.text()).toContain('moved src/locked.bin -> apps/svc/src/locked.bin');
      // Rename carries the file whole, mode included: the destination exists
      // (unreadable to this user) and the source is gone.
      expect((await nodeFs.stat(`${dir}/apps/svc/src/locked.bin`)).isFile()).toBe(true);
      await expect(nodeFs.stat(locked)).rejects.toThrow();
    },
  );
});
