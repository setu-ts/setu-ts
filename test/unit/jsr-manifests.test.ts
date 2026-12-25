import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DENO_NODE_TYPES,
  JsrManifestError,
  SHARED_COMPILER_OPTIONS,
  STAGING_MARKER,
  clearStagingTree,
  generateJsrTree,
  jsrCompilerOptions,
  jsrExports,
  jsrImports,
  jsrInclude,
  jsrManifest,
  main,
  sourceExport,
} from '../../scripts/jsr-manifests.ts';
import { PUBLISHED_PACKAGES } from '../../scripts/release-packages.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const temps: string[] = [];

async function temp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'jsr-manifests-'));
  temps.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A two-member fixture workspace: `common` and `kernel`, kernel importing common. */
async function fixture(): Promise<string> {
  const root = await temp();
  await writeFile(
    join(root, 'tsconfig.base.json'),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        exactOptionalPropertyTypes: true,
        lib: ['es2024', 'dom'],
        types: ['node'],
        composite: true,
        declaration: true,
      },
    }),
  );
  const member = async (dir: string, manifest: object, sources: Record<string, string>) => {
    await mkdir(join(root, dir, 'src'), { recursive: true });
    await writeFile(join(root, dir, 'package.json'), JSON.stringify(manifest));
    await writeFile(join(root, dir, 'README.md'), `# ${dir}\n`);
    for (const [file, text] of Object.entries(sources)) {
      await mkdir(join(root, dir, 'src', file, '..'), { recursive: true });
      await writeFile(join(root, dir, 'src', file), text);
    }
  };
  await member(
    'packages/common',
    {
      name: '@setu-ts/common',
      license: 'MIT',
      files: ['dist', 'src', 'README.md', 'LICENSE'],
      exports: {
        '.': { types: './dist/index.d.ts', default: './dist/index.js' },
        './extra': { types: './dist/sub/extra.d.ts', default: './dist/sub/extra.js' },
      },
    },
    { 'index.ts': 'export const a = 1;\n', 'sub/extra.ts': 'export const b = 2;\n' },
  );
  await member(
    'packages/kernel',
    {
      name: '@setu-ts/kernel',
      exports: { '.': { default: './dist/index.js' } },
      dependencies: { '@setu-ts/common': 'workspace:^', hono: '^4.12.30' },
      peerDependencies: { ioredis: '^5.0.0', hono: '^4.0.0' },
    },
    { 'index.ts': "export * from '@setu-ts/common';\n" },
  );
  return root;
}

describe('sourceExport and jsrExports', () => {
  it('maps a built target to its source file', () => {
    expect(sourceExport('packages/x', './dist/a/b.js')).toBe('./src/a/b.ts');
  });

  it('refuses a target outside dist or not .js, naming the member', () => {
    expect(() => sourceExport('packages/x', './lib/a.js')).toThrow(
      'packages/x: export target ./lib/a.js is not ./dist/<path>.js',
    );
    expect(() => sourceExport('packages/x', './dist/a.d.ts')).toThrow(JsrManifestError);
  });

  it('collapses a lone "." to a string and keeps subpaths as a map', () => {
    expect(jsrExports('p', { '.': { default: './dist/index.js' } })).toBe('./src/index.ts');
    expect(jsrExports('p', './dist/index.js')).toBe('./src/index.ts');
    expect(
      jsrExports('p', { '.': './dist/index.js', './w': { default: './dist/w/index.js' } }),
    ).toEqual({ '.': './src/index.ts', './w': './src/w/index.ts' });
    expect(jsrExports('p', { './only': './dist/only.js' })).toEqual({
      './only': './src/only.ts',
    });
  });

  it('refuses missing exports and an entry with no runtime target', () => {
    expect(() => jsrExports('p', undefined)).toThrow('p: package.json has no exports');
    expect(() => jsrExports('p', {})).toThrow('p: package.json has no exports');
    expect(() => jsrExports('p', { '.': { types: './dist/index.d.ts' } })).toThrow(
      'export . has no string or "default" target',
    );
    expect(() => jsrExports('p', { '.': null })).toThrow('export . has no string');
  });
});

