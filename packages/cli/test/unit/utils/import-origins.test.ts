/**
 * Unit tests for the config's value-import origin resolution and its bounds.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { IFileSystem } from '@setu-ts/common';
import { loadConfigParser, parseFile } from '../../../src/diagnostics/config-ast.ts';
import { registrationFacts } from '../../../src/diagnostics/hand-registration.ts';
import { importOrigins, shareImportOrigins } from '../../../src/utils/import-origins.ts';
import type { ImportOrigin } from '../../../src/utils/import-origins.ts';
import { MAX_EXISTING_FILE_BYTES } from '../../../src/utils/file-writer.ts';
import { createFakeFs } from '../../fixtures/fake-fs.ts';

const DIR = '/app';

function seed(files: Readonly<Record<string, string>>): Record<string, string> {
  const entries: Record<string, string> = {};
  for (const [path, source] of Object.entries(files)) entries[`${DIR}/${path}`] = source;
  return entries;
}

function origin(names: readonly string[] = [], namespace = false): ImportOrigin {
  return { namespace, names: new Set(names) };
}

async function originsFor(
  files: Readonly<Record<string, string>>,
  config: string,
  fs: IFileSystem = createFakeFs(seed(files)),
): Promise<ReadonlyMap<string, ImportOrigin>> {
  const parser = await loadConfigParser();
  const parsed = parseFile(parser, config);
  const facts = registrationFacts(config, parsed);
  return importOrigins(fs, DIR, config, parsed, facts, parser);
}

describe('importOrigins', () => {
  it('returns the imported file and follows named re-exports', async () => {
    const origins = await originsFor(
      {
        'src/all.ts': "export { X as Check } from './target.ts';\n",
        'src/target.ts': 'export const X = 1;\n',
      },
      "import { Check as C } from './src/all.ts';\nC();\n",
    );
    expect(origins).toEqual(
      new Map([
        ['src/all.ts', origin(['Check'])],
        ['src/target.ts', origin(['X'])],
      ]),
    );
  });

  it('follows export star for a declared name', async () => {
    const origins = await originsFor(
      {
        'src/all.ts': "export * from './target.ts';\n",
        'src/target.ts': 'export const X = 1;\n',
      },
      "import { X } from './src/all.ts';\nX();\n",
    );
    expect(origins).toEqual(
      new Map([
        ['src/all.ts', origin(['X'])],
        ['src/target.ts', origin(['X'])],
      ]),
    );
  });

  it('never follows export star for a name the module exports itself', async () => {
    const origins = await originsFor(
      {
        'src/lib.ts': "export const X = 1;\nexport * from './hidden.ts';\n",
        'src/hidden.ts': 'export const X = 2;\n',
      },
      "import { X } from './src/lib.ts';\nX();\n",
    );
    expect(origins).toEqual(new Map([['src/lib.ts', origin(['X'])]]));
  });

  it.each([
    ['an emitting namespace', 'export namespace X { export const plugin = 1; }\n'],
    ['an exported import alias', "import * as M from './m.ts';\nexport import X = M.X;\n"],
  ])('never follows export star hidden by %s', async (_label, own) => {
    const origins = await originsFor(
      {
        'src/lib.ts': `${own}export * from './hidden.ts';\n`,
        'src/hidden.ts': 'export const X = 2;\n',
        'src/m.ts': 'export const X = 3;\n',
      },
      "import { X } from './src/lib.ts';\nX.plugin;\n",
    );
    expect(origins.has('src/hidden.ts')).toBe(false);
  });

  it('never follows export star for a default import', async () => {
    const origins = await originsFor(
      {
        'src/all.ts': "export * from './target.ts';\n",
        'src/target.ts': 'export default function X() {}\n',
      },
      "import D from './src/all.ts';\nD();\n",
    );
    expect(origins).toEqual(new Map([['src/all.ts', origin(['default'])]]));
  });

  it('follows a star re-export through a target that only re-exports the name', async () => {
    const origins = await originsFor(
      {
        'src/all.ts': "export * from './mid.ts';\n",
        'src/mid.ts': "export { X } from './deep.ts';\n",
        'src/deep.ts': 'export const X = 1;\n',
      },
      "import { X } from './src/all.ts';\nX();\n",
    );
    expect(origins).toEqual(
      new Map([
        ['src/all.ts', origin(['X'])],
        ['src/mid.ts', origin(['X'])],
        ['src/deep.ts', origin(['X'])],
      ]),
    );
  });

  it('follows a namespace import through named and namespace re-exports', async () => {
    const origins = await originsFor(
      {
        'src/all.ts':
          "export * as ns from './ns-target.ts';\n" +
          "export { X as Y } from './named-target.ts';\n",
        'src/ns-target.ts': 'export const X = 1;\n',
        'src/named-target.ts': 'export const X = 1;\n',
      },
      "import * as all from './src/all.ts';\nObject.values(all);\n",
    );
    expect(origins).toEqual(
      new Map([
        ['src/all.ts', origin([], true)],
        ['src/ns-target.ts', origin([], true)],
        ['src/named-target.ts', origin(['X'])],
      ]),
    );
  });

  it('ignores unused, type-only, bare and missing bindings', async () => {
    const origins = await originsFor(
      {
        'src/unused.ts': 'export const X = 1;\n',
        'src/type-only.ts': 'export const Y = 1;\n',
        'src/used.ts': 'export const V = 1;\n',
      },
      "import { X } from './src/unused.ts';\n" +
        "import type { Y } from './src/type-only.ts';\n" +
        "import { Z } from '@app/alias.ts';\n" +
        "import { W } from './src/missing.ts';\n" +
        "import { V } from './src/used.ts';\nV();\n",
    );
    expect(origins).toEqual(new Map([['src/used.ts', origin(['V'])]]));
  });

  it('returns no origins when the config does not parse', async () => {
    const parser = await loadConfigParser();
    const config = "import Check from './src/plugin.ts';\nCheck();\nexport const = ;\n";
    const facts = registrationFacts(config, undefined);
    expect(
      await importOrigins(createFakeFs(seed({})), DIR, config, undefined, facts, parser),
    ).toEqual(new Map());
  });

  it('takes the first existing candidate: x.ts wins over x/index.ts', async () => {
    const origins = await originsFor(
      {
        'src/mod.ts': "export { X } from './a.ts';\n",
        'src/mod/index.ts': "export { X } from './b.ts';\n",
        'src/a.ts': 'export const X = 1;\n',
        'src/b.ts': 'export const X = 1;\n',
      },
      "import { X } from './src/mod';\nX();\n",
    );
    expect(origins).toEqual(
      new Map([
        ['src/mod.ts', origin(['X'])],
        ['src/a.ts', origin(['X'])],
      ]),
    );
  });

  it('falls back to a directory index when earlier candidates are missing', async () => {
    const origins = await originsFor(
      {
        'src/only/index.ts': "export { X } from './deep.ts';\n",
        'src/only/deep.ts': 'export const X = 1;\n',
      },
      "import { X } from './src/only';\nX();\n",
    );
    expect(origins).toEqual(
      new Map([
        ['src/only/index.ts', origin(['X'])],
        ['src/only/deep.ts', origin(['X'])],
      ]),
    );
  });

  it('stops following at depth 8', async () => {
    const files: Record<string, string> = {
      'src/target.ts': 'export const X = 1;\n',
    };
    for (let index = 0; index <= 9; index++) {
      const next = index === 9 ? 'target' : `m${index + 1}`;
      files[`src/m${index}.ts`] = `export { X } from './${next}.ts';\n`;
    }
    const origins = await originsFor(files, "import { X } from './src/m0.ts';\nX();\n");
    const expected = new Map<string, ImportOrigin>();
    for (let index = 0; index <= 8; index++) {
      expected.set(`src/m${index}.ts`, origin(['X']));
    }
    expect(origins).toEqual(expected);
    expect(origins.has('src/target.ts')).toBe(false);
  });

  it('ends a re-export cycle', async () => {
    const origins = await originsFor(
      {
        'src/a.ts': "export { X } from './b.ts';\n",
        'src/b.ts': "export { X } from './a.ts';\n",
      },
      "import { X } from './src/a.ts';\nX();\n",
    );
    expect(origins).toEqual(
      new Map([
        ['src/a.ts', origin(['X'])],
        ['src/b.ts', origin(['X'])],
      ]),
    );
  });

  it('stops reading after 32 files', async () => {
    const files: Record<string, string> = {};
    const reexports: string[] = [];
    for (let index = 1; index <= 40; index++) {
      reexports.push(`export * from './b${index}.ts';`);
      files[`src/b${index}.ts`] = `export * from './leaf${index}.ts';\n`;
      files[`src/leaf${index}.ts`] = 'export const X = 1;\n';
    }
    files['src/all.ts'] = `${reexports.join('\n')}\n`;
    const origins = await originsFor(
      files,
      "import * as all from './src/all.ts';\nObject.values(all);\n",
    );
    expect(origins.get('src/all.ts')).toEqual(origin([], true));
    expect(origins.get('src/leaf1.ts')).toEqual(origin([], true));
    expect(origins.has('src/leaf40.ts')).toBe(false);
    expect([...origins.values()].every((entry) => entry.namespace && entry.names.size === 0)).toBe(
      true,
    );
  });

  it('stops parsing after the 4 MiB budget', async () => {
    const files: Record<string, string> = {};
    for (let index = 0; index <= 4; index++) {
      const next = index === 4 ? 'target' : `m${index + 1}`;
      files[`src/m${index}.ts`] = `export { X } from './${next}.ts';\n//${'x'.repeat(1_000_000)}\n`;
    }
    files['src/target.ts'] = 'export const X = 1;\n';
    const origins = await originsFor(files, "import { X } from './src/m0.ts';\nX();\n");
    const expected = new Map<string, ImportOrigin>();
    for (let index = 0; index <= 4; index++) {
      expected.set(`src/m${index}.ts`, origin(['X']));
    }
    expect(origins).toEqual(expected);
    expect(origins.has('src/target.ts')).toBe(false);
  }, 20_000);

  it('adds nothing through a link out of the project', async () => {
    const base = createFakeFs(
      seed({
        'src/mid.ts': 'export const X = 1;\n',
        'src/start.ts': "export { X } from './out.ts';\n",
        'src/out.ts': 'export const X = 1;\n',
      }),
    );
    const realPath = base.realPath;
    if (realPath === undefined) throw new Error('expected the fake to offer realPath');
    const fs: IFileSystem = {
      ...base,
      realPath: (path: string) =>
        path === `${DIR}/src/mid.ts` || path === `${DIR}/src/out.ts`
          ? Promise.resolve('/outside/file.ts')
          : realPath(path),
    };
    expect(await originsFor({}, "import { X } from './src/mid.ts';\nX();\n", fs)).toEqual(
      new Map(),
    );
    expect(await originsFor({}, "import { X } from './src/start.ts';\nX();\n", fs)).toEqual(
      new Map([['src/start.ts', origin(['X'])]]),
    );
  });

  it('adds nothing past an oversized intermediate', async () => {
    const origins = await originsFor(
      {
        'src/start.ts': "export { X } from './huge.ts';\n",
        'src/huge.ts': `export { X } from './deep.ts';\n//${'x'.repeat(MAX_EXISTING_FILE_BYTES)}\n`,
        'src/deep.ts': 'export const X = 1;\n',
      },
      "import { X } from './src/start.ts';\nX();\n",
    );
    expect(origins).toEqual(
      new Map([
        ['src/start.ts', origin(['X'])],
        ['src/huge.ts', origin(['X'])],
      ]),
    );
  });

  it('adds nothing for a directory candidate', async () => {
    const origins = await originsFor(
      {
        'src/dir.ts/placeholder': '',
        'src/start.ts': "export { X } from './dir.ts';\n",
      },
      "import { X } from './src/start.ts';\nX();\n",
    );
    expect(origins).toEqual(new Map([['src/start.ts', origin(['X'])]]));
  });

  it('adds nothing past an unparsable intermediate', async () => {
    const origins = await originsFor(
      {
        'src/start.ts': "export { X } from './broken.ts';\n",
        'src/broken.ts': "export { X } from './deep.ts';\nexport const = ;\n",
        'src/deep.ts': 'export const X = 1;\n',
      },
      "import { X } from './src/start.ts';\nX();\n",
    );
    expect(origins).toEqual(
      new Map([
        ['src/start.ts', origin(['X'])],
        ['src/broken.ts', origin(['X'])],
      ]),
    );
  });

  it('treats a non-missing stat failure as unresolved', async () => {
    const base = createFakeFs(seed({ 'src/mid.ts': 'export const X = 1;\n' }));
    const fs: IFileSystem = {
      ...base,
      stat: (path: string) =>
        path === `${DIR}/src/mid.ts`
          ? Promise.reject(Object.assign(new Error('denied'), { code: 'EACCES' }))
          : base.stat(path),
    };
    expect(await originsFor({}, "import { X } from './src/mid.ts';\nX();\n", fs)).toEqual(
      new Map(),
    );
  });

  it('resolves and reads without realPath', async () => {
    const fs = createFakeFs(seed({ 'src/mid.ts': 'export const X = 1;\n' }));
    delete (fs as { realPath?: unknown }).realPath;
    expect(await originsFor({}, "import { X } from './src/mid.ts';\nX();\n", fs)).toEqual(
      new Map([['src/mid.ts', origin(['X'])]]),
    );
  });

  it('reads each file once across bindings and unresolved re-exports', async () => {
    const origins = await originsFor(
      {
        'src/all.ts':
          'export const A = 1;\nexport const B = 2;\n' +
          "export { Missing } from './missing.ts';\n" +
          "export { Other } from './other.ts';\n",
      },
      "import { A, B } from './src/all.ts';\nA();\nB();\n",
    );
    expect(origins).toEqual(new Map([['src/all.ts', origin(['A', 'B'])]]));
  });

  it('adds nothing for an unparsable export-star target', async () => {
    const origins = await originsFor(
      {
        'src/all.ts': "export * from './broken.ts';\n",
        'src/broken.ts': 'export const = ;\n',
      },
      "import { X } from './src/all.ts';\nX();\n",
    );
    expect(origins).toEqual(new Map([['src/all.ts', origin(['X'])]]));
  });

  it('memoizes resolution and stops after 256 follow visits', async () => {
    const files: Record<string, string> = {};
    const allReexports: string[] = [];
    const hubStars: string[] = [];
    const leafDeclarations: string[] = [];
    for (let index = 0; index < 1000; index++) {
      allReexports.push(`export { X${index} as Y${index} } from './hub.ts';`);
      hubStars.push("export * from './leaf.ts';");
      leafDeclarations.push(`export const X${index} = ${index};`);
    }
    files['src/all.ts'] = `${allReexports.join('\n')}\n`;
    files['src/hub.ts'] = `${hubStars.join('\n')}\n`;
    files['src/leaf.ts'] = `${leafDeclarations.join('\n')}\n`;

    const base = createFakeFs(seed(files));
    const statCounts = new Map<string, number>();
    const fs: IFileSystem = {
      ...base,
      stat: (path: string) => {
        statCounts.set(path, (statCounts.get(path) ?? 0) + 1);
        return base.stat(path);
      },
    };
    const origins = await originsFor(
      {},
      "import * as all from './src/all.ts';\nObject.values(all);\n",
      fs,
    );

    expect([...statCounts.keys()].sort()).toEqual([
      '/app/src/all.ts',
      '/app/src/hub.ts',
      '/app/src/leaf.ts',
    ]);
    // Once to resolve each path, and once more by the bounded read of a parsed file.
    expect(Object.fromEntries(statCounts)).toEqual({
      '/app/src/all.ts': 2,
      '/app/src/hub.ts': 2,
      '/app/src/leaf.ts': 2,
    });
    expect(origins.get('src/all.ts')).toEqual(origin([], true));
    expect(origins.get('src/hub.ts')?.names.has('X0')).toBe(true);
    expect(origins.get('src/hub.ts')?.names.has('X127')).toBe(true);
    expect(origins.get('src/hub.ts')?.names.has('X128')).toBe(false);
    expect(origins.get('src/leaf.ts')?.names.has('X0')).toBe(true);
    expect(origins.get('src/leaf.ts')?.names.has('X126')).toBe(true);
    expect(origins.get('src/leaf.ts')?.names.has('X127')).toBe(false);
  }, 20_000);

  it('revisits a pair reached at a smaller depth', async () => {
    const files: Record<string, string> = {
      'src/entry.ts': "export * from './long1.ts';\nexport { X } from './shared.ts';\n",
      'src/shared.ts': "export { X } from './mid.ts';\n",
      'src/mid.ts': "export { X } from './artifact.ts';\n",
      'src/artifact.ts': 'export const X = 1;\n',
    };
    for (let index = 1; index <= 6; index++) {
      const next = index === 6 ? 'shared' : `long${index + 1}`;
      files[`src/long${index}.ts`] = `export * from './${next}.ts';\n`;
    }
    const origins = await originsFor(files, "import { X } from './src/entry.ts';\nX();\n");
    expect(origins.get('src/artifact.ts')).toEqual(origin(['X']));
  });

  it('stops after 1,024 filesystem lookups and resolves every direct import first', async () => {
    const stars = Array.from(
      { length: 2000 },
      (_, index) => `export * from './gone${index}.ts';\n`,
    );
    const base = createFakeFs(
      seed({
        'src/all.ts': stars.join(''),
        'src/late.ts': 'export default function Late() {}\n',
      }),
    );
    let stats = 0;
    const fs: IFileSystem = {
      ...base,
      stat: (path: string) => {
        stats++;
        return base.stat(path);
      },
    };
    const origins = await originsFor(
      {},
      "import { X } from './src/all.ts';\nimport Late from './src/late.ts';\nX();\nLate();\n",
      fs,
    );
    expect(origins.get('src/late.ts')).toEqual(origin(['default']));
    // Lookups are capped at 1,024; the bounded read of each parsed file stats it once more.
    expect(stats).toBeLessThanOrEqual(1024 + 2);
  }, 20_000);

  it('resolves each real path once however many specifiers spell the file', async () => {
    const spellings = Array.from(
      { length: 50 },
      (_, index) => `export { X as Y${index} } from './${'sub/../'.repeat(index % 5)}leaf.ts';\n`,
    );
    const base = createFakeFs(
      seed({ 'src/all.ts': spellings.join(''), 'src/leaf.ts': 'export const X = 1;\n' }),
    );
    const realPaths = new Map<string, number>();
    const fs: IFileSystem = {
      ...base,
      realPath: (path: string) => {
        realPaths.set(path, (realPaths.get(path) ?? 0) + 1);
        return base.realPath!(path);
      },
    };
    await originsFor({}, "import * as all from './src/all.ts';\nObject.values(all);\n", fs);
    // The 50 lines hold five distinct specifiers for leaf.ts; repeats hit the specifier memo.
    // Each real-path check resolves the root and the target. With the real-path memo that
    // happens once per distinct file at resolution, and once more in the bounded read of each
    // parsed file (this fake has no readRegularFile): 8 calls, 2 of them for leaf.ts. Without
    // it, leaf.ts alone is resolved once per specifier.
    const total = [...realPaths.values()].reduce((sum, count) => sum + count, 0);
    expect(total).toBeLessThanOrEqual(8);
    expect(realPaths.get('/app/src/leaf.ts')).toBeLessThanOrEqual(2);
  });

  it('reads a followed file through readRegularFile at its real path, refusing on failure', async () => {
    const base = createFakeFs(
      seed({
        'src/all.ts': "export { X } from './alias.ts';\nexport { Y } from './other.ts';\n",
        'src/alias.ts': '',
        'src/real.ts': "export { X } from './deeper.ts';\n",
        'src/deeper.ts': 'export const X = 1;\n',
        'src/other.ts': "export { Y } from './beyond.ts';\n",
        'src/beyond.ts': 'export const Y = 1;\n',
      }),
    );
    const opened: [string, number][] = [];
    const fs = {
      ...base,
      // alias.ts is an in-project link to real.ts; nothing else is linked.
      realPath: (path: string) =>
        path === '/app/src/alias.ts' ? Promise.resolve('/app/src/real.ts') : base.realPath!(path),
      readFile: () => Promise.reject(new Error('readFile must not be used')),
      readRegularFile: async (path: string, maxBytes: number) => {
        opened.push([path, maxBytes]);
        if (path === '/app/src/alias.ts') throw new Error('is a symbolic link');
        if (path === '/app/src/other.ts') throw new Error('expected a regular file at most 1 MiB');
        return await base.readFile(path);
      },
    };
    const origins = await originsFor({}, "import { X, Y } from './src/all.ts';\nX();\nY();\n", fs);
    // The link is opened at its real path, so its re-export is followed.
    expect(opened).toContainEqual(['/app/src/real.ts', MAX_EXISTING_FILE_BYTES]);
    expect(opened.map(([path]) => path)).not.toContain('/app/src/alias.ts');
    expect(origins.get('src/deeper.ts')).toEqual(origin(['X']));
    // A refused read records the file itself and nothing past it.
    expect(origins.get('src/other.ts')).toEqual(origin(['Y']));
    expect(origins.has('src/beyond.ts')).toBe(false);
  });

  it('reuses one pass per root and config source on a shared filesystem only', async () => {
    const base = createFakeFs(
      seed({
        'src/all.ts': "export { X } from './leaf.ts';\n",
        'src/leaf.ts': 'export const X = 1;\n',
      }),
    );
    let reads = 0;
    const fs: IFileSystem = {
      ...base,
      readFile: (path: string) => {
        reads++;
        return base.readFile(path);
      },
    };
    const config = "import { X } from './src/all.ts';\nX();\n";
    await originsFor({}, config, fs);
    await originsFor({}, config, fs);
    expect(reads).toBe(4);
    shareImportOrigins(fs);
    shareImportOrigins(fs);
    reads = 0;
    const first = await originsFor({}, config, fs);
    expect(await originsFor({}, config, fs)).toBe(first);
    expect(reads).toBe(2);
    await originsFor({}, `${config}// changed\n`, fs);
    expect(reads).toBe(4);
  });

  it.each([
    ['its stat', 1024],
    ['its real-path check', 1023],
  ])(
    'leaves a direct import unresolved once the lookups run out before %s',
    async (_label, missing) => {
      const lines = Array.from(
        { length: missing },
        (_, index) => `import * as g${index} from './gone${index}.ts';\nuse(g${index});\n`,
      );
      const origins = await originsFor(
        { 'src/real.ts': 'export const X = 1;\n' },
        `${lines.join('')}import { X } from './src/real.ts';\nX();\n`,
      );
      expect(origins.has('src/real.ts')).toBe(false);
    },
    20_000,
  );

  it('adds nothing for a missing namespace re-export target', async () => {
    const origins = await originsFor(
      { 'src/all.ts': "export * from './gone.ts';\n" },
      "import * as all from './src/all.ts';\nObject.values(all);\n",
    );
    expect(origins).toEqual(new Map([['src/all.ts', origin([], true)]]));
  });

  it('opens a followed file at the native path realPath answers', async () => {
    // A Windows-shaped filesystem: realPath answers C:\\proj\\…, and only that form opens.
    const base = createFakeFs(
      seed({
        'src/all.ts': "export { X } from './leaf.ts';\n",
        'src/leaf.ts': "export { X } from './deeper.ts';\n",
        'src/deeper.ts': 'export const X = 1;\n',
      }),
    );
    const toNative = (path: string): string =>
      path === DIR ? 'C:\\proj' : `C:\\proj${path.slice(DIR.length).replaceAll('/', '\\')}`;
    const fromNative = (path: string): string =>
      `${DIR}${path.slice('C:\\proj'.length).replaceAll('\\', '/')}`;
    const opened: string[] = [];
    const fs = {
      ...base,
      realPath: async (path: string) => toNative(await base.realPath!(path)),
      readFile: () => Promise.reject(new Error('readFile must not be used')),
      readRegularFile: async (path: string) => {
        opened.push(path);
        if (!path.startsWith('C:\\proj\\')) throw new Error(`cannot open ${path}`);
        return await base.readFile(fromNative(path));
      },
    };
    const origins = await originsFor({}, "import { X } from './src/all.ts';\nX();\n", fs);
    expect(opened).toEqual([
      'C:\\proj\\src\\all.ts',
      'C:\\proj\\src\\leaf.ts',
      'C:\\proj\\src\\deeper.ts',
    ]);
    expect(origins.get('src/deeper.ts')).toEqual(origin(['X']));
  });

  it('refuses a read whose real path changed since resolution', async () => {
    const base = createFakeFs(
      seed({
        'src/all.ts': "export { X } from './leaf.ts';\n",
        'src/leaf.ts': 'export const X = 1;\n',
      }),
    );
    const calls = new Map<string, number>();
    const opened: string[] = [];
    const fs = {
      ...base,
      // The second answer for all.ts (at read time) points elsewhere in the project.
      realPath: (path: string) => {
        const count = (calls.get(path) ?? 0) + 1;
        calls.set(path, count);
        return path === '/app/src/all.ts' && count === 2
          ? Promise.resolve('/app/src/leaf.ts')
          : base.realPath!(path);
      },
      readRegularFile: async (path: string) => {
        opened.push(path);
        return await base.readFile(path);
      },
    };
    const origins = await originsFor({}, "import { X } from './src/all.ts';\nX();\n", fs);
    expect(opened).not.toContain('/app/src/all.ts');
    expect(opened).not.toContain('/app/src/leaf.ts');
    expect(origins.has('src/leaf.ts')).toBe(false);
  });

  it('opens the project path through readRegularFile when the filesystem cannot resolve links', async () => {
    const base = createFakeFs(
      seed({
        'src/all.ts': "export { X } from './leaf.ts';\n",
        'src/leaf.ts': 'export const X = 1;\n',
      }),
    );
    const opened: string[] = [];
    const fs = {
      ...base,
      readRegularFile: async (path: string) => {
        opened.push(path);
        return await base.readFile(path);
      },
    };
    delete (fs as { realPath?: unknown }).realPath;
    const origins = await originsFor({}, "import { X } from './src/all.ts';\nX();\n", fs);
    expect(opened).toEqual(['/app/src/all.ts', '/app/src/leaf.ts']);
    expect(origins.get('src/leaf.ts')).toEqual(origin(['X']));
  });

  it('runs no read-time lookup once resolution has spent the last one', async () => {
    // all.ts costs 2 lookups to resolve and 1 to read; each missing star costs 1; leaf.ts costs 2
    // to resolve. Around the boundary, leaf.ts resolves on the last lookup and must not be read.
    for (let missing = 1015; missing <= 1022; missing++) {
      const stars = Array.from(
        { length: missing },
        (_, index) => `export * from './gone${index}.ts';\n`,
      );
      const base = createFakeFs(
        seed({
          'src/all.ts': `${stars.join('')}export * from './leaf.ts';\n`,
          'src/leaf.ts': 'export const X = 1;\n',
        }),
      );
      let lookups = 0;
      const fs = {
        ...base,
        stat: (path: string) => {
          lookups++;
          return base.stat(path);
        },
        realPath: (path: string) => {
          if (path !== DIR) lookups++;
          return base.realPath!(path);
        },
        readRegularFile: async (path: string) => await base.readFile(path),
      };
      await originsFor({}, "import { X } from './src/all.ts';\nX();\n", fs);
      expect([missing, lookups <= 1024]).toEqual([missing, true]);
    }
  }, 60_000);
});
