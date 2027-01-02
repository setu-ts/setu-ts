/**
 * `setu add auth --sign-in`: the ready-made password sign-in of the
 * full-stack template. Each numbered rule of the task is one named test, and
 * rules 2 and 3 are tables: every refusal is the accepted project with ONE
 * change, judged on the exit code, the exact message and the untouched tree.
 *
 * @module
 */
import { mkdir, rm, writeFile } from 'node:fs/promises';
import * as ts from 'typescript';
import { describe, expect, it, vi, afterEach } from 'vitest';
import { runCli } from '../../../src/cli.ts';
import { FRAMEWORK_RANGE } from '../../../src/templates/framework-specifier.ts';
import { cliInvocation } from '../../../src/templates/project-files.ts';
import { siteUrl } from '../../../src/utils/repository-links.ts';
import { sameButFormatted } from '../../../src/utils/test-secrets.ts';
import {
  DATABASE_CLIENT_PATH,
  DATABASE_SCHEMA_PATH,
  databaseClientFile,
  databaseSchemaFile,
} from '../../../src/templates/database-module.ts';
import { FULL_STACK_APP_FILES } from '../../../src/templates/full-stack-app-files.ts';
import { ASSERT_TEST_DATABASE } from '../../../src/schematics/test-harness.ts';
import { renderRequireSignedIn } from '../../../src/schematics/module-full-stack.ts';
import {
  ACCOUNT_MODULE_DIR,
  ACCOUNT_TOKEN_PATH,
  AUTH_ARM_LITERAL,
  INDEX_ROUTE_PATH,
  LOGIN_PAGE_POLICY_KEY,
  LOGIN_PAGE_POLICY_LITERAL,
  LOGIN_ROUTE_PATH,
  LOGOUT_ROUTE_PATH,
  REQUIRE_SIGNED_IN_PATH,
  REQUIRE_USER_PATH,
  SESSION_STAMP_PATH,
  SIGN_IN_SUPPORT_PATH,
  USER_TABLE_PATH,
  accountEmailFile,
  accountModuleIndexFile,
  accountServiceFile,
  accountSessionStampFile,
  accountTokenFile,
  addUserModuleFile,
  indexRouteFile,
  loginRouteFile,
  logoutRouteFile,
  requireSignedInFile,
  requireUserServerFile,
  signInSupportFile,
  userTableFile,
} from '../../../src/templates/sign-in-files.ts';
import { createFakeFs, createRecorder } from '../../fixtures/fake-fs.ts';
import { PasswordHasher } from '@setu-ts/auth-plugin';
import { createRuntimeServices } from '@setu-ts/runtime';
import {
  serviceResolverContext,
  userContext,
  type RouterContextKey,
} from '@setu-ts/react-router-plugin';

/** The guide link the refusals and the output carry. */
const GUIDE_LINK = `${siteUrl('docs/auth-sign-in/#in-the-full-stack-template')}`;

/** The exact rule-2 refusal for each missing database file. */
const CLIENT_MISSING =
  'Run setu add database --type drizzle first: it writes src/database/client.ts, the module the registration calls.';
const SCHEMA_MISSING =
  'Run setu add database --type drizzle first: it writes src/database/schema.ts, the file the users table is exported from.';

/** What to do when that command writes neither file. */
const DATABASE_FILES_ADVICE =
  'If that command wrote neither file, remove the database registration from setu.config.ts ' +
  'and move aside whichever of the two files is left, then run it again.';

/** The paths a refusal must leave byte-identical, absence included. */
const WATCHED: readonly string[] = [
  'setu.config.ts',
  'package.json',
  'deno.json',
  DATABASE_SCHEMA_PATH,
  DATABASE_CLIENT_PATH,
  LOGIN_ROUTE_PATH,
  LOGOUT_ROUTE_PATH,
  INDEX_ROUTE_PATH,
  REQUIRE_USER_PATH,
  REQUIRE_SIGNED_IN_PATH,
  SIGN_IN_SUPPORT_PATH,
  USER_TABLE_PATH,
  SESSION_STAMP_PATH,
  ACCOUNT_TOKEN_PATH,
  `${ACCOUNT_MODULE_DIR}/account.service.ts`,
  `${ACCOUNT_MODULE_DIR}/add-user.ts`,
  `${ACCOUNT_MODULE_DIR}/email.ts`,
  `${ACCOUNT_MODULE_DIR}/index.ts`,
  'src/modules/index.ts',
];

/** A scaffolded project and a runner inside it, in the shape the tests need. */
async function project(...options: readonly string[]) {
  const fs = createFakeFs();
  const out = createRecorder();
  const err = createRecorder();
  const run = (argv: readonly string[], cwd = '/work/svc') => {
    (out.lines as string[]).length = 0;
    (err.lines as string[]).length = 0;
    return runCli(argv, {
      fs,
      cwd,
      now: () => 0,
      log: out.sink,
      error: err.sink,
    });
  };
  expect(await run(['new', 'svc', '--yes', ...options], '/work'), err.text()).toBe(0);
  return {
    fs,
    out,
    err,
    run,
    has: (path: string) => fs.has(`/work/svc/${path}`),
    read: (path: string) => fs.read(`/work/svc/${path}`),
    write: (path: string, text: string) =>
      fs.writeFile(`/work/svc/${path}`, new TextEncoder().encode(text)),
    rm: (path: string) => fs.rm(`/work/svc/${path}`),
  };
}

type Project = Awaited<ReturnType<typeof project>>;

/** The accepted project: full-stack, Drizzle database files, no auth yet. */
async function accepted(...options: readonly string[]): Promise<Project> {
  const dialect = options.includes('sqlite') ? 'sqlite' : 'postgresql';
  const h = await project(
    '--template',
    'full-stack',
    ...options.filter((option) => option !== 'sqlite'),
  );
  const args = ['add', 'database', '--type', 'drizzle', '--dialect', dialect];
  expect(await h.run(args), h.err.text()).toBe(0);
  return h;
}

/** The accepted project after `g module orders`, so every one of the six exists. */
async function acceptedWithModule(): Promise<Project> {
  const h = await accepted();
  expect(await h.run(['g', 'module', 'orders']), h.err.text()).toBe(0);
  return h;
}

/** Snapshots every watched path, absence included, for an unchanged-tree check. */
function snapshotOf(h: Project): readonly (readonly [string, string | undefined])[] {
  return WATCHED.map((path) => [path, h.has(path) ? h.read(path) : undefined] as const);
}

/** Expects the snapshot to be untouched and the run to have written nothing. */
function expectTreeUnchanged(
  h: Project,
  before: readonly (readonly [string, string | undefined])[],
  writesBefore: number,
): void {
  for (const [path, contents] of before) {
    expect(h.has(path) ? h.read(path) : undefined, path).toBe(contents);
  }
  expect(h.fs.projectWrites.length - writesBefore).toBe(0);
}

/** Parses one rendered file, answering the first syntax diagnostic, if any. */
function parseDiagnostic(contents: string, path: string): string | undefined {
  const result = ts.transpileModule(contents, {
    compilerOptions: {
      ...(path.endsWith('.tsx') ? { jsx: ts.JsxEmit.ReactJSX } : {}),
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
    },
    reportDiagnostics: true,
  });
  const first = result.diagnostics?.[0];
  return first === undefined ? undefined : ts.flattenDiagnosticMessageText(first.messageText, ' ');
}