describe('jsrImports', () => {
  it('maps workspace packages to jsr: and every dependency and peer to npm:', () => {
    expect(
      jsrImports(
        'p',
        {
          dependencies: { '@setu-ts/common': 'workspace:^', hono: '^4.12.30' },
          peerDependencies: { ioredis: '5.x', hono: '^4.0.0' },
        },
        '1.2.3',
      ),
    ).toEqual({
      '@setu-ts/common': 'jsr:@setu-ts/common@^1.2.3',
      hono: 'npm:hono@^4.12.30',
      ioredis: 'npm:ioredis@5.x',
    });
    expect(jsrImports('p', {}, '1.2.3')).toEqual({});
  });

  it('refuses a non-workspace framework dependency and a protocol range', () => {
    expect(() =>
      jsrImports('p', { dependencies: { '@setu-ts/common': '^1.0.0' } }, '1.0.0'),
    ).toThrow('p: @setu-ts/common is not a workspace dependency (^1.0.0)');
    expect(() => jsrImports('p', { dependencies: { x: 'file:../x' } }, '1.0.0')).toThrow(
      'p: x has a protocol range JSR cannot map (file:../x)',
    );
  });

  // Deno refuses each of these in an `npm:` specifier.
  const REFUSED_RANGES = [
    '>=1.30.0 <4.0.0',
    '>=1.30.0',
    '<4',
    '^1.30.0 || ^2.0.0',
    '1 - 3',
    '=1.2.3',
  ];
  const ACCEPTED_RANGES = ['^3.1.2', '~1.10.0', '6.x', '^5', '0.45.2', '*'];

  it('writes the devDependency range where a specifier cannot hold the peer range', () => {
    for (const range of REFUSED_RANGES) {
      expect(
        jsrImports(
          'p',
          { peerDependencies: { x: range }, devDependencies: { x: '^3.1.2' } },
          '1.0.0',
        ),
        range,
      ).toEqual({ x: 'npm:x@^3.1.2' });
    }
    for (const range of ACCEPTED_RANGES) {
      expect(
        jsrImports('p', { peerDependencies: { x: range }, devDependencies: { x: '^9' } }, '1.0.0'),
        range,
      ).toEqual({ x: `npm:x@${range}` });
    }
  });

  it('refuses such a range when no devDependency range can stand in for it', () => {
    for (const devDependencies of [{}, { x: '>=2' }, { x: 'npm:y@^1' }]) {
      expect(() =>
        jsrImports('p', { peerDependencies: { x: '>=1 <3' }, devDependencies }, '1.0.0'),
      ).toThrow('p: x has a range no npm: specifier can hold (>=1 <3)');
    }
    expect(() => jsrImports('p', { dependencies: { x: '>=1 <3' } }, '1.0.0')).toThrow(
      'p: x has a range no npm: specifier can hold (>=1 <3)',
    );
  });
});

describe('jsrInclude, jsrCompilerOptions and jsrManifest', () => {
  it('drops dist and globs directories', () => {
    expect(jsrInclude(['dist', 'src', 'README.md', 'skills'], (e) => e !== 'README.md')).toEqual([
      'src/**',
      'README.md',
      'skills/**',
    ]);
  });

  it('takes only the shared options and appends deno.ns once', () => {
    const options = jsrCompilerOptions({
      strict: true,
      composite: true,
      lib: ['es2024', 'deno.ns'],
      types: ['node'],
    });
    expect(options).toEqual({
      strict: true,
      types: [DENO_NODE_TYPES],
      lib: ['es2024', 'deno.ns'],
    });
    expect(jsrCompilerOptions({ types: ['bun', 'node'] })['types']).toEqual([
      'bun',
      'npm:@types/node',
    ]);
    expect(jsrCompilerOptions({})).toEqual({ lib: ['deno.ns'] });
    expect(SHARED_COMPILER_OPTIONS).toContain('exactOptionalPropertyTypes');
  });

  it('builds a manifest and refuses a name outside the scope', () => {
    expect(
      jsrManifest('p', { name: '@setu-ts/x', exports: './dist/index.js' }, '2.0.0', () => true),
    ).toEqual({
      name: '@setu-ts/x',
      version: '2.0.0',
      license: 'MIT',
      exports: './src/index.ts',
      imports: {},
      publish: { include: ['src/**'] },
    });
    expect(() => jsrManifest('p', { name: 'x' }, '1.0.0', () => true)).toThrow(
      'p: name x is not in the @setu-ts scope',
    );
    expect(() => jsrManifest('p', {}, '1.0.0', () => true)).toThrow('name undefined');
  });
});

