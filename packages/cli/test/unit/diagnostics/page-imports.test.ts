/**
 * `setu.E017` page-kernel-value-import (M130 §3.7). The accepted and refused
 * shapes are a data table, so the module comment cannot claim a set the scanner
 * does not implement.
 *
 * @module
 */
import * as nodeFs from 'node:fs/promises';
import { resolve } from 'node:path';
import { transform } from 'esbuild';
import { describe, expect, it, vi } from 'vitest';
import { createNodeRuntimeServices } from '@setu-ts/runtime';
import { tempDir } from '../../../../../test/node-helpers.ts';
import {
  lineLocator,
  MAX_FINDINGS_PER_SHARED_FILE,
  BROWSER_SAFE_SUBPATHS,
  globReachesKernel,
  MAX_SHARED_FILES,
  sharedBareAllowed,
  kernelTarget,
  scanPageImports,
  scanPageSource,
  SharedLoads,
  type PageImportReason,
} from '../../../src/diagnostics/page-imports.ts';
import { createFakeFs } from '../../fixtures/fake-fs.ts';
import { SOURCE_LEXER_MAX_BYTES } from '../../../src/utils/import-specifiers.ts';
import { SILENCED_WARNINGS } from '../../../src/utils/esbuild-guard.ts';

// Pass-through, so a test can count how often a scan runs esbuild.
vi.mock('esbuild', async (importOriginal) => {
  const actual = await importOriginal<typeof import('esbuild')>();
  return { ...actual, transform: vi.fn(actual.transform) };
});

const PAGE = 'app/routes/_app/products._index.tsx';

it('V12-130 skips React Router server-only files while refusing neighbouring page names', async () => {
  const skipped = [
    'app/server/i18n.server.ts',
    'app/x.server.tsx',
    'app/.server/db.ts',
    'app/routes/.server/a/b.ts',
    'app/y.server.mts',
    'app/z.server.cjsx',
  ];
  const refused = [
    'app/serverless.ts',
    'app/x.servers.ts',
    'app/server/i18n.ts',
    'app/x.server/index.ts',
    'app/components.server.ts/ui.ts',
  ];
  const fs = createFakeFs(
    Object.fromEntries(
      [...skipped, ...refused].map((path) => [`/p/${path}`, "import { x } from '~kernel/x.ts';"]),
    ),
  );
  const scan = await scanPageImports(fs, '/p');
  expect(scan.unreadable).toEqual([]);
  expect(scan.violations.map((v) => v.path)).toEqual([...refused].sort());
});

/** Shapes a page may write: nothing is reported. */
const ACCEPTED: readonly (readonly [label: string, source: string])[] = [
  ['type import', "import type { Product } from '~kernel/modules/products/products.types.ts';"],
  ['export type', "export type { Product } from '~kernel/modules/products/products.types.ts';"],
  ['token module', "import { PRODUCTS } from '~kernel/modules/products/products.token.ts';"],
  ['page alias', "import { Card } from '~/components/ui/card.tsx';"],
  // Review finding 7: the bundler and Node/Bun type-checking resolve these to the token file.
  [
    'an extensionless token module',
    "import { PRODUCTS } from '~kernel/modules/products/products.token';",
  ],
  ['a .js token module', "import { PRODUCTS } from '~kernel/modules/products/products.token.js';"],
  [
    'a token module reached through the page alias',
    "import { PRODUCTS } from '~/../src/modules/products/products.token.ts';",
  ],
  ['a glob inside app', "const pages = import.meta.glob('./*.tsx');"],
  ['a glob over app through the page alias', "const all = import.meta.glob('~/routes/**/*.tsx');"],
  // Re-audit R-3: mentions of a glob in text, and exclusion-only patterns, are not reaches.
  ['a string mentioning import.meta.glob', 'const tip = "use import.meta.glob(x) carefully";'],
  [
    'JSX text mentioning import.meta.glob',
    "export default function P() {\n  return <p>import.meta.glob('/src/**') is refused</p>;\n}",
  ],
  ['an exclusion pattern over src/', "const pages = import.meta.glob(['./*.tsx', '!/src/**']);"],
  [
    'an eager glob picking the default export',
    "const pages = import.meta.glob('./*.tsx', { eager: true, import: 'default' });",
  ],
  [
    'a glob with a base inside app',
    "const parts = import.meta.glob('./*.tsx', { base: './parts' });",
  ],
  ['framework package', "import { getService } from '@setu-ts/react-router-plugin';"],
  ['relative inside app', "import { requireUser } from '../../server/require-user.server.ts';"],
  [
    'multi-line type import',
    "import type {\n  Product,\n  ProductInput,\n} from '~kernel/modules/products/products.types.ts';",
  ],
  ['a comment naming the kernel', "// import { x } from '~kernel/modules/a/a.service.ts';"],
  ['a block comment', "/* import { x } from '~kernel/modules/a/a.service.ts'; */"],
  ['a string that is not a specifier', 'const hint = "from \'~kernel/modules/a/a.service.ts\'";'],
  [
    'JSX text with an apostrophe beside a type import',
    "import type { A } from '~kernel/modules/a/a.types.ts';\nexport default function P() {\n  return <p>It's here — don't worry</p>;\n}",
  ],
];

/** Shapes a page may not write, with the reason and line each is reported on. */
const REFUSED: readonly (readonly [
  label: string,
  source: string,
  reason: PageImportReason,
  line: number,
  specifier: string,
])[] = [
  [
    'value import of a service',
    "import { productsService } from '~kernel/modules/products/products.service.ts';",
    'value-import',
    1,
    '~kernel/modules/products/products.service.ts',
  ],
  [
    'inline all-type braces',
    "import { type Product } from '~kernel/modules/products/products.types.ts';",
    'inline-type-only',
    1,
    '~kernel/modules/products/products.types.ts',
  ],
  [
    'mixed default and type binding',
    "import x, { type Y } from '~kernel/modules/products/products.service.ts';",
    'value-import',
    1,
    '~kernel/modules/products/products.service.ts',
  ],
  [
    'a token file outside a module, reached through a dot segment',
    "import { X } from '~kernel/modules/../shared.token.ts';",
    'value-import',
    1,
    '~kernel/modules/../shared.token.ts',
  ],
  [
    'export star, token module included',
    "export * from '~kernel/modules/products/products.token.ts';",
    'export-star',
    1,
    '~kernel/modules/products/products.token.ts',
  ],
  [
    'dynamic import',
    "const mod = await import('~kernel/modules/products/products.service.ts');",
    'dynamic',
    1,
    '~kernel/modules/products/products.service.ts',
  ],
  [
    'relative path into src/',
    "import { productsService } from '../../../src/modules/products/products.service.ts';",
    'value-import',
    1,
    '../../../src/modules/products/products.service.ts',
  ],
  [
    'side-effect import',
    "import '~kernel/modules/products/products.service.ts';",
    'value-import',
    1,
    '~kernel/modules/products/products.service.ts',
  ],
  [
    'value import in a TSX page with JSX text',
    "import type { A } from '~kernel/modules/a/a.types.ts';\nimport { aService } from '~kernel/modules/a/a.service.ts';\nexport default function P() {\n  return <p>It's {String(aService)}</p>;\n}",
    'value-import',
    2,
    '~kernel/modules/a/a.service.ts',
  ],
  [
    'value import on a later line, after a comment',
    "// header\nimport type { A } from '~kernel/modules/a/a.types.ts';\n\nimport {\n  aService,\n} from '~kernel/modules/a/a.service.ts';",
    'value-import',
    6,
    '~kernel/modules/a/a.service.ts',
  ],
  // The security audit's bypasses (M130): every spelling the bundler resolves.
  [
    'the page alias climbing into src/',
    "import { productsService } from '~/../src/modules/products/products.service.ts';",
    'value-import',
    1,
    '~/../src/modules/products/products.service.ts',
  ],
  [
    'a root-absolute path into src/',
    "import { productsService } from '/src/modules/products/products.service.ts';",
    'value-import',
    1,
    '/src/modules/products/products.service.ts',
  ],
  [
    'a query suffix dressing a service as a token',
    "import { productsService } from '~kernel/modules/products/products.service.ts?x=.token.ts';",
    'value-import',
    1,
    '~kernel/modules/products/products.service.ts?x=.token.ts',
  ],
  [
    'a hash suffix dressing a service as a token',
    "import { productsService } from '~kernel/modules/products/products.service.ts#.token.ts';",
    'value-import',
    1,
    '~kernel/modules/products/products.service.ts#.token.ts',
  ],
  [
    'a kernel alias climbing out of src/',
    "import config from '~kernel/../setu.config.ts';",
    'value-import',
    1,
    '~kernel/../setu.config.ts',
  ],
  [
    'an eager glob over the services',
    "const services = import.meta.glob('/src/modules/*/*.service.ts', { eager: true });",
    'glob',
    1,
    '/src/modules/*/*.service.ts',
  ],
  [
    'a glob from above the project root of app/',
    "// first\nconst all = import.meta.glob('../../../**/*.ts');",
    'glob',
    2,
    '../../../**/*.ts',
  ],
  [
    'an array glob with one pattern into src/',
    "const mods = import.meta.glob(['./*.tsx', '~kernel/**/*.ts']);",
    'glob',
    1,
    '~kernel/**/*.ts',
  ],
  // Re-audit R-1: the glob's base option anchors relative patterns.
  [
    'a glob anchored in src/ by a root-absolute base',
    "const s = import.meta.glob('./**/*.service.ts', { eager: true, base: '/src/modules' });",
    'glob',
    1,
    './**/*.service.ts',
  ],
  [
    'a glob anchored in src/ by a relative base',
    "const s = import.meta.glob('./**/*.ts', { base: '../../../src/modules' });",
    'glob',
    1,
    './**/*.ts',
  ],
  // Re-audit N-1, N-2, N-4: globs are read from tokens, not from masked text.
  [
    'a glob after a regex literal holding a quote',
    "const re = /'/;\nconst s = import.meta.glob('/src/modules/*/*.service.ts', { eager: true });",
    'glob',
    2,
    '/src/modules/*/*.service.ts',
  ],
  [
    'a glob inside a template substitution',
    "const t = `${Object.keys(import.meta.glob('/src/modules/*/*.service.ts', { eager: true }))}`;",
    'glob',
    1,
    '/src/modules/*/*.service.ts',
  ],
  [
    'a real base hidden behind a commented one',
    "const s = import.meta.glob('./**/*.service.ts', { eager: true, /* base: './' */ base: '/src/modules' });",
    'glob',
    1,
    './**/*.service.ts',
  ],
  [
    'a base after a query record whose strings look like braces',
    'const s = import.meta.glob(\'./*/*.service.ts\', { eager: true, query: { "}": "}", ")": "}" }, base: "/src/modules" });',
    'glob',
    1,
    './*/*.service.ts',
  ],
];

