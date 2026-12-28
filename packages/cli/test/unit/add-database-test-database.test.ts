/**
 * The database a project's own tests use: `setu add database` names it in `.env.test`, writes
 * the script that migrates it, and the test server refuses to run against any other one.
 */
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import process from 'node:process';
import { format } from 'prettier';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../../src/cli.ts';
import {
  MIGRATE_TEST_PATH,
  migrateTestScript,
  testDatabaseUrl,
} from '../../src/commands/add-database.ts';
import {
  APP_SUPPORT_PATH,
  MODULE_CONTEXT_PATH,
  renderModuleContextSupport,
  renderTestAppSupport,
  renderTestServer,
  renderTestServerWithoutDatabaseCheck,
  TEST_SERVER_PATH,
} from '../../src/schematics/test-harness.ts';
import { createFakeFs } from '../fixtures/fake-fs.ts';

const POSTGRES = 'postgresql://postgres:postgres@127.0.0.1:5432/app_test';
const SQLITE = 'file:./test.db';

const TEST_ADDRESSES = [
  [' ', '.env.test names no test database'],
  ['postgres://localhost', 'Add the database name'],
  ['postgres://localhost/', 'Add the database name'],
  ['postgresql://u:p@db:5432', 'Add the database name'],
  ['postgresql://u:hidden@db:5432', 'Add the database name'],
  ['POSTGRES://localhost', 'Add the database name'],
  ['postgres://localhost?sslmode=disable', 'Add the database name'],
  ['postgres://localhost/app_test', undefined],
  ['postgres:///app_test?host=/tmp', undefined],
  ['mysql://localhost/app_test', undefined],
  ['file:./test.db', undefined],
  ['libsql://db-org.turso.io', undefined],
  ['postgres://u:hidden@bad host/app_test', undefined],
] as const;

/** A scaffolded project in memory, with what its commands printed. */
async function project(runtime = 'node', template = 'rest') {
  const fs = createFakeFs();
  const out: string[] = [];
  const run = (argv: readonly string[], cwd = '/work/svc') =>
    runCli(argv, {
      fs,
      cwd,
      now: () => 0,
      log: (line) => void out.push(line),
      error: (line) => void out.push(line),
    });
  const args = ['new', 'svc', '--template', template, '--runtime', runtime, '--yes'];
  expect(await run(args, '/work'), out.join('\n')).toBe(0);
  out.length = 0;
  return {
    fs,
    out,
    run,
    dir: '/work/svc',
    read: (path: string) => fs.read(`/work/svc/${path}`),
    has: (path: string) => fs.has(`/work/svc/${path}`),
    write: (path: string, text: string) =>
      fs.writeFile(`/work/svc/${path}`, new TextEncoder().encode(text)),
  };
}