describe('generateJsrTree', () => {
  it('stages each member with its manifest and writes the workspace root', async () => {
    const root = await fixture();
    const out = join(root, '.tmp/jsr');
    // An earlier staging tree is replaced, stale files included.
    await mkdir(join(out, 'stale'), { recursive: true });
    await writeFile(join(out, 'stale/x'), 'old');
    await writeFile(join(out, STAGING_MARKER), '');
    const members = await generateJsrTree(root, '0.14.0', out, [
      'packages/common',
      'packages/kernel',
    ]);
    expect(members).toEqual(['packages/common', 'packages/kernel']);
    const workspace = JSON.parse(await readFile(join(out, 'deno.json'), 'utf8'));
    expect(workspace).toEqual({
      workspace: ['./packages/common', './packages/kernel'],
      compilerOptions: {
        strict: true,
        exactOptionalPropertyTypes: true,
        types: ['npm:@types/node'],
        lib: ['es2024', 'dom', 'deno.ns'],
      },
    });
    const common = JSON.parse(await readFile(join(out, 'packages/common/deno.json'), 'utf8'));
    expect(common).toEqual({
      name: '@setu-ts/common',
      version: '0.14.0',
      license: 'MIT',
      exports: { '.': './src/index.ts', './extra': './src/sub/extra.ts' },
      imports: {},
      // LICENSE is listed but absent, so it is not included.
      publish: { include: ['src/**', 'README.md'] },
    });
    const kernel = JSON.parse(await readFile(join(out, 'packages/kernel/deno.json'), 'utf8'));
    expect(kernel.imports).toEqual({
      '@setu-ts/common': 'jsr:@setu-ts/common@^0.14.0',
      hono: 'npm:hono@^4.12.30',
      ioredis: 'npm:ioredis@^5.0.0',
    });
    expect(kernel.publish.include).toEqual(['src/**']);
    expect(await readFile(join(out, 'packages/common/src/sub/extra.ts'), 'utf8')).toBe(
      'export const b = 2;\n',
    );
    await expect(readFile(join(out, 'stale/x'), 'utf8')).rejects.toThrow();
  });

  it('replaces the partial tree a failed run left behind', async () => {
    const root = await fixture();
    const out = join(root, '.tmp/jsr');
    const extra = join(root, 'packages/common/src/sub/extra.ts');
    const source = await readFile(extra, 'utf8');
    await rm(extra);
    const members = ['packages/kernel', 'packages/common'];
    await expect(generateJsrTree(root, '0.14.0', out, members)).rejects.toThrow(
      'export source ./src/sub/extra.ts does not exist',
    );
    // kernel was staged before common failed, and no root deno.json was written.
    expect(await readFile(join(out, 'packages/kernel/deno.json'), 'utf8')).toContain('kernel');
    await expect(readFile(join(out, 'deno.json'), 'utf8')).rejects.toThrow();
    await writeFile(extra, source);
    expect(await generateJsrTree(root, '0.14.0', out, members)).toEqual(members);
  });

  it('refuses an export whose source file does not exist, and a bad version', async () => {
    const root = await fixture();
    await rm(join(root, 'packages/common/src/sub/extra.ts'));
    await expect(
      generateJsrTree(root, '0.14.0', join(root, 'out'), ['packages/common']),
    ).rejects.toThrow('packages/common: export source ./src/sub/extra.ts does not exist');
    await expect(generateJsrTree(root, 'v0.14', join(root, 'out'), [])).rejects.toThrow(
      'Not a release version: v0.14',
    );
  });

  it('refuses a files entry that leaves its package, copying nothing outside', async () => {
    const root = await fixture();
    const path = join(root, 'packages/common/package.json');
    const manifest = JSON.parse(await readFile(path, 'utf8')) as { files: string[] };
    for (const entry of ['../../secret', '/etc', 'src\\..\\..\\x']) {
      await writeFile(path, JSON.stringify({ ...manifest, files: ['src', entry] }));
      await expect(
        generateJsrTree(root, '0.14.0', join(root, 'out'), ['packages/common']),
      ).rejects.toThrow(`packages/common: files entry ${entry} leaves the package`);
    }
  });

  it('stages every published package of the real repository', async () => {
    const out = await temp();
    const members = await generateJsrTree(ROOT, '9.9.9', out);
    expect(members).toEqual(PUBLISHED_PACKAGES);
    for (const dir of PUBLISHED_PACKAGES) {
      const manifest = JSON.parse(await readFile(join(out, dir, 'deno.json'), 'utf8'));
      expect(manifest.name).toBe(`@setu-ts/${dir.split('/').at(-1)!}`);
      expect(manifest.version).toBe('9.9.9');
      for (const specifier of Object.values<string>(manifest.imports)) {
        expect(specifier, dir).toMatch(/^(?:npm|jsr):[^\s<>=|]+$/);
      }
    }
  }, 60_000);
});