describe('scanPageSource', () => {
  for (const [label, source] of ACCEPTED)
    it(`accepts ${label}`, async () => {
      expect(await scanPageSource(PAGE, source)).toEqual([]);
    });

  for (const [label, source, reason, line, specifier] of REFUSED)
    it(`refuses ${label}`, async () => {
      expect(await scanPageSource(PAGE, source)).toEqual([{ path: PAGE, line, specifier, reason }]);
    });

  it('reports a file it cannot parse instead of passing it', async () => {
    expect(await scanPageSource(PAGE, "import { x } from '~kernel/a.ts")).toBe('unreadable');
  });

  it('passes the silenced warning override to the page transform', async () => {
    const spy = vi.mocked(transform);
    spy.mockClear();
    expect(await scanPageSource(PAGE, 'export default () => <div />;\n')).toEqual([]);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]?.[1]?.logOverride).toBe(SILENCED_WARNINGS);
  });

  it('reads 64 KiB of duplicate JSX attributes on one line without a finding', async () => {
    const prefix = 'export default () => <a';
    const suffix = ' />;';
    const budget = 64 * 1024 - prefix.length - suffix.length;
    const source = `${prefix}${' b'.repeat(Math.floor(budget / 2))}${suffix}`;
    const started = performance.now();
    expect(await scanPageSource(PAGE, source)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(3_000);
  });

  it('reports 64 KiB of duplicate declarations as unreadable before esbuild', async () => {
    const line = 'let a;\n';
    const source = line.repeat(Math.floor((64 * 1024) / line.length));
    const started = performance.now();
    expect(await scanPageSource(PAGE, source)).toBe('unreadable');
    expect(performance.now() - started).toBeLessThan(3_000);
  });

  it('reports a glob whose pattern it cannot read instead of passing it', async () => {
    const source = "const pattern = '/src/**';\nconst m = import.meta.glob(pattern);";
    expect(await scanPageSource(PAGE, source)).toBe('unreadable');
  });

  it.each([
    ['a computed base', "const d = '/src';\nconst m = import.meta.glob('./*.ts', { base: d });"],
    ['a spread options object', "const o = {};\nconst m = import.meta.glob('./*.ts', { ...o });"],
    ['an options identifier', "const o = {};\nconst m = import.meta.glob('./*.ts', o);"],
    // Re-audit N-3: a computed key could be `base`.
    [
      'a computed key',
      "const m = import.meta.glob('./**/*.ts', { eager: true, ['base']: '/src/modules' });",
    ],
    ['a shorthand base', "const base = '/src';\nconst m = import.meta.glob('./*.ts', { base });"],
    ['the function used as a value', "const g = import.meta.glob;\nconst m = g('/src/**/*.ts');"],
  ])('reports a glob with %s as unreadable', async (_label, source) => {
    expect(await scanPageSource(PAGE, source)).toBe('unreadable');
  });

  it('reports each glob call on its own line (re-audit N-5)', async () => {
    const source = [
      "const a = import.meta.glob('./*.tsx');",
      "const b = import.meta.glob('/src/a/*.ts');",
      "// const c = import.meta.glob('/src/c/*.ts');",
      "const d = import.meta.glob('./parts/*.tsx');",
      "const e = import.meta.glob('/src/e/*.ts');",
      "const f = import.meta.glob('~kernel/f/*.ts');",
    ].join('\n');
    const found = await scanPageSource(PAGE, source);
    expect(found).not.toBe('unreadable');
    expect((found as readonly { line: number }[]).map((v) => v.line)).toEqual([2, 5, 6]);
  });

  it('resolves the project absolute path, plain or behind /@fs (re-audit R-2)', async () => {
    for (const specifier of [
      '/proj/src/modules/a/a.service.ts',
      '/@fs/proj/src/modules/a/a.service.ts',
    ])
      expect(
        await scanPageSource(PAGE, `import { s } from '${specifier}';\nvoid s;`, '/proj'),
      ).toEqual([{ path: PAGE, line: 1, specifier, reason: 'value-import' }]);
    // Another directory's absolute path is not this project's kernel.
    expect(
      await scanPageSource(PAGE, "import { s } from '/elsewhere/src/a.ts';\nvoid s;", '/proj'),
    ).toEqual([]);
  });

  it('scans JavaScript pages too', async () => {
    const jsx =
      "import { s } from '../../../src/modules/a/a.service.ts';\nexport default () => <p>{s}</p>;";
    const page = 'app/routes/_app/legacy.jsx';
    expect(await scanPageSource(page, jsx)).toEqual([
      {
        path: page,
        line: 1,
        specifier: '../../../src/modules/a/a.service.ts',
        reason: 'value-import',
      },
    ]);
    expect(await scanPageSource('app/lib/x.mjs', "import '/src/a.ts';")).toHaveLength(1);
  });
});

describe('kernelTarget', () => {
  it.each([
    ['~kernel/modules/a/a.ts', 'src/modules/a/a.ts'],
    ['../../../src/modules/a/a.ts', 'src/modules/a/a.ts'],
    ['../../lib/x.ts', undefined],
    ['@setu-ts/common', undefined],
    ['~/lib/x.ts', undefined],
    ['~/../src/modules/a/a.ts', 'src/modules/a/a.ts'],
    ['/src/a.ts?raw', 'src/a.ts'],
    ['~kernel/../main.ts', 'src/../main.ts'],
  ])('%s → %s', (specifier, target) => {
    expect(kernelTarget(PAGE, specifier)).toBe(target);
  });
});

describe('globReachesKernel', () => {
  it.each([
    ['a pattern without a wildcard', 'app/p.tsx', '../src/a.ts', undefined, true],
    ['a bare wildcard beside the page', 'app/p.tsx', '*.tsx', undefined, false],
    ['a bare subdirectory pattern', 'app/p.tsx', 'parts/*.tsx', undefined, false],
    ['a bare base joined as relative', 'p.tsx', './*.ts', 'src', true],
    ['an unknown alias', 'app/p.tsx', '~other/*.ts', undefined, false],
    ['an exclusion', 'app/p.tsx', '!/src/**', undefined, false],
  ] as const)('%s', (_label, file, pattern, base, reaches) => {
    expect(globReachesKernel(file, pattern, base)).toBe(reaches);
  });

  it('resolves a page at the project root', () => {
    expect(kernelTarget('page.tsx', './src/a.ts')).toBe('src/a.ts');
  });
});

describe('scanPageSource edge cases', () => {
  it('reports a page whose emitted code the lexer cannot classify', async () => {
    expect(await scanPageSource(PAGE, "const x = require('./a.ts');\nvoid x;")).toBe('unreadable');
  });

  it('reports on line 1 when JSX text also mentions the glob', async () => {
    const source =
      "const s = import.meta.glob('/src/**/*.ts');\nexport default () => <p>import.meta.glob(x)</p>;";
    expect(await scanPageSource(PAGE, source)).toEqual([
      { path: PAGE, line: 1, specifier: '/src/**/*.ts', reason: 'glob' },
    ]);
  });
});

