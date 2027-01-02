/**
 * Command-level tests for `setu generate module`.
 *
 * The aggregate schematic is the only one that reads project state beyond the
 * manifest and the only one emitting a file the CLI rewrites, so its command
 * path is tested apart from the per-schematic unit tests.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { createFakeFs, createRecorder, type FakeFs } from '../fixtures/fake-fs.ts';
import { parseArgs } from '../../src/args.ts';
import { runGenerateCommand } from '../../src/commands/generate.ts';
import { runCli } from '../../src/cli.ts';
import { projectFiles, resolveHost } from '../../src/templates/project-files.ts';
import { FULL_STACK_TEMPLATE } from '../../src/templates/full-stack.ts';
import { REST_TEMPLATE } from '../../src/templates/rest.ts';
import ts from 'typescript';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The repository root, from this file rather than the working directory. */
const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

for (const template of [REST_TEMPLATE, FULL_STACK_TEMPLATE])
  it(`X91-1 ${template === FULL_STACK_TEMPLATE ? 'full-stack' : 'REST'} adoption passes check and generated module type-check`, async () => {
    const files = projectFiles('svc', 'node', resolveHost(template, 'node'));
    const h = harness(
      Object.fromEntries(files.map((file) => [`/app/${file.path}`, file.contents])),
    );
    await h.fs.rm('/app/deno.json');
    if (template === FULL_STACK_TEMPLATE) {
      for (const file of files)
        if (file.path.startsWith('src/modules/')) await h.fs.rm(`/app/${file.path}`);
      await h.fs.writeFile(
        '/app/src/controllers/orders.controller.ts',
        new TextEncoder().encode(
          "import type { IRouterApi, IServiceRegistry } from '@setu-ts/common';\nexport function registerOrdersRoutes(router: IRouterApi, services?: IServiceRegistry): void { void router; void services; }\n",
        ),
      );
    } else expect(await h.run(['controller', 'orders'])).toBe(0);
    const original = h.fs.read('/app/src/controllers/orders.controller.ts');
    if (template === FULL_STACK_TEMPLATE) {
      // The adopted controller keeps its own routes, which may shadow a page
      // at /orders: --page is refused before anything moves (CodeRabbit #582).
      expect(await h.run(['module', 'orders', '--adopt-controllers', '--page'])).toBe(1);
      expect(h.err.text()).toContain('with --page while adopting');
      expect(h.fs.read('/app/src/controllers/orders.controller.ts')).toBe(original);
    }
    expect(await h.run(['module', 'orders', '--adopt-controllers']), h.err.text()).toBe(0);
    expect(h.fs.read('/app/src/modules/orders/orders.controller.ts')).toBe(original);
    expect(
      await runCli(['check'], {
        fs: h.fs,
        cwd: '/app',
        now: () => 0,
        log: () => {},
        error: h.err.sink,
      }),
      h.err.text(),
    ).toBe(0);
    const configured = ts.readConfigFile(resolve(ROOT, 'tsconfig.check.json'), ts.sys.readFile);
    const parsed = ts.parseJsonConfigFileContent(configured.config, ts.sys, ROOT);
    const options: ts.CompilerOptions = {
      ...parsed.options,
      composite: false,
      isolatedDeclarations: false,
      declaration: false,
      declarationMap: false,
      noEmit: true,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      paths: {
        ...Object.fromEntries(
          Object.entries(parsed.options.paths ?? {}).map(([key, paths]) => [
            key,
            paths.map((path) => resolve(ROOT, path)),
          ]),
        ),
        '*': [resolve(ROOT, 'node_modules/*')],
      },
      typeRoots: [
        resolve(ROOT, 'node_modules/@types'),
        resolve(ROOT, 'packages/runtime/node_modules/@types'),
      ],
      types: ['node', 'deno'],
    };
    const host = ts.createCompilerHost(options);
    const readFile = host.readFile.bind(host);
    const fileExists = host.fileExists.bind(host);
    host.readFile = (path) => (h.fs.has(path) ? h.fs.read(path) : readFile(path));
    host.fileExists = (path) => h.fs.has(path) || fileExists(path);
    host.directoryExists = (path) =>
      path === '/app' || path.startsWith('/app/') || ts.sys.directoryExists(path);
    host.getSourceFile = (path, languageVersion) => {
      const source = host.readFile(path);
      return source === undefined
        ? undefined
        : ts.createSourceFile(path, source, languageVersion, true);
    };
    const roots = [
      ...new Set([...files.map((file) => `/app/${file.path}`), ...h.fs.projectWrites]),
    ].filter(
      (path) =>
        /\.tsx?$/.test(path) &&
        h.fs.has(path) &&
        (template !== FULL_STACK_TEMPLATE || path.startsWith('/app/src/modules/')),
    );
    const program = ts.createProgram(roots, options, host);
    const errors = ts
      .getPreEmitDiagnostics(program)
      .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
    expect(errors).toEqual([]);
  }, 120_000);