describe('setu add database and the test database', () => {
  it.each([
    ['node', 'drizzle', 'postgresql', POSTGRES],
    ['node', 'drizzle', 'sqlite', SQLITE],
    ['bun', 'prisma', 'postgresql', POSTGRES],
    ['deno', 'drizzle', 'postgresql', POSTGRES],
  ])('gives %s %s on %s a database of its own', async (runtime, type, dialect, url) => {
    const p = await project(runtime);
    const args = ['add', 'database', '--type', type, '--dialect', dialect, '--yes'];
    expect(await p.run(args), p.out.join('\n')).toBe(0);
    expect(p.read('.env.test')).toContain(`\nDATABASE_URL=${url}\n`);
    expect(p.read(MIGRATE_TEST_PATH)).toBe(
      migrateTestScript(type, dialect, runtime as 'node' | 'bun' | 'deno'),
    );
    const manifest = p.read(runtime === 'deno' ? 'deno.json' : 'package.json');
    const { scripts, tasks } = JSON.parse(manifest) as Record<string, Record<string, string>>;
    // Every test command loads the file, except on Bun, whose test runner does so itself.
    if (runtime !== 'bun')
      for (const name of ['test', 'test:e2e'])
        expect((scripts ?? tasks)![name], name).toContain('.env.test');
    if (runtime === 'deno')
      expect(p.out).toContain(`db:migrate:test: deno run -A ${MIGRATE_TEST_PATH}`);
    else
      expect(scripts!['db:migrate:test']).toBe(
        `${runtime === 'bun' ? 'bun' : 'tsx'} ${MIGRATE_TEST_PATH}`,
      );
    expect(p.out.join('\n')).toContain(
      `The tests have their own database, ${url} (DATABASE_URL in .env.test; change it there if your server is another). Run db:migrate:test before them`,
    );
    expect(p.read(APP_SUPPORT_PATH)).toBe(renderTestAppSupport(true));
    for (const file of ['.gitignore', '.dockerignore'])
      expect(p.read(file).includes('test.db'), file).toBe(dialect === 'sqlite');
  });

  it.each(['node', 'deno'])(
    'keeps an address and a script a %s project already has, and loads the address',
    async (runtime) => {
      const p = await project(runtime);
      await p.write('.env.test', 'DATABASE_URL=postgresql://me:hidden@mine/tests\n');
      await p.write(MIGRATE_TEST_PATH, '// mine\n');
      expect(await p.run(['add', 'database', '--type', 'drizzle', '--yes'])).toBe(0);
      expect(p.read('.env.test')).toBe('DATABASE_URL=postgresql://me:hidden@mine/tests\n');
      expect(p.read(MIGRATE_TEST_PATH)).toBe('// mine\n');
      const { scripts, tasks } = JSON.parse(
        p.read(runtime === 'deno' ? 'deno.json' : 'package.json'),
      ) as Record<string, Record<string, string>>;
      for (const name of ['test', 'test:e2e'])
        expect((scripts ?? tasks)![name], name).toContain('.env.test');
      expect(p.out.join('\n')).toContain('their own database, the one .env.test names.');
      expect(p.out.join('\n')).not.toContain('hidden');
    },
  );

  it("names the address to add to a project's own file that lacks it", async () => {
    const p = await project();
    await p.write('.env.test', 'OTHER=1\n');
    expect(await p.run(['add', 'database', '--type', 'drizzle', '--yes'])).toBe(0);
    expect(p.read('.env.test')).toBe('OTHER=1\n');
    expect(p.out.join('\n')).toContain(`add DATABASE_URL=${POSTGRES} there.\n`);
    expect(p.out.join('\n')).toContain(
      'no database of their own until .env.test names one as DATABASE_URL: those that use test/support/app.ts or test/support/server.ts stop with an error.',
    );
    expect(p.out.join('\n')).not.toContain('The tests have their own database');
  });

  it('tells an edited support file every case to stop in', async () => {
    for (const file of [APP_SUPPORT_PATH, TEST_SERVER_PATH]) {
      const p = await project();
      await p.write('.env.test', 'OTHER=1\n');
      await p.write(file, 'export {};\n');
      expect(await p.run(['add', 'database', '--type', 'drizzle', '--yes'])).toBe(0);
      expect(p.out.join('\n')).toContain(
        'when .env.test names no DATABASE_URL, its address contains ${, or process.env.DATABASE_URL is another address.',
      );
      const other = file === APP_SUPPORT_PATH ? TEST_SERVER_PATH : APP_SUPPORT_PATH;
      expect(p.out.join('\n')).toContain(`: those that use ${other} stop with an error.`);
    }
  });

  const buildApp = 'export async function build() { return createApp(); }';
  it.each([
    ['a direct call', `assertTestDatabase(); ${buildApp}`, true],
    ['an awaited call', `await assertTestDatabase(); ${buildApp}`, true],
    ['a conditional call', `if (process.env.CI) assertTestDatabase(); ${buildApp}`, false],
    [
      'a Worker harness that starts after the check',
      'export async function startTestServer() { assertTestDatabase(); const harness = createTestHarness({ workers: [] }); return harness.listen(); }',
      true,
    ],
    ['a parenthesized callee', `(assertTestDatabase)(); ${buildApp}`, true],
    [
      'a call in the exported builder',
      'export async function build() { assertTestDatabase(); return await createApp(); }',
      true,
    ],
    [
      'a call in an unused function',
      `function unused() { assertTestDatabase(); } ${buildApp}`,
      false,
    ],
    [
      'a return before the call',
      'export async function build() { if (skip) return; assertTestDatabase(); return createApp(); }',
      false,
    ],
    [
      'a call after the app is built',
      'export async function build() { const app = await createApp(); assertTestDatabase(); return app; }',
      false,
    ],
    [
      'a guard in another export',
      'export function other() { assertTestDatabase(); } ' + buildApp,
      false,
    ],
    [
      'an imported builder alias',
      "import { createApp as make } from '../setu.config.ts'; export function build() { assertTestDatabase(); return make(); }",
      true,
    ],
    [
      'a builder called as a member',
      "import * as cfg from '../setu.config.ts'; export function build() { assertTestDatabase(); return cfg.createApp(); }",
      true,
    ],
    [
      'a builder called through local helpers',
      "import { createApp as make } from '../setu.config.ts'; function first() { return second(); } function second() { return make(); } export function build() { assertTestDatabase(); return first(); }",
      true,
    ],
    [
      'an exported function builds before the module check',
      "import * as cfg from '../setu.config.ts'; export function build() { return cfg.createApp(); } build(); assertTestDatabase();",
      false,
    ],
    [
      'a different exported builder omits the check',
      "import { createApp as make } from '../setu.config.ts'; export function guarded() { assertTestDatabase(); return createApp(); } export function other() { return make(); }",
      false,
    ],
    [
      'an exported default builder omits the check',
      "import { createApp as make } from '../setu.config.ts'; export function guarded() { assertTestDatabase(); return createApp(); } function other() { return make(); } export default other;",
      false,
    ],
    [
      'a check inside a try block',
      "import { createApp as make } from '../setu.config.ts'; export function build() { try { assertTestDatabase(); } catch {} return make(); }",
      false,
    ],
    ['a block comment', '/*\nassertTestDatabase();\n*/\n' + buildApp, false],
    ['a line comment', '// assertTestDatabase();\n' + buildApp, false],
    ['template text', 'const text = `\nassertTestDatabase();\n`; ' + buildApp, false],
    ['a declaration', 'function assertTestDatabase() {} ' + buildApp, false],
    ['an import', "import { assertTestDatabase } from './mine.ts'; " + buildApp, false],
    ['an incomplete file', 'assertTestDatabase();\nconst =', false],
  ] as const)(
    'recognises an unconditional check before the app is built: %s',
    async (_title, source, found) => {
      const p = await project();
      await p.write('.env.test', 'OTHER=1\n');
      for (const file of [APP_SUPPORT_PATH, TEST_SERVER_PATH]) await p.write(file, source);
      expect(await p.run(['add', 'database', '--type', 'drizzle', '--yes'])).toBe(0);
      for (const file of [APP_SUPPORT_PATH, TEST_SERVER_PATH]) {
        expect(p.read(file)).toBe(source);
        expect(p.out.join('\n').includes(`${file} was edited`)).toBe(!found);
      }
      expect(p.out.join('\n').includes('stop with an error')).toBe(found);
    },
  );

  const guardedHelper =
    "import { createApp } from '../setu.config.ts'; async function build() { return await createApp(); } " +
    'export async function start() { assertTestDatabase(); return build(); } ';
  it.each([
    ['held in another exported name', 'export const raw = build;', false],
    ['exported under another name', 'export { build as raw };', false],
    ['held in an object', 'export const support = { build };', false],
    ['called by a method', 'export const support = { raw() { return build(); } };', false],
    ['called by a class', 'export class Support { raw() { return build(); } }', false],
    ['handed to a function', 'export const raw = () => retry(build);', false],
    ['called in a callback', 'export const raw = () => retry(() => build());', false],
    ['wrapped once', 'export const raw = once(build);', false],
    ['called where written', 'export const raw = () => (async () => build())();', false],
    ['called by a test hook', 'beforeAll(() => build());', false],
    ['called as a default value', 'export function raw(app = build()) { return app; }', false],
    ['bypassed by the builder itself', 'export const raw = once(createApp);', false],
    ['bypassed by exporting the builder', 'export { createApp };', false],
    ['exported with the whole configuration', "export * from '../setu.config.ts';", false],
    ['exported in a namespace', "export * as config from '../setu.config.ts';", false],
    [
      'held through the whole configuration',
      "import * as config from '../setu.config.ts'; export const raw = () => boot(config);",
      false,
    ],
    [
      'imported as the default export',
      "import app from '../setu.config.ts'; export const raw = () => app();",
      false,
    ],
    [
      'given another name while destructured',
      "export async function raw() { const { createApp: make } = await import('../setu.config.ts'); return make(); }",
      false,
    ],
    [
      'reached through an optional member',
      "import * as config from '../setu.config.ts'; export const raw = () => config?.createApp();",
      false,
    ],
    [
      'reads another member of the configuration',
      "import * as config from '../setu.config.ts'; export const name = config.APP_NAME; export * from './other.ts';",
      true,
    ],
    [
      'bound from the default export',
      "import build from '../setu.config.ts'; export const raw = build.bind(null);",
      false,
    ],
    [
      'left in a rest element',
      "import * as config from '../setu.config.ts'; export const { host, ...builders } = config;",
      false,
    ],
    [
      'exported while destructured',
      "export const { createTestHarness } = await import('../setu.config.ts');",
      false,
    ],
    [
      'reads a member through a default import or a type assertion',
      "import app, * as config from '../setu.config.ts'; export const port = app.port; const { host } = app; export const name = (config as { NAME?: string }).NAME;",
      true,
    ],
    ['named only in a type', 'export type App = Awaited<ReturnType<typeof build>>;', true],
    [
      'handed on after the check',
      'export const raw = () => { assertTestDatabase(); return retry(() => build(), build); };',
      true,
    ],
  ] as const)(
    'counts every use of a helper that builds the app: %s',
    async (_title, source, found) => {
      const p = await project();
      await p.write('.env.test', 'OTHER=1\n');
      await p.write(APP_SUPPORT_PATH, guardedHelper + source);
      expect(await p.run(['add', 'database', '--type', 'drizzle', '--yes'])).toBe(0);
      expect(p.out.join('\n').includes(`${APP_SUPPORT_PATH} was edited`)).toBe(!found);
    },
  );

  it('accepts a builder destructured at the top level and used after the check', async () => {
    const p = await project();
    await p.write('.env.test', 'OTHER=1\n');
    await p.write(
      APP_SUPPORT_PATH,
      "const { createApp } = await import('../setu.config.ts'); " +
        'export async function start() { assertTestDatabase(); return await createApp(); }',
    );
    expect(await p.run(['add', 'database', '--type', 'drizzle', '--yes'])).toBe(0);
    expect(p.out.join('\n')).not.toContain(`${APP_SUPPORT_PATH} was edited`);
  });

  it('counts a default import held under the name createApp', async () => {
    const p = await project();
    await p.write('.env.test', 'OTHER=1\n');
    await p.write(
      APP_SUPPORT_PATH,
      "import createApp from '../setu.config.ts'; export const raw = () => createApp(); " +
        'export function start() { assertTestDatabase(); return createTestHarness(); }',
    );
    expect(await p.run(['add', 'database', '--type', 'drizzle', '--yes'])).toBe(0);
    expect(p.out.join('\n')).toContain(`${APP_SUPPORT_PATH} was edited`);
  });

  it.each(TEST_ADDRESSES.filter(([, reason]) => reason !== undefined))(
    'reports a refused test address without promising a database: %s',
    async (address, reason) => {
      const p = await project();
      const text = `DATABASE_URL=${JSON.stringify(address)}\n`;
      await p.write('.env.test', text);
      expect(await p.run(['add', 'database', '--type', 'drizzle', '--yes'])).toBe(0);
      expect(p.read('.env.test')).toBe(text);
      const out = p.out.join('\n');
      expect(out).toContain(
        reason === '.env.test names no test database' ? 'have no database of their own' : reason,
      );
      expect(out).not.toContain('The tests have their own database');
      expect(out.includes('stop with an error')).toBe(address.trim() === '');
      if (address.trim() !== '') expect(out).not.toContain(address);
      expect(out).not.toContain('hidden');
    },
  );

  it('looks for the check once in a file of blank lines', async () => {
    const p = await project();
    await p.write(APP_SUPPORT_PATH, '\n'.repeat(400_000));
    expect(await p.run(['add', 'database', '--type', 'drizzle', '--yes'])).toBe(0);
    expect(p.out.join('\n')).toContain(`${APP_SUPPORT_PATH} was edited`);
  });

  it('promises no stop when no support file checks the address', async () => {
    const p = await project();
    await p.write('.env.test', 'OTHER=1\n');
    for (const file of [APP_SUPPORT_PATH, TEST_SERVER_PATH])
      await p.write(file, '// assertTestDatabase();\n');
    expect(await p.run(['add', 'database', '--type', 'drizzle', '--yes'])).toBe(0);
    expect(p.out.join('\n')).toContain('until .env.test names one as DATABASE_URL. Then run');
  });

  it.each(['#DATABASE_URL=', 'DATABASE_URL= # '])(
    'does not take %s for an address',
    async (off) => {
      const p = await project();
      const add = ['add', 'database', '--type', 'drizzle', '--yes'];
      expect(await p.run(add)).toBe(0);
      const text = p.read('.env.test').replace('\nDATABASE_URL=', `\n${off}`);
      await p.write('.env.test', text);
      p.out.length = 0;
      expect(await p.run(add)).toBe(0);
      expect(p.read('.env.test')).toBe(text);
      expect(p.out.join('\n')).toContain('no database of their own until .env.test names one');
      expect(p.out.join('\n')).not.toContain('The tests have their own database');
    },
  );

  it('loads an address the configuration reads too, without changing the file', async () => {
    const p = await project();
    await p.write(
      'setu.config.ts',
      p.read('setu.config.ts').replace("'.env'", "'.env', '.env.test'"),
    );
    await p.write('.env.test', 'DATABASE_URL=postgresql://me:hidden@mine/tests\n');
    expect(await p.run(['add', 'database', '--type', 'drizzle', '--yes'])).toBe(0);
    expect(p.read('.env.test')).toBe('DATABASE_URL=postgresql://me:hidden@mine/tests\n');
    expect(p.read('package.json')).toContain('--env-file-if-exists=.env.test');
    expect(p.out.join('\n')).toContain('their own database, the one .env.test names.');
    expect(p.out.join('\n')).not.toContain('was not written');
  });

  it('claims no test database when the configuration loads .env.test', async () => {
    const p = await project();
    const config = p.read('setu.config.ts');
    await p.write('setu.config.ts', config.replace("'.env'", "'.env', '.env.test'"));
    expect(p.read('setu.config.ts')).not.toBe(config);
    expect(await p.run(['add', 'database', '--type', 'drizzle', '--yes'])).toBe(0);
    expect(p.has('.env.test')).toBe(false);
    expect(p.out.join('\n')).toContain(
      'no database of their own while setu.config.ts names .env.test: those that use test/support/app.ts or test/support/server.ts stop with an error.',
    );
    expect(p.out.join('\n')).toContain(
      'Take it out of setu.config.ts, then run this command again.',
    );
    // Following the advice gives them one.
    await p.write('setu.config.ts', config);
    expect(await p.run(['add', 'database', '--type', 'drizzle', '--yes'])).toBe(0);
    expect(p.read('.env.test')).toContain(`\nDATABASE_URL=${POSTGRES}\n`);
    expect(p.read('package.json')).toContain('--env-file-if-exists=.env.test');
  });

  it.each([
    [APP_SUPPORT_PATH, renderTestAppSupport(), renderTestAppSupport(true)],
    // As `setu new` wrote it before the check existed.
    [TEST_SERVER_PATH, renderTestServerWithoutDatabaseCheck(), renderTestServer('node')],
  ])('checks the address in %s, unless the file was edited', async (file, plain, checked) => {
    expect(plain).not.toContain('assertTestDatabase');
    expect(plain).not.toContain('parseEnv');
    const layout = { parser: 'typescript', printWidth: 100, singleQuote: true } as const;
    const added = await format(checked, layout);
    const cases = [
      // As every release that wrote it laid it out in a project.
      ['formatted', await format(plain, layout), added, false],
      ['formatted differently', plain.replaceAll("'", '"'), added, false],
      ['edited', `${plain}// mine\n`, `${plain}// mine\n`, true],
      ['edited, with the check', `${checked}// mine\n`, `${checked}// mine\n`, false],
    ] as const;
    for (const [name, before, after, told] of cases) {
      const p = await project();
      await p.write(file, before);
      expect(await p.run(['add', 'database', '--type', 'drizzle', '--yes'])).toBe(0);
      expect(p.read(file), name).toBe(after);
      expect(p.out.join('\n').includes(`${file} was edited`), name).toBe(told);
      // A second run changes nothing and says nothing new.
      p.out.length = 0;
      expect(await p.run(['add', 'database', '--type', 'drizzle', '--yes'])).toBe(0);
      expect(p.read(file), name).toBe(after);
    }
  });

  it('names an example file in the schema config only when it shows the variable', async () => {
    for (const [value, advice] of [
      ["'.env'", 'set it in .env (.env.example shows it) or in the environment.'],
      ['process.env.ENV_FILE', 'set it in .env or in the environment.'],
    ] as const) {
      const p = await project();
      const config = p.read('setu.config.ts');
      await p.write(
        'setu.config.ts',
        config.replace("envFilePath: '.env'", `envFilePath: ${value}`),
      );
      expect(p.read('setu.config.ts')).toContain(`envFilePath: ${value}`);
      expect(await p.run(['add', 'database', '--type', 'drizzle', '--yes'])).toBe(0);
      expect(p.read('drizzle.config.ts')).toContain(advice);
    }
  });

  it('ignores the SQLite file a project names for its tests itself', async () => {
    const args = ['add', 'database', '--type', 'drizzle', '--dialect', 'sqlite', '--yes'];
    for (const [address, ignored] of [
      ['file:./integration.db', 'integration.db'],
      ['file:data/./tests.db', 'data/tests.db'],
      ['file:./.data/test.db', '.data/test.db'],
      ['file:data/../tests.db?tls=0', 'tests.db'],
      // Outside the project, or no file: nothing to list.
      ['file:../shared.db', undefined],
      ['file:data/../../shared.db', undefined],
      ['file:/var/shared.db', undefined],
      [':memory:', undefined],
      ['file::memory:?cache=shared', undefined],
      ['file:./shared.db copy', undefined],
    ] as const) {
      const p = await project();
      await p.write('.env.test', `DATABASE_URL=${address}\n`);
      expect(await p.run(args), p.out.join('\n')).toBe(0);
      for (const file of ['.gitignore', '.dockerignore']) {
        const lines = p.read(file).split('\n');
        if (ignored !== undefined)
          expect(
            lines.filter((line) => line.endsWith(ignored) || line.endsWith(`${ignored}-*`)),
            `${address} ${file}`,
          ).toHaveLength(2);
        expect(p.read(file), `${address} ${file}`).not.toContain('shared.db');
      }
      expect(p.out.join('\n').includes('was not added to .gitignore'), address).toBe(
        address === 'file:./shared.db copy',
      );
    }
  });

  it('ignores an absolute SQLite address in the project dotenv file', async () => {
    const p = await project();
    await p.write('.env', 'DATABASE_URL=file:///work/svc/data/local-absolute.db\n');
    expect(
      await p.run(['add', 'database', '--dialect', 'sqlite', '--type', 'drizzle', '--yes']),
    ).toBe(0);
    for (const ignore of ['.gitignore', '.dockerignore'])
      expect(p.read(ignore).split('\n')).toEqual(
        expect.arrayContaining(['data/local-absolute.db', 'data/local-absolute.db-*']),
      );
  });

  it('gives each workspace member a test database of its own', async () => {
    const fs = createFakeFs();
    const out: string[] = [];
    const run = (argv: readonly string[], cwd: string) =>
      runCli(argv, {
        fs,
        cwd,
        now: () => 0,
        log: (l) => void out.push(l),
        error: (l) => void out.push(l),
      });
    expect(await run(['new', 'shop', '--workspace'], '/work'), out.join('\n')).toBe(0);
    for (const [member, database] of [
      ['order-api', 'order_api_test'],
      ['billing', 'billing_test'],
    ] as const) {
      const app = ['g', 'app', member, '--template', 'rest'];
      expect(await run(app, '/work/shop'), out.join('\n')).toBe(0);
      const dir = `/work/shop/apps/${member}`;
      expect(
        await run(['add', 'database', '--type', 'drizzle', '--yes'], dir),
        out.join('\n'),
      ).toBe(0);
      expect(fs.read(`${dir}/.env.test`)).toContain(`5432/${database}\n`);
    }
  });

  it('writes none of it for a store in memory', async () => {
    const p = await project();
    expect(await p.run(['add', 'database', '--type', 'memory', '--yes'])).toBe(0);
    expect(p.has(MIGRATE_TEST_PATH)).toBe(false);
    expect(p.has('.env.test') && p.read('.env.test').includes('DATABASE_URL')).toBe(false);
  });

  it('lists its own files when a Deno project loads no dotenv file at all', async () => {
    const p = await project('deno');
    await p.write('setu.config.ts', p.read('setu.config.ts').replace("envFilePath: '.env', ", ''));
    expect(p.read('setu.config.ts')).not.toContain('envFilePath');
    expect(
      await p.run(['add', 'database', '--type', 'drizzle', '--dialect', 'sqlite', '--yes']),
      p.out.join('\n'),
    ).toBe(0);
    expect(p.out.join('\n')).toContain(
      'Set DATABASE_URL (local default file:./local.db) in the environment',
    );
    for (const file of ['.gitignore', '.dockerignore']) {
      const lines = p.read(file).split('\n');
      expect(
        lines.filter((line) => line === 'local.db' || line === 'test.db'),
        file,
      ).toHaveLength(2);
    }
  });

  it('gives module tests a memory database, unless their context file was edited', async () => {
    const add = ['add', 'database', '--type', 'drizzle', '--yes'];
    const plain = renderModuleContextSupport(false);
    const database = renderModuleContextSupport(true);
    const cases = [
      ['as written', plain, database, false],
      ['formatted differently', plain.replaceAll("'", '"'), database, false],
      ['edited', `${plain}// mine\n`, `${plain}// mine\n`, true],
      ['edited, with a database', `${database}// mine\n`, `${database}// mine\n`, false],
    ] as const;
    for (const [name, before, after, told] of cases) {
      const p = await project('node', 'full-stack');
      expect(await p.run(['g', 'module', 'notes'])).toBe(0);
      expect(p.read(MODULE_CONTEXT_PATH)).toBe(plain);
      await p.write(MODULE_CONTEXT_PATH, before);
      p.out.length = 0;
      expect(await p.run(add), p.out.join('\n')).toBe(0);
      expect(p.read(MODULE_CONTEXT_PATH), name).toBe(after);
      expect(p.out.join('\n').includes(`${MODULE_CONTEXT_PATH} was edited`), name).toBe(told);
    }
    // A module generated after the database gets the same file.
    const later = await project('node', 'full-stack');
    expect(await later.run(add)).toBe(0);
    expect(await later.run(['g', 'module', 'notes'])).toBe(0);
    expect(later.read(MODULE_CONTEXT_PATH)).toBe(database);
  });
});