describe('scanPageImports', () => {
  it('walks app/**/*.{ts,tsx}, skips other files, and yields nothing without app/', async () => {
    const fs = createFakeFs({
      '/p/app/root.tsx': "import type { A } from '~kernel/modules/a/a.types.ts';\n",
      '/p/app/routes/bad.tsx': "import { aService } from '~kernel/modules/a/a.service.ts';\n",
      '/p/app/lib/util.ts': "import { aService } from '~kernel/modules/a/a.service.ts';\n",
      '/p/app/app.css': "@import '~kernel/modules/a/a.service.ts';\n",
      '/p/app/routes/legacy.jsx': "import { a } from '/src/modules/a/a.service.ts';\n",
      '/p/app/routes/broken.tsx': "import { x } from '~kernel/a.ts",
    });
    const scan = await scanPageImports(fs, '/p');
    expect(scan.violations.map((v) => v.path)).toEqual([
      'app/lib/util.ts',
      'app/routes/bad.tsx',
      'app/routes/legacy.jsx',
    ]);
    expect(scan.unreadable).toEqual(['app/routes/broken.tsx']);
    expect(await scanPageImports(createFakeFs({ '/q/package.json': '{}' }), '/q')).toEqual({
      violations: [],
      fetches: [],
      unreadable: [],
    });
  });
});

describe('token imports written without .ts (re-audit L-7)', () => {
  const page = (specifier: string) => `import { T } from '${specifier}';\nvoid T;\n`;
  const TOKEN = 'src/modules/m/x.token';
  for (const [label, specifier, files, refused] of [
    ['extensionless, .ts present', '~kernel/modules/m/x.token', [`${TOKEN}.ts`], false],
    ['.js spelling, .ts present', '~kernel/modules/m/x.token.js', [`${TOKEN}.ts`], false],
    [
      'extensionless, a directory beside the .ts',
      '~kernel/modules/m/x.token',
      [`${TOKEN}.ts`, `${TOKEN}/index.ts`],
      false,
    ],
    [
      'extensionless, only a directory index',
      '~kernel/modules/m/x.token',
      [`${TOKEN}/index.ts`],
      true,
    ],
    ['extensionless, only a .tsx', '~kernel/modules/m/x.token', [`${TOKEN}.tsx`], true],
    [
      'extensionless, a .js shadows the .ts',
      '~kernel/modules/m/x.token',
      [`${TOKEN}.ts`, `${TOKEN}.js`],
      true,
    ],
    [
      'extensionless, a file at the exact path',
      '~kernel/modules/m/x.token',
      [`${TOKEN}.ts`, TOKEN],
      true,
    ],
    [
      '.js spelling, a .js file exists',
      '~kernel/modules/m/x.token.js',
      [`${TOKEN}.ts`, `${TOKEN}.js`],
      true,
    ],
  ] as const) {
    it(`${refused ? 'refuses' : 'accepts'} ${label}`, async () => {
      const fs = createFakeFs({
        '/p/app/routes/a.tsx': page(specifier),
        ...Object.fromEntries(files.map((file) => [`/p/${file}`, 'export const T = 1;\n'])),
      });
      const scan = await scanPageImports(fs, '/p');
      expect(scan.unreadable).toEqual([]);
      expect(scan.violations).toEqual(
        refused ? [{ path: 'app/routes/a.tsx', line: 1, specifier, reason: 'value-import' }] : [],
      );
    });
  }

  it('refuses when a candidate the bundler tries first cannot be read', async () => {
    const fs = createFakeFs({
      '/p/app/routes/a.tsx': page('~kernel/modules/m/x.token'),
      [`/p/${TOKEN}.ts`]: 'export const T = 1;\n',
    });
    const stat = fs.stat.bind(fs);
    fs.stat = (path: string) =>
      path === `/p/${TOKEN}.mjs`
        ? Promise.reject(Object.assign(new Error('EACCES'), { code: 'EACCES' }))
        : stat(path);
    expect((await scanPageImports(fs, '/p')).violations.map((v) => v.reason)).toEqual([
      'value-import',
    ]);
  });

  it('accepts the spelling alone when scanning source without a filesystem', async () => {
    expect(await scanPageSource('app/a.tsx', page('~kernel/modules/m/x.token'))).toEqual([]);
  });
});

describe('scanPageImports bounds', () => {
  it('reports a page over 1 MiB as unreadable instead of reading it', async () => {
    const big = `import { aService } from '~kernel/modules/a/a.service.ts';\n${'//'.repeat(600_000)}`;
    const fs = createFakeFs({ '/p/app/routes/big.tsx': big });
    const read = fs.readFile.bind(fs);
    const opened: string[] = [];
    fs.readFile = (path: string) => {
      opened.push(path);
      return read(path);
    };
    const scan = await scanPageImports(fs, '/p');
    expect(scan).toEqual({ violations: [], fetches: [], unreadable: ['app/routes/big.tsx'] });
    expect(opened).toEqual([]);
  });

  // esbuild's compiled output is already 2.3x its source for ordinary JSX here,
  // so a page under the source cap compiles past it. The compiled output has its
  // own cap: reading it at the source cap reported a readable page as unreadable
  // (E018) for a limit its source never exceeded.
  it('reads a page whose compiled output is over 1 MiB but whose source is not', async () => {
    const rows = Array.from({ length: 22_000 }, (_, i) => `      <li>{${i}}</li>`).join('\n');
    const source = `export default function Page() {\n  return (\n    <ul>\n${rows}\n    </ul>\n  );\n}\n`;
    const bytes = (text: string): number => new TextEncoder().encode(text).length;
    expect(bytes(source)).toBeLessThan(SOURCE_LEXER_MAX_BYTES);
    const emitted = (
      await transform(source, {
        loader: 'tsx',
        format: 'esm',
        jsx: 'automatic',
        sourcemap: 'external',
        tsconfigRaw: { compilerOptions: { verbatimModuleSyntax: true } },
      })
    ).code;
    expect(bytes(emitted)).toBeGreaterThan(SOURCE_LEXER_MAX_BYTES);
    const scan = await scanPageImports(createFakeFs({ [`/p/${PAGE}`]: source }), '/p');
    expect(scan.unreadable).toEqual([]);
    expect(scan.violations).toEqual([]);
  });

  it('ends a directory loop at the depth bound and reports where it stopped', async () => {
    // A symlinked directory that points at its parent: every level lists itself.
    // Without realPath the depth bound is what ends the walk.
    const fs = { ...createFakeFs({ '/p/app/root.tsx': '' }) };
    delete (fs as { realPath?: unknown }).realPath;
    const readdir = fs.readdir.bind(fs);
    const stat = fs.stat.bind(fs);
    fs.readdir = async (path: string) =>
      path === '/p/app'
        ? [...(await readdir(path)), 'loop']
        : path.startsWith('/p/app/loop')
          ? ['loop']
          : readdir(path);
    fs.stat = (path: string) =>
      path.startsWith('/p/app/loop')
        ? Promise.resolve({ isFile: false, isDirectory: true, size: 0 })
        : stat(path);
    const scan = await scanPageImports(fs, '/p');
    expect(scan.violations).toEqual([]);
    expect(scan.unreadable).toEqual([`app${'/loop'.repeat(33)}`]);
  });

  it('ends several directory loops at the directory bound without realPath', async () => {
    // Re-audit L-8: two links per level double the walk at every level, so the
    // depth bound alone would visit 2^32 directories.
    const fs = { ...createFakeFs({ '/p/app/root.tsx': '' }) };
    delete (fs as { realPath?: unknown }).realPath;
    const readdir = fs.readdir.bind(fs);
    const stat = fs.stat.bind(fs);
    const looped = (path: string) => /^\/p\/app\/[xy](\/|$)/.test(path);
    fs.readdir = async (path: string) =>
      path === '/p/app'
        ? [...(await readdir(path)), 'x', 'y']
        : looped(path)
          ? ['x', 'y']
          : readdir(path);
    fs.stat = (path: string) =>
      looped(path) ? Promise.resolve({ isFile: false, isDirectory: true, size: 0 }) : stat(path);
    let listed = 0;
    const counted = fs.readdir;
    fs.readdir = (path: string) => {
      listed += 1;
      return counted(path);
    };
    const scan = await scanPageImports(fs, '/p');
    expect(listed).toBe(4096);
    expect(scan.violations).toEqual([]);
    expect(scan.unreadable.length).toBeGreaterThan(0);
    expect(scan.unreadable.every((path) => /^app(\/[xy])+$/.test(path))).toBe(true);
  });
});

