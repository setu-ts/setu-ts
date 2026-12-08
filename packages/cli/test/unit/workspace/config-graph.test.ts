/**
 * Plugin reach: esbuild over the CLI's filesystem answers whether code reachable
 * from a config references a plugin, and reports every import it could not read.
 *
 * @module
 */
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { build } from 'esbuild';
import type { BuildOptions } from 'esbuild';
import { createNodeRuntimeServices } from '@setu-ts/runtime';
import { describe, expect, it } from 'vitest';
import { createFakeFs } from '../../fixtures/fake-fs.ts';
import { SILENCED_WARNINGS } from '../../../src/utils/esbuild-guard.ts';
import {
  candidatePaths,
  loaderFor,
  missingStandInExports,
  readPluginReach,
  namesPackage,
  registryPackage,
  unreadBareImport,
} from '../../../src/workspace/config-graph.ts';

const CONFIG = '/ws/apps/orders/setu.config.ts';
const PKG = '@setu-ts/service-discovery-plugin';
const SYMBOL = 'ServiceDiscoveryPlugin';

function reach(files: Readonly<Record<string, string>>) {
  const fs = createFakeFs(files);
  return { fs, run: () => readPluginReach(fs, '/ws', CONFIG, PKG, SYMBOL) };
}

describe('readPluginReach', () => {
  it('follows a spread, a namespace, an aliased re-export and constructs a scanner would refuse', async () => {
    const { run } = reach({
      [CONFIG]:
        "import { z } from 'zod';\n" +
        "import * as platform from './src/platform/index.js';\n" +
        'const label = `orders-${z.string().parse("a")}`;\n' +
        'export function createApp() { return [...platform.plugins, label, /x/.test("x")]; }\n',
      '/ws/apps/orders/src/platform/index.ts': "export { plugins } from './plugins.ts';\n",
      '/ws/apps/orders/src/platform/plugins.ts':
        `import { ${SYMBOL} as Discovery, ConsulProvider } from '${PKG}';\n` +
        'export const plugins = [Discovery({ provider: ConsulProvider }), `t${1}`];\n',
    });
    // Reached: the unread `zod` import does not matter once the plugin is found.
    await expect(run()).resolves.toEqual({
      reached: true,
      unresolved: ['zod (a package or alias, not read)'],
    });
  });

  it('finds the plugin imported through npm: and jsr:, and reports an alias it cannot follow', async () => {
    const direct = reach({
      [CONFIG]:
        `import { ${SYMBOL} } from 'npm:${PKG}@0.13.0';\n` +
        `import * as sd from 'jsr:${PKG}@0.13.0';\n` +
        `export const p = [${SYMBOL}(), sd.${SYMBOL}];\n`,
    });
    await expect(direct.run()).resolves.toEqual({ reached: true, unresolved: [] });
    const aliased = reach({
      [CONFIG]: `import { ${SYMBOL} } from 'sd/mod.ts';\nexport const p = [${SYMBOL}()];\n`,
    });
    await expect(aliased.run()).resolves.toEqual({
      reached: false,
      unresolved: ['sd/mod.ts (a package or alias, not read)'],
    });
  });

  it('does not count a reference only an unused helper holds', async () => {
    const { run } = reach({
      [CONFIG]:
        "import { legacy } from './src/legacy.ts';\nexport function createApp() { return []; }\n",
      '/ws/apps/orders/src/legacy.ts': `import { ${SYMBOL} } from '${PKG}';\nexport function legacy() { return ${SYMBOL}(); }\n`,
    });
    await expect(run()).resolves.toEqual({ reached: false, unresolved: [] });
  });

  it('reports a missing module, one outside the root, and every bare import but the safe ones', async () => {
    const { run } = reach({
      [CONFIG]:
        "import { a } from './src/missing.ts';\n" +
        "import { b } from '../../../outside/b.ts';\n" +
        "import { c } from '@acme/shared/list';\n" +
        "import { d } from '@app/plugins';\n" +
        "import { e } from '#plugins';\n" +
        "import { f } from 'zod';\n" +
        "import { g } from '@std/path';\n" +
        "import { h } from 'node:path';\n" +
        "import { i } from 'fs';\n" +
        "import { j } from '@setu-ts/kernel';\n" +
        "import { k } from 'npm:pg@8';\n" +
        "import { l } from 'https://example.com/x.ts';\n" +
        "import { m } from '.plugins/register';\n" +
        'export const all = [a, b, c, d, e, f, g, h, i, j, k, l, m];\n',
      // A local file a bare `.plugins/…` must not be mistaken for.
      '/ws/apps/orders/.plugins/register.ts': 'export const m = 1;\n',
      '/outside/b.ts': 'export const b = 1;\n',
    });
    const result = await run();
    expect(result.reached).toBe(false);
    expect(result.unresolved).toEqual([
      `./src/missing.ts (imported by ${CONFIG})`,
      `../../../outside/b.ts (imported by ${CONFIG})`,
      '@acme/shared/list (a package or alias, not read)',
      '@app/plugins (a package or alias, not read)',
      '#plugins (a package or alias, not read)',
      'zod (a package or alias, not read)',
      '@std/path (a package or alias, not read)',
      'npm:pg@8 (a package or alias, not read)',
      'https://example.com/x.ts (a URL import, not read)',
      '.plugins/register (a package or alias, not read)',
    ]);
  });

  it('reports a module that cannot be read, and one that does not parse', async () => {
    const { fs, run } = reach({
      [CONFIG]:
        "import { a } from './src/a.ts';\nimport { b } from './src/b.ts';\nexport const all = [a, b];\n",
      '/ws/apps/orders/src/a.ts': 'export const a = 1;\n',
      '/ws/apps/orders/src/b.ts': 'export const b = ;\n',
    });
    const read = fs.readFile;
    fs.readFile = (path) =>
      path.endsWith('/a.ts') ? Promise.reject(new Error('EACCES')) : read(path);
    const result = await run();
    expect(result.reached).toBe(false);
    expect([...result.unresolved].sort()).toEqual([
      '/ws/apps/orders/src/a.ts (unreadable)',
      '/ws/apps/orders/src/b.ts (does not parse, not read)',
    ]);
  });

  it('does not parse a json or css module the config imports', async () => {
    const { run } = reach({
      [CONFIG]: "import './package.json';\nimport './src/styles.css';\nexport const all = [];\n",
      '/ws/apps/orders/package.json': '{"name":"orders"}\n',
      '/ws/apps/orders/src/styles.css': 'body { color: red }\n',
    });
    await expect(run()).resolves.toEqual({ reached: false, unresolved: [] });
  });

  it('passes the silenced warning override to the bundle', async () => {
    const { fs } = reach({ [CONFIG]: 'export {};\n' });
    const calls: BuildOptions[] = [];
    const result = await readPluginReach(fs, '/ws', CONFIG, PKG, SYMBOL, [], (options) => {
      calls.push(options);
      return build(options);
    });
    expect(result).toEqual({ reached: false, unresolved: [] });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.logOverride).toBe(SILENCED_WARNINGS);
  });

  it('reports a module reached through a linked directory, and reads nothing through it', async () => {
    const { fs, run } = reach({
      [CONFIG]: "import { reg } from './src/lib/reg.ts';\nexport const p = [reg];\n",
      '/ws/apps/orders/src/lib/reg.ts': `import { ${SYMBOL} } from '${PKG}';\nexport const reg = ${SYMBOL}();\n`,
    });
    // `src/lib` is a link to `/outside`; the path test alone sees `/ws/...`.
    fs.realPath = (path) => Promise.resolve(path.replace('/ws/apps/orders/src/lib', '/outside'));
    const reads: string[] = [];
    const read = fs.readFile;
    fs.readFile = (path) => {
      reads.push(path);
      return read(path);
    };
    await expect(run()).resolves.toEqual({
      reached: false,
      unresolved: [
        '/ws/apps/orders/src/lib/reg.ts (through a symbolic link or not resolvable, not read)',
      ],
    });
    expect(reads).toEqual([CONFIG]);
  });

  it('refuses a real linked directory that leaves the workspace', async () => {
    const base = await realpath(await mkdtemp(`${tmpdir()}/setu-reach-`));
    try {
      const ws = `${base}/ws`;
      await mkdir(`${ws}/apps/orders/src`, { recursive: true });
      await mkdir(`${base}/outside`);
      await writeFile(
        `${base}/outside/reg.ts`,
        `import { ${SYMBOL} } from '${PKG}';\nexport const reg = ${SYMBOL}();\n`,
      );
      await symlink(`${base}/outside`, `${ws}/apps/orders/src/lib`);
      const config = `${ws}/apps/orders/setu.config.ts`;
      await writeFile(config, "import { reg } from './src/lib/reg.ts';\nexport const p = [reg];\n");
      const result = await readPluginReach(
        createNodeRuntimeServices().fs!,
        ws,
        config,
        PKG,
        SYMBOL,
      );
      expect(result).toEqual({
        reached: false,
        unresolved: [
          `${ws}/apps/orders/src/lib/reg.ts (through a symbolic link or not resolvable, not read)`,
        ],
      });
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it("counts a reference in the config's own export, called or not", async () => {
    const { run } = reach({
      [CONFIG]: `import { ${SYMBOL} } from '${PKG}';\nexport function legacy() { return ${SYMBOL}(); }\nexport function createApp() { return []; }\n`,
    });
    await expect(run()).resolves.toEqual({ reached: true, unresolved: [] });
  });

  it('rethrows a bundler failure that names no file, and stops learning exports after its bound', async () => {
    const fs = createFakeFs({ [CONFIG]: 'export {};\n' });
    const failure = new Error('esbuild service stopped');
    await expect(
      readPluginReach(fs, '/ws', CONFIG, PKG, SYMBOL, [], () => Promise.reject(failure)),
    ).rejects.toBe(failure);
    let calls = 0;
    const endless = (): Promise<never> => {
      calls++;
      return Promise.reject(
        Object.assign(new Error('missing'), {
          errors: [
            {
              text: `No matching export in "setu-plugin:${PKG}" for import "Name${calls}"`,
              location: { file: `setu-fs:${CONFIG}` },
            },
          ],
        }),
      );
    };
    const result = await readPluginReach(fs, '/ws', CONFIG, PKG, SYMBOL, [], endless);
    expect(calls).toBe(9);
    expect(result).toEqual({ reached: false, unresolved: [`${CONFIG} (unreadable)`] });
  });

  it('reads an empty output as unreached', async () => {
    const fs = createFakeFs({ [CONFIG]: 'export {};\n' });
    const result = await readPluginReach(fs, '/ws', CONFIG, PKG, SYMBOL, [], () =>
      Promise.resolve({ errors: [], warnings: [], mangleCache: {} } as never),
    );
    expect(result).toEqual({ reached: false, unresolved: [] });
  });
});

describe('missingStandInExports', () => {
  it('reads each missing export of the stand-in and ignores other messages', () => {
    expect(
      missingStandInExports([
        { text: `No matching export in "setu-plugin:${PKG}" for import "ConsulProvider"` },
        { text: 'No matching export in "setu-fs:/x.ts" for import "y"' },
        {},
      ]),
    ).toEqual(['ConsulProvider']);
  });
});

describe('registryPackage and namesPackage', () => {
  it.each([
    ['npm:zod', 'zod'],
    ['npm:zod@4/sub', 'zod'],
    ['npm:@scope/pkg@1.2.3', '@scope/pkg'],
    ['jsr:@std/path@1', '@std/path'],
    ['jsr:/@std/path@1', '@std/path'],
    ['./src/x.ts', undefined],
    ['https://example.com/x.ts', undefined],
  ])('%s names %s', (specifier, name) => {
    expect(registryPackage(specifier)).toBe(name);
  });

  it.each([
    [PKG, true],
    [`${PKG}/sub`, true],
    [`npm:${PKG}@0.13.0`, true],
    [`jsr:${PKG}@0.13.0/mod.ts`, true],
    [`${PKG}-extra`, false],
    ['zod', false],
  ])('%s names the plugin package: %s', (specifier, names) => {
    expect(namesPackage(specifier, PKG)).toBe(names);
  });
});

describe('unreadBareImport', () => {
  const registers = ['@setu-ts/rest-starter'];
  it.each([
    ['#plugins', 'a package or alias'],
    ['@app/plugins', 'a package or alias'],
    ['zod', 'a package or alias'],
    ['@acme/shared', 'a package or alias'],
    ['npm:@acme/platform@1', 'a package or alias'],
    ['jsr:@std/path@1', 'a package or alias'],
    ['npm:fs', 'a package or alias'],
    ['https://deno.land/x/mod.ts', 'a URL import'],
    ['@setu-ts/rest-starter', 'a package that can register it'],
    ['npm:@setu-ts/rest-starter@0.13.0', 'a package that can register it'],
    ['@setu-ts/kernel', undefined],
    ['npm:@setu-ts/kernel@0.13.0', undefined],
    ['node:path', undefined],
    ['fs', undefined],
    ['fs/promises', undefined],
    ['bun:sqlite', undefined],
  ])('%s → %s', (specifier, reason) => {
    expect(unreadBareImport(specifier, registers)).toBe(reason);
  });

  it('reads no package as registering by default', () => {
    expect(unreadBareImport('@setu-ts/rest-starter')).toBeUndefined();
  });
});

describe('loaderFor', () => {
  it.each([
    ['a.ts', 'ts'],
    ['a.mts', 'ts'],
    ['a.cts', 'ts'],
    ['a.tsx', 'tsx'],
    ['a.jsx', 'jsx'],
    ['a.js', 'js'],
    ['a.mjs', 'js'],
    ['a.cjs', 'js'],
    ['a.json', 'json'],
    ['a.css', 'empty'],
  ])('%s loads as %s', (path, loader) => {
    expect(loaderFor(path)).toBe(loader);
  });
});

describe('candidatePaths', () => {
  it('tries the path, its TypeScript twin, each extension, then an index', () => {
    expect(candidatePaths('/p/a.js').slice(0, 3)).toEqual(['/p/a.js', '/p/a.ts', '/p/a.js.ts']);
    expect(candidatePaths('/p/a.mjs')[1]).toBe('/p/a.mts');
    expect(candidatePaths('/p/a.cjs')[1]).toBe('/p/a.cts');
    expect(candidatePaths('/p/dir')).toContain('/p/dir/index.ts');
    expect(candidatePaths('/p/dir')[1]).toBe('/p/dir.ts');
  });
});