/** A Deno manifest declaring the given `@setu-ts` packages as installed. */
const manifest = (...packages: readonly string[]) =>
  JSON.stringify({
    imports: Object.fromEntries(
      packages.map((p) => [`@setu-ts/${p}`, `jsr:@setu-ts/${p}@^0.1.0-alpha.1`]),
    ),
  });

/** A class-based project manifest. */
const CLASS_BASED = { '/app/deno.json': manifest('decorator-plugin', 'di-plugin') };

interface Harness {
  readonly fs: FakeFs;
  readonly out: ReturnType<typeof createRecorder>;
  readonly err: ReturnType<typeof createRecorder>;
  run(argv: readonly string[]): Promise<number>;
}

function harness(seed: Readonly<Record<string, string>> = CLASS_BASED): Harness {
  const fs = createFakeFs(seed);
  const out = createRecorder();
  const err = createRecorder();
  return {
    fs,
    out,
    err,
    run: (argv) =>
      runGenerateCommand(parseArgs(argv), {
        warnAboutAncestorManifest: () => {},
        fs,
        cwd: '/app',
        now: () => Date.UTC(2026, 6, 28, 12, 30, 45),
        log: out.sink,
        error: err.sink,
      }),
  };
}

describe('setu generate module', () => {
  it('refuses to rewrite a module index without the marker line, naming why', async () => {
    const h = harness({ '/app/deno.json': manifest('logger-plugin') });
    expect(await h.run(['module', 'orders'])).toBe(0);
    const mine = 'export function registerOrdersModule(router: unknown) { void router; }\n';
    await h.fs.writeFile('/app/src/modules/orders/index.ts', new TextEncoder().encode(mine));
    expect(await h.run(['route', 'summary', '--module', 'orders'])).toBe(1);
    expect(h.err.text()).toContain('Refusing to overwrite existing files:');
    expect(h.err.text()).toContain("A module index there is the project's own");
    expect(h.err.text()).not.toContain('A test support file');
    expect(h.fs.read('/app/src/modules/orders/index.ts')).toBe(mine);
  });
  it('warns before rewriting a hand-edited module index, naming what it removes', async () => {
    const h = harness({ '/app/deno.json': manifest('logger-plugin') });
    expect(await h.run(['module', 'orders'])).toBe(0);
    const index = h.fs.read('/app/src/modules/orders/index.ts');
    await h.fs.writeFile(
      '/app/src/modules/orders/index.ts',
      new TextEncoder().encode(
        index.replace(
          /( {4}register\(router, services as IServiceRegistry\);\n {2}\})/,
          "$1\n  console.log('hand');",
        ),
      ),
    );
    expect(await h.run(['route', 'summary', '--module', 'orders'])).toBe(0);
    expect(h.err.lines).toEqual(
      expect.arrayContaining([
        'warning: src/modules/orders/index.ts differs from what setu sync writes; rewriting it removes:',
        "    console.log('hand');",
      ]),
    );
    expect(h.fs.read('/app/src/modules/orders/index.ts')).not.toContain("console.log('hand')");
    // Innocent: an unedited index is rewritten without a warning.
    const before = h.err.lines.length;
    expect(await h.run(['route', 'other', '--module', 'orders'])).toBe(0);
    expect(h.err.lines.slice(before).join('\n')).not.toContain('rewriting it removes');
  });
  it('never imports a quoted artifact name into a flat or module barrel', async () => {
    const h = harness({ '/app/deno.json': manifest('logger-plugin') });
    expect(await h.run(['module', 'orders'])).toBe(0);
    await h.fs.writeFile(
      `/app/src/modules/orders/q'y.controller.ts`,
      new TextEncoder().encode("export function registerQ'yRoutes() {}"),
    );
    expect(await h.run(['route', 'summary', '--module', 'orders'])).toBe(0);
    expect(h.fs.read('/app/src/modules/orders/index.ts')).not.toContain("q'y");
    // A flat project, with its own barrel.
    const flat = harness({ '/app/deno.json': manifest('logger-plugin') });
    await flat.fs.writeFile(
      `/app/src/controllers/q'y.controller.ts`,
      new TextEncoder().encode("export function registerQ'yRoutes() {}"),
    );
    expect(await flat.run(['route', 'health'])).toBe(0);
    expect(flat.fs.read('/app/src/controllers/index.ts')).not.toContain("q'y");
  });
  it('reports hostile artifact names escaped and never lists them in either barrel', async () => {
    const h = harness({ '/app/deno.json': manifest('logger-plugin') });
    expect(await h.run(['module', 'orders'])).toBe(0);
    const hostile = "q'y\n\u001b[31m";
    await h.fs.writeFile(
      `/app/src/modules/orders/${hostile}.controller.ts`,
      new TextEncoder().encode(`export function registerQ'yRoutes() {}`),
    );
    expect(await h.run(['route', 'summary', '--module', 'orders'])).toBe(0);
    expect(h.fs.read('/app/src/modules/orders/index.ts')).not.toContain("q'y");
    const flat = harness({ '/app/deno.json': manifest('logger-plugin') });
    await flat.fs.writeFile(
      `/app/src/controllers/${hostile}.controller.ts`,
      new TextEncoder().encode(`export function registerQ'yRoutes() {}`),
    );
    expect(await flat.run(['route', 'health'])).toBe(0);
    expect(flat.fs.read('/app/src/controllers/index.ts')).not.toContain("q'y");
    for (const run of [h, flat]) {
      expect(run.err.text()).toContain(
        'not a kebab-case identifier, so it cannot be listed in the barrel. Rename the file.',
      );
      expect(run.err.lines.some((line) => line.includes(hostile))).toBe(false);
      expect(run.err.text()).not.toContain('\u001b');
    }
  });
  it('excludes a class-based module with a missing declaration export instead of importing it as legacy', async () => {
    const h = harness({
      ...CLASS_BASED,
      '/app/src/modules/broken/broken.controller.ts': 'export class BrokenController {}',
      '/app/src/modules/broken/broken.service.ts': 'export class BrokenService {}',
      '/app/src/modules/broken/broken.module.ts': 'export class RenamedModule {}',
    });
    expect(await h.run(['module', 'orders'])).toBe(0);
    const barrel = h.fs.read('/app/src/modules/index.ts');
    expect(barrel).toContain('OrdersModule');
    expect(barrel).not.toContain('Broken');
    expect(h.err.text()).toContain('BrokenModule');
    expect(h.err.text()).toContain('as an export');
  });
  it('writes nine files and reads the generated module declaration back', async () => {
    const h = harness();

    expect(await h.run(['module', 'user'])).toBe(0);

    expect(h.fs.projectWrites).toEqual([
      '/app/src/modules/user/user.service.ts',
      '/app/src/modules/user/user.controller.ts',
      '/app/src/modules/user/user.module.ts',
      '/app/src/modules/user/index.ts',
      '/app/src/modules/index.ts',
      '/app/src/modules/user/user.test.ts',
      '/app/src/modules/user/user.e2e.test.ts',
      '/app/test/support/server.ts',
      // Written once: the app-owned helper every non-Workers test builds through.
      '/app/test/support/app.ts',
    ]);
    expect(h.fs.read('/app/src/modules/user/user.controller.ts')).toContain(
      'export class UserController',
    );
    expect(h.fs.read('/app/src/modules/user/user.module.ts')).toContain('@Module({');
    expect(h.fs.read('/app/src/modules/index.ts')).toContain('UserModule');
  });

  it('writes functional route output when decorators are absent', async () => {
    const h = harness({ '/app/deno.json': manifest('logger-plugin') });

    expect(await h.run(['module', 'user'])).toBe(0);

    expect(h.fs.projectWrites).toContain('/app/src/modules/user/user.controller.ts');
    expect(h.fs.read('/app/src/modules/user/user.controller.ts')).toContain('status(201)');
  });

  it('lists a previously generated module alongside the new one', async () => {
    // The barrel is a function of what is on disk, so the second generate must
    // pick the first module up rather than dropping it.
    const h = harness();
    await h.run(['module', 'billing']);

    expect(await h.run(['module', 'user'])).toBe(0);

    const barrel = h.fs.read('/app/src/modules/index.ts');
    expect(barrel).toContain('BillingModule');
    expect(barrel).toContain('UserModule');
  });

  it('preserves the old barrel exports while reporting a legacy module', async () => {
    const h = harness({
      ...CLASS_BASED,
      '/app/src/modules/users/users.controller.ts': 'export class UsersController {}',
      '/app/src/modules/users/users.service.ts': 'export class UsersService {}',
      '/app/src/modules/index.ts': '// old CLI-managed module barrel',
    });

    expect(await h.run(['module', 'orders'])).toBe(0);

    const barrel = h.fs.read('/app/src/modules/index.ts');
    expect(barrel).toContain('export const MODULES');
    expect(barrel).toContain('export const MODULE_CONTROLLERS');
    expect(barrel).toContain('export const MODULE_SERVICES');
    expect(barrel).toContain('UsersController');
    expect(barrel).toContain('UsersService');
    // The declared module joins MODULES; only the legacy one is listed by class.
    expect(barrel).toContain('OrdersModule');
    expect(barrel).not.toContain('OrdersController');
    expect(h.err.text()).toContain('MODULES activation barrel');
  });

  it('reports a module directory whose name cannot enter the barrel, escaped', async () => {
    const hostile = 'Bad\u001b[31m';
    const h = harness({
      ...CLASS_BASED,
      [`/app/src/modules/${hostile}/${hostile}.controller.ts`]: 'export class X {}',
      [`/app/src/modules/${hostile}/${hostile}.service.ts`]: 'export class Y {}',
    });

    expect(await h.run(['module', 'orders'])).toBe(0);

    const barrel = h.fs.read('/app/src/modules/index.ts');
    expect(barrel).toContain('OrdersModule');
    expect(barrel).not.toContain('Bad');
    const report = h.err.text();
    expect(report).toContain('its name is not a kebab-case identifier');
    // The control character is escaped, never written to the terminal raw.
    expect(report).not.toContain('\u001b');
    expect(report).toContain('src/modules/Bad');
  });

  it('refuses to regenerate a module over its own files', async () => {
    // The barrel is exempt from the overwrite check; the module's own files are
    // not, so a repeat must still refuse rather than silently rewriting work.
    const h = harness();
    await h.run(['module', 'user']);
    const writesBefore = h.fs.projectWrites.length;

    expect(await h.run(['module', 'user'])).toBe(1);

    expect(h.fs.projectWrites.length).toBe(writesBefore);
    expect(h.err.text()).toContain('Refusing to overwrite existing files');
    expect(h.err.text()).toContain('/app/src/modules/user/user.service.ts');
    // The exemption must not leak into the error report.
    expect(h.err.text()).not.toContain('/app/src/modules/index.ts');
  });

  it('prints all nine planned paths under --dry-run and writes nothing', async () => {
    const h = harness();

    expect(await h.run(['module', 'user', '--dry-run'])).toBe(0);

    expect(h.fs.projectWrites).toEqual([]);
    expect(h.fs.projectMkdirs).toEqual([]);
    const printed = h.out.lines.filter((l) => l.startsWith('would create'));
    expect(printed.length).toBe(9);
    expect(h.out.text()).toContain('would create /app/src/modules/index.ts');
    expect(h.out.text()).toContain('would create /app/test/support/app.ts');
  });

  it('roots both the scan and the writes at --dir', async () => {
    const h = harness({ '/elsewhere/deno.json': manifest('decorator-plugin') });

    expect(await h.run(['module', 'user', '--dir', '/elsewhere'])).toBe(0);

    expect(h.fs.projectWrites).toContain('/elsewhere/src/modules/index.ts');
    expect(h.fs.projectWrites.every((p) => p.startsWith('/elsewhere/'))).toBe(true);
  });

  it('succeeds in a project that has no src/modules directory yet', async () => {
    // `readdir` rejects there; the scan must report no modules rather than
    // failing the command.
    const h = harness();

    expect(await h.run(['module', 'first'])).toBe(0);

    expect(h.fs.read('/app/src/modules/index.ts')).toContain('FirstModule');
  });

  it('rejects a name that cannot begin an identifier', async () => {
    const h = harness();

    expect(await h.run(['module', '2fa'])).toBe(2);

    expect(h.fs.projectWrites).toEqual([]);
  });

  it('appears in the schematic list for a decorated project', async () => {
    const h = harness();

    expect(await h.run(['--help'])).toBe(0);

    expect(h.out.text()).toContain('module');
    expect(h.out.text()).not.toContain('module  (unavailable');
  });

  it('is listed when the decorator plugin is absent', async () => {
    const h = harness({ '/app/deno.json': manifest('logger-plugin') });

    expect(await h.run(['--help'])).toBe(0);

    expect(h.out.text()).toContain('module');
    expect(h.out.text()).not.toContain('module  (unavailable');
  });
});