describe('scanPageImports over real symlinks (review finding 6)', () => {
  it.each([
    ['outside', '../project-copy/app', [], ['app']],
    ['inside', 'web/app', ['app/routes/page.tsx'], []],
  ] as const)(
    'checks an app/ symlink pointing %s the project',
    async (_, target, paths, unreadable) => {
      const root = await tempDir({ prefix: 'page-app-root-link-' });
      try {
        const project = `${root}/project`;
        const routes = `${project}/${target}/routes`;
        await nodeFs.mkdir(project);
        await nodeFs.mkdir(routes, { recursive: true });
        await nodeFs.writeFile(`${routes}/page.tsx`, "import '~kernel/modules/p/p.service.ts';\n");
        await nodeFs.symlink(target, `${project}/app`);
        const fs = createNodeRuntimeServices().fs!;
        const readFile = vi.spyOn(fs, 'readFile');
        const readdir = vi.spyOn(fs, 'readdir');

        const scan = await scanPageImports(fs, project);

        expect(scan.violations.map((violation) => violation.path)).toEqual(paths);
        expect(scan.unreadable).toEqual(unreadable);
        if (paths.length === 0) {
          expect(readFile).not.toHaveBeenCalled();
          expect(readdir).not.toHaveBeenCalled();
        }
      } finally {
        await nodeFs.rm(root, { recursive: true, force: true });
      }
    },
  );

  it.each(['file', 'directory'] as const)(
    'refuses a server-only %s symlink escaping app/',
    async (kind) => {
      const root = await tempDir({ prefix: 'page-server-link-' });
      try {
        await nodeFs.mkdir(`${root}/app/lib`, { recursive: true });
        await nodeFs.mkdir(`${root}/src/modules/p`, { recursive: true });
        await nodeFs.writeFile(`${root}/src/modules/p/p.service.ts`, 'export const s = 1;\n');
        const link = kind === 'file' ? 'app/lib/svc.server.ts' : 'app/.server';
        await nodeFs.symlink(
          kind === 'file' ? '../../src/modules/p/p.service.ts' : '../src',
          `${root}/${link}`,
        );
        const scan = await scanPageImports(createNodeRuntimeServices().fs!, root);
        expect(scan.violations).toEqual([]);
        expect(scan.unreadable).toEqual([link]);
      } finally {
        await nodeFs.rm(root, { recursive: true, force: true });
      }
    },
  );
  it('decides server-only by each file real path inside a real .server/ directory', async () => {
    const root = await tempDir({ prefix: 'page-server-inner-' });
    try {
      const kernelImport = "import { s } from '~kernel/modules/p/p.service.ts';\nvoid s;\n";
      await nodeFs.mkdir(`${root}/app/.server`, { recursive: true });
      await nodeFs.mkdir(`${root}/app/routes/.server`, { recursive: true });
      await nodeFs.mkdir(`${root}/app/lib`, { recursive: true });
      await nodeFs.mkdir(`${root}/src/modules/p`, { recursive: true });
      await nodeFs.writeFile(`${root}/src/modules/p/p.service.ts`, 'export const s = 1;\n');
      // A real server-only file is skipped even with a kernel value import.
      await nodeFs.writeFile(`${root}/app/.server/real.ts`, kernelImport);
      // Links inside real .server/ directories that leave app/ are reported.
      await nodeFs.symlink('../../src/modules/p/p.service.ts', `${root}/app/.server/svc.ts`);
      await nodeFs.symlink('../../src', `${root}/app/.server/lib`);
      await nodeFs.symlink(
        '../../../src/modules/p/p.service.ts',
        `${root}/app/routes/.server/svc.ts`,
      );
      // A link inside .server/ to an ordinary page resolves to a bundled path: scanned.
      await nodeFs.writeFile(`${root}/app/lib/page.ts`, kernelImport);
      await nodeFs.symlink('../lib/page.ts', `${root}/app/.server/alias.ts`);
      // An ordinary path linked to a server-only file is a client id under
      // preserveSymlinks: scanned too.
      await nodeFs.symlink('../.server/real.ts', `${root}/app/lib/value.ts`);
      const scan = await scanPageImports(createNodeRuntimeServices().fs!, root);
      expect([...scan.unreadable].sort()).toEqual([
        'app/.server/lib',
        'app/.server/svc.ts',
        'app/routes/.server/svc.ts',
      ]);
      expect(scan.violations.map((v) => v.path).sort()).toEqual([
        'app/.server/alias.ts',
        'app/lib/page.ts',
        'app/lib/value.ts',
      ]);
    } finally {
      await nodeFs.rm(root, { recursive: true, force: true });
    }
  });
  // The walk order is forced, because readdir promises none: the alias first, then `.server` first.
  it.each([
    ['the alias first', ['client', '.server']],
    ['.server first', ['.server', 'client']],
  ])('scans a client-path directory alias of a .server/ directory walked %s', async (_, order) => {
    const root = await tempDir({ prefix: 'page-server-alias-' });
    try {
      await nodeFs.mkdir(`${root}/app/.server`, { recursive: true });
      await nodeFs.writeFile(
        `${root}/app/.server/real.ts`,
        "import { s } from '~kernel/modules/p/p.service.ts';\nvoid s;\n",
      );
      await nodeFs.symlink('.server', `${root}/app/client`);
      const fs = { ...createNodeRuntimeServices().fs! };
      const readdir = fs.readdir.bind(fs);
      const listed: string[] = [];
      fs.readdir = (path: string) => {
        listed.push(path);
        return path === `${root}/app` ? Promise.resolve(order) : readdir(path);
      };
      const scan = await scanPageImports(fs, root);
      expect(listed.slice(1)).toEqual(order.map((entry) => `${root}/app/${entry}`));
      expect(scan.unreadable).toEqual([]);
      expect(scan.violations.map((v) => v.path)).toEqual(['app/client/real.ts']);
    } finally {
      await nodeFs.rm(root, { recursive: true, force: true });
    }
  });
  // V12-140: two client-path aliases of one directory resolve relative imports differently under
  // preserveSymlinks, so each must be walked whichever comes first.
  it.each([
    ['the deeper alias first', ['a', 'client', '.server']],
    ['the shallower alias first', ['client', 'a', '.server']],
  ])('scans every alias of one directory, walking %s', async (_, order) => {
    const root = await tempDir({ prefix: 'page-alias-depth-' });
    try {
      await nodeFs.mkdir(`${root}/app/.server`, { recursive: true });
      await nodeFs.mkdir(`${root}/app/a`, { recursive: true });
      await nodeFs.mkdir(`${root}/src/modules/p`, { recursive: true });
      await nodeFs.writeFile(`${root}/src/modules/p/p.service.ts`, 'export const s = 1;\n');
      await nodeFs.writeFile(
        `${root}/app/.server/real.ts`,
        "import { s } from '../../src/modules/p/p.service.ts';\nvoid s;\n",
      );
      await nodeFs.symlink('../.server', `${root}/app/a/link`);
      await nodeFs.symlink('.server', `${root}/app/client`);
      const fs = { ...createNodeRuntimeServices().fs! };
      const readdir = fs.readdir.bind(fs);
      fs.readdir = (path: string) =>
        path === `${root}/app` ? Promise.resolve(order) : readdir(path);
      const scan = await scanPageImports(fs, root);
      expect(scan.unreadable).toEqual([]);
      // From app/a/link/ the import reaches app/src/…, not kernel code; from app/client/ it
      // reaches src/…; app/.server/real.ts is server-only on both paths and skipped.
      expect(scan.violations.map((v) => v.path)).toEqual(['app/client/real.ts']);
    } finally {
      await nodeFs.rm(root, { recursive: true, force: true });
    }
  });
  it('reports a page once for each alias of its directory', async () => {
    const root = await tempDir({ prefix: 'page-alias-diamond-' });
    try {
      await nodeFs.mkdir(`${root}/app/lib`, { recursive: true });
      await nodeFs.writeFile(
        `${root}/app/lib/page.ts`,
        "import { s } from '~kernel/modules/p/p.service.ts';\nvoid s;\n",
      );
      await nodeFs.symlink('lib', `${root}/app/x`);
      await nodeFs.symlink('lib', `${root}/app/y`);
      const fs = { ...createNodeRuntimeServices().fs! };
      const readFile = fs.readFile.bind(fs);
      let reads = 0;
      fs.readFile = (path: string) => {
        reads += 1;
        return readFile(path);
      };
      vi.mocked(transform).mockClear();
      const scan = await scanPageImports(fs, root);
      // One file by three paths: read and transformed once, only the specifiers resolve per path.
      expect(reads).toBe(1);
      expect(transform).toHaveBeenCalledTimes(1);
      expect(scan.unreadable).toEqual([]);
      expect(scan.violations.map((v) => v.path)).toEqual([
        'app/lib/page.ts',
        'app/x/page.ts',
        'app/y/page.ts',
      ]);
    } finally {
      await nodeFs.rm(root, { recursive: true, force: true });
    }
  });
  it('walks each directory of a cross-link loop by both paths, then stops at the cycle', async () => {
    const root = await tempDir({ prefix: 'page-alias-cross-' });
    try {
      await nodeFs.mkdir(`${root}/app/a`, { recursive: true });
      await nodeFs.mkdir(`${root}/app/b`, { recursive: true });
      await nodeFs.symlink('../b', `${root}/app/a/up`);
      await nodeFs.symlink('../a', `${root}/app/b/up`);
      const fs = { ...createNodeRuntimeServices().fs! };
      const readdir = fs.readdir.bind(fs);
      const reads = new Map<string, number>();
      fs.readdir = async (path: string) => {
        const real = await nodeFs.realpath(path);
        reads.set(real, (reads.get(real) ?? 0) + 1);
        return readdir(path);
      };
      const scan = await scanPageImports(fs, root);
      expect(scan.unreadable).toEqual([]);
      expect(Math.max(...reads.values())).toBe(2);
    } finally {
      await nodeFs.rm(root, { recursive: true, force: true });
    }
  });
  it('stops a realPath walk at the 4,096-directory cap, every symlink path counted', async () => {
    const root = await tempDir({ prefix: 'page-alias-cap-' });
    try {
      // Each directory links only to later ones: no path closes a cycle, so every
      // counted path is read, and 13 directories give more paths than the cap.
      const names = Array.from({ length: 13 }, (_, i) => `d${String(i).padStart(2, '0')}`);
      for (const name of names) await nodeFs.mkdir(`${root}/app/${name}`, { recursive: true });
      for (const [i, name] of names.entries())
        for (const later of names.slice(i + 1))
          await nodeFs.symlink(`../${later}`, `${root}/app/${name}/${later}`);
      const fs = { ...createNodeRuntimeServices().fs! };
      expect(fs.realPath).toBeDefined();
      const readdir = fs.readdir.bind(fs);
      let listed = 0;
      fs.readdir = (path: string) => {
        listed += 1;
        return readdir(path);
      };
      const scan = await scanPageImports(fs, root);
      expect(listed).toBe(4096);
      expect(scan.violations).toEqual([]);
      expect(scan.unreadable.length).toBeGreaterThan(0);
      expect(scan.unreadable.every((path) => /^app(\/d\d\d)+$/.test(path))).toBe(true);
    } finally {
      await nodeFs.rm(root, { recursive: true, force: true });
    }
  });
  it('scans server-only paths when realpath containment cannot be confirmed', async () => {
    const fs = createFakeFs({
      '/p/app/lib/x.server.ts': "import { x } from '~kernel/x.ts';",
      '/p/app/.server/db.ts': "import { x } from '~kernel/x.ts';",
    });
    delete fs.realPath;
    const scan = await scanPageImports(fs, '/p');
    expect(scan.violations.map((v) => v.path)).toEqual([
      'app/.server/db.ts',
      'app/lib/x.server.ts',
    ]);
  });
  it('walks a looped directory once and refuses a link out of app/', async () => {
    const root = await tempDir({ prefix: 'page-walk-' });
    try {
      await nodeFs.mkdir(`${root}/app/routes`, { recursive: true });
      await nodeFs.writeFile(
        `${root}/app/routes/bad.tsx`,
        "import { s } from '~kernel/modules/a/a.service.ts';\nvoid s;\n",
      );
      await nodeFs.symlink('.', `${root}/app/x`);
      await nodeFs.symlink('.', `${root}/app/y`);
      await nodeFs.symlink('..', `${root}/app/out`);
      const scan = await scanPageImports(createNodeRuntimeServices().fs!, root);
      expect(scan.violations.map((v) => v.path)).toEqual(['app/routes/bad.tsx']);
      expect(scan.unreadable).toEqual(['app/out']);
    } finally {
      await nodeFs.rm(root, { recursive: true, force: true });
    }
  });

  it('refuses a page file a symlink places outside app/ (re-audit L-6)', async () => {
    const root = await tempDir({ prefix: 'page-walk-' });
    try {
      await nodeFs.mkdir(`${root}/app/routes`, { recursive: true });
      await nodeFs.mkdir(`${root}/app/lib`, { recursive: true });
      await nodeFs.mkdir(`${root}/src/modules/products`, { recursive: true });
      await nodeFs.writeFile(
        `${root}/src/modules/products/products.service.ts`,
        'export const s = 1;\n',
      );
      await nodeFs.writeFile(
        `${root}/app/routes/ok.tsx`,
        "import { a } from '~/lib/a.ts';\nvoid a;\n",
      );
      await nodeFs.writeFile(`${root}/app/lib/a.ts`, 'export const a = 1;\n');
      await nodeFs.symlink(
        '../../src/modules/products/products.service.ts',
        `${root}/app/routes/g.ts`,
      );
      await nodeFs.symlink(
        '../../src/modules/products/products.service.ts',
        `${root}/app/lib/svc.ts`,
      );
      await nodeFs.symlink('a.ts', `${root}/app/lib/alias.ts`);
      const scan = await scanPageImports(createNodeRuntimeServices().fs!, root);
      expect(scan).toEqual({
        violations: [],
        fetches: [],
        unreadable: ['app/lib/svc.ts', 'app/routes/g.ts'],
      });
    } finally {
      await nodeFs.rm(root, { recursive: true, force: true });
    }
  });

  it('reports app/ as unreadable when the project root cannot be resolved', async () => {
    const fs = createFakeFs({ '/p/app/page.tsx': "import '~kernel/shared/s.ts';\n" });
    const realPath = fs.realPath!.bind(fs);
    fs.realPath = (path: string) =>
      path === '/p' ? Promise.reject(new Error('EACCES')) : realPath(path);
    const readdir = vi.spyOn(fs, 'readdir');
    const readFile = vi.spyOn(fs, 'readFile');

    expect(await scanPageImports(fs, '/p')).toEqual({
      violations: [],
      fetches: [],
      unreadable: ['app'],
    });
    expect(readdir).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
  });

  it('yields nothing for a project with no app/ even when the project root cannot be resolved', async () => {
    const fs = createFakeFs({ '/p/src/main.ts': '' });
    const realPath = fs.realPath!.bind(fs);
    fs.realPath = (path: string) =>
      path === '/p' ? Promise.reject(new Error('EACCES')) : realPath(path);

    expect(await scanPageImports(fs, '/p')).toEqual({
      violations: [],
      fetches: [],
      unreadable: [],
    });
  });

  it('reports a page file it cannot resolve', async () => {
    const fs = createFakeFs({ '/p/app/a.tsx': '', '/p/app/b.tsx': '' });
    const realPath = fs.realPath!.bind(fs);
    fs.realPath = (path: string) =>
      path === '/p/app/b.tsx'
        ? Promise.reject(Object.assign(new Error('EACCES'), { code: 'EACCES' }))
        : realPath(path);
    expect(await scanPageImports(fs, '/p')).toEqual({
      violations: [],
      fetches: [],
      unreadable: ['app/b.tsx'],
    });
  });

  it('reports an entry whose stat fails instead of throwing', async () => {
    const fs = createFakeFs({ '/p/app/root.tsx': '' });
    const readdir = fs.readdir.bind(fs);
    fs.readdir = async (path: string) =>
      path === '/p/app' ? [...(await readdir(path)), 'broken'] : readdir(path);
    const stat = fs.stat.bind(fs);
    fs.stat = (path: string) =>
      path === '/p/app/broken'
        ? Promise.reject(Object.assign(new Error('ELOOP'), { code: 'ELOOP' }))
        : stat(path);
    expect(await scanPageImports(fs, '/p')).toEqual({
      violations: [],
      fetches: [],
      unreadable: ['app/broken'],
    });
  });

  it('reports a page it cannot read instead of throwing (PR review)', async () => {
    const fs = createFakeFs({ '/p/app/a.tsx': '', '/p/app/b.tsx': '' });
    const readFile = fs.readFile.bind(fs);
    fs.readFile = (path: string) =>
      path === '/p/app/b.tsx'
        ? Promise.reject(Object.assign(new Error('EACCES'), { code: 'EACCES' }))
        : readFile(path);
    expect(await scanPageImports(fs, '/p')).toEqual({
      violations: [],
      fetches: [],
      unreadable: ['app/b.tsx'],
    });
  });

  it('reports a directory it cannot list instead of throwing', async () => {
    const fs = createFakeFs({ '/p/app/routes/a.tsx': '' });
    const readdir = fs.readdir.bind(fs);
    fs.readdir = (path: string) =>
      path === '/p/app/routes'
        ? Promise.reject(Object.assign(new Error('EACCES'), { code: 'EACCES' }))
        : readdir(path);
    expect(await scanPageImports(fs, '/p')).toEqual({
      violations: [],
      fetches: [],
      unreadable: ['app/routes'],
    });
  });
});