describe('a workspace member keeps its file database out of the image', () => {
  const ADD = ['add', 'database', '--type', 'drizzle', '--dialect', 'sqlite', '--yes'];

  /** A workspace with one member, and what its commands printed. */
  async function member(runtime = 'node') {
    const fs = createFakeFs();
    const out: string[] = [];
    const run = (argv: readonly string[], cwd: string) =>
      runCli(argv, {
        fs,
        cwd,
        now: () => 0,
        log: (line) => void out.push(line),
        error: (line) => void out.push(line),
      });
    expect(
      await run(['new', 'shop', '--workspace', '--runtime', runtime], '/work'),
      out.join('\n'),
    ).toBe(0);
    out.length = 0;
    expect(await run(['g', 'app', 'api', '--template', 'rest'], '/work/shop'), out.join('\n')).toBe(
      0,
    );
    out.length = 0;
    return {
      fs,
      out,
      run,
      dir: '/work/shop/apps/api',
      manifestPath: '/work/shop/setu.workspace.json',
      readManifest: () =>
        JSON.parse(fs.read('/work/shop/setu.workspace.json')) as {
          members: {
            name: string;
            deploy?: { readonly dockerignore?: readonly string[] };
            generatedSecrets?: readonly string[];
          }[];
        },
      rootDockerignore: () => fs.read('/work/shop/.dockerignore'),
    };
  }

  it('records an absolute SQLite address relative to its workspace member', async () => {
    const m = await member();
    await m.fs.writeFile(
      `${m.dir}/.env`,
      new TextEncoder().encode(`DATABASE_URL=file:${m.dir}/data/member-absolute.db\n`),
    );
    expect(await m.run(ADD, m.dir), m.out.join('\n')).toBe(0);
    expect(m.readManifest().members[0]?.deploy?.dockerignore).toEqual(
      expect.arrayContaining(['data/member-absolute.db', 'data/member-absolute.db-*']),
    );
    expect(m.rootDockerignore()).toContain('apps/api/data/member-absolute.db\n');
  });

  it.each(['node', 'bun', 'deno'])(
    'records the files a %s member writes in the manifest and the root .dockerignore, and a re-run writes nothing',
    async (runtime) => {
      const m = await member(runtime);
      expect(await m.run(ADD, m.dir), m.out.join('\n')).toBe(0);
      // The member's own .gitignore still lists the files; the manifest carries
      // the rules the root renderer spells with the member's prefix.
      expect(m.fs.read(`${m.dir}/.gitignore`)).toContain('local.db');
      const deploy = m.readManifest().members[0]?.deploy?.dockerignore;
      expect(deploy).toEqual(['local.db', 'local.db-*', 'test.db', 'test.db-*']);
      const root = m.rootDockerignore().split('\n');
      for (const line of [
        'apps/api/local.db',
        'apps/api/local.db-*',
        'apps/api/test.db',
        'apps/api/test.db-*',
      ])
        expect(root, line).toContain(line);
      // A second run records nothing new and writes nothing.
      const writesBefore = m.fs.projectWrites.length;
      const manifestBefore = m.fs.read(m.manifestPath);
      const ignoreBefore = m.rootDockerignore();
      m.out.length = 0;
      expect(await m.run(ADD, m.dir), m.out.join('\n')).toBe(0);
      expect(m.out.join('\n')).toContain('is already installed');
      expect(m.fs.projectWrites.length).toBe(writesBefore);
      expect(m.fs.read(m.manifestPath)).toBe(manifestBefore);
      expect(m.rootDockerignore()).toBe(ignoreBefore);
    },
  );

  it('appends only what is missing to a member that already records deploy settings', async () => {
    const m = await member();
    // Recorded by hand, as a developer or `setu adopt` would have.
    const recorded = JSON.parse(m.fs.read(m.manifestPath)) as {
      members: { deploy?: Record<string, unknown> }[];
    };
    recorded.members[0]!.deploy = { replicas: 2, dockerignore: ['secrets/'] };
    await m.fs.writeFile(
      m.manifestPath,
      new TextEncoder().encode(`${JSON.stringify(recorded, null, 2)}\n`),
    );
    await m.fs.writeFile(`${m.dir}/.dockerignore`, new TextEncoder().encode('# mine\n'));
    expect(await m.run(ADD, m.dir), m.out.join('\n')).toBe(0);
    // Existing entries keep their place, and every other deploy setting stands.
    expect(m.readManifest().members[0]?.deploy).toEqual({
      replicas: 2,
      dockerignore: ['secrets/', 'local.db', 'local.db-*', 'test.db', 'test.db-*'],
    });
    const root = m.rootDockerignore().split('\n');
    for (const line of ['apps/api/secrets/', 'apps/api/local.db', 'apps/api/test.db'])
      expect(root, line).toContain(line);
    // The member's own .dockerignore is still updated when it exists, as today.
    expect(m.fs.read(`${m.dir}/.dockerignore`)).toContain('local.db');
  });

  it('adds auth and database in one batch with one edit per path', async () => {
    const m = await member();
    const before = m.fs.projectWrites.length;
    expect(
      await m.run(
        ['add', 'auth', 'database', '--type', 'drizzle', '--dialect', 'sqlite', '--yes'],
        m.dir,
      ),
      m.out.join('\n'),
    ).toBe(0);
    // One edit per package: the auth package recorded its secret, and the
    // database package extended the same file instead of writing over it.
    expect(m.out.join('\n').split('updated /work/shop/setu.workspace.json')).toHaveLength(3);
    const saved = m.readManifest().members[0];
    expect(saved?.generatedSecrets).toEqual(['JWT_SECRET']);
    expect(saved?.deploy?.dockerignore).toEqual(['local.db', 'local.db-*', 'test.db', 'test.db-*']);
    const root = m.rootDockerignore().split('\n');
    for (const line of ['apps/api/local.db', 'apps/api/test.db'])
      expect(root, line).toContain(line);
    expect(m.fs.projectWrites.length).toBeGreaterThan(before);
  });

  it('lists the file every loaded dotenv file names, the first one included', async () => {
    const m = await member();
    const config = `${m.dir}/setu.config.ts`;
    await m.fs.writeFile(
      config,
      new TextEncoder().encode(
        m.fs.read(config).replace("envFilePath: '.env'", "envFilePath: ['.env.local', '.env']"),
      ),
    );
    await m.fs.writeFile(
      `${m.dir}/.env.local`,
      new TextEncoder().encode('DATABASE_URL=file:./mine.db\n'),
    );
    await m.fs.writeFile(
      `${m.dir}/.env`,
      new TextEncoder().encode('DATABASE_URL=file:a.db\nDATABASE_URL=file:b.db\n'),
    );
    expect(await m.run(ADD, m.dir), m.out.join('\n')).toBe(0);
    expect(m.fs.read(`${m.dir}/.gitignore`).split('\n')).toContain('mine.db');
    expect(m.rootDockerignore().split('\n')).toContain('apps/api/mine.db');
    expect(m.out.join('\n')).toContain('cannot tell which database DATABASE_URL in .env names');
  });

  it('plans the same member files for --dry-run and says nothing was added', async () => {
    const m = await member();
    const writesBefore = m.fs.projectWrites.length;
    expect(await m.run([...ADD, '--dry-run'], m.dir), m.out.join('\n')).toBe(0);
    const text = m.out.join('\n');
    expect(text).toContain('would update /work/shop/setu.workspace.json');
    expect(text).toContain('would update /work/shop/.dockerignore');
    expect(text).not.toContain('Added local.db');
    expect(m.fs.projectWrites.length).toBe(writesBefore);
  });

  /** Every address form the path rule decides on, and the file it lists, if any. */
  const FORMS: readonly {
    readonly address: string;
    readonly path: string | undefined;
    readonly byHand: boolean;
    readonly unresolved?: true;
  }[] = [
    { address: 'file:mine.db', path: 'mine.db', byHand: false },
    { address: 'file:./mine.db', path: 'mine.db', byHand: false },
    { address: 'file:data/mine.db', path: 'data/mine.db', byHand: false },
    { address: 'file:mine.db?mode=rwc', path: 'mine.db', byHand: false },
    { address: 'file:../shared.db', path: undefined, byHand: false },
    { address: 'file:/var/shared.db', path: undefined, byHand: false },
    { address: 'file:///var/shared.db', path: undefined, byHand: false },
    { address: ':memory:', path: undefined, byHand: false },
    { address: 'file::memory:?cache=shared', path: undefined, byHand: false },
    { address: 'libsql://ws.example.dev/db', path: undefined, byHand: false },
    { address: 'postgresql://u:hidden@db/app', path: undefined, byHand: false },
    { address: 'file:${DB}.db', path: undefined, byHand: false, unresolved: true },
    { address: '${DB}', path: undefined, byHand: false, unresolved: true },
    { address: 'file:./shared.db copy', path: undefined, byHand: true },
  ];

  it.each(['.env.test', '.env'] as const)(
    'applies one path rule to the address %s names in a standalone project',
    async (source) => {
      for (const form of FORMS) {
        const p = await project();
        await p.fs.writeFile(
          `${p.dir}/${source}`,
          new TextEncoder().encode(`DATABASE_URL=${form.address}\n`),
        );
        expect(await p.run(ADD, p.dir), `${form.address}: ${p.out.join('\n')}`).toBe(0);
        for (const ignore of ['.gitignore', '.dockerignore']) {
          const listed = p.fs
            .read(`${p.dir}/${ignore}`)
            .split('\n')
            .filter((line) => line === form.path || line === `${form.path}-*`);
          expect(listed, `${form.address} in ${source}: ${ignore}`).toHaveLength(
            form.path === undefined ? 0 : 2,
          );
        }
        const text = p.out.join('\n');
        expect(
          text.includes(`The file ${source} names was not added to .gitignore and .dockerignore`),
          form.address,
        ).toBe(form.byHand);
        expect(
          text.includes(`cannot tell which database DATABASE_URL in ${source} names`),
          form.address,
        ).toBe(form.unresolved === true);
        // A name the run cannot spell is never printed.
        expect(text.includes('shared.db copy'), form.address).toBe(false);
      }
    },
  );

  it.each(['.env.test', '.env'] as const)(
    'applies one path rule to the address %s names in a workspace member',
    async (source) => {
      for (const form of FORMS) {
        const m = await member();
        await m.fs.writeFile(
          `${m.dir}/${source}`,
          new TextEncoder().encode(`DATABASE_URL=${form.address}\n`),
        );
        expect(await m.run(ADD, m.dir), `${form.address}: ${m.out.join('\n')}`).toBe(0);
        // The member's own .gitignore lists the file exactly as a standalone
        // project's does; its .dockerignore, when it has one, does too.
        const listed = m.fs
          .read(`${m.dir}/.gitignore`)
          .split('\n')
          .filter((line) => line === form.path || line === `${form.path}-*`);
        expect(listed, `${form.address} in ${source}: .gitignore`).toHaveLength(
          form.path === undefined ? 0 : 2,
        );
        expect(m.readManifest().members[0]?.deploy?.dockerignore, form.address).toEqual([
          'local.db',
          'local.db-*',
          'test.db',
          'test.db-*',
          ...(form.path === undefined ? [] : [form.path, `${form.path}-*`]),
        ]);
        const root = m.rootDockerignore().split('\n');
        const spelled =
          form.path === undefined ? [] : [`apps/api/${form.path}`, `apps/api/${form.path}-*`];
        for (const line of spelled) expect(root, `${form.address} root: ${line}`).toContain(line);
        expect(root).not.toContain('apps/api/shared.db copy');
        const text = m.out.join('\n');
        expect(
          text.includes(
            `The file ${source} names was not added to .gitignore and deploy.dockerignore in setu.workspace.json: add it and its -* companions there, then run setu sync at the workspace root.`,
          ),
          form.address,
        ).toBe(form.byHand);
        expect(
          text.includes(`cannot tell which database DATABASE_URL in ${source} names`),
          form.address,
        ).toBe(form.unresolved === true);
        expect(text.includes('shared.db copy'), form.address).toBe(false);
      }
    },
  );
});