/** Renders every file the command writes, for one dialect. */
function renderedFiles(dialect: 'postgresql' | 'sqlite'): readonly {
  readonly path: string;
  readonly contents: string;
}[] {
  return [
    userTableFile(dialect),
    accountEmailFile(),
    accountTokenFile(),
    accountServiceFile(),
    accountSessionStampFile(),
    accountModuleIndexFile(),
    addUserModuleFile('node'),
    loginRouteFile(),
    logoutRouteFile(),
    indexRouteFile(),
    requireUserServerFile('setu'),
    requireSignedInFile(),
    signInSupportFile(),
  ];
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('setu add auth --sign-in', () => {
  it('rule 1: --sign-in beside a second package is a usage error, and alone it runs (control)', async () => {
    const h = await accepted();
    const before = snapshotOf(h);
    const writesBefore = h.fs.projectWrites.length;
    expect(await h.run(['add', 'auth', 'session', '--sign-in'])).toBe(2);
    expect(h.err.lines).toEqual(['--sign-in applies only to setu add auth.']);
    expectTreeUnchanged(h, before, writesBefore);

    // The control: the flag with `auth` alone is accepted and writes.
    expect(await h.run(['add', 'auth', '--sign-in']), h.err.text()).toBe(0);
    expect(h.has(USER_TABLE_PATH)).toBe(true);
  });

  it('rule 1: --sign-in beside another plugin is a usage error (control: plain add session runs)', async () => {
    const h = await accepted();
    const before = snapshotOf(h);
    const writesBefore = h.fs.projectWrites.length;
    expect(await h.run(['add', 'session', '--sign-in'])).toBe(2);
    expect(h.err.lines).toEqual(['--sign-in applies only to setu add auth.']);
    expectTreeUnchanged(h, before, writesBefore);

    const control = await accepted();
    expect(await control.run(['add', 'session']), control.err.text()).toBe(0);
  });

  it('rule 2: refuses a project that is not the full-stack template, and writes not even the package', async () => {
    const h = await project('--template', 'rest');
    expect(await h.run(['add', 'database', '--type', 'drizzle']), h.err.text()).toBe(0);
    const before = snapshotOf(h);
    const writesBefore = h.fs.projectWrites.length;
    expect(await h.run(['add', 'auth', '--sign-in'])).toBe(1);
    expect(h.err.lines).toEqual([
      `Ready-made sign-in needs the functional full-stack template. Run ${cliInvocation('node')} ` +
        'new <name> --template full-stack.',
    ]);
    expectTreeUnchanged(h, before, writesBefore);
    expect(JSON.parse(h.read('package.json')).dependencies['@setu-ts/auth-plugin']).toBeUndefined();
  });

  it('rule 2: refuses a cloudflare-workers project, and writes nothing (control: Node writes)', async () => {
    const workers = await project('--template', 'full-stack', '--runtime', 'cloudflare-workers');
    const before = snapshotOf(workers);
    const writesBefore = workers.fs.projectWrites.length;
    expect(await workers.run(['add', 'auth', '--sign-in'])).toBe(1);
    expect(workers.err.lines).toContain(
      '--sign-in cannot apply on a cloudflare-workers project: it writes a Drizzle user table, ' +
        'and a Worker keeps its database in D1.',
    );
    expect(workers.err.lines).not.toContain(DATABASE_FILES_ADVICE);
    expectTreeUnchanged(workers, before, writesBefore);

    const node = await accepted();
    expect(await node.run(['add', 'auth', '--sign-in']), node.err.text()).toBe(0);
    expect(node.has(USER_TABLE_PATH)).toBe(true);
  });

  it.each([
    ['missing client.ts', 'missing-client', CLIENT_MISSING],
    ['missing schema.ts', 'missing-schema', SCHEMA_MISSING],
    [
      'an edited client.ts',
      'edited-client',
      'src/database/client.ts was edited, so the users table cannot join its table map. ' +
        'Compare it with what setu add database writes, then run this again.',
    ],
    [
      'an auth registration',
      'auth-present',
      `setu.config.ts already registers auth; ready-made sign-in writes that registration itself. See ${GUIDE_LINK}`,
    ],
    [
      'an account module',
      'account-present',
      `src/modules/account/ already exists; ready-made sign-in writes that module itself. See ${GUIDE_LINK}`,
    ],
    [
      'a users table',
      'table-present',
      `src/database/user-table.ts already exists; ready-made sign-in writes it itself. See ${GUIDE_LINK}`,
    ],
  ])(
    'rule 2: refuses the accepted project with %s, names it exactly, and writes nothing',
    async (_name, change, message) => {
      const h = await accepted();
      if (change === 'missing-client') await h.rm(DATABASE_CLIENT_PATH);
      if (change === 'missing-schema') await h.rm(DATABASE_SCHEMA_PATH);
      if (change === 'edited-client')
        await h.write(DATABASE_CLIENT_PATH, 'export const mine = 1;\n');
      if (change === 'auth-present') {
        expect(await h.run(['add', 'auth']), h.err.text()).toBe(0);
      }
      if (change === 'account-present') {
        await h.write(`${ACCOUNT_MODULE_DIR}/index.ts`, 'export {};\n');
      }
      if (change === 'table-present') {
        await h.write(USER_TABLE_PATH, 'export const users = 1;\n');
      }
      const before = snapshotOf(h);
      const writesBefore = h.fs.projectWrites.length;
      expect(await h.run(['add', 'auth', '--sign-in'])).toBe(1);
      expect(h.err.lines).toEqual(
        change.startsWith('missing') ? [message, DATABASE_FILES_ADVICE] : [message],
      );
      expectTreeUnchanged(h, before, writesBefore);
    },
  );

  it('rule 2: refuses when the users table or the account module cannot be read', async () => {
    const table = await accepted();
    await table.write(USER_TABLE_PATH, 'export const users = 1;\n');
    const stat = table.fs.stat.bind(table.fs);
    table.fs.stat = (path: string) =>
      path === `/work/svc/${USER_TABLE_PATH}`
        ? Promise.reject(new Error('EACCES: permission denied'))
        : stat(path);
    const before = snapshotOf(table);
    const writesBefore = table.fs.projectWrites.length;
    expect(await table.run(['add', 'auth', '--sign-in'])).toBe(1);
    expect(table.err.lines).toEqual([
      `Cannot read ${USER_TABLE_PATH}: make it readable, then run this again.`,
    ]);
    expectTreeUnchanged(table, before, writesBefore);

    const module = await accepted();
    await module.write(`${ACCOUNT_MODULE_DIR}/index.ts`, 'export {};\n');
    const statAccount = module.fs.stat.bind(module.fs);
    module.fs.stat = (path: string) =>
      path === `/work/svc/${ACCOUNT_MODULE_DIR}`
        ? Promise.reject(new Error('EACCES: permission denied'))
        : statAccount(path);
    expect(await module.run(['add', 'auth', '--sign-in'])).toBe(1);
    expect(module.err.lines).toEqual([
      `Cannot read ${ACCOUNT_MODULE_DIR}/: make it readable, then run this again.`,
    ]);
  });

  it('rule 3: the accepted project writes all seven files (control for the edited-file refusals)', async () => {
    const h = await accepted();
    expect(await h.run(['add', 'auth', '--sign-in']), h.err.text()).toBe(0);
    for (const path of [LOGIN_ROUTE_PATH, LOGOUT_ROUTE_PATH, INDEX_ROUTE_PATH, REQUIRE_USER_PATH]) {
      expect(h.has(path), path).toBe(true);
    }
    expect(h.has(REQUIRE_SIGNED_IN_PATH)).toBe(true);
    expect(h.has(SIGN_IN_SUPPORT_PATH)).toBe(true);
    expect(h.read('setu.config.ts')).toContain('sessionStamp: (principal) =>');
  });

  it.each([
    ['the login page', LOGIN_ROUTE_PATH],
    ['the sign-out page', LOGOUT_ROUTE_PATH],
    ['the home page', INDEX_ROUTE_PATH],
    ['the page guard', REQUIRE_USER_PATH],
  ])(
    'rule 3: refuses when %s was edited, names it in one refusal, and writes nothing',
    async (_name, path) => {
      const h = await accepted();
      await h.write(path, `${h.read(path)}\n// mine\n`);
      const before = snapshotOf(h);
      const writesBefore = h.fs.projectWrites.length;
      expect(await h.run(['add', 'auth', '--sign-in'])).toBe(1);
      expect(h.err.lines).toEqual([
        'These files were changed since setu wrote them, so nothing was written. ' +
          `Apply the sign-in changes by hand: ${GUIDE_LINK}`,
        `  ${path}`,
      ]);
      expectTreeUnchanged(h, before, writesBefore);
    },
  );

  it.each([
    ['the /api middleware', REQUIRE_SIGNED_IN_PATH],
    ['the test sign-in step', SIGN_IN_SUPPORT_PATH],
  ])(
    'rule 3: refuses when %s that g module wrote was edited, and writes nothing (control: unedited is replaced)',
    async (_name, path) => {
      const edited = await acceptedWithModule();
      await edited.write(path, `${edited.read(path)}\n// mine\n`);
      const before = snapshotOf(edited);
      const writesBefore = edited.fs.projectWrites.length;
      expect(await edited.run(['add', 'auth', '--sign-in'])).toBe(1);
      expect(edited.err.lines).toEqual([
        'These files were changed since setu wrote them, so nothing was written. ' +
          `Apply the sign-in changes by hand: ${GUIDE_LINK}`,
        `  ${path}`,
      ]);
      expectTreeUnchanged(edited, before, writesBefore);

      const replaced = await acceptedWithModule();
      expect(await replaced.run(['add', 'auth', '--sign-in']), replaced.err.text()).toBe(0);
      expect(
        sameButFormatted(
          replaced.read(path),
          path === REQUIRE_SIGNED_IN_PATH
            ? requireSignedInFile().contents
            : signInSupportFile().contents,
        ),
        path,
      ).toBe(true);
    },
  );

  it('rule 3: several edited files are named together in one refusal', async () => {
    const h = await accepted();
    await h.write(LOGIN_ROUTE_PATH, `${h.read(LOGIN_ROUTE_PATH)}\n// mine\n`);
    await h.write(INDEX_ROUTE_PATH, `${h.read(INDEX_ROUTE_PATH)}\n// mine\n`);
    const before = snapshotOf(h);
    const writesBefore = h.fs.projectWrites.length;
    expect(await h.run(['add', 'auth', '--sign-in'])).toBe(1);
    expect(h.err.lines).toEqual([
      'These files were changed since setu wrote them, so nothing was written. ' +
        `Apply the sign-in changes by hand: ${GUIDE_LINK}`,
      `  ${LOGIN_ROUTE_PATH}`,
      `  ${INDEX_ROUTE_PATH}`,
    ]);
    expectTreeUnchanged(h, before, writesBefore);
  });

  it('rule 3: a configuration the command cannot edit is named in the same refusal (control: an editable one is written)', async () => {
    // Two reactRouter arms: the parser cannot tell which one carries the key.
    const withheld = await accepted();
    const config = withheld.read('setu.config.ts');
    withheld.write(
      'setu.config.ts',
      config.replace('reactRouter: {', 'reactRouter: undefined,\n        reactRouter: {'),
    );
    const before = snapshotOf(withheld);
    const writesBefore = withheld.fs.projectWrites.length;
    expect(await withheld.run(['add', 'auth', '--sign-in'])).toBe(1);
    expect(withheld.err.lines[0]).toContain('These files were changed since setu wrote them');
    expect(withheld.err.lines).toContain('  setu.config.ts');
    expectTreeUnchanged(withheld, before, writesBefore);

    const editable = await accepted();
    expect(await editable.run(['add', 'auth', '--sign-in']), editable.err.text()).toBe(0);
    expect(editable.read('setu.config.ts')).toContain(LOGIN_PAGE_POLICY_KEY);
  });

  it('rule 4: plain setu add auth is as today: no sign-in files, no arm, the same recipe', async () => {
    const h = await accepted();
    const login = h.read(LOGIN_ROUTE_PATH);
    expect(await h.run(['add', 'auth']), h.err.text()).toBe(0);
    expect(h.has(USER_TABLE_PATH)).toBe(false);
    expect(h.read(LOGIN_ROUTE_PATH)).toBe(login);
    const config = h.read('setu.config.ts');
    expect(config).toContain('jwt: {}');
    expect(config).toContain('rbac: { roles: {} }');
    expect(config).not.toContain('sessionStamp');
    expect(config).not.toContain('pagePolicies');
    expect(config).not.toContain('providers: []');
    expect(h.out.text()).toContain(
      'For a ready-made password sign-in, run setu add auth --sign-in, after removing any auth',
    );
    expect(h.out.text()).toContain(siteUrl('docs/auth-sign-in/#in-the-full-stack-template'));
    expect(h.out.text()).toContain(
      'Its arm: auth: { signIn: { providers: [] }, local: { verify: (email, password, request) => <your credential check> } }',
    );
    for (const path of [ACCOUNT_TOKEN_PATH, SIGN_IN_SUPPORT_PATH]) {
      expect(h.has(path), path).toBe(false);
    }
  });

  it('rule 5: a second run finds its own work, says so, writes nothing and exits 0', async () => {
    const h = await accepted();
    expect(await h.run(['add', 'auth', '--sign-in']), h.err.text()).toBe(0);
    const after = snapshotOf(h);
    const writesBefore = h.fs.projectWrites.length;
    (h.out.lines as string[]).length = 0;
    expect(await h.run(['add', 'auth', '--sign-in']), h.err.text()).toBe(0);
    expect(h.out.text()).toContain(
      'Ready-made sign-in is already in place; nothing was left to write.',
    );
    expect(h.fs.projectWrites.length - writesBefore).toBe(0);
    for (const [path, contents] of after) {
      expect(h.has(path) ? h.read(path) : undefined, path).toBe(contents);
    }
  });

  it('rule 5: a dry run lists the same files, prints the same refusals, and writes nothing', async () => {
    const h = await accepted();
    const before = snapshotOf(h);
    const writesBefore = h.fs.projectWrites.length;
    expect(await h.run(['add', 'auth', '--sign-in', '--dry-run']), h.err.text()).toBe(0);
    expectTreeUnchanged(h, before, writesBefore);
    const planned = h.out.lines.flatMap(
      (line) => /^would (?:create|update) (.+)$/.exec(line)?.[1] ?? [],
    );
    const guidance = h.out.lines.filter((line) => line.startsWith('  1. Run db:generate'));

    // The same refusal on the dry run: an edited file refuses before the plan.
    const edited = await accepted();
    await edited.write(LOGIN_ROUTE_PATH, `${edited.read(LOGIN_ROUTE_PATH)}\n// mine\n`);
    expect(await edited.run(['add', 'auth', '--sign-in', '--dry-run'])).toBe(1);
    expect(edited.err.lines).toEqual([
      'These files were changed since setu wrote them, so nothing was written. ' +
        `Apply the sign-in changes by hand: ${GUIDE_LINK}`,
      `  ${LOGIN_ROUTE_PATH}`,
    ]);

    // The real run writes exactly the planned paths, in the same order.
    expect(await h.run(['add', 'auth', '--sign-in']), h.err.text()).toBe(0);
    const written = h.out.lines.flatMap(
      (line) => /^(?:created|updated) (.+)$/.exec(line)?.[1] ?? [],
    );
    expect(written).toEqual(planned);
    expect(h.out.lines.filter((line) => line.startsWith('  1. Run db:generate'))).toEqual(guidance);
  });

  it('rule 6: the users table has id, unique email, passwordHash and createdAt, and schema.ts gains one line', async () => {
    const postgres = await accepted();
    expect(await postgres.run(['add', 'auth', '--sign-in']), postgres.err.text()).toBe(0);
    const table = postgres.read(USER_TABLE_PATH);
    expect(table).toContain("export const users = pgTable('users'");
    expect(table).toMatch(
      /id: text\('id'\)\s*\.primaryKey\(\)\s*\.\$defaultFn\(\(\) => crypto\.randomUUID\(\)\)/,
    );
    expect(table).toContain("email: text('email').notNull().unique()");
    expect(table).toContain("passwordHash: text('password_hash').notNull()");
    expect(table).toContain(
      "timestamp('created_at', { withTimezone: true }).notNull().defaultNow()",
    );
    expect(postgres.read(DATABASE_SCHEMA_PATH).endsWith("export * from './user-table.ts';\n")).toBe(
      true,
    );

    const sqlite = await accepted('sqlite');
    expect(await sqlite.run(['add', 'auth', '--sign-in']), sqlite.err.text()).toBe(0);
    const sqliteTable = sqlite.read(USER_TABLE_PATH);
    expect(sqliteTable).toContain("export const users = sqliteTable('users'");
    expect(sqliteTable).toMatch(
      /integer\('created_at', \{ mode: 'timestamp_ms' \}\)\s*\.notNull\(\)\s*\.\$defaultFn\(\(\) => new Date\(\)\)/,
    );
    expect(sqlite.read(DATABASE_SCHEMA_PATH).endsWith("export * from './user-table.ts';\n")).toBe(
      true,
    );

    // A schema that already names the table gains no second line.
    const kept = await accepted();
    await kept.write(DATABASE_SCHEMA_PATH, `export {};\nexport * from './user-table.ts';`);
    expect(await kept.run(['add', 'auth', '--sign-in']), kept.err.text()).toBe(0);
    expect(kept.read(DATABASE_SCHEMA_PATH)).toBe(`export {};\nexport * from './user-table.ts';`);
  });

  it('rule 7: the account module joins the barrel, and sync and check --strict stay clean', async () => {
    const h = await accepted();
    expect(await h.run(['add', 'auth', '--sign-in']), h.err.text()).toBe(0);
    const barrel = h.read('src/modules/index.ts');
    expect(barrel).toContain('registerAccountModule');
    expect(barrel).toContain('registerProductsModule');
    expect(barrel.indexOf('registerAccountModule')).toBeLessThan(
      barrel.indexOf('registerProductsModule'),
    );
    const index = h.read(`${ACCOUNT_MODULE_DIR}/index.ts`);
    expect(index).toContain('services.register(ACCOUNT, requestService(accountService))');
    expect(h.has(ACCOUNT_TOKEN_PATH), ACCOUNT_TOKEN_PATH).toBe(true);

    expect(await h.run(['sync']), h.err.text()).toBe(0);
    expect(h.out.lines.length).toBeGreaterThan(0);
    expect(h.out.lines.filter((line) => !line.startsWith('unchanged '))).toEqual([]);
    expect(await h.run(['check', '--strict']), h.err.text()).toBe(0);
  });

  it('rule 8: normalizeEmail trims and lower-cases, and refuses what the table cannot hold', async () => {
    const directory = new URL('../../../.tmp/sign-in-email-rule8/', import.meta.url);
    await mkdir(directory, { recursive: true });
    await writeFile(new URL('email.ts', directory), accountEmailFile().contents);
    try {
      const module_ = (await import(new URL('email.ts', directory).href)) as {
        normalizeEmail(value: string): string | undefined;
      };
      expect(module_.normalizeEmail('  User@Example.com ')).toBe('user@example.com');
      expect(module_.normalizeEmail('USER@example.COM')).toBe('user@example.com');
      expect(module_.normalizeEmail('')).toBeUndefined();
      expect(module_.normalizeEmail('   ')).toBeUndefined();
      expect(module_.normalizeEmail('a'.repeat(255))).toBeUndefined();
      expect(module_.normalizeEmail('a'.repeat(254))).toBe('a'.repeat(254));
      expect(module_.normalizeEmail('a\nb@example.com')).toBeUndefined();
      expect(module_.normalizeEmail('a\0b@example.com')).toBeUndefined();
      expect(module_.normalizeEmail('a\u007f@example.com')).toBeUndefined();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('rule 12: the config gains the auth arm with the stamp, the login policy, and their imports', async () => {
    const h = await accepted();
    expect(await h.run(['add', 'auth', '--sign-in']), h.err.text()).toBe(0);
    const config = h.read('setu.config.ts');
    // The auth arm, with its switch-off comment.
    expect(config).toMatch(/signIn: \{\s+providers: \[\],[^}]*sessionStamp: \(principal\)/);
    expect(config).toContain('sessionStamp: (principal) => sessionStamp(app.services, principal)');
    expect(config).toContain("A deleted user or a changed password ends that user's sessions");
    expect(config).toContain(`import { sessionStamp } from './${SESSION_STAMP_PATH}';`);
    expect(config).not.toContain('refreshPrincipal');
    // The login policy, with its limiter and the imports it reads.
    expect(config).toContain(`'${LOGIN_PAGE_POLICY_KEY}':`);
    expect(config).toContain("policyName: 'login'");
    expect(config).toContain('windowMs: 15 * 60_000');
    expect(config).toContain('max: 20');
    expect(config).toContain('rateLimitMiddleware(');
    expect(config).toContain("import { rateLimitMiddleware } from '@setu-ts/auth-plugin';");

    // Deleting the setting and its import leaves no reference behind, so the
    // project still type-checks and lints.
    const without = config
      .split('\n')
      .filter((line) => !line.includes('sessionStamp'))
      .join('\n');
    expect(without).not.toContain('sessionStamp');
    expect(without).toContain('providers: [],');
  });

  it.each([
    ['empty', '{}'],
    ['one entry', "{ 'routes/_app/reports': { middleware: [] } }"],
  ])('rule 12: joins the login policy to existing pagePolicies (%s)', async (_label, value) => {
    const h = await accepted();
    await h.write(
      'setu.config.ts',
      h
        .read('setu.config.ts')
        .replace('reactRouter: {', `reactRouter: {\n          pagePolicies: ${value},`),
    );
    expect(await h.run(['add', 'auth', '--sign-in']), h.err.text()).toBe(0);
    const config = h.read('setu.config.ts');
    expect(parseDiagnostic(config, 'setu.config.ts')).toBeUndefined();
    expect(config.match(/pagePolicies:/g)).toHaveLength(1);
    expect(config).toContain(`'${LOGIN_PAGE_POLICY_KEY}': {`);
    expect(config.includes("'routes/_app/reports'")).toBe(value !== '{}');
  });

  it.each([
    ['that name the login page', `{ '${LOGIN_PAGE_POLICY_KEY}': { middleware: [] } }`],
    ['with a spread', '{ ...policies }'],
    ['with a computed key', '{ [page]: { middleware: [] } }'],
    ['held in a variable', 'policies'],
  ])('rule 12: refuses existing pagePolicies %s', async (_label, value) => {
    const h = await accepted();
    await h.write(
      'setu.config.ts',
      h
        .read('setu.config.ts')
        .replace('reactRouter: {', `reactRouter: {\n          pagePolicies: ${value},`),
    );
    const before = snapshotOf(h);
    const writesBefore = h.fs.projectWrites.length;
    expect(await h.run(['add', 'auth', '--sign-in'])).toBe(1);
    expect(h.err.lines[0]).toContain('These files were changed since setu wrote them');
    expect(h.err.lines).toContain('  setu.config.ts');
    expectTreeUnchanged(h, before, writesBefore);
  });

  it('rule 13: the login limit uses the framework key, which groups an IPv6 network', () => {
    expect(LOGIN_PAGE_POLICY_LITERAL).toContain("policyName: 'login'");
    expect(LOGIN_PAGE_POLICY_LITERAL).not.toContain('keyGenerator');
  });

  it('rule 14: the login page answers both refusals alike, drops the placeholder, and keeps the CSRF field', () => {
    const page = loginRouteFile().contents;
    expect(page).toContain('Invalid email or password.');
    expect(page).toContain("redirect('/products', 303)");
    expect(page).toContain("name='_csrf'");
    expect(page).toContain('signIn(');
    expect(page).not.toContain('warnedAboutPlaceholder');
    expect(page).not.toContain('Placeholder sign-in');
    expect(page).not.toContain('userEmail');
    expect(page).not.toContain('getSession');
    expect(page).not.toContain('defaultValue');
  });

  it('rule 15: no generated file reads or writes userEmail any more (control: the old ones do)', () => {
    const old = FULL_STACK_APP_FILES.filter((file) =>
      [LOGIN_ROUTE_PATH, LOGOUT_ROUTE_PATH, INDEX_ROUTE_PATH, REQUIRE_USER_PATH].includes(
        file.path,
      ),
    );
    expect(old.length).toBe(4);
    for (const file of old) {
      expect(
        file.contents.includes('userEmail') || file.contents.includes('getSession'),
        file.path,
      ).toBe(true);
    }
    expect(renderRequireSignedIn()).toContain('userEmail');
    for (const file of renderedFiles('postgresql')) {
      expect(file.contents.includes('userEmail'), file.path).toBe(false);
    }
    expect(logoutRouteFile().contents).toContain('signOut()');
    expect(indexRouteFile().contents).toContain('userContext');
  });

  it('rule 16: the test sign-in adds its fixed user through the shared row writer, after the address check', () => {
    const support = signInSupportFile().contents;
    expect(support).toContain(ASSERT_TEST_DATABASE);
    // The row is written by the one function the user:add script calls too:
    // the support file boots no application of its own.
    expect(support).toContain('  assertTestDatabase();');
    expect(support.indexOf('  assertTestDatabase();')).toBeLessThan(
      support.indexOf('addUserRow(EMAIL'),
    );
    expect(support).toContain("from '../../src/modules/account/add-user.ts'");
    expect(support).not.toContain('createApplication');
    expect(support).not.toContain('databaseOptions()');
    expect(support).toContain('Its row stays in the test database');
    expect(support).toContain('instanceof DuplicateKeyError');
    expect(support).not.toContain('.update(');
    // The close on every path lives in the shared writer.
    expect(addUserModuleFile('node').contents).toMatch(/finally \{\s+await app\.stop\(\);/);
  });

  it('rule 2: refuses a workspace root, an unreadable configuration, and an oversized one', async () => {
    const fs = createFakeFs();
    const out = createRecorder();
    const err = createRecorder();
    const run = (argv: readonly string[], cwd: string): number | Promise<number> => {
      (out.lines as string[]).length = 0;
      (err.lines as string[]).length = 0;
      return runCli(argv, { fs, cwd, now: () => 0, log: out.sink, error: err.sink });
    };
    expect(await run(['new', 'ws', '--workspace', '--runtime', 'node'], '/app'), err.text()).toBe(
      0,
    );
    expect(await run(['add', 'auth', '--sign-in'], '/app/ws')).toBe(1);
    expect(err.text()).toContain('is a workspace root');
    expect(JSON.parse(fs.read('/app/ws/package.json')).dependencies).toBeUndefined();

    const blocked = await accepted();
    const readFile = blocked.fs.readFile.bind(blocked.fs);
    blocked.fs.readFile = (path: string) =>
      path === '/work/svc/setu.config.ts'
        ? Promise.reject(new Error('EACCES: permission denied'))
        : readFile(path);
    expect(await blocked.run(['add', 'auth', '--sign-in'])).toBe(1);
    expect(blocked.err.lines[0]).toContain('Cannot read setu.config.ts');

    const unreadableClient = await accepted();
    const readClient = unreadableClient.fs.readFile.bind(unreadableClient.fs);
    unreadableClient.fs.readFile = (path: string) =>
      path === `/work/svc/${DATABASE_CLIENT_PATH}`
        ? Promise.reject(new Error('EACCES: permission denied'))
        : readClient(path);
    expect(await unreadableClient.run(['add', 'auth', '--sign-in'])).toBe(1);
    expect(unreadableClient.err.lines[0]).toContain(`Cannot read ${DATABASE_CLIENT_PATH}`);

    const unreadableSchema = await accepted();
    const readSchema = unreadableSchema.fs.readFile.bind(unreadableSchema.fs);
    unreadableSchema.fs.readFile = (path: string) =>
      path === `/work/svc/${DATABASE_SCHEMA_PATH}`
        ? Promise.reject(new Error('EACCES: permission denied'))
        : readSchema(path);
    expect(await unreadableSchema.run(['add', 'auth', '--sign-in'])).toBe(1);
    expect(unreadableSchema.err.lines[0]).toContain(`Cannot read ${DATABASE_SCHEMA_PATH}`);

    const oversized = await accepted();
    await oversized.write('setu.config.ts', `// ${'x'.repeat(70_000)}\nexport {};\n`);
    expect(await oversized.run(['add', 'auth', '--sign-in'])).toBe(1);
    expect(oversized.err.lines[0]).toContain('reads a setu.config.ts of at most');
  });

  it('rule 2: refuses when the activation barrel cannot be read', async () => {
    const h = await accepted();
    const readFile = h.fs.readFile.bind(h.fs);
    h.fs.readFile = (path: string) =>
      path === '/work/svc/src/modules/index.ts'
        ? Promise.reject(new Error('EACCES: permission denied'))
        : readFile(path);
    const before = snapshotOf(h);
    const writesBefore = h.fs.projectWrites.length;
    expect(await h.run(['add', 'auth', '--sign-in'])).toBe(1);
    expect(h.err.lines).toEqual([
      'Cannot read src/modules/index.ts, so the account module cannot join it. ' +
        'Make the file readable, then run this again.',
    ]);
    expectTreeUnchanged(h, before, writesBefore);
  });

  it('rule 2: recovers a missing peer beside an already-pinned package (control: a malformed manifest refuses)', async () => {
    const pinned = await accepted();
    const manifest = JSON.parse(pinned.read('package.json')) as {
      dependencies: Record<string, string>;
    };
    manifest.dependencies['@setu-ts/auth-plugin'] = FRAMEWORK_RANGE;
    delete manifest.dependencies['drizzle-orm'];
    pinned.write('package.json', `${JSON.stringify(manifest, null, 2)}\n`);
    expect(await pinned.run(['add', 'auth', '--sign-in']), pinned.err.text()).toBe(0);
    expect(JSON.parse(pinned.read('package.json')).dependencies).toMatchObject({
      '@setu-ts/auth-plugin': FRAMEWORK_RANGE,
      'drizzle-orm': expect.any(String),
    });

    const malformed = await accepted();
    const manifestText = malformed.read('package.json');
    malformed.write(
      'package.json',
      manifestText.replace('"dependencies": {', '"dependencies": "broken", "witness": {'),
    );
    expect(await malformed.run(['add', 'auth', '--sign-in'])).toBe(1);
    expect(malformed.err.lines[0]).toContain('Cannot add @setu-ts/auth-plugin');
    expect(malformed.err.lines[0]).toContain('its dependencies');
  });

  it('rule 2: pins the peers at the workspace root beside a member, and refuses when the root manifest cannot be read', async () => {
    const fs = createFakeFs();
    const out = createRecorder();
    const err = createRecorder();
    const run = (argv: readonly string[], cwd: string): number | Promise<number> => {
      (out.lines as string[]).length = 0;
      (err.lines as string[]).length = 0;
      return runCli(argv, { fs, cwd, now: () => 0, log: out.sink, error: err.sink });
    };
    expect(await run(['new', 'ws', '--workspace', '--runtime', 'node'], '/app'), err.text()).toBe(
      0,
    );
    expect(await run(['g', 'app', 'api', '--template', 'rest', '--dir', '/app/ws'], '/app')).toBe(
      0,
    );
    // The member must be a full-stack member with database files for the
    // requirements to pass.
    expect(
      await run(['g', 'app', 'web', '--template', 'full-stack', '--dir', '/app/ws'], '/app'),
      err.text(),
    ).toBe(0);
    const member = '/app/ws/apps/web';
    expect(
      await run(['add', 'database', '--type', 'drizzle', '--dir', member], '/app'),
      err.text(),
    ).toBe(0);
    expect(await run(['add', 'auth', '--sign-in', '--dir', member], '/app'), err.text()).toBe(0);
    const root = JSON.parse(fs.read('/app/ws/package.json')) as {
      dependencies?: Record<string, string>;
    };
    expect(root.dependencies?.['drizzle-orm']).toBeDefined();
    expect(fs.read(`${member}/setu.config.ts`)).toContain('sessionStamp: (principal) =>');
  });

  it('rule 5: an interrupt during the write ends with the interrupted status and puts every file back', async () => {
    const h = await accepted();
    const controller = new AbortController();
    const before = WATCHED.map((path) => (h.has(path) ? h.read(path) : undefined));
    const writesBefore = h.fs.projectWrites.length;
    const code = await runCli(['add', 'auth', '--sign-in'], {
      // The signal arrives once the run has written its first files.
      fs: new Proxy(h.fs, {
        get(target, key) {
          const value: unknown = Reflect.get(target, key);
          if (typeof value !== 'function') return value;
          return (...args: unknown[]) => {
            if (target.projectWrites.length >= writesBefore + 3) controller.abort('SIGINT');
            return Reflect.apply(value, target, args) as unknown;
          };
        },
      }),
      cwd: '/work/svc',
      now: () => 0,
      log: h.out.sink,
      error: h.err.sink,
      interrupt: controller.signal,
    });
    expect(code).toBe(130);
    expect(h.fs.projectWrites.length).toBeGreaterThan(writesBefore);
    expect(WATCHED.map((path) => (h.has(path) ? h.read(path) : undefined))).toEqual(before);
  });

  it('an unknown table name is still reported after the sign-in, whose own script opens the database', async () => {
    const h = await accepted();
    expect(await h.run(['add', 'auth', '--sign-in']), h.err.text()).toBe(0);
    await h.write(
      'src/orders.ts',
      `import { CAPABILITIES, type IRequestContext } from '@setu-ts/common';

export const orders = (ctx: IRequestContext) =>
  ctx.services.get(CAPABILITIES.DATABASE).getRepository('ordres');
`,
    );
    await h.run(['check', '--strict']);
    expect(h.out.text() + h.err.text()).toContain('setu.W013');
  });

  it('on Workers, a plain add auth does not name the command that refuses there', async () => {
    const h = await project('--template', 'full-stack', '--runtime', 'cloudflare-workers');
    expect(await h.run(['add', 'auth']), h.err.text()).toBe(0);
    expect(h.out.text()).toContain('To write a password sign-in:');
    expect(h.out.text()).not.toContain('--sign-in');
  });

  it('a later add database does not take the generated files for a second registration', async () => {
    const h = await accepted();
    expect(await h.run(['add', 'database', '--type', 'drizzle']), h.err.text()).toBe(0);
    expect(h.out.text()).not.toContain('already names DatabasePlugin');
    expect(await h.run(['add', 'auth', '--sign-in']), h.err.text()).toBe(0);
    expect(await h.run(['add', 'database', '--type', 'drizzle']), h.err.text()).toBe(0);
    expect(h.out.text()).not.toContain('already names DatabasePlugin');
  });

  it.each([
    ['its own', "export const users = pgTable('users', { id: text('id').primaryKey() });\n", ''],
    [
      'a re-exported file',
      "export * from './people.ts';\n",
      "export const users = pgTable('users', { id: text('id').primaryKey() });\n",
    ],
    [
      'another export of the SQL',
      "export const people = pgTable(\n  'users', { id: text('id').primaryKey() });\n",
      '',
    ],
    [
      'a renamed function and its',
      "import { pgTable as table } from 'drizzle-orm/pg-core';\nexport const people = table('users', { id: text('id') });\n",
      '',
    ],
    [
      'a block comment inside the call and its',
      "export const people = pgTable(/* sql */ 'users', { id: text('id') });\n",
      '',
    ],
    [
      'a line comment inside the call and its',
      "export const people = pgTable(\n  // the SQL name\n  'users', { id: text('id') });\n",
      '',
    ],
    [
      'Windows line endings and its',
      "export const people = pgTable(\r\n  // the SQL name\r\n  'users', { id: text('id') });\r\n",
      '',
    ],
    [
      'the end of a comment on the same line and its',
      "/* People\n*/ export const people = pgTable(`users`, { id: text('id') });\n",
      '',
    ],
    [
      'a typed name and its',
      "export const people = pgTable('users' as const, { id: text('id') });\n",
      '',
    ],
    ['an optional call and its', "export const people = pgTable?.('users', {});\n", ''],
  ])('a schema that already has users through %s table refuses', async (_, schema, people) => {
    const h = await accepted();
    const head = "import { pgTable, text } from 'drizzle-orm/pg-core';\n";
    await h.write(DATABASE_SCHEMA_PATH, `${people === '' ? head : ''}${schema}`);
    if (people !== '') await h.write('src/database/people.ts', `${head}${people}`);
    const writes = h.fs.projectWrites.length;
    expect(await h.run(['add', 'auth', '--sign-in'])).toBe(1);
    expect(h.err.text()).toContain('already has a users table');
    expect(h.fs.projectWrites).toHaveLength(writes);
  });

  it.each([
    ['a comment that mentions ./user-table', '// see ./user-table later'],
    ['a file with a longer name', "export * from './user-tables.ts';"],
  ])('%s does not stand in for the export', async (_, line) => {
    const h = await accepted();
    const schema = h.read(DATABASE_SCHEMA_PATH);
    await h.write(DATABASE_SCHEMA_PATH, `${line}\n${schema}`);
    expect(await h.run(['add', 'auth', '--sign-in']), h.err.text()).toBe(0);
    expect(h.read(DATABASE_SCHEMA_PATH)).toContain("\nexport * from './user-table.ts';");
  });

  it.each([
    ['a shared object', '...sharedPages,'],
    ['a call', '...pages(),'],
    ['a condition', '...(strict ? { pagePolicies: {} } : {}),'],
    ['a computed key', "...{ ['page' + 'Policies']: {} },"],
    ['a spread inside a literal', '...{ streamTimeout: 1, ...sharedPages },'],
    ['a computed key of the arm', '[policyKey]: existingPolicies,'],
  ])('policies that may arrive through %s refuse, and nothing is written', async (_, spread) => {
    const h = await accepted();
    const config = h.read('setu.config.ts');
    await h.write('setu.config.ts', config.replace('reactRouter: {', `reactRouter: {\n${spread}`));
    const writes = h.fs.projectWrites.length;
    expect(await h.run(['add', 'auth', '--sign-in'])).toBe(1);
    expect(h.err.text()).toContain('  setu.config.ts');
    expect(h.fs.projectWrites).toHaveLength(writes);
  });

  it.each([
    ['cannot be parsed', "export const people = pgTable('people', {;\n"],
    ['is past the parse budget', `/* ${'x'.repeat(900_000)} */\n`],
  ])('a file with tables that %s refuses, and nothing is written', async (_, text) => {
    const h = await accepted();
    const big = text.length > 1000;
    for (let index = 0; index < (big ? 19 : 1); index += 1)
      await h.write(`src/tables/t${index}.ts`, `// pgTable\n${text}`);
    const writes = h.fs.projectWrites.length;
    expect(await h.run(['add', 'auth', '--sign-in'])).toBe(1);
    expect(h.err.text()).toMatch(/Cannot read src\/tables\/t\d+\.ts to look for a users table/);
    expect(h.fs.projectWrites).toHaveLength(writes);
  });

  it.each([
    ['cannot be read', 'denied'],
    ['is over 1 MiB', 'large'],
  ])('a TypeScript file under src/ that %s refuses, and nothing is written', async (_, kind) => {
    const h = await accepted();
    await h.write('src/legacy.ts', kind === 'large' ? 'x'.repeat(1_100_000) : 'export {};');
    if (kind === 'denied') {
      const readFile = h.fs.readFile.bind(h.fs);
      h.fs.readFile = (path: string) =>
        path === '/work/svc/src/legacy.ts'
          ? Promise.reject(new Error('EACCES: permission denied'))
          : readFile(path);
    }
    const writes = h.fs.projectWrites.length;
    expect(await h.run(['add', 'auth', '--sign-in'])).toBe(1);
    expect(h.err.text()).toContain('Cannot read every TypeScript file under src/');
    expect(h.fs.projectWrites).toHaveLength(writes);
  });

  it('an edited module barrel refuses, names it, and nothing is written', async () => {
    const h = await accepted();
    await h.write('src/modules/index.ts', 'export const mine = 1;\n');
    const before = snapshotOf(h);
    const writes = h.fs.projectWrites.length;
    expect(await h.run(['add', 'auth', '--sign-in'])).toBe(1);
    expect(h.err.lines).toEqual([
      'These files were changed since setu wrote them, so nothing was written. ' +
        `Apply the sign-in changes by hand: ${GUIDE_LINK}`,
      '  src/modules/index.ts',
    ]);
    expectTreeUnchanged(h, before, writes);
  });

  it.each([
    ['node', 'package.json', 'scripts', 'script'],
    ['deno', 'deno.json', 'tasks', 'task'],
  ])(
    'on %s, a user:add entry of the developer and a broken section both refuse',
    async (runtime, file, section, noun) => {
      const own = await accepted('--runtime', runtime);
      const manifest = JSON.parse(own.read(file)) as Record<string, Record<string, string>>;
      manifest[section]!['user:add'] = 'node mine.js';
      await own.write(file, JSON.stringify(manifest));
      const before = snapshotOf(own);
      const writes = own.fs.projectWrites.length;
      expect(await own.run(['add', 'auth', '--sign-in'])).toBe(1);
      expect(own.err.text()).toContain(
        `${file} already has a user:add ${noun} that says something else`,
      );
      expectTreeUnchanged(own, before, writes);

      const broken = await accepted('--runtime', runtime);
      await broken.write(file, JSON.stringify({ ...manifest, [section]: [] }));
      const brokenBefore = snapshotOf(broken);
      const brokenWrites = broken.fs.projectWrites.length;
      expect(await broken.run(['add', 'auth', '--sign-in'])).toBe(1);
      expect(broken.err.text()).toContain(
        `${file} has a ${section} section this command cannot edit`,
      );
      expectTreeUnchanged(broken, brokenBefore, brokenWrites);
    },
  );

  it('a Deno user:add task in object form refuses, and stays as it was', async () => {
    const h = await accepted('--runtime', 'deno');
    const manifest = JSON.parse(h.read('deno.json')) as Record<string, Record<string, unknown>>;
    manifest.tasks!['user:add'] = { command: 'deno run mine.ts', description: 'Mine' };
    await h.write('deno.json', JSON.stringify(manifest));
    const before = snapshotOf(h);
    const writes = h.fs.projectWrites.length;
    expect(await h.run(['add', 'auth', '--sign-in'])).toBe(1);
    expect(h.err.text()).toContain(
      'deno.json already has a user:add task that says something else',
    );
    expectTreeUnchanged(h, before, writes);
  });

  it('follows its own advice after a database that is not Drizzle', async () => {
    const h = await project('--template', 'full-stack');
    expect(await h.run(['add', 'database', '--type', 'memory']), h.err.text()).toBe(0);
    expect(await h.run(['add', 'database', '--type', 'drizzle']), h.err.text()).toBe(0);
    expect(await h.run(['add', 'auth', '--sign-in'])).toBe(1);
    expect(h.err.lines).toEqual([CLIENT_MISSING, SCHEMA_MISSING, DATABASE_FILES_ADVICE]);
    const config = h.read('setu.config.ts');
    const without = config.replace(/^ *database: \{ type: 'memory' \},\n/m, '');
    expect(without).not.toBe(config);
    await h.write('setu.config.ts', without);
    expect(await h.run(['add', 'database', '--type', 'drizzle']), h.err.text()).toBe(0);
    expect(await h.run(['add', 'auth', '--sign-in']), h.err.text()).toBe(0);
  });

  it('a manifest that is not JSON refuses, and nothing is written', async () => {
    const h = await accepted();
    await h.write('package.json', '{ "name": ');
    const before = snapshotOf(h);
    const writes = h.fs.projectWrites.length;
    expect(await h.run(['add', 'auth', '--sign-in'])).toBe(1);
    expect(h.err.text()).toContain('Cannot read package.json');
    expectTreeUnchanged(h, before, writes);
  });

  it('a project without a manifest refuses, and nothing is written', async () => {
    const h = await accepted();
    await h.rm('package.json');
    const before = snapshotOf(h);
    const writes = h.fs.projectWrites.length;
    expect(await h.run(['add', 'auth', '--sign-in'])).toBe(1);
    expect(h.err.lines).toEqual([
      'No deno.json or package.json in /work/svc — this is not a Setu-TS project.',
    ]);
    expectTreeUnchanged(h, before, writes);
  });

  it('a runtime marker that cannot be read refuses, and nothing is written', async () => {
    const h = await accepted();
    const stat = h.fs.stat.bind(h.fs);
    h.fs.stat = (path: string) =>
      path === '/work/svc/wrangler.toml'
        ? Promise.reject(new Error('EACCES: permission denied'))
        : stat(path);
    const before = snapshotOf(h);
    const writes = h.fs.projectWrites.length;
    expect(await h.run(['add', 'auth', '--sign-in'])).toBe(1);
    expect(h.err.lines).toHaveLength(1);
    expect(h.err.text()).toContain('wrangler.toml');
    expectTreeUnchanged(h, before, writes);
  });

  it('a manifest whose scripts are null refuses, and one without scripts gains them', async () => {
    const broken = await accepted();
    const manifest = JSON.parse(broken.read('package.json')) as Record<string, unknown>;
    await broken.write('package.json', JSON.stringify({ ...manifest, scripts: null }));
    const before = snapshotOf(broken);
    const writes = broken.fs.projectWrites.length;
    expect(await broken.run(['add', 'auth', '--sign-in'])).toBe(1);
    expect(broken.err.lines).toEqual([
      'package.json has a scripts section this command cannot edit, so nothing was written.',
    ]);
    expectTreeUnchanged(broken, before, writes);

    const bare = await accepted();
    const { scripts: _scripts, ...rest } = manifest;
    await bare.write('package.json', JSON.stringify(rest));
    expect(await bare.run(['add', 'auth', '--sign-in']), bare.err.text()).toBe(0);
    expect(JSON.parse(bare.read('package.json')).scripts).toEqual({
      'user:add': expect.stringContaining('src/modules/account/add-user.ts'),
    });
  });

  it('a manifest that already holds everything stays as it is, and no install is named', async () => {
    const first = await accepted();
    expect(await first.run(['add', 'auth', '--sign-in']), first.err.text()).toBe(0);
    // The control: the run that changed the manifest names the install.
    expect(first.out.lines).toContain('  npm install');

    const h = await accepted();
    const complete = first.read('package.json');
    await h.write('package.json', complete);
    expect(await h.run(['add', 'auth', '--sign-in', '--dry-run']), h.err.text()).toBe(0);
    expect(h.out.lines).not.toContain('  npm install');
    expect(h.out.text()).not.toContain('package.json');
    expect(await h.run(['add', 'auth', '--sign-in']), h.err.text()).toBe(0);
    expect(h.out.lines).not.toContain('  npm install');
    expect(h.read('package.json')).toBe(complete);
    expect(h.has(USER_TABLE_PATH)).toBe(true);
  });

  it('a Deno project that keeps its manifest in deno.jsonc gets the task and the packages there', async () => {
    const h = await accepted('--runtime', 'deno');
    await h.write('deno.jsonc', h.read('deno.json'));
    await h.rm('deno.json');
    expect(await h.run(['add', 'auth', '--sign-in']), h.err.text()).toBe(0);
    const manifest = JSON.parse(h.read('deno.jsonc'));
    expect(manifest.tasks['user:add']).toContain('src/modules/account/add-user.ts');
    expect(manifest.imports['@setu-ts/auth-plugin']).toContain('npm:@setu-ts/auth-plugin@');
    expect(h.has('deno.json')).toBe(false);
  });

  it('a page that was deleted is named, and nothing is written', async () => {
    const h = await accepted();
    await h.rm(LOGOUT_ROUTE_PATH);
    const before = snapshotOf(h);
    const writes = h.fs.projectWrites.length;
    expect(await h.run(['add', 'auth', '--sign-in'])).toBe(1);
    expect(h.err.lines.slice(1)).toEqual([`  ${LOGOUT_ROUTE_PATH}`]);
    expectTreeUnchanged(h, before, writes);
  });

  it('a missing module barrel is written with the account module', async () => {
    const h = await accepted();
    await h.rm('src/modules/index.ts');
    expect(await h.run(['add', 'auth', '--sign-in']), h.err.text()).toBe(0);
    expect(h.read('src/modules/index.ts')).toContain('./account/index.ts');
  });

  it('the schema keeps an export that is already there, and a last line without a newline', async () => {
    const line = "export * from './user-table.ts';";
    const there = await accepted();
    const schema = `${there.read(DATABASE_SCHEMA_PATH)}${line}\n`;
    await there.write(DATABASE_SCHEMA_PATH, schema);
    expect(await there.run(['add', 'auth', '--sign-in']), there.err.text()).toBe(0);
    expect(there.read(DATABASE_SCHEMA_PATH)).toBe(schema);

    const open = await accepted();
    const text = `${open.read(DATABASE_SCHEMA_PATH)}// the last line`;
    await open.write(DATABASE_SCHEMA_PATH, text);
    expect(await open.run(['add', 'auth', '--sign-in']), open.err.text()).toBe(0);
    expect(open.read(DATABASE_SCHEMA_PATH)).toBe(`${text}\n${line}\n`);
  });

  it.each([
    [
      'held in a variable',
      (config: string) => config.replace('reactRouter: {', 'reactRouter: pages, unused: {'),
    ],
    [
      'set twice',
      (config: string) =>
        config.replace('reactRouter: {', 'reactRouter: {\npagePolicies: {},\npagePolicies: {},'),
    ],
    [
      'set in two places',
      (config: string) => `${config}\nexport const other = { reactRouter: {} };\n`,
    ],
  ])('page policies or an arm %s refuse, and nothing is written', async (_, edit) => {
    const h = await accepted();
    const config = h.read('setu.config.ts');
    const changed = edit(config);
    expect(changed).not.toBe(config);
    await h.write('setu.config.ts', changed);
    const before = snapshotOf(h);
    const writes = h.fs.projectWrites.length;
    expect(await h.run(['add', 'auth', '--sign-in'])).toBe(1);
    expect(h.err.lines.slice(1)).toEqual(['  setu.config.ts']);
    expectTreeUnchanged(h, before, writes);
  });

  it('a workspace: another template refuses with the member command, a broken root manifest refuses, and a second member leaves the root as it is', async () => {
    const fs = createFakeFs();
    const out = createRecorder();
    const err = createRecorder();
    const run = (argv: readonly string[]): number | Promise<number> => {
      (out.lines as string[]).length = 0;
      (err.lines as string[]).length = 0;
      return runCli(argv, { fs, cwd: '/app', now: () => 0, log: out.sink, error: err.sink });
    };
    const write = (path: string, text: string) =>
      fs.writeFile(path, new TextEncoder().encode(text));
    expect(await run(['new', 'ws', '--workspace', '--runtime', 'node']), err.text()).toBe(0);
    for (const [name, template] of [
      ['api', 'rest'],
      ['web', 'full-stack'],
      ['shop', 'full-stack'],
    ] as const) {
      const made = await run(['g', 'app', name, '--template', template, '--dir', '/app/ws']);
      expect(made, err.text()).toBe(0);
    }
    for (const name of ['web', 'shop']) {
      const added = await run([
        'add',
        'database',
        '--type',
        'drizzle',
        '--dir',
        `/app/ws/apps/${name}`,
      ]);
      expect(added, err.text()).toBe(0);
    }
    const signIn = (name: string) =>
      run(['add', 'auth', '--sign-in', '--dir', `/app/ws/apps/${name}`]);

    expect(await signIn('api')).toBe(1);
    expect(err.text()).toContain('generate app <name> --template full-stack.');

    const rootPath = '/app/ws/package.json';
    const root = fs.read(rootPath);
    await write(rootPath, JSON.stringify({ ...JSON.parse(root), dependencies: 'broken' }));
    let writes = fs.projectWrites.length;
    expect(await signIn('web')).toBe(1);
    expect(err.lines).toEqual([
      'Cannot record the peers in the workspace manifest; add them there by hand, then run this again.',
    ]);
    expect(fs.projectWrites).toHaveLength(writes);
    await write(rootPath, root);

    expect(await signIn('web'), err.text()).toBe(0);
    const recorded = fs.read(rootPath);
    expect(recorded).not.toBe(root);
    writes = fs.projectWrites.length;
    expect(await signIn('shop'), err.text()).toBe(0);
    expect(fs.projectWrites.length).toBeGreaterThan(writes);
    expect(fs.read(rootPath)).toBe(recorded);
  });

  it('user:add loads the dotenv file the configuration names, and .env when it cannot be read', async () => {
    const option = "envFilePath: '.env'";
    const scriptFor = async (edit: (config: string) => string): Promise<string> => {
      const h = await accepted();
      const config = h.read('setu.config.ts');
      expect(config).toContain(option);
      await h.write('setu.config.ts', edit(config));
      expect(await h.run(['add', 'auth', '--sign-in']), h.err.text()).toBe(0);
      return JSON.parse(h.read('package.json')).scripts['user:add'] as string;
    };
    const named = await scriptFor((config) => config.replace(option, "envFilePath: '.env.app'"));
    expect(named).toContain('=.env.app ');
    expect(named).not.toContain('=.env ');
    const unknown = await scriptFor((config) =>
      config.replace(option, 'envFilePath: dotenvPath()'),
    );
    expect(unknown).toContain('=.env ');
    expect(unknown).not.toContain('.env.app');
  });

  it('a login policy that is already there refuses, and nothing is written', async () => {
    const h = await accepted();
    await h.write(
      'setu.config.ts',
      h
        .read('setu.config.ts')
        .replace(
          'reactRouter: {',
          `reactRouter: {\n          pagePolicies: { '${LOGIN_PAGE_POLICY_KEY}': { middleware: [] } },`,
        ),
    );
    const before = snapshotOf(h);
    const writes = h.fs.projectWrites.length;
    expect(await h.run(['add', 'auth', '--sign-in'])).toBe(1);
    expect(h.err.lines).toContain('  setu.config.ts');
    expectTreeUnchanged(h, before, writes);
  });

  it('a write that fails is reported, and every file is put back', async () => {
    const h = await accepted();
    const before = snapshotOf(h);
    const writeFile = h.fs.writeFile.bind(h.fs);
    let failed = false;
    h.fs.writeFile = (path: string, data: Uint8Array) => {
      if (!failed && path.includes('add-user')) {
        failed = true;
        return Promise.reject(new Error('ENOSPC: no space left on device'));
      }
      return writeFile(path, data);
    };
    expect(await h.run(['add', 'auth', '--sign-in'])).toBe(1);
    expect(failed).toBe(true);
    expect(h.err.text()).toContain('Failed to update the project files: ');
    expect(snapshotOf(h)).toEqual(before);
  });

  it('a migration that drops a users table is not one', async () => {
    const h = await accepted();
    await h.write('src/migrations/001.ts', "export const down = (k) => k.dropTable('users');\n");
    expect(await h.run(['add', 'auth', '--sign-in']), h.err.text()).toBe(0);
  });

  it('a policy followed by a comment keeps a configuration that parses', async () => {
    const h = await accepted();
    const config = h.read('setu.config.ts');
    await h.write(
      'setu.config.ts',
      config.replace(
        'reactRouter: {',
        "reactRouter: {\n          pagePolicies: {\n            'routes/_app/staff': { middleware: [] } // staff only\n          },",
      ),
    );
    expect(await h.run(['add', 'auth', '--sign-in']), h.err.text()).toBe(0);
    const edited = h.read('setu.config.ts');
    expect(edited).toContain('// staff only');
    expect(edited).toContain(LOGIN_PAGE_POLICY_KEY);
    const parsed = ts.transpileModule(edited, { reportDiagnostics: true });
    expect(parsed.diagnostics).toEqual([]);
  });

  it('an application in a constant of another name refuses, because the setting reads app', async () => {
    const h = await accepted();
    const config = h.read('setu.config.ts');
    await h.write('setu.config.ts', config.replace(/\bapp\b(?=( =|\.|;| \}))/g, 'application'));
    expect(h.read('setu.config.ts')).toContain('const application');
    expect(await h.run(['add', 'auth', '--sign-in'])).toBe(1);
    expect(h.err.text()).toContain('  setu.config.ts');
  });

  it('rule 17: the output names every file, the steps, and what the application adds itself', async () => {
    const h = await accepted();
    expect(await h.run(['add', 'auth', '--sign-in']), h.err.text()).toBe(0);
    const text = h.out.text();
    for (const path of [
      USER_TABLE_PATH,
      DATABASE_SCHEMA_PATH,
      `${ACCOUNT_MODULE_DIR}/account.service.ts`,
      REQUIRE_USER_PATH,
      SIGN_IN_SUPPORT_PATH,
      'setu.config.ts',
    ]) {
      expect(text).toContain(path);
    }
    expect(text).toContain('1. Run db:generate');
    expect(text).toContain('2. Run db:migrate');
    expect(text).toContain('3. Run user:add you@example.com');
    expect(text).toContain('registration, password rules, password reset');
    expect(text).toContain('roles and more user fields');
    expect(text).toContain('a limit per email');
    expect(text).toContain('counts per process');
    expect(text).toContain('docs/auth-limits-events/#rate-limiting');
  });

  it('dependencies: the manifest pins every package the written files import, on all three runtimes', async () => {
    const node = await accepted();
    expect(await node.run(['add', 'auth', '--sign-in']), node.err.text()).toBe(0);
    const dependencies = JSON.parse(node.read('package.json')).dependencies as Record<
      string,
      string
    >;
    expect(dependencies['@setu-ts/auth-plugin']).toBeDefined();
    expect(dependencies['@setu-ts/common']).toBeDefined();
    expect(dependencies['@setu-ts/database-plugin']).toBeDefined();
    expect(dependencies['@setu-ts/exceptions']).toBeDefined();
    expect(dependencies['@setu-ts/react-router-plugin']).toBeDefined();
    expect(dependencies['@setu-ts/runtime']).toBeDefined();
    expect(dependencies['drizzle-orm']).toBeDefined();

    const bun = await accepted('--runtime', 'bun');
    expect(await bun.run(['add', 'auth', '--sign-in']), bun.err.text()).toBe(0);
    expect(JSON.parse(bun.read('package.json')).dependencies['@setu-ts/auth-plugin']).toBeDefined();

    const deno = await accepted('--runtime', 'deno');
    expect(await deno.run(['add', 'auth', '--sign-in']), deno.err.text()).toBe(0);
    const imports = deno.read('deno.json');
    expect(imports).toContain('npm:@setu-ts/auth-plugin@');
    expect(imports).toContain('npm:drizzle-orm@');
    expect(imports).toContain('npm:@setu-ts/runtime@');
  });

  it('renders every file for both dialects, and each one parses', () => {
    for (const dialect of ['postgresql', 'sqlite'] as const) {
      const files = renderedFiles(dialect);
      expect(files.length).toBe(13);
      for (const file of files) {
        expect(file.contents.length, file.path).toBeGreaterThan(0);
        expect(parseDiagnostic(file.contents, file.path), file.path).toBeUndefined();
      }
      expect(userTableFile(dialect).contents).toContain(
        dialect === 'postgresql' ? 'drizzle-orm/pg-core' : 'drizzle-orm/sqlite-core',
      );
      expect(databaseClientFile(dialect, 'node').contents).toBeTruthy();
      expect(databaseSchemaFile(dialect).contents).toBeTruthy();
    }
    // The literals the config edit writes parse as TypeScript expressions.
    expect(parseDiagnostic(`const arm = ${AUTH_ARM_LITERAL};`, 'arm.ts')).toBeUndefined();
    expect(
      parseDiagnostic(`const policy = { ${LOGIN_PAGE_POLICY_LITERAL} };`, 'policy.ts'),
    ).toBeUndefined();
  });
});

/** The rendered account service, imported from .tmp beside its email module. */
async function importAccountService(): Promise<{
  accountService: (ctx: unknown) => {
    signIn(email: string, password: string): Promise<boolean>;
    signOut(): void;
    authenticationFailure(): number | undefined;
  };
}> {
  const directory = new URL('../../../.tmp/sign-in-service/', import.meta.url);
  await mkdir(directory, { recursive: true });
  await writeFile(new URL('email.ts', directory), accountEmailFile().contents);
  await writeFile(new URL('account.service.ts', directory), accountServiceFile().contents);
  return (await import(new URL('account.service.ts', directory).href)) as never;
}

/** Removes the rendered service modules a behavior test wrote. */
async function removeRenderedService(): Promise<void> {
  await rm(new URL('../../../.tmp/sign-in-service/', import.meta.url), {
    recursive: true,
    force: true,
  });
}

/** One user row, as the repository fake returns it. */
interface UserRow {
  readonly id: string;
  readonly email: string;
  readonly passwordHash: string;
}

/** A repository fake over one row, with every read and write recorded. */
function fakeRepository(user: UserRow | null) {
  return {
    findOne: vi.fn(() => Promise.resolve(user)),
    findById: vi.fn(() => Promise.resolve(user)),
    update: vi.fn(() => Promise.resolve(user)),
  };
}

/** The fake kernel request context the service reads. */
function fakeContext(database: unknown, authSession: unknown, state = new Map<string, string>()) {
  return {
    services: {
      get: (token: string) =>
        token === 'database' ? database : token === 'auth-session' ? authSession : undefined,
    },
    state,
  };
}

describe('the rendered sign-in service against a fake database and the real PasswordHasher', () => {
  it('rule 9: an unknown email, a refused email and a wrong password each run verify exactly once and answer false', async () => {
    const { accountService } = await importAccountService();
    const hasher = new PasswordHasher(createRuntimeServices());
    const stored = await hasher.hash('right-password');
    try {
      const verify = vi.spyOn(PasswordHasher.prototype, 'verify');
      // An unknown email.
      const unknown = fakeContext({ getRepository: () => fakeRepository(null) }, recordSession());
      const unknownService = accountService(unknown);
      expect(await unknownService.signIn('nobody@example.com', 'right-password')).toBe(false);
      expect(verify).toHaveBeenCalledTimes(1);
      // A refused email: no lookup at all, and still the same work.
      verify.mockClear();
      const untouched = fakeRepository(null);
      const refused = fakeContext({ getRepository: () => untouched }, recordSession());
      const refusedService = accountService(refused);
      expect(await refusedService.signIn('bad\0email@example.com', 'right-password')).toBe(false);
      expect(untouched.findOne).not.toHaveBeenCalled();
      expect(verify).toHaveBeenCalledTimes(1);
      // A wrong password for an existing user: no write, no session.
      verify.mockClear();
      const session = recordSession();
      const repository = fakeRepository({
        id: 'u1',
        email: 'user@example.com',
        passwordHash: stored,
      });
      const wrong = fakeContext({ getRepository: () => repository }, session);
      expect(await accountService(wrong).signIn('user@example.com', 'wrong-password')).toBe(false);
      expect(verify).toHaveBeenCalledTimes(1);
      expect(repository.update).not.toHaveBeenCalled();
      expect(session.signedIn).toHaveLength(0);
    } finally {
      await removeRenderedService();
    }
  });

  it('rule 10: a database error is thrown, never answered false', async () => {
    const { accountService } = await importAccountService();
    try {
      const failure = new Error('database is down');
      const repository = { findOne: vi.fn(() => Promise.reject(failure)) };
      const session = recordSession();
      const ctx = fakeContext({ getRepository: () => repository }, session);
      await expect(
        accountService(ctx).signIn('user@example.com', 'typed password'),
      ).rejects.toThrow('database is down');
      expect(session.signedIn).toHaveLength(0);
    } finally {
      await removeRenderedService();
    }
  });

  it('rule 9: an old hash is renewed before the session is written, and a failing write does not stop the sign-in', async () => {
    const { accountService } = await importAccountService();
    // A stored PBKDF2 hash: verifiable, and `needsRehash` answers true for it.
    const old = await new PasswordHasher(createRuntimeServices(), {
      algorithm: 'pbkdf2',
      iterations: 100_000,
    }).hash('right-password');
    try {
      const events: string[] = [];
      const user = { id: 'u1', email: 'user@example.com', passwordHash: old };
      const repository = {
        findOne: vi.fn(() => Promise.resolve(user)),
        updateWhere: vi.fn(
          (_id: string, _where: unknown, _change: { readonly passwordHash: string }) => {
            events.push('update');
            return Promise.resolve(user);
          },
        ),
      };
      const session = {
        signIn: vi.fn(() => {
          events.push('session');
          return Promise.resolve();
        }),
        signOut: vi.fn(),
      };
      const ctx = fakeContext({ getRepository: () => repository }, session);
      expect(await accountService(ctx).signIn('USER@example.com ', 'right-password')).toBe(true);
      expect(repository.updateWhere).toHaveBeenCalledTimes(1);
      // Only while the stored hash is the one this sign-in checked.
      expect(repository.updateWhere.mock.calls[0]?.[1]).toEqual({ passwordHash: old });
      expect(String(repository.updateWhere.mock.calls[0]?.[2].passwordHash)).toContain('scrypt$');
      expect(events).toEqual(['update', 'session']);
      expect(session.signIn).toHaveBeenCalledWith(
        ctx,
        { id: 'u1', claims: { email: 'user@example.com' } },
        { methods: ['pwd'] },
      );

      // A store that fails the renewal leaves the sign-in alone.
      const failing = {
        findOne: vi.fn(() => Promise.resolve(user)),
        updateWhere: vi.fn(() => Promise.reject(new Error('write refused'))),
      };
      const keptSession = { signIn: vi.fn(() => Promise.resolve()), signOut: vi.fn() };
      const kept = fakeContext({ getRepository: () => failing }, keptSession);
      expect(await accountService(kept).signIn('user@example.com', 'right-password')).toBe(true);
      expect(keptSession.signIn).toHaveBeenCalledTimes(1);
    } finally {
      await removeRenderedService();
    }
  });

  it('signOut ends the session, and authenticationFailure reports a failed check', async () => {
    const { accountService } = await importAccountService();
    try {
      const session = recordSession();
      const ctx = fakeContext({ getRepository: () => fakeRepository(null) }, session);
      accountService(ctx).signOut();
      expect(session.signedOut).toHaveLength(1);

      const unavailable = new Map<string, string>([
        ['auth-plugin:authentication-failure', 'unavailable'],
      ]);
      expect(
        accountService(
          fakeContext({ getRepository: () => fakeRepository(null) }, recordSession(), unavailable),
        ).authenticationFailure(),
      ).toBe(503);
      const misconfigured = new Map<string, string>([
        ['auth-plugin:authentication-failure', 'misconfigured'],
      ]);
      expect(
        accountService(
          fakeContext(
            { getRepository: () => fakeRepository(null) },
            recordSession(),
            misconfigured,
          ),
        ).authenticationFailure(),
      ).toBe(500);
      expect(
        accountService(
          fakeContext({ getRepository: () => fakeRepository(null) }, recordSession()),
        ).authenticationFailure(),
      ).toBeUndefined();
    } finally {
      await removeRenderedService();
    }
  });
});

/** A session-service fake that records what was written. */
function recordSession() {
  const session = {
    signedIn: [] as unknown[][],
    signedOut: [] as unknown[],
    signIn: vi.fn((...call: unknown[]) => {
      session.signedIn.push(call);
      return Promise.resolve();
    }),
    signOut: vi.fn((...call: unknown[]) => {
      session.signedOut.push(call);
      return Promise.resolve();
    }),
  };
  return session;
}

describe('the rendered session-stamp reader', () => {
  it('rule 12: returns the stored hash, null for a missing user, and the database error itself', async () => {
    const directory = new URL('../../../.tmp/sign-in-stamp/', import.meta.url);
    await mkdir(directory, { recursive: true });
    await writeFile(new URL('session-stamp.ts', directory), accountSessionStampFile().contents);
    try {
      const { sessionStamp } = (await import(new URL('session-stamp.ts', directory).href)) as {
        sessionStamp(
          services: { get(token: string): unknown },
          principal: { readonly id: string },
        ): Promise<string | null>;
      };
      const user = { passwordHash: 'scrypt$16384$8$5$c2FsdA$aGFzaA' };
      const found = { getRepository: () => ({ findById: vi.fn(() => Promise.resolve(user)) }) };
      expect(await sessionStamp({ get: () => found }, { id: 'u1' })).toBe(user.passwordHash);

      const missing = { getRepository: () => ({ findById: vi.fn(() => Promise.resolve(null)) }) };
      expect(await sessionStamp({ get: () => missing }, { id: 'gone' })).toBeNull();

      const failure = new Error('database is down');
      const broken = { getRepository: () => ({ findById: vi.fn(() => Promise.reject(failure)) }) };
      await expect(sessionStamp({ get: () => broken }, { id: 'u1' })).rejects.toThrow(failure);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

/**
 * The rendered page guard, imported from .tmp with the project's aliases
 * rewritten to the rendered files beside it.
 */
async function importRequireUser(): Promise<{
  requireUser: (
    args: { readonly context: GuardContext },
    next: () => Promise<Response>,
  ) => Promise<Response> | Response;
}> {
  const root = new URL('../../../.tmp/sign-in-guard/', import.meta.url);
  const layout = (path: string) => new URL(path, root);
  await mkdir(layout('app/server/'), { recursive: true });
  await mkdir(layout('src/modules/account/'), { recursive: true });
  const appFile = (path: string): string =>
    FULL_STACK_APP_FILES.find((file) => file.path === path)?.contents ?? '';
  await writeFile(
    layout('app/server/context-keys.server.ts'),
    appFile('app/server/context-keys.server.ts'),
  );
  await writeFile(layout('src/modules/account/email.ts'), accountEmailFile().contents);
  await writeFile(layout('src/modules/account/account.service.ts'), accountServiceFile().contents);
  await writeFile(layout('src/modules/account/account.token.ts'), accountTokenFile().contents);
  const guard = requireUserServerFile('setu')
    .contents.replace("'~/server/context-keys.server.ts'", "'./context-keys.server.ts'")
    // The CLI does not depend on React Router; its redirect() answers a Response.
    .replace(
      "import { type MiddlewareFunction, redirect } from 'react-router';",
      'type MiddlewareFunction<T> = (args: never, next: () => Promise<T>) => unknown;\n' +
        'const redirect = (location: string) =>\n' +
        '  new Response(null, { status: 302, headers: { location } });',
    )
    .replace(
      "'~kernel/modules/account/account.token.ts'",
      "'../../src/modules/account/account.token.ts'",
    );
  await writeFile(layout('app/server/require-user.server.ts'), guard);
  return (await import(layout('app/server/require-user.server.ts').href)) as never;
}

/** The part of React Router's context the guard reads and writes. */
interface GuardContext {
  get<V>(key: RouterContextKey<V>): V;
  set<V>(key: RouterContextKey<V>, value: V): void;
}

/** A page context whose sign-in check answered `failure` and found `principal`. */
function guardContext(
  failure: number | undefined,
  principal: unknown,
  sets: unknown[][] = [],
): GuardContext {
  const held = new Map<unknown, unknown>([
    [serviceResolverContext, () => ({ authenticationFailure: () => failure })],
    [userContext, principal],
  ]);
  return {
    get: <V>(key: RouterContextKey<V>) => held.get(key) as V,
    set: (...call: unknown[]) => {
      sets.push(call);
    },
  };
}

/** Removes the rendered guard tree a behavior test wrote. */
async function removeGuard(): Promise<void> {
  await rm(new URL('../../../.tmp/sign-in-guard/', import.meta.url), {
    recursive: true,
    force: true,
  });
}

describe('the rendered page guard', () => {
  it('rule 15: answers 503 when the check failed, and redirects when nobody is signed in', async () => {
    const { requireUser } = await importRequireUser();
    try {
      let nextCalled = false;
      const next = (): Promise<Response> => {
        nextCalled = true;
        return Promise.resolve(new Response(null, { status: 200 }));
      };
      // A failed check: the account service reports it, and no redirect hides it.
      const failing = guardContext(503, null);
      let thrown: Response | undefined;
      try {
        requireUser({ context: failing }, next);
      } catch (cause) {
        thrown = cause as Response;
      }
      expect(thrown).toBeInstanceOf(Response);
      expect(thrown?.status).toBe(503);
      expect(nextCalled).toBe(false);

      // Nobody signed in: the redirect to /login.
      let redirected: Response | undefined;
      const anonymous = guardContext(undefined, null);
      try {
        requireUser({ context: anonymous }, next);
      } catch (cause) {
        redirected = cause as Response;
      }
      expect(redirected?.status).toBe(302);
      expect(redirected?.headers.get('location')).toBe('/login');
      expect(nextCalled).toBe(false);
    } finally {
      await removeGuard();
    }
  });

  it('rule 15: hands the loader the email claim, or the id without one', async () => {
    const { requireUser } = await importRequireUser();
    try {
      const sets: unknown[][] = [];
      const withClaim = guardContext(
        undefined,
        { id: 'u1', claims: { email: 'user@example.com' } },
        sets,
      );
      await requireUser({ context: withClaim }, () =>
        Promise.resolve(new Response(null, { status: 200 })),
      );
      expect(sets).toHaveLength(1);
      expect(sets[0]?.[1]).toEqual({ email: 'user@example.com' });

      sets.length = 0;
      const withoutClaim = guardContext(undefined, { id: 'u1' }, sets);
      await requireUser({ context: withoutClaim }, () =>
        Promise.resolve(new Response(null, { status: 200 })),
      );
      expect(sets[0]?.[1]).toEqual({ email: 'u1' });
    } finally {
      await removeGuard();
    }
  });
});

describe('the rendered /api middleware', () => {
  it('rule 15: passes a principal, refuses with 401, and answers a failed check with its status', async () => {
    const directory = new URL('../../../.tmp/sign-in-require-signed-in/', import.meta.url);
    await mkdir(directory, { recursive: true });
    await writeFile(new URL('require-signed-in.ts', directory), requireSignedInFile().contents);
    try {
      const { requireSignedIn } = (await import(
        new URL('require-signed-in.ts', directory).href
      )) as {
        requireSignedIn: (
          ctx: {
            request: { user?: unknown };
            state: Map<string, unknown>;
            response: Record<string, unknown>;
          },
          next: () => Promise<void>,
        ) => Promise<void>;
      };
      let nextCalled = false;
      const next = (): Promise<void> => {
        nextCalled = true;
        return Promise.resolve();
      };
      const signedIn = {
        request: { user: { id: 'u1' } },
        state: new Map<string, string>(),
        response: {},
      };
      await requireSignedIn(signedIn, next);
      expect(nextCalled).toBe(true);

      nextCalled = false;
      const anonymous = {
        request: { user: undefined },
        state: new Map<string, string>(),
        response: {},
      };
      let refused: { statusCode?: number } | undefined;
      try {
        await requireSignedIn(anonymous, next);
      } catch (cause) {
        refused = cause as { statusCode?: number };
      }
      expect(refused?.statusCode).toBe(401);
      expect(nextCalled).toBe(false);

      // A failed check answers with its own status instead of the 401.
      const writes: { status?: number }[] = [];
      const failed = {
        request: { user: undefined },
        state: new Map<string, unknown>([
          ['auth-plugin:authentication-failure', 'unavailable'],
          [
            'exceptions:error-responder',
            {
              respond: (_target: unknown, init: { status: number }) => {
                writes.push(init);
              },
            },
          ],
        ]),
        response: {},
      };
      await requireSignedIn(failed, next);
      expect(writes.map((init) => init.status)).toEqual([503]);
      expect(nextCalled).toBe(false);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