describe('clearStagingTree', () => {
  it('accepts an absent or empty directory and refuses one that is not a staging tree', async () => {
    const dir = await temp();
    await clearStagingTree(join(dir, 'absent'));
    await mkdir(join(dir, 'empty'));
    await clearStagingTree(join(dir, 'empty'));
    for (const [name, manifest] of [
      ['checkout', undefined],
      // Another Deno workspace root is not this script's output.
      ['workspace', JSON.stringify({ workspace: ['./a'] })],
    ] as const) {
      const target = join(dir, name);
      await mkdir(target);
      await writeFile(join(target, 'keep.txt'), 'work');
      if (manifest !== undefined) await writeFile(join(target, 'deno.json'), manifest);
      await expect(clearStagingTree(target)).rejects.toThrow(
        `Refusing to replace ${target}: it is not empty and not a JSR staging tree`,
      );
      expect(await readFile(join(target, 'keep.txt'), 'utf8')).toBe('work');
    }
  });
});

describe('main', () => {
  it('prints usage for a missing version, a missing value, or an unknown argument', async () => {
    for (const argv of [
      [],
      ['--out', 'x'],
      ['1.0.0', '--out'],
      ['1.0.0', '--root'],
      ['1.0.0', '--dry_run'],
      ['1.0.0', '2.0.0'],
    ]) {
      expect(await main(argv, ROOT), argv.join(' ')).toBe(2);
    }
  });

  it('fails on a tree it cannot stage', async () => {
    const root = await temp();
    expect(await main(['1.0.0', '--root', root, '--out', join(root, 'o')], ROOT)).toBe(1);
  });

  it('stages a tree given by --root, relative to the working directory', async () => {
    // The backfill stages a tag's tree this way; the real list needs a real tree.
    const out = await temp();
    const code = await main(['9.9.8', '--root', '.', '--out', join(out, 'jsr')], ROOT);
    expect(code).toBe(0);
    const kernel = JSON.parse(await readFile(join(out, 'jsr/packages/kernel/deno.json'), 'utf8'));
    expect(kernel.version).toBe('9.9.8');
    expect(kernel.imports['@setu-ts/common']).toBe('jsr:@setu-ts/common@^9.9.8');
    const workspace = JSON.parse(await readFile(join(out, 'jsr/deno.json'), 'utf8'));
    expect(workspace.workspace).toEqual(PUBLISHED_PACKAGES.map((dir) => `./${dir}`));
  }, 60_000);
});