it('names a test database beside each local address', () => {
  expect(testDatabaseUrl('postgresql://u:p@127.0.0.1:5432/app')).toBe(
    'postgresql://u:p@127.0.0.1:5432/app_test',
  );
  expect(testDatabaseUrl('postgresql://u:p@127.0.0.1:5432/app', 'order-api')).toBe(
    'postgresql://u:p@127.0.0.1:5432/order_api_test',
  );
  expect(testDatabaseUrl('file:./local.db', 'order-api')).toBe(SQLITE);
});

describe('the generated files, run', () => {
  let dir = '';
  afterEach(() => rm(dir, { recursive: true, force: true }));

  async function files(contents: Readonly<Record<string, string>>): Promise<void> {
    dir = await mkdtemp(join(tmpdir(), 'setu-test-database-'));
    for (const [path, text] of Object.entries({
      'package.json': '{"type":"module"}',
      ...contents,
    })) {
      await mkdir(dirname(join(dir, path)), { recursive: true });
      await writeFile(join(dir, path), text);
    }
  }

  function node(script: string, env: NodeJS.ProcessEnv): { code: number | null; text: string } {
    const inherited: NodeJS.ProcessEnv = { ...process.env };
    delete inherited['DATABASE_URL'];
    const result = spawnSync(process.execPath, [join(dir, script)], {
      cwd: dir,
      env: { ...inherited, ...env },
      encoding: 'utf8',
      timeout: 30_000,
    });
    return { code: result.status, text: result.stdout + result.stderr };
  }

  it.each([
    ['the test database', `DATABASE_URL=${POSTGRES}\n`, POSTGRES, true],
    ['another one', `DATABASE_URL=${POSTGRES}\n`, 'postgresql://u:hidden@db/app', false],
    ['none', `DATABASE_URL=${POSTGRES}\n`, undefined, false],
    ['a file that names none', 'SESSION_SECRET=x\n', 'postgresql://u:hidden@db/app', false],
    ['a file that has it commented out', `#DATABASE_URL=${POSTGRES}\n`, POSTGRES, false],
    ['no file', undefined, 'postgresql://u:hidden@db/app', false],
    // The application may load its own dotenv file or have a default address.
    ['no file, and no address', undefined, undefined, false],
    ['a file that names none, and no address', 'SESSION_SECRET=x\n', undefined, false],
    ['a file that names none, and an empty address', 'SESSION_SECRET=x\n', '', false],
    ['an empty address in both', 'DATABASE_URL=\n', '', false],
  ])('boots the application only on the test database: %s', async (_name, file, url, starts) => {
    await files({
      ...(file === undefined ? {} : { '.env.test': file }),
      'setu.config.ts': "export const createApp = () => { throw new Error('started'); };\n",
      'test/support/server.ts': renderTestServer('node'),
      'run.ts':
        "import { startTestServer } from './test/support/server.ts';\nawait startTestServer();\n",
      [APP_SUPPORT_PATH]: renderTestAppSupport(true),
      [MIGRATE_TEST_PATH]: '// written by setu add database\n',
      'node_modules/@setu-ts/testing/package.json': '{"type":"module","main":"index.js"}',
      'node_modules/@setu-ts/testing/index.js': 'export const createTestApp = () => {};\n',
      'in-process.ts':
        "import { createTestApplication } from './test/support/app.ts';\nawait createTestApplication();\n",
    });
    for (const script of ['run.ts', 'in-process.ts']) {
      const { text } = node(script, url === undefined ? {} : { DATABASE_URL: url });
      expect(text.includes('Error: started'), text).toBe(starts);
      const refusal = file?.startsWith('DATABASE_URL=p')
        ? 'DATABASE_URL is not the test database'
        : '.env.test names no test database';
      expect(text.includes(refusal), text).toBe(!starts);
      expect(text).not.toContain('hidden');
    }
  });

  it.each(TEST_ADDRESSES)(
    'checks a test database address before starting: %s',
    async (address, refusal) => {
      await files({
        '.env.test': `DATABASE_URL=${JSON.stringify(address)}\n`,
        'setu.config.ts': "export const createApp = () => { throw new Error('started'); };\n",
        'test/support/server.ts': renderTestServer('node'),
        'run.ts':
          "import { startTestServer } from './test/support/server.ts';\nawait startTestServer();\n",
        [MIGRATE_TEST_PATH]: '// test migration entry\n',
      });
      const result = node('run.ts', { DATABASE_URL: address });
      expect(result.code).toBe(1);
      expect(result.text).toContain(refusal ?? 'Error: started');
      expect(result.text.includes('Error: started')).toBe(refusal === undefined);
      if (refusal !== undefined && address.trim() !== '')
        expect(result.text).not.toContain(address);
      expect(result.text).not.toContain('hidden');
    },
  );

  it.each([
    ['an unset address', 'SESSION_SECRET=x\n'],
    ['a blank address', 'DATABASE_URL=" "\n'],
  ])('allows %s in a project without a migration script', async (_title, text) => {
    await files({
      '.env.test': text,
      'setu.config.ts': "export const createApp = () => { throw new Error('started'); };\n",
      'test/support/server.ts': renderTestServer('node'),
      'run.ts':
        "import { startTestServer } from './test/support/server.ts';\nawait startTestServer();\n",
    });
    for (const env of [{ DATABASE_URL: 'postgresql://db/app' }, {}])
      expect(node('run.ts', env).text).toContain('Error: started');
  });

  it('says how to write a $ in the address, which Deno and Bun expand', async () => {
    await files({
      '.env.test': 'DATABASE_URL=postgresql://u:pa$word@db/tests\n',
      'setu.config.ts': 'export const createApp = () => {};\n',
      'test/support/server.ts': renderTestServer('node'),
      'run.ts':
        "import { startTestServer } from './test/support/server.ts';\nawait startTestServer();\n",
    });
    const { text } = node('run.ts', { DATABASE_URL: 'postgresql://u:pa@db/tests' });
    expect(text).toContain('Write each $ in the address as %24');
    expect(text).not.toContain('pa$word');
  });

  it.each([
    ['${DB_NAME}', false],
    ['app_${DB_NAME}_test', false],
    ['%24%7BDB_NAME%7D', true],
    ['$DB_NAME', true],
  ])('stops on an address that refers to another variable: %s', async (name, starts) => {
    const url = `postgresql://u:hidden@db/${name}`;
    await files({
      '.env.test': `DATABASE_URL='${url}'\nDB_NAME=tests\n`,
      'setu.config.ts': "export const createApp = () => { throw new Error('started'); };\n",
      'test/support/server.ts': renderTestServer('node'),
      'run.ts':
        "import { startTestServer } from './test/support/server.ts';\nawait startTestServer();\n",
    });
    // Node passes the text on as it stands, so it equals the file's.
    const { text } = node('run.ts', { DATABASE_URL: url });
    expect(text.includes('Error: started'), text).toBe(starts);
    expect(text.includes('refers to another variable. Write the address in full'), text).toBe(
      !starts,
    );
    expect(text).not.toContain('hidden');
  });

  /** A stand-in for the schema tool, which records the command and the address it got. */
  async function tool(name: string, exit = 0): Promise<NodeJS.ProcessEnv> {
    const path = join(dir, 'bin', name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(
      path,
      `#!/bin/sh\necho "${name} $* $DATABASE_URL" > "${join(dir, 'called')}"\nexit ${exit}\n`,
    );
    await chmod(path, 0o755);
    return { PATH: `${dirname(path)}${delimiter}${process.env['PATH'] ?? ''}` };
  }

  it('migrates the database .env.test names, whatever the shell exports', async () => {
    await files({
      '.env.test': `DATABASE_URL=${SQLITE}\n`,
      [MIGRATE_TEST_PATH]: migrateTestScript('drizzle', 'sqlite', 'node'),
    });
    const env = await tool('drizzle-kit', 3);
    const { code, text } = node(MIGRATE_TEST_PATH, { ...env, DATABASE_URL: 'file:./local.db' });
    expect(await readFile(join(dir, 'called'), 'utf8'), text).toBe(
      `drizzle-kit migrate ${SQLITE}\n`,
    );
    // The tool's own failure is the script's.
    expect(code).toBe(3);
  });

  it('refuses to migrate when .env.test names no database', async () => {
    await files({
      '.env.test': 'SESSION_SECRET=x\n',
      [MIGRATE_TEST_PATH]: migrateTestScript('prisma', 'postgresql', 'node'),
    });
    const env = await tool('prisma');
    const { code, text } = node(MIGRATE_TEST_PATH, { ...env, DATABASE_URL: POSTGRES });
    expect(code).toBe(1);
    expect(text).toContain('Set DATABASE_URL in .env.test');
    await expect(readFile(join(dir, 'called'))).rejects.toThrow('ENOENT');
  });

  it('refuses a malformed address without printing it', async () => {
    await files({
      '.env.test': 'DATABASE_URL=postgres://u:hidden@bad host/app_test\n',
      [MIGRATE_TEST_PATH]: migrateTestScript('drizzle', 'postgresql', 'node'),
      'node_modules/pg/package.json': '{"type":"module","main":"index.js"}',
      'node_modules/pg/index.js': 'export default {};\n',
    });
    const { code, text } = node(MIGRATE_TEST_PATH, await tool('drizzle-kit'));
    expect(code).toBe(1);
    expect(text).toContain('DATABASE_URL in .env.test is not a valid address.');
    expect(text).not.toContain('hidden');
    await expect(readFile(join(dir, 'called'))).rejects.toThrow('ENOENT');
  });

  it.each([
    [0, ['connect postgres', 'SELECT odd"name', 'CREATE DATABASE "odd""name"', 'end']],
    [1, ['connect postgres', 'SELECT odd"name', 'end']],
  ])('creates a missing PostgreSQL database first, with %i found', async (found, expected) => {
    await files({
      '.env.test': "DATABASE_URL='postgresql://u:p@127.0.0.1:5432/odd%22name'\n",
      [MIGRATE_TEST_PATH]: migrateTestScript('drizzle', 'postgresql', 'node'),
      'node_modules/pg/package.json': '{"type":"module","main":"index.js"}',
      'node_modules/pg/index.js': `import { appendFileSync } from 'node:fs';
const log = (line) => appendFileSync(new URL('../../queries', import.meta.url), line + '\\n');
class Client {
  constructor(options) { this.name = new URL(options.connectionString).pathname.slice(1); }
  connect() { log('connect ' + this.name); }
  end() { log('end'); }
  query(text, values) {
    log(values ? 'SELECT ' + values[0] : text);
    return { rowCount: ${found} };
  }
}
export default { Client };
`,
    });
    const { code, text } = node(MIGRATE_TEST_PATH, await tool('drizzle-kit'));
    expect(code, text).toBe(0);
    expect((await readFile(join(dir, 'queries'), 'utf8')).trim().split('\n')).toEqual(expected);
    expect(await readFile(join(dir, 'called'), 'utf8')).toContain('/odd%22name');
  });
});