describe('the full-stack output passes its own E017 check', () => {
  it('the template pages and a --page module page import only types and tokens', async () => {
    const { FULL_STACK_TEMPLATE } = await import('../../../src/templates/full-stack.ts');
    const { generateFullStackModule } =
      await import('../../../src/schematics/module-full-stack.ts');
    const { deriveNames } = await import('../../../src/utils/names.ts');
    const files = [
      ...(FULL_STACK_TEMPLATE.files ?? []),
      ...generateFullStackModule(deriveNames('articles'), { runtime: 'node', page: true }),
    ];
    // The same set scanPageImports walks: app/**/*.{ts,tsx}.
    const pages = files.filter((file) => /^app\/.*\.tsx?$/.test(file.path));
    expect(pages.some((file) => file.contents.includes('~kernel/'))).toBe(true);
    for (const file of pages)
      expect(await scanPageSource(file.path, file.contents), file.path).toEqual([]);
  });
});

describe('SharedLoads', () => {
  it('never holds a key one path uses', () => {
    const loads = new SharedLoads<number>(['one', undefined]);
    let started = 0;
    expect(loads.take('one', () => ++started)).toBe(1);
    expect(loads.take(undefined, () => ++started)).toBe(2);
    expect(started).toBe(2);
    expect(loads.size).toBe(0);
  });
  it('holds a key several paths use from its first take until its last', () => {
    const loads = new SharedLoads<number>(['shared', 'shared', 'shared']);
    let started = 0;
    expect(loads.take('shared', () => ++started)).toBe(1);
    expect(loads.size).toBe(1);
    expect(loads.take('shared', () => ++started)).toBe(1);
    expect(loads.size).toBe(1);
    expect(loads.take('shared', () => ++started)).toBe(1);
    expect(loads.size).toBe(0);
    expect(started).toBe(1);
  });
  it('keeps one real path read by two loaders apart', () => {
    const loads = new SharedLoads<string>(['ts\0/r', 'tsx\0/r', 'ts\0/r', 'tsx\0/r']);
    expect(loads.take('ts\0/r', () => 'ts')).toBe('ts');
    expect(loads.take('tsx\0/r', () => 'tsx')).toBe('tsx');
    expect(loads.take('ts\0/r', () => 'other')).toBe('ts');
    expect(loads.take('tsx\0/r', () => 'other')).toBe('tsx');
    expect(loads.size).toBe(0);
  });
});

