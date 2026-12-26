/**
 * `setu.W010` route-file-unlisted: a route file `app/routes.ts` never reads.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { readdir, readFile, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createNodeRuntimeServices } from '@setu-ts/runtime';
import { runCli } from '../../src/cli.ts';
import { findUnlistedRouteFiles } from '../../src/diagnostics/route-file-unlisted.ts';
import { createConfigParseBudget } from '../../src/diagnostics/config-ast.ts';
import { createFakeFs, createRecorder } from '../fixtures/fake-fs.ts';
import { tempDir } from '../../../../test/node-helpers.ts';

const ROUTES_TS = `import { layout, type RouteConfig } from '@react-router/dev/routes';
import { flatRoutes } from '@react-router/fs-routes';

export default [
  layout('./components/layouts/LoginLayout.tsx', [
    ...(await flatRoutes({ rootDirectory: 'routes/_auth' })),
  ]),
  layout('./components/layouts/AppLayout.tsx', [
    ...(await flatRoutes({ rootDirectory: 'routes/_app' })),
  ]),
] satisfies RouteConfig;
`;

const PAGE = 'export default function Page() { return null; }\n';

function unlisted(seed: Record<string, string>): Promise<readonly string[]> {
  return findUnlistedRouteFiles(createFakeFs(seed), '/p');
}

function seedWith(routesTs: string, files: readonly string[]): Record<string, string> {
  return {
    '/p/package.json': '{}',
    ...(routesTs === '' ? {} : { '/p/app/routes.ts': routesTs }),
    ...Object.fromEntries(files.map((file) => [`/p/${file}`, PAGE])),
  };
}

describe('findUnlistedRouteFiles', () => {
  it('warns for a file directly in app/routes/', async () => {
    expect(await unlisted(seedWith(ROUTES_TS, ['app/routes/orphan.tsx']))).toEqual([
      'app/routes/orphan.tsx',
    ]);
  });

  it('warns for a file in a folder below app/routes/', async () => {
    expect(
      await unlisted(seedWith(ROUTES_TS, ['app/routes/nested/deep.tsx', 'app/routes/notes.txt'])),
    ).toEqual(['app/routes/nested/deep.tsx']);
  });

  it('is quiet for files in either covered folder', async () => {
    expect(
      await unlisted(
        seedWith(ROUTES_TS, ['app/routes/_app/orders._index.tsx', 'app/routes/_auth/login.tsx']),
      ),
    ).toEqual([]);
  });

  const NAMED: readonly (readonly [label: string, entry: string])[] = [
    ['route()', "route('orphan', './routes/orphan.tsx')"],
    ['route() with children', "route('orphan', 'routes/orphan.tsx', [])"],
    ['index()', "index('./routes/orphan.tsx')"],
    ['layout()', "layout('./routes/orphan.tsx', [])"],
    ['a helper inside prefix()', "...prefix('area', [route('x', './routes/orphan.tsx')])"],
    ['a plain route object', "{ path: 'orphan', file: 'routes/orphan.tsx' }"],
    ['a name without its extension', "route('orphan', './routes/orphan')"],
    ['a path with an empty segment', "index('routes//orphan.tsx')"],
    ['a template literal without substitutions', "route('orphan', `./routes/orphan.tsx`)"],
  ];
  for (const [label, entry] of NAMED) {
    it(`is quiet for a file named by ${label}`, async () => {
      const named = ROUTES_TS.replace(
        '] satisfies RouteConfig;',
        `  ${entry},\n] satisfies RouteConfig;`,
      );
      expect(named).toContain(entry);
      expect(
        await unlisted(seedWith(named, ['app/routes/orphan.tsx', 'app/routes/other.tsx'])),
      ).toEqual(['app/routes/other.tsx']);
    });
  }

  it('is quiet for type declarations and tests', async () => {
    expect(
      await unlisted(
        seedWith(ROUTES_TS, [
          'app/routes/types.d.ts',
          'app/routes/page.test.tsx',
          'app/routes/page.spec.ts',
        ]),
      ),
    ).toEqual([]);
  });

  it('is quiet when flatRoutes() covers all of routes', async () => {
    expect(
      await unlisted(seedWith('export default [await flatRoutes()];\n', ['app/routes/orphan.tsx'])),
    ).toEqual([]);
  });

  it.each(['routes/_app', 'routes\\\\_app', '.\\\\routes\\\\_app\\\\'])(
    'is quiet about a file in the folder flatRoutes names as %s',
    async (root) => {
      const routesTs = `export default [await flatRoutes({ rootDirectory: '${root}' })];\n`;
      expect(
        await unlisted(seedWith(routesTs, ['app/routes/_app/orphan.tsx', 'app/routes/lost.tsx'])),
      ).toEqual(['app/routes/lost.tsx']);
    },
  );

  it('reads a computed key that spells out file', async () => {
    const routesTs = "export default [{ path: 'orphan', ['file']: 'routes/orphan.tsx' }];\n";
    expect(
      await unlisted(seedWith(routesTs, ['app/routes/orphan.tsx', 'app/routes/lost.tsx'])),
    ).toEqual(['app/routes/lost.tsx']);
  });

  it.each(['routes', './routes/', './routes/.', '.'])(
    'is quiet when flatRoutes names routes itself, as %s',
    async (root) => {
      expect(
        await unlisted(
          seedWith(`export default [await flatRoutes({ rootDirectory: '${root}' })];\n`, [
            'app/routes/orphan.tsx',
          ]),
        ),
      ).toEqual([]);
    },
  );

  it.each([
    ['a named export', 'products/columns.tsx', 'export const columns = [];\n'],
    ['a type', 'products/types.ts', 'export type Product = { id: string };\n'],
    ['a server-only module', 'shared.server.ts', 'export default {};\n'],
    ['a client-only module', 'shared.client.ts', 'export default {};\n'],
    ['a file that does not parse', 'broken.tsx', 'export default (\n'],
    ['a module in a .server folder', 'products/.server/loader.ts', 'export const loader = 1;\n'],
    ['a module in a .client folder', 'products/.client/map.tsx', PAGE],
    ['a type named like a route export', 'types.ts', 'export interface action {}\n'],
    [
      'a type-only export',
      'types.ts',
      "import { loader } from './x.ts';\nexport type { loader };\n",
    ],
    [
      'a type among exports',
      'types.ts',
      "import { loader } from './x.ts';\nexport { type loader };\n",
    ],
    ['a default interface', 'types.ts', 'export default interface Props {}\n'],
    ['a default export of a type', 'types.ts', 'type Props = {};\nexport default Props;\n'],
    ['a type exported by name', 'types.ts', 'interface action {}\nexport { action };\n'],
    ['an imported type', 'types.ts', "import type { P } from '../p.ts';\nexport default P;\n"],
    [
      'an inline imported type',
      'types.ts',
      "import { type P, q } from '../p.ts';\nexport { P as default, q };\n",
    ],
    ['everything of another module', 'index.ts', "export * from './columns.ts';\n"],
  ])('is quiet for a helper beside a page: %s', async (_label, file, text) => {
    const seed = { ...seedWith(ROUTES_TS, []), [`/p/app/routes/${file}`]: text };
    expect(await unlisted(seed)).toEqual([]);
  });

  it.each([
    ['a loader function', 'export async function loader() {}\n'],
    ['an action constant', 'export const action = () => null;\n'],
    ['a renamed export', 'const run = () => null;\nexport { run as clientLoader };\n'],
    ['a default export by name', 'const Page = () => null;\nexport { Page as default };\n'],
    ['destructured exports', 'export const { loader, other = 1, ...rest } = make();\n'],
    ['a renamed destructured export', 'export const { read: loader } = make();\n'],
    ['an array of exports', 'export const [, action = null] = make();\n'],
    ['middleware alone', 'export const middleware = [];\n'],
    ['a value named like a type', 'type P = {};\nconst P = () => null;\nexport default P;\n'],
    ['an import named like a type', "import P from './p.ts';\ninterface P {}\nexport default P;\n"],
    ['a default from another module', "interface action {}\nexport { action } from './x.ts';\n"],
  ])('warns for a route module with %s', async (_label, text) => {
    const seed = { ...seedWith(ROUTES_TS, []), '/p/app/routes/orphan.ts': text };
    expect(await unlisted(seed)).toEqual(['app/routes/orphan.ts']);
  });

  it('warns for the pages a new project generates, which contain JSX', async () => {
    const fs = createFakeFs({});
    const run = (argv: readonly string[], cwd: string) =>
      runCli(argv, { fs, cwd, now: () => 0, log: () => {}, error: () => {} });
    expect(await run(['new', 'shop', '--template', 'full-stack', '--yes'], '/work')).toBe(0);
    for (const extension of ['tsx', 'jsx', 'js'])
      await fs.writeFile(
        `/work/shop/app/routes/copy.${extension}`,
        new TextEncoder().encode(
          extension === 'tsx'
            ? fs.read('/work/shop/app/routes/_app/_index.tsx')
            : 'export default () => <p>Hello</p>;\n',
        ),
      );
    expect(await findUnlistedRouteFiles(fs, '/work/shop')).toEqual([
      'app/routes/copy.js',
      'app/routes/copy.jsx',
      'app/routes/copy.tsx',
    ]);
  });

  it('warns for a folder no flatRoutes call names', async () => {
    expect(
      await unlisted(
        seedWith("export default [await flatRoutes({ rootDirectory: 'routes/_app' })];\n", [
          'app/routes/_auth/login.tsx',
        ]),
      ),
    ).toEqual(['app/routes/_auth/login.tsx']);
  });

  const UNCERTAIN: readonly (readonly [label: string, routesTs: string])[] = [
    ['a flatRoutes call without rootDirectory', 'export default [await flatRoutes({})];\n'],
    [
      'a computed rootDirectory',
      "const dir = 'routes/_app';\nexport default [await flatRoutes({ rootDirectory: dir })];\n",
    ],
    [
      'a flatRoutes call with a spread',
      "export default [await flatRoutes({ ...{ rootDirectory: 'routes/_app' } })];\n",
    ],
    [
      'a route helper with a computed argument',
      "const file = pick();\nexport default [route('orphan', file)];\n",
    ],
    [
      'a file name built from parts',
      "const dir = './routes';\nexport default [route('orphan', `${dir}/orphan.tsx`)];\n",
    ],
    [
      'a route object with a computed file',
      "const file = pick();\nexport default [{ path: 'orphan', file }];\n",
    ],
    [
      'a route object with a file built from parts',
      "const dir = 'routes/';\nexport default [{ path: 'orphan', 'file': dir + 'orphan.tsx' }];\n",
    ],
    [
      'a computed file key with a file built from parts',
      "const target = 'routes/' + 'orphan.tsx';\nexport default [{ path: 'orphan', ['file']: target }];\n",
    ],
    [
      'a key worked out at run time',
      "const key = 'fi' + 'le';\nexport default [{ path: 'orphan', [key]: 'routes/' + 'orphan.tsx' }];\n",
    ],
    [
      'a renamed helper',
      "import { flatRoutes as files } from '@react-router/fs-routes';\nexport default [await files()];\n",
    ],
    [
      'helpers made by relative()',
      "import { relative } from '@react-router/dev/routes';\nconst { index } = relative('./app/routes');\nexport default [index('orphan.tsx')];\n",
    ],
    [
      'routes imported from another file',
      "import { pages } from './pages.ts';\nexport default [...pages];\n",
    ],
    ['routes re-exported from another file', "export { default } from './pages.ts';\n"],
    ['a syntax error', 'export default [\n'],
  ];
  for (const [label, routesTs] of UNCERTAIN) {
    it(`stays silent on ${label}`, async () => {
      expect(await unlisted(seedWith(routesTs, ['app/routes/orphan.tsx']))).toEqual([]);
    });
  }

  it('reads a long expression without exhausting the call stack', async () => {
    const terms = '1+'.repeat(20_000);
    const routesTs =
      "import { flatRoutes } from '@react-router/fs-routes';\n" +
      `export const n = ${terms}1;\n` +
      "export default flatRoutes({ rootDirectory: 'routes/_app' });\n";
    const found = await unlisted(seedWith(routesTs, ['app/routes/orphan.tsx']));
    expect(found).toHaveLength(1);
  });

  it.each(['../shared', '..\\\\shared', '/routes', 'C:\\\\app\\\\routes'])(
    'stays silent when flatRoutes reads %s',
    async (root) => {
      const routesTs = `export default [await flatRoutes({ rootDirectory: '${root}' })];\n`;
      expect(await unlisted(seedWith(routesTs, ['app/routes/orphan.tsx']))).toEqual([]);
    },
  );

  it.each([
    ['the root does not resolve', 'realPath', '/p'],
    ['a page does not resolve', 'realPath', '/p/app/routes/orphan.tsx'],
    ['app/routes cannot be listed', 'readdir', '/p/app/routes'],
    ['a page cannot be inspected', 'stat', '/p/app/routes/orphan.tsx'],
  ] as const)('stays silent when %s', async (_label, method, failing) => {
    const fake = createFakeFs(seedWith(ROUTES_TS, ['app/routes/orphan.tsx']));
    const fs = {
      ...fake,
      realPath: (path: string) =>
        method === 'realPath' && path === failing
          ? Promise.reject(new Error('EACCES'))
          : Promise.resolve(path),
      ...(method === 'realPath'
        ? {}
        : {
            [method]: (path: string) =>
              path === failing ? Promise.reject(new Error('EACCES')) : fake[method](path),
          }),
    };
    expect(await findUnlistedRouteFiles(fs, '/p')).toEqual([]);
  });

  it('stays silent about folders deeper than it reads', async () => {
    const deep = `app/routes/${'a/'.repeat(33)}orphan.tsx`;
    expect(await unlisted(seedWith(ROUTES_TS, [deep]))).toEqual([]);
  });

  it('stays silent once the shared parser budget is spent', async () => {
    const fs = createFakeFs(seedWith(ROUTES_TS, ['app/routes/orphan.tsx']));
    const budget = createConfigParseBudget();
    expect(await findUnlistedRouteFiles(fs, '/p', budget)).toEqual(['app/routes/orphan.tsx']);
    budget.usedBytes = budget.limitBytes;
    expect(await findUnlistedRouteFiles(fs, '/p', budget)).toEqual([]);
  });

  it('stays silent when app/routes.ts is missing', async () => {
    expect(await unlisted(seedWith('', ['app/routes/orphan.tsx']))).toEqual([]);
  });

  it('stays silent when app/routes.ts is a symbolic link', async () => {
    const root = await tempDir({ prefix: 'route-file-unlisted-link-' });
    try {
      await mkdir(join(root, 'app/routes'), { recursive: true });
      await writeFile(join(root, 'app/routes/orphan.tsx'), PAGE);
      await writeFile(join(root, 'real-routes.ts'), ROUTES_TS);
      await symlink('../real-routes.ts', join(root, 'app/routes.ts'));
      expect(await findUnlistedRouteFiles(createNodeRuntimeServices().fs!, root)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('has no finding for the example project', async () => {
    const base = new URL('../../../../apps/full-stack/', import.meta.url);
    const routesTs = await readFile(new URL('app/routes.ts', base), 'utf8');
    const files: string[] = [];
    const walk = async (relative: string): Promise<void> => {
      for (const entry of await readdir(new URL(relative, base), { withFileTypes: true })) {
        const next = `${relative}/${entry.name}`;
        if (entry.isDirectory()) await walk(next);
        else if (/\.(?:tsx|ts|jsx|js)$/.test(entry.name)) files.push(next);
      }
    };
    await walk('app/routes');
    expect(
      await findUnlistedRouteFiles(
        createFakeFs({
          '/p/package.json': '{}',
          '/p/app/routes.ts': routesTs,
          ...Object.fromEntries(files.map((file) => [`/p/${file}`, PAGE])),
        }),
        '/p',
      ),
    ).toEqual([]);
  });
});

describe('setu.W010 through setu check', () => {
  const run = async (seed: Record<string, string>, args: readonly string[]) => {
    const err = createRecorder();
    const log = createRecorder();
    const code = await runCli(args, {
      fs: createFakeFs(seed),
      cwd: '/app',
      now: () => 0,
      log: log.sink,
      error: err.sink,
    });
    return { code, err: err.text(), log: log.text() };
  };
  const seed = {
    '/app/package.json': '{}',
    '/app/app/routes.ts': ROUTES_TS,
    '/app/app/routes/orphan.tsx': PAGE,
  };

  it('warns, passes unless strict, and prints the repair', async () => {
    const warned = await run(seed, ['check']);
    expect(warned.code).toBe(0);
    expect(warned.err).toContain(
      'warning setu.W010: app/routes/orphan.tsx is not read by app/routes.ts, so it never becomes a route.',
    );
    expect(warned.err).toContain(
      'Move it into app/routes/_app/ or app/routes/_auth/, or name it in app/routes.ts. A component that is not a page belongs outside app/routes/.',
    );
    expect((await run(seed, ['check', '--strict'])).code).toBe(1);
  });

  it('reports in --json with its pointers', async () => {
    const { code, log } = await run(seed, ['check', '--json']);
    expect(code).toBe(0);
    const document = JSON.parse(log) as {
      projects: { findings: { id: string; path: string; docsUrl: string; repair: string }[] }[];
    };
    const finding = document.projects[0]?.findings.find((entry) => entry.id === 'setu.W010');
    expect(finding?.path).toBe('app/routes/orphan.tsx');
    expect(finding?.docsUrl).toBe('https://setu-ts.dev/packages/cli/check-repairs/#setuw010');
    expect(finding?.repair).toContain('#setuw010');
  });

  it('is silenced by id and by path', async () => {
    for (const silence of [
      JSON.stringify({ silence: ['setu.W010'] }),
      JSON.stringify({ silence: [{ id: 'setu.W010', path: 'app/routes/orphan.tsx' }] }),
    ]) {
      const silenced = await run({ ...seed, '/app/.setu-ts/check.json': silence }, [
        'check',
        '--strict',
      ]);
      expect(silenced.code).toBe(0);
      expect(silenced.err).not.toContain('setu.W010');
      expect(silenced.log).toContain('1 silenced');
    }
  });
});