describe('src/shared/ data modules a page imports by value', () => {
  const page = (imports: string): Record<string, string> => ({
    '/p/package.json': '{}',
    [`/p/${PAGE}`]: `${imports}\nexport default function Page() { return null; }\n`,
  });
  const scan = (files: Record<string, string>) => scanPageImports(createFakeFs(files), '/p');

  it('lets a page import a data-only shared module by value, through either spelling', async () => {
    for (const spec of [
      '~kernel/shared/i18n/catalogues.ts',
      '../../../src/shared/i18n/catalogues.ts',
    ])
      expect(
        (
          await scan({
            ...page(`import { catalogues } from '${spec}';\nvoid catalogues;`),
            '/p/src/shared/i18n/catalogues.ts': 'export const catalogues = { en: { hi: "Hi" } };\n',
          })
        ).violations,
        spec,
      ).toEqual([]);
  });

  it('resolves a shared import by stat alone on a filesystem without realPath', async () => {
    // No link can be resolved, so the lexical stat resolution stays, exactly
    // as before the containment walk existed.
    const fs = createFakeFs({
      ...page("import { t } from '~kernel/shared/t.ts';\nvoid t;"),
      '/p/src/shared/t.ts': 'export const t = 1;\n',
    });
    delete (fs as { realPath?: unknown }).realPath;
    const result = await scanPageImports(fs, '/p');
    expect(result.violations).toEqual([]);
    expect(result.unreadable).toEqual([]);
  });

  it('still refuses the same value import from outside src/shared/', async () => {
    const result = await scan({
      ...page("import { s } from '~kernel/modules/p/p.service.ts';\nvoid s;"),
      '/p/src/modules/p/p.service.ts': 'export const s = 1;\n',
    });
    expect(result.violations.map((v) => v.reason)).toEqual(['value-import']);
  });

  it('admits the documented browser-safe subpath and npm packages, refuses the rest', async () => {
    const shared = (body: string) => ({
      ...page("import { t } from '~kernel/shared/t.ts';\nvoid t;"),
      '/p/src/shared/t.ts': `${body}\nexport const t = 1;\n`,
    });
    for (const ok of [
      "import { format } from '@setu-ts/localization-plugin/format'; void format;",
      "import { z } from 'zod'; void z;",
      "import { d } from '@scope/browser-lib'; void d;",
      "import type { IRequestContext } from '@setu-ts/common';",
    ])
      expect((await scan(shared(ok))).violations, ok).toEqual([]);
    for (const refused of [
      "import { L } from '@setu-ts/localization-plugin'; void L;",
      "import { C } from '@setu-ts/common'; void C;",
      "import { readFile } from 'node:fs'; void readFile;",
      "import { readFile } from 'fs'; void readFile;",
      "import { join } from 'path/posix'; void join;",
      "import { Database } from 'bun:sqlite'; void Database;",
      "import x from 'npm:left-pad'; void x;",
      "import y from 'jsr:@std/path'; void y;",
      "import { s } from '~kernel/services/x.ts'; void s;",
      "import { s } from '../modules/p/p.service.ts'; void s;",
      "import { l } from '~/lib/app-only.ts'; void l;",
    ]) {
      const result = await scan(shared(refused));
      expect(result.violations, refused).toHaveLength(1);
      expect(result.violations[0], refused).toMatchObject({
        path: 'src/shared/t.ts',
        reason: 'shared-import',
        via: PAGE,
        line: 1,
      });
    }
  });

  it('follows shared → shared transitively and refuses a builtin two hops away', async () => {
    const result = await scan({
      ...page("import { a } from '~kernel/shared/a.ts';\nvoid a;"),
      '/p/src/shared/a.ts': "export { b as a } from './b.ts';\n",
      '/p/src/shared/b.ts':
        "import { readFileSync } from 'node:fs';\nexport const b = readFileSync;\n",
    });
    expect(result.violations).toEqual([
      {
        path: 'src/shared/b.ts',
        line: 1,
        specifier: 'node:fs',
        reason: 'shared-import',
        via: PAGE,
      },
    ]);
  });

  it('resolves an extensionless import as the page scan does, and refuses one that resolves to nothing', async () => {
    expect(
      (
        await scan({
          ...page("import { a } from '~kernel/shared/a';\nvoid a;"),
          '/p/src/shared/a.ts': 'export const a = 1;\n',
        })
      ).violations,
    ).toEqual([]);
    expect(
      (await scan(page("import { a } from '~kernel/shared/missing';\nvoid a;"))).violations,
    ).toEqual([
      { path: PAGE, line: 1, specifier: '~kernel/shared/missing', reason: 'unresolved', via: PAGE },
    ]);
  });

  it('scans a large shared file of repeated imports in linear time', async () => {
    // Was one full rescan per import: 75 s at 128 KiB. Linear, it is well under a second.
    const body = "import 'react';\n".repeat(Math.floor((256 * 1024) / 16));
    const started = performance.now();
    const result = await scan({
      ...page("import { a } from '~kernel/shared/a.ts';\nvoid a;"),
      '/p/src/shared/a.ts': `${body}export const a = 1;\n`,
    });
    expect(result.violations).toEqual([]);
    expect(performance.now() - started).toBeLessThan(15_000);
  });

  it('reports a missing shared module once per importing file, and refusals once per specifier', async () => {
    const result = await scan({
      ...page(
        "import { a } from '~kernel/shared/a.ts';\nimport { b } from '~kernel/shared/b.ts';\nvoid a, b;",
      ),
      '/p/src/shared/a.ts':
        "import './gone.ts';\nimport './gone.ts';\nimport 'node:fs';\nimport 'node:fs';\nexport const a = 1;\n",
      '/p/src/shared/b.ts': "import './gone.ts';\nexport const b = 1;\n",
    });
    expect(
      result.violations.map(({ path, line, specifier, reason }) => [path, line, specifier, reason]),
    ).toEqual([
      ['src/shared/a.ts', 3, 'node:fs', 'shared-import'],
      ['src/shared/a.ts', 1, './gone.ts', 'unresolved'],
      ['src/shared/b.ts', 1, './gone.ts', 'unresolved'],
    ]);
  });

  it('caps the findings one shared file contributes, and the distinct targets the walk follows', async () => {
    const many = Array.from(
      { length: MAX_FINDINGS_PER_SHARED_FILE + 50 },
      (_, index) => `import 'npm:pkg${index}';`,
    ).join('\n');
    const capped = await scan({
      ...page("import { a } from '~kernel/shared/a.ts';\nvoid a;"),
      '/p/src/shared/a.ts': `${many}\nexport const a = 1;\n`,
    });
    expect(capped.violations).toHaveLength(MAX_FINDINGS_PER_SHARED_FILE);
    // Distinct targets share the file cap: past it, each new target is unreadable (fail closed).
    const extra = 9;
    const targets = Array.from(
      { length: MAX_SHARED_FILES + extra },
      (_, index) => `import './m${index}.ts';`,
    ).join('\n');
    const walked = await scan({
      ...page("import { hub } from '~kernel/shared/hub.ts';\nvoid hub;"),
      '/p/src/shared/hub.ts': `${targets}\nexport const hub = 1;\n`,
    });
    // The module whose walk stopped is reported once, however many names lie past the cap,
    // and its missing-import findings count toward its per-module cap.
    expect(walked.unreadable).toEqual(['src/shared/hub.ts']);
    expect(walked.violations).toHaveLength(MAX_FINDINGS_PER_SHARED_FILE);
    expect(walked.violations.every((violation) => violation.reason === 'unresolved')).toBe(true);
  });

  it('drains a queue fed by many shared files in linear time', async () => {
    // Was one queue entry per import, drained with shift(): 70 s for 32 files of
    // 20,000 imports. The queue stays linear if either fix remains (importer/target
    // pairs queued once, or a cursor drain); the ratio below fails, at about 15,
    // when both are lost, which is the shape that shipped, or when the per-file
    // line lookup turns quadratic.
    // Timed at two sizes in one run, so a slow or loaded machine slows both:
    // quadrupling the imports takes about 4x as long when linear, 16x when quadratic.
    const timed = async (imports: number): Promise<number> => {
      const files: Record<string, string> = {
        ...page("import { hub } from '~kernel/shared/hub.ts';\nvoid hub;"),
        '/p/src/shared/z.ts': 'export const z = 1;\n',
      };
      const names = Array.from({ length: 32 }, (_, index) => `f${index}`);
      files['/p/src/shared/hub.ts'] =
        `${names.map((name) => `import './${name}.ts';`).join('\n')}\nexport const hub = 1;\n`;
      for (const name of names)
        files[`/p/src/shared/${name}.ts`] = "import './z.ts';\n".repeat(imports);
      const started = performance.now();
      const result = await scan(files);
      const elapsed = performance.now() - started;
      expect(result).toMatchObject({ violations: [], unreadable: [] });
      return elapsed;
    };
    await timed(500); // warm-up: esbuild's service and the JIT start outside the timings
    const small = await timed(5_000);
    const large = await timed(20_000);
    expect(large / small).toBeLessThan(8);
  }, 120_000);

  it('reports reached shared files as unreadable when src/shared/ itself cannot be resolved', async () => {
    const fs = createFakeFs({
      ...page("import { a } from '~kernel/shared/a.ts';\nvoid a;"),
      '/p/src/shared/a.ts': 'export const a = 1;\n',
    });
    const realPath = fs.realPath!;
    fs.realPath = (path: string) =>
      path === '/p/src/shared' ? Promise.reject(new Error('EACCES')) : realPath(path);
    const result = await scanPageImports(fs, '/p');
    expect(result.violations).toEqual([]);
    expect(result.unreadable).toEqual(['src/shared/a.ts']);
  });

  it('reads a JSON data file and a directory index under src/shared/ as the bundler does', async () => {
    const result = await scan({
      ...page("import { units } from '~kernel/shared/units';\nvoid units;"),
      '/p/src/shared/units/index.ts':
        "import en from '../i18n/en.json';\nexport const units = { en };\n",
      '/p/src/shared/i18n/en.json': '{ "metre": "m" }\n',
    });
    expect(result).toMatchObject({ violations: [], unreadable: [] });
  });

  it('refuses a dynamic import() and an import.meta.glob inside a shared module', async () => {
    const dynamic = await scan({
      ...page("import { a } from '~kernel/shared/a.ts';\nvoid a;"),
      '/p/src/shared/a.ts': "export const a = () => import('./b.ts');\n",
      '/p/src/shared/b.ts': 'export const b = 1;\n',
    });
    expect(dynamic.violations.map((v) => v.reason)).toEqual(['dynamic']);
    const glob = await scan({
      ...page("import { a } from '~kernel/shared/a.ts';\nvoid a;"),
      '/p/src/shared/a.ts': "export const a = import.meta.glob('./*.json');\n",
    });
    expect(glob.violations.map((v) => v.reason)).toEqual(['glob']);
  });

  it('ends a cycle between shared modules', async () => {
    const result = await scan({
      ...page("import { a } from '~kernel/shared/a.ts';\nvoid a;"),
      '/p/src/shared/a.ts': "import { b } from './b.ts';\nexport const a = b;\n",
      '/p/src/shared/b.ts': "import { a } from './a.ts';\nexport const b = () => a;\n",
    });
    expect(result).toMatchObject({ violations: [], unreadable: [] });
  });

  it('reads at most MAX_SHARED_FILES shared modules and reports the module whose walk stopped', async () => {
    const files: Record<string, string> = page(
      "import { m } from '~kernel/shared/m0.ts';\nvoid m;",
    );
    for (let i = 0; i <= MAX_SHARED_FILES; i++)
      files[`/p/src/shared/m${i}.ts`] =
        i < MAX_SHARED_FILES ? `export { m } from './m${i + 1}.ts';\n` : 'export const m = 1;\n';
    const result = await scan(files);
    expect(result.violations).toEqual([]);
    // m0 … m511 are read; m511's import of m512 is past the cap, so m511 is unreadable.
    expect(result.unreadable).toEqual([`src/shared/m${MAX_SHARED_FILES - 1}.ts`]);
  });

  it('judges bare specifiers by the documented rule', () => {
    expect([...BROWSER_SAFE_SUBPATHS]).toEqual(['@setu-ts/localization-plugin/format']);
    expect(sharedBareAllowed('react')).toBe(true);
    expect(sharedBareAllowed('crypto')).toBe(false);
    expect(sharedBareAllowed('deno:x')).toBe(false);
  });
});

describe('src/shared/ over real symlinks', () => {
  it.each([
    ['outside', '../../project-copy/shared', [], ['src/shared/s.ts']],
    ['inside', '../lib/shared', ['node:fs'], []],
    ['at the root of', '..', ['node:fs'], []],
  ] as const)(
    'checks a src/shared/ symlink pointing %s the project',
    async (_, target, imports, unreadable) => {
      const root = await tempDir({ prefix: 'page-shared-root-link-' });
      try {
        const project = `${root}/project`;
        const sharedTarget = `${project}/src/${target}`;
        await nodeFs.mkdir(`${project}/app/routes`, { recursive: true });
        await nodeFs.mkdir(`${project}/src`);
        await nodeFs.mkdir(sharedTarget, { recursive: true });
        await nodeFs.writeFile(`${sharedTarget}/s.ts`, "import 'node:fs';\n");
        await nodeFs.symlink(target, `${project}/src/shared`);
        const pagePath = `${project}/app/routes/page.tsx`;
        await nodeFs.writeFile(pagePath, "import '~kernel/shared/s.ts';\n");
        const fs = createNodeRuntimeServices().fs!;
        const readFile = vi.spyOn(fs, 'readFile');

        const scan = await scanPageImports(fs, project);

        expect(scan.violations.map((violation) => violation.specifier)).toEqual(imports);
        expect(scan.unreadable).toEqual(unreadable);
        if (imports.length === 0) expect(readFile.mock.calls).toEqual([[pagePath]]);
      } finally {
        await nodeFs.rm(root, { recursive: true, force: true });
      }
    },
  );

  it('refuses a shared module a symlink places outside src/shared/, under its lexical path too', async () => {
    const root = await tempDir({ prefix: 'page-shared-link-' });
    try {
      await nodeFs.mkdir(`${root}/app/routes`, { recursive: true });
      await nodeFs.mkdir(`${root}/src/shared`, { recursive: true });
      await nodeFs.mkdir(`${root}/src/modules/p`, { recursive: true });
      await nodeFs.writeFile(`${root}/package.json`, '{}');
      await nodeFs.writeFile(`${root}/src/modules/p/p.service.ts`, 'export const s = 1;\n');
      await nodeFs.symlink('../modules/p/p.service.ts', `${root}/src/shared/s.ts`);
      await nodeFs.writeFile(
        `${root}/app/routes/page.tsx`,
        "import { s } from '~kernel/shared/s.ts';\nvoid s;\nexport default function P() { return null; }\n",
      );
      const scan = await scanPageImports(createNodeRuntimeServices().fs!, root);
      expect(scan.violations).toEqual([]);
      expect(scan.unreadable).toEqual(['src/shared/s.ts']);
    } finally {
      await nodeFs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('src/shared/ imports that climb out with ..', () => {
  it('reports an escaping target and a missing one alike as unresolved, probing nothing outside the project', async () => {
    const root = await tempDir({ prefix: 'page-shared-escape-' });
    try {
      const project = `${root}/project`;
      await nodeFs.mkdir(`${project}/app/routes`, { recursive: true });
      await nodeFs.mkdir(`${project}/src/shared`, { recursive: true });
      await nodeFs.writeFile(`${root}/outside-exists.ts`, 'export const outside = 1;\n');
      // src/shared/ plus 3 dot segments climbs from <project>/src/shared to
      // <root>/, so the first import names a file that exists and the second
      // one that does not, both outside the project.
      await nodeFs.writeFile(
        `${project}/app/routes/misses-outside.tsx`,
        "import '~kernel/shared/../../../outside-missing.ts';\n",
      );
      await nodeFs.writeFile(
        `${project}/app/routes/reaches-outside.tsx`,
        "import '~kernel/shared/../../../outside-exists.ts';\n",
      );
      const fs = createNodeRuntimeServices().fs!;
      const stat = vi.spyOn(fs, 'stat');

      const scan = await scanPageImports(fs, project);

      expect(scan.violations).toEqual([
        {
          path: 'app/routes/misses-outside.tsx',
          line: 1,
          specifier: '~kernel/shared/../../../outside-missing.ts',
          reason: 'unresolved',
          via: 'app/routes/misses-outside.tsx',
        },
        {
          path: 'app/routes/reaches-outside.tsx',
          line: 1,
          specifier: '~kernel/shared/../../../outside-exists.ts',
          reason: 'unresolved',
          via: 'app/routes/reaches-outside.tsx',
        },
      ]);
      expect(scan.unreadable).toEqual([]);
      // resolve() applies the dot segments a stat syscall would, so a probe
      // that lexically sits under the project but resolves outside it fails
      // this check.
      const probed = stat.mock.calls.map(([path]) => resolve(path));
      expect(probed.filter((path) => !path.startsWith(`${project}/`))).toEqual([]);
    } finally {
      await nodeFs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('src/shared/ cannot leak which outside paths exist', () => {
  const pageImport = (specifier: string): string => `import '${specifier}';\n`;

  /**
   * Builds a project with the shared skeleton, scans it, and records every
   * path the scan asked the filesystem to `stat`, list or read, so a variant
   * can prove nothing outside the project — and nothing at or below a
   * committed link — was probed.
   */
  const scanVariant = async (
    prefix: string,
    page: string,
    build: (project: string, root: string) => Promise<void>,
  ) => {
    const root = await tempDir({ prefix });
    try {
      const project = `${root}/project`;
      await nodeFs.mkdir(`${project}/app/routes`, { recursive: true });
      await nodeFs.mkdir(`${project}/src/shared`, { recursive: true });
      await build(project, root);
      await nodeFs.writeFile(`${project}/app/routes/page.tsx`, page);
      const fs = createNodeRuntimeServices().fs!;
      const stat = vi.spyOn(fs, 'stat');
      const readdir = vi.spyOn(fs, 'readdir');
      const readFile = vi.spyOn(fs, 'readFile');

      const scan = await scanPageImports(fs, project);

      const probed = [...stat.mock.calls, ...readdir.mock.calls, ...readFile.mock.calls].map(
        ([path]) => path,
      );
      return {
        project,
        scan,
        probed,
        outsideProbed: probed.filter((path) => !resolve(path).startsWith(`${project}/`)),
      };
    } finally {
      await nodeFs.rm(root, { recursive: true, force: true });
    }
  };

  /** The paths the scan probed at, or below, one committed link. */
  const probedAtOrBelow = (
    variant: { readonly project: string; readonly probed: readonly string[] },
    link: string,
  ): readonly string[] =>
    variant.probed.filter((path) => {
      const resolved = resolve(path);
      return (
        resolved === `${variant.project}/${link}` ||
        resolved.startsWith(`${variant.project}/${link}/`)
      );
    });

  it('answers a directory link inside src/shared/ alike for an existing and a missing file behind it', async () => {
    const scans = [];
    for (const outsideExists of [true, false]) {
      scans.push(
        await scanVariant(
          'page-shared-dir-link-',
          pageImport(
            outsideExists
              ? '~kernel/shared/r/outside/exists.ts'
              : '~kernel/shared/r/outside/missing.ts',
          ),
          async (project, root) => {
            // A committed directory link to the temp root, outside the
            // project: one import climbs through it to a file that exists
            // outside, one to a file that does not. The answers must not
            // differ, or the scan leaks one bit per import about paths
            // outside the project.
            await nodeFs.symlink(root, `${project}/src/shared/r`);
            await nodeFs.mkdir(`${root}/outside`, { recursive: true });
            if (outsideExists) {
              await nodeFs.writeFile(`${root}/outside/exists.ts`, 'export const x = 1;\n');
              // Positive control: the "existing" variant's target really is
              // there — without it the pair proves nothing, both variants
              // would just be answers about a missing file.
              expect((await nodeFs.stat(`${root}/outside/exists.ts`)).isFile()).toBe(true);
            }
          },
        ),
      );
    }
    const [existing, missing] = scans;
    expect(existing.scan.violations).toEqual([]);
    expect(missing.scan.violations).toEqual([]);
    expect(existing.scan.unreadable).toEqual(['src/shared/r/outside/exists.ts']);
    expect(missing.scan.unreadable).toEqual(
      existing.scan.unreadable.map((path) => path.replace('exists.ts', 'missing.ts')),
    );
    for (const { outsideProbed } of scans) expect(outsideProbed).toEqual([]);
    // No stat, listing or read may land on the link itself or below it: the
    // walk refuses the link's real path before entering it, so probing the
    // linked name is exactly how the scan would learn what the target holds.
    for (const variant of scans) expect(probedAtOrBelow(variant, 'src/shared/r')).toEqual([]);
  });

  it('answers a final-file link alike whether its outside target exists', async () => {
    const scans = [];
    for (const outsideExists of [true, false]) {
      scans.push(
        await scanVariant(
          'page-shared-file-link-',
          pageImport('~kernel/shared/s.ts'),
          async (project, root) => {
            // The link is the final segment itself: one whose target exists
            // outside the project, one dangling. The project's tree never
            // holds the target, so only the outside filesystem differs.
            const target = outsideExists ? `${root}/outside-exists.ts` : `${root}/no-such`;
            if (outsideExists) {
              await nodeFs.writeFile(`${root}/outside-exists.ts`, 'export const x = 1;\n');
              // Positive control: the "existing" variant's target really is
              // there — without it the pair proves nothing, both variants
              // would just be answers about a missing file.
              expect((await nodeFs.stat(`${root}/outside-exists.ts`)).isFile()).toBe(true);
            }
            await nodeFs.symlink(target, `${project}/src/shared/s.ts`);
          },
        ),
      );
    }
    const [existing, missing] = scans;
    expect(existing.scan).toEqual(missing.scan);
    expect(existing.scan.violations).toEqual([]);
    expect(existing.scan.unreadable).toEqual(['src/shared/s.ts']);
    for (const { outsideProbed } of scans) expect(outsideProbed).toEqual([]);
    // No stat, listing or read may land on the linked name: refusing it
    // before any probe is what keeps the answer independent of the target.
    for (const variant of scans) expect(probedAtOrBelow(variant, 'src/shared/s.ts')).toEqual([]);
  });

  it('answers a ?-bearing import by its normalized path alone, probing nothing of the raw one', async () => {
    const scans = [];
    for (const outsideExists of [true, false]) {
      scans.push(
        await scanVariant(
          'page-shared-query-target-',
          pageImport('~kernel/shared/../../q?/../src/shared/l/../exists'),
          async (project, root) => {
            // The raw target keeps its `?` and dot segments: resolving it
            // lexically lands inside the project, but the filesystem walks it
            // through the committed `q?` directory and the link `l` to
            // <root>/outside/exists, so a stat of the raw spelling would
            // reveal whether that outside file exists.
            await nodeFs.mkdir(`${project}/q?`);
            await nodeFs.symlink('../../outside/sub', `${project}/src/shared/l`);
            await nodeFs.mkdir(`${root}/outside/sub`, { recursive: true });
            if (outsideExists) await nodeFs.writeFile(`${root}/outside/exists`, '');
          },
        ),
      );
    }
    const [existing, missing] = scans;
    expect(existing.scan).toEqual(missing.scan);
    expect(existing.scan.violations).toEqual([
      {
        path: 'app/routes/page.tsx',
        line: 1,
        specifier: '~kernel/shared/../../q?/../src/shared/l/../exists',
        reason: 'unresolved',
        via: 'app/routes/page.tsx',
      },
    ]);
    expect(existing.scan.unreadable).toEqual([]);
    for (const { probed, outsideProbed } of scans) {
      expect(outsideProbed).toEqual([]);
      // The raw target is the only spelling that reaches `q?` and the link:
      // no probe may name it.
      expect(probed.filter((path) => path.includes('q?'))).toEqual([]);
    }
  });
});

describe('lineLocator', () => {
  it('finds each occurrence of a quoted specifier, skipping comments', () => {
    const lineOf = lineLocator(
      [
        "import a from './a.ts';",
        "// import a from './a.ts';",
        'import b from "./a.ts";',
        "import c from './c.ts';",
        'const t = "x\'";',
      ].join('\n'),
    );
    expect(lineOf('./a.ts', 0)).toBe(1);
    expect(lineOf('./a.ts', 1)).toBe(3);
    expect(lineOf('./c.ts', 0)).toBe(4);
    expect(lineOf("x'", 0)).toBe(5);
    expect(lineOf('./a.ts', 2)).toBe(1);
    expect(lineOf('./missing.ts', 0)).toBe(1);
  });

  it('locates lines in linear time on one long line and with an unclosed quote per line', () => {
    for (const source of [
      "'',".repeat(Math.floor((1024 * 1024) / 3)),
      'const s = "open\n'.repeat(Math.floor((1024 * 1024) / 16)),
    ]) {
      const started = performance.now();
      lineLocator(source)('./a.ts', 0);
      expect(performance.now() - started).toBeLessThan(5_000);
    }
  });

  it('skips a quote that does not close on its line', () => {
    const lineOf = lineLocator("const s = 'open\nimport a from './a.ts';");
    expect(lineOf('./a.ts', 0)).toBe(2);
  });
});
