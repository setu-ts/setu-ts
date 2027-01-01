/**
 * The `setu check` finding for a `getRepository` call whose name is not an
 * entry of the application's Drizzle table map. The reported shapes and the
 * silent shapes are two tables the tests iterate; every silent row is the
 * reported project with one change, so the row shows what silences it. One
 * test runs the command that writes the database files and then the check, so
 * the generated client and this check cannot drift apart.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { runCli } from '../../src/cli.ts';
import {
  createConfigParseBudget,
  ConfigParseTimeoutError,
  parseConfigAst,
  withConfigParseTimeBudget,
  type ConfigParseBudget,
} from '../../src/diagnostics/config-ast.ts';
import { drizzleTables, schemaTableNames } from '../../src/diagnostics/drizzle-tables.ts';
import { readProjectSources } from '../../src/diagnostics/project-sources.ts';
import { unknownRepositoryFindings } from '../../src/diagnostics/unknown-repository.ts';
import {
  DATABASE_CLIENT_PATH,
  DATABASE_SCHEMA_PATH,
  databaseClientFile,
  databaseSchemaFile,
} from '../../src/templates/database-module.ts';
import { createFakeFs, createRecorder, type Recorder } from '../fixtures/fake-fs.ts';

/** The packages the reported project runs with. */
const DEPENDENCIES = JSON.stringify({ dependencies: { '@setu-ts/database-plugin': '^0.15.0' } });

/** The packages of a starter-composed project. */
const STARTER_DEPENDENCIES = JSON.stringify({
  dependencies: { '@setu-ts/rest-starter': '^0.15.0', '@setu-ts/database-plugin': '^0.15.0' },
});

/** The options of the reported project: the tables as an object literal (rule 1a). */
const MAP_OPTIONS =
  "options: { drizzleInstance: db, drizzleTables: { users, posts: postTable, 'line-items': lineItems } }";

/** The registration line the reported project's configuration carries. */
const MAP_CONFIG_CALL = `  app.register(DatabasePlugin({\n    type: 'drizzle',\n    ${MAP_OPTIONS},\n  }));`;

/** The setu.config.ts of the reported project: one drizzle registration over the map. */
const MAP_CONFIG = [
  "import { DatabasePlugin } from '@setu-ts/database-plugin';",
  'export function createApp() {',
  '  const app = createApplication();',
  MAP_CONFIG_CALL,
  '  return app;',
  '}',
].join('\n');

/** The map registration with an empty map, for the wording of an empty answer. */
const EMPTY_MAP_CONFIG = MAP_CONFIG.replace(MAP_OPTIONS, 'options: { drizzleTables: {} }');

/** Two registrations: no map can be told against one of them (rule 2). */
const TWO_CONFIG = [
  "import { DatabasePlugin } from '@setu-ts/database-plugin';",
  'export function createApp() {',
  '  const app = createApplication();',
  "  app.register(DatabasePlugin({ type: 'drizzle', options: { drizzleTables: { users } } }));",
  "  app.register(DatabasePlugin({ type: 'drizzle', options: { drizzleTables: { posts } } }));",
  '  return app;',
  '}',
].join('\n');

/** A configuration that hands the application's composition to another module. */
const COMPOSED_CONFIG = [
  "import { createApp } from './composed.ts';",
  'export { createApp };',
].join('\n');

/** The configuration of a project with no database registration at all. */
const PLAIN_CONFIG = [
  'export function createApp() {',
  '  const app = createApplication();',
  '  return app;',
  '}',
].join('\n');

/** A starter-composed configuration whose `database` arm holds the map (rule 1). */
const STARTER_CONFIG = [
  "import { createRestApp } from '@setu-ts/rest-starter';",
  'export function createApp() {',
  '  return createRestApp({',
  '    database: {',
  "      type: 'drizzle',",
  '      options: { drizzleTables: { users } },',
  '    },',
  '  });',
  '}',
].join('\n');

/** A full-stack configuration, whose starter takes a callback with this body. */
const callbackConfig = (body: string): string =>
  [
    "import { createFullStackAppFromConfig } from '@setu-ts/full-stack-starter';",
    'export async function createApp() {',
    `  const app = await createFullStackAppFromConfig((config) => ${body}, {});`,
    '  return app;',
    '}',
  ].join('\n');

/** The options object that callback returns. */
const CALLBACK_OPTIONS =
  "{ logger: { level: 'info' }, database: { type: 'drizzle', options: { drizzleTables: { users } } } }";

/** The packages of a full-stack project. */
const FULL_STACK_DEPENDENCIES = JSON.stringify({
  dependencies: { '@setu-ts/full-stack-starter': '^0.15.0', '@setu-ts/database-plugin': '^0.15.0' },
});

/** A full-stack project over one callback body, with the reported call. */
const callbackProject = (body: string): Harness =>
  projectOf({
    config: callbackConfig(body),
    dependencies: FULL_STACK_DEPENDENCIES,
    files: { 'src/orders.service.ts': CALL_FILE },
  });

/** The configuration of a rule 1b project: the tables come from databaseOptions(). */
const CLIENT_CONFIG = [
  "import { DatabasePlugin } from '@setu-ts/database-plugin';",
  "import { databaseOptions } from './src/database/client.ts';",
  'export function createApp() {',
  '  const app = createApplication();',
  "  app.register(DatabasePlugin({ type: 'drizzle', options: databaseOptions() }));",
  '  return app;',
  '}',
].join('\n');

/** The generated client module, as the CLI writes it for Node and PostgreSQL. */
const CLIENT_TEXT = databaseClientFile('postgresql', 'node').contents;

/** A schema module holding two tables, as an application writes one. */
const SCHEMA_WITH_TABLES =
  "export const users = pgTable('users', {});\nexport const posts = pgTable('posts', {});\n";

/** The file of the reported project that asks for a repository, by a literal name. */
const CALL_FILE = [
  "import { DatabaseService } from '@setu-ts/database-plugin';",
  "export const read = (db: DatabaseService): unknown => db.getRepository('user');",
].join('\n');

/** The same import the application wrote, from a module that is no package's. */
const CALL_WITHOUT_PACKAGE_FILE = [
  "import { wrap } from './wrap.ts';",
  "export const read = (db: unknown): unknown => db.getRepository('user');",
].join('\n');

/** The project-relative file and line the reported project's call stands on. */
const CALL_SITE = 'src/orders.service.ts:2';

/** The first rendered line of the reported project's finding. */
const REPORTED_HEAD =
  `warning setu.W013: ${CALL_SITE} asks for the repository user, ` +
  'and the Drizzle table map has no such entry.';

/** The map's known names, as the finding lists them. */
const MAP_KNOWN_LINE = '  Known names: line-items, posts, users. Did you mean users?';

interface Harness {
  readonly err: Recorder;
  readonly log: Recorder;
  readonly run: (args: readonly string[]) => Promise<number>;
}

/** A checked project: its manifest, configuration and sources in one fake filesystem. */
function projectOf(seed: {
  readonly config: string;
  readonly files?: Readonly<Record<string, string>>;
  readonly dependencies?: string;
  readonly extra?: Readonly<Record<string, string>>;
}): Harness {
  const fs = createFakeFs({
    '/app/package.json': seed.dependencies ?? DEPENDENCIES,
    '/app/setu.config.ts': seed.config,
    ...Object.fromEntries(
      Object.entries(seed.files ?? {}).map(([path, text]) => [`/app/${path}`, text]),
    ),
    ...Object.fromEntries(
      Object.entries(seed.extra ?? {}).map(([path, text]) => [`/app/${path}`, text]),
    ),
  });
  const err = createRecorder();
  const log = createRecorder();
  return {
    err,
    log,
    run: (args: readonly string[]) => {
      (err.lines as string[]).length = 0;
      (log.lines as string[]).length = 0;
      return runCli(['check', ...args], {
        fs,
        cwd: '/app',
        now: () => 0,
        log: log.sink,
        error: err.sink,
      });
    },
  };
}

/** The reported project of rule 1a, with its call file replaced or files added. */
function mapProject(
  files: Readonly<Record<string, string>> = {},
  extra: Readonly<Record<string, string>> = {},
): Harness {
  return projectOf({
    config: MAP_CONFIG,
    files: { 'src/orders.service.ts': CALL_FILE, ...files },
    extra,
  });
}

/** The rule 1b files: the generated client, the schema, and the call. */
function clientFiles(
  overrides: Readonly<Record<string, string>> = {},
  omit: readonly string[] = [],
): Readonly<Record<string, string>> {
  return Object.fromEntries(
    Object.entries({
      [DATABASE_CLIENT_PATH]: CLIENT_TEXT,
      [DATABASE_SCHEMA_PATH]: SCHEMA_WITH_TABLES,
      'src/orders.service.ts': CALL_FILE,
      ...overrides,
    }).filter(([path]) => !omit.includes(path)),
  );
}

/** The reported project of rule 1b. */
function clientProject(
  overrides: Readonly<Record<string, string>> = {},
  omit: readonly string[] = [],
): Harness {
  return projectOf({ config: CLIENT_CONFIG, files: clientFiles(overrides, omit) });
}

/** The project's sources, as the check reads them. */
const sourcesOf = (files: Readonly<Record<string, string>>) =>
  readProjectSources(
    createFakeFs(Object.fromEntries(Object.entries(files).map(([k, v]) => [`/p/${k}`, v]))),
    '/p',
  );

/** A spent parser budget: no byte of any file fits. */
const SPENT_BUDGET: ConfigParseBudget = { usedBytes: 0, limitBytes: 0 };

/** The reported shapes: rule 1's known maps and rule 3's call shapes, all one finding each. */
const REPORTED: readonly (readonly [string, Harness, string, string])[] = [
  [
    'rule 1a: an object-literal map over one drizzle registration, with a string-literal name',
    mapProject(),
    REPORTED_HEAD,
    MAP_KNOWN_LINE,
  ],
  [
    'rule 1a: shorthand and quoted keys are read whole',
    mapProject({
      'src/orders.service.ts':
        "import { DatabaseService } from '@setu-ts/database-plugin';\n" +
        "export const read = (db: DatabaseService): unknown => db.getRepository('line-item');",
    }),
    `warning setu.W013: ${CALL_SITE} asks for the repository line-item, and the Drizzle table map has no such entry.`,
    '  Known names: line-items, posts, users. Did you mean line-items?',
  ],
  [
    'rule 1: a starter database arm with an object-literal map',
    projectOf({
      config: STARTER_CONFIG,
      dependencies: STARTER_DEPENDENCIES,
      files: { 'src/orders.service.ts': CALL_FILE },
    }),
    REPORTED_HEAD,
    '  Known names: users. Did you mean users?',
  ],
  [
    'rule 1: a starter callback that is one object',
    callbackProject(`(${CALLBACK_OPTIONS})`),
    REPORTED_HEAD,
    '  Known names: users. Did you mean users?',
  ],
  [
    'rule 1: a starter callback with one return, beside a nested function with its own',
    callbackProject(`{ const pick = () => { return 1; }; return ${CALLBACK_OPTIONS}; }`),
    REPORTED_HEAD,
    '  Known names: users. Did you mean users?',
  ],
  [
    'rule 1b: the generated databaseOptions() of an unedited client module',
    clientProject(),
    REPORTED_HEAD,
    '  src/database/schema.ts exports: posts, users. Did you mean users?',
  ],
  [
    'rule 1b: names are followed through relative re-exports',
    clientProject({
      [DATABASE_SCHEMA_PATH]: "export * from './tables.ts';\n",
      'src/database/tables.ts': SCHEMA_WITH_TABLES,
    }),
    REPORTED_HEAD,
    '  src/database/schema.ts exports: posts, users. Did you mean users?',
  ],
];

describe('the unknown-repository finding', () => {
  it.each(REPORTED)('%s', async (_label, h, head, hint) => {
    expect(await h.run([]), h.err.text()).toBe(0);
    expect(h.err.text()).toContain(head);
    expect(h.err.text()).toContain(hint);
    expect(h.err.text()).toContain(
      'Docs: https://setu-ts.dev/packages/cli/check-repairs/#setuw013',
    );
  });

  it('rule 3: reports every literal call shape, one finding per call', async () => {
    const h = mapProject({
      'src/orders.service.ts': [
        "import { DatabaseService } from '@setu-ts/database-plugin';",
        'export const read = (db: DatabaseService, make: () => unknown): unknown => {',
        "  db?.getRepository('user');",
        "  const a = db.getRepository<Foo>('post');",
        "  const c = db['getRepository']('usr');",
        '  return db.getRepository(`line-itemz`);',
        '};',
      ].join('\n'),
    });
    expect(await h.run([]), h.err.text()).toBe(0);
    expect(h.err.text()).toContain(
      'warning setu.W013: src/orders.service.ts:3 asks for the repository user, and the Drizzle table map has no such entry.',
    );
    expect(h.err.text()).toContain(
      'warning setu.W013: src/orders.service.ts:4 asks for the repository post, and the Drizzle table map has no such entry.',
    );
    expect(h.err.text()).toContain(
      'warning setu.W013: src/orders.service.ts:5 asks for the repository usr, and the Drizzle table map has no such entry.',
    );
    expect(h.err.text()).toContain(
      'warning setu.W013: src/orders.service.ts:6 asks for the repository line-itemz, and the Drizzle table map has no such entry.',
    );
    expect(h.err.text()).toContain('Did you mean posts?');
    expect(h.err.text()).toContain('Did you mean line-items?');
    expect(h.err.text()).toContain('Did you mean users?');
  });

  /** The reported project with ONE change that must silence it. */
  const SILENT: readonly (readonly [string, Harness])[] = [
    [
      'rule 1: a registration whose type is not a literal',
      projectOf({
        config: MAP_CONFIG.replace("    type: 'drizzle',", '    type: backend,'),
        files: { 'src/orders.service.ts': CALL_FILE },
      }),
    ],
    [
      'rule 1: a registration of another backend',
      projectOf({
        config: MAP_CONFIG.replace(MAP_OPTIONS, 'options: { drizzleTables: { users } }').replace(
          "    type: 'drizzle',",
          "    type: 'memory',",
        ),
        files: { 'src/orders.service.ts': CALL_FILE },
      }),
    ],
    [
      "rule 1: a named registration, whose map may be another instance's",
      projectOf({
        config: MAP_CONFIG.replace(
          MAP_CONFIG_CALL,
          MAP_CONFIG_CALL.replace("type: 'drizzle',", "name: 'other', type: 'drizzle',"),
        ),
        files: { 'src/orders.service.ts': CALL_FILE },
      }),
    ],
    [
      'rule 1: a registration whose value is thrown away',
      projectOf({
        config: [
          "import { DatabasePlugin } from '@setu-ts/database-plugin';",
          'export function createApp() {',
          '  const app = createApplication();',
          "  DatabasePlugin({ type: 'drizzle', options: { drizzleTables: { users } } });",
          '  return app;',
          '}',
        ].join('\n'),
        files: { 'src/orders.service.ts': CALL_FILE },
      }),
    ],
    [
      'rule 2: a second registration',
      projectOf({ config: TWO_CONFIG, files: { 'src/orders.service.ts': CALL_FILE } }),
    ],
    [
      'rule 2: a config composed elsewhere',
      projectOf({
        config: COMPOSED_CONFIG,
        files: {
          'src/orders.service.ts': CALL_FILE,
          'src/composed.ts': 'export const composed = 1;\n',
        },
      }),
    ],
    [
      'rule 2: a config that cannot be read',
      projectOf({ config: 'class {', files: { 'src/orders.service.ts': CALL_FILE } }),
    ],
    [
      'rule 2: a map value held in a variable',
      projectOf({
        config: MAP_CONFIG.replace(MAP_OPTIONS, 'options: { drizzleTables: tables }'),
        files: { 'src/orders.service.ts': CALL_FILE },
      }),
    ],
    [
      'rule 2: a map with a spread',
      projectOf({
        config: MAP_CONFIG.replace(MAP_OPTIONS, 'options: { drizzleTables: { ...tables } }'),
        files: { 'src/orders.service.ts': CALL_FILE },
      }),
    ],
    [
      'rule 2: a map with a computed key',
      projectOf({
        config: MAP_CONFIG.replace(MAP_OPTIONS, 'options: { drizzleTables: { [name]: users } }'),
        files: { 'src/orders.service.ts': CALL_FILE },
      }),
    ],
    [
      'rule 2: options that a helper of the project builds',
      projectOf({
        config: MAP_CONFIG.replace(MAP_OPTIONS, 'options: makeOptions()'),
        files: { 'src/orders.service.ts': CALL_FILE },
      }),
    ],
    [
      'rule 2: an edited client module',
      clientProject({ [DATABASE_CLIENT_PATH]: `${CLIENT_TEXT}\n// mine\n` }),
    ],
    ['rule 2: a missing client module', clientProject({}, [DATABASE_CLIENT_PATH])],
    ['rule 2: a missing schema module', clientProject({}, [DATABASE_SCHEMA_PATH])],
    [
      'rule 2: a schema that re-exports a package',
      clientProject({ [DATABASE_SCHEMA_PATH]: "export * from 'drizzle-orm/pg-core';\n" }),
    ],
    [
      'rule 2: a schema whose re-export target is missing',
      clientProject({ [DATABASE_SCHEMA_PATH]: "export * from './gone.ts';\n" }),
    ],
    [
      'rule 2: a schema that cannot be parsed',
      clientProject({ [DATABASE_SCHEMA_PATH]: 'export const users = pgTable(;\n' }),
    ],
    [
      'rule 1: a starter callback that returns in two places',
      callbackProject(`{ if (config) return ${CALLBACK_OPTIONS}; return ${CALLBACK_OPTIONS}; }`),
    ],
    [
      'rule 2: a source file that sets up a database of its own',
      mapProject(
        {},
        {
          'src/reports.ts':
            "import { DatabasePlugin } from '@setu-ts/database-plugin';\n" +
            "export const reports = DatabasePlugin({ name: 'reports', type: 'memory' });\n",
        },
      ),
    ],
    [
      'rule 2: a source file that registers a database under an import alias',
      mapProject(
        {},
        {
          'src/reports.ts':
            "import { DatabasePlugin as Db } from '@setu-ts/database-plugin';\n" +
            "export const reports = Db({ name: 'reports', type: 'memory' });\n",
        },
      ),
    ],
    [
      'rule 2: a config that imports a project file outside src/',
      projectOf({
        config: `import { reports } from './plugins/reports.ts';\n${MAP_CONFIG}`,
        files: { 'src/orders.service.ts': CALL_FILE },
      }),
    ],
    [
      'rule 2: a config that imports a file of its own under app/',
      projectOf({
        config: `import { reports } from './app/server/reports.server.ts';\n${MAP_CONFIG}`,
        files: { 'src/orders.service.ts': CALL_FILE },
      }),
    ],
    [
      'rule 2: a map in the configuration beside a client module that sets up a database',
      mapProject({}, { [DATABASE_CLIENT_PATH]: CLIENT_TEXT }),
    ],
    [
      'rule 2: a config that names tables a second time',
      projectOf({
        config: `${MAP_CONFIG}\nexport const tenant = { drizzleTables: { user } };`,
        files: { 'src/orders.service.ts': CALL_FILE },
      }),
    ],
    [
      'rule 4: a call that stands in a test file',
      projectOf({ config: MAP_CONFIG, files: { 'src/orders.service.test.ts': CALL_FILE } }),
    ],
    [
      'rule 4: a call that stands in a spec file',
      projectOf({ config: MAP_CONFIG, files: { 'src/orders.service.spec.ts': CALL_FILE } }),
    ],
    [
      'rule 4: a call that stands in a __tests__ folder',
      projectOf({ config: MAP_CONFIG, files: { 'src/__tests__/orders.ts': CALL_FILE } }),
    ],
    [
      'rule 4: a file that imports nothing from a @setu-ts package',
      mapProject({ 'src/orders.service.ts': CALL_WITHOUT_PACKAGE_FILE }),
    ],
    [
      'rule 4: a project that declares its own getRepository',
      mapProject(
        {},
        {
          'src/repo.ts':
            'export function getRepository(name: string): unknown {\n  return name;\n}\n',
        },
      ),
    ],
    [
      'rule 4: a project whose sources were not all read',
      mapProject({}, { 'src/broken.ts/inner': 'export const x = 1;\n' }),
    ],
    [
      'rule 7: a project whose table map is not known reads no sources to report against',
      projectOf({ config: PLAIN_CONFIG, files: { 'src/orders.service.ts': CALL_FILE } }),
    ],
  ];

  it.each(SILENT)('%s', async (_label, h) => {
    expect(await h.run([]), h.err.text()).toBe(0);
    expect(h.err.text()).not.toContain('setu.W013');
  });

  it.each([
    [
      'rule 4: a name held in a variable',
      "import { DatabaseService } from '@setu-ts/database-plugin';\nexport const read = (db: DatabaseService, name: string): unknown => db.getRepository(name);",
    ],
    [
      'rule 4: a template with a substitution',
      "import { DatabaseService } from '@setu-ts/database-plugin';\nexport const read = (db: DatabaseService, suffix: string): unknown => db.getRepository(`user-${suffix}`);",
    ],
    [
      'rule 4: a spread argument',
      "import { DatabaseService } from '@setu-ts/database-plugin';\nexport const read = (db: DatabaseService, names: string[]): unknown => db.getRepository(...names);",
    ],
    [
      'rule 4: no argument at all',
      "import { DatabaseService } from '@setu-ts/database-plugin';\nexport const read = (db: DatabaseService): unknown => db.getRepository();",
    ],
    [
      'rule 4: a bare call, not a member call',
      "import { DatabaseService } from '@setu-ts/database-plugin';\nexport const read = (): unknown => getRepository('user');",
    ],
    [
      'rule 4: a member of another name',
      "import { DatabaseService } from '@setu-ts/database-plugin';\nexport const read = (db: DatabaseService): unknown => db.collection('user');",
    ],
  ])('%s', async (_label, callFile) => {
    const h = mapProject({ 'src/orders.service.ts': callFile });
    expect(await h.run([]), h.err.text()).toBe(0);
    expect(h.err.text()).not.toContain('setu.W013');
  });

  it('rule 5: leaves the question out when no known name is near', async () => {
    const h = mapProject({
      'src/orders.service.ts':
        "import { DatabaseService } from '@setu-ts/database-plugin';\nexport const read = (db: DatabaseService): unknown => db.getRepository('zzz');",
    });
    expect(await h.run([]), h.err.text()).toBe(0);
    expect(h.err.text()).toContain(
      'warning setu.W013: src/orders.service.ts:2 asks for the repository zzz, and the Drizzle table map has no such entry.',
    );
    expect(h.err.text()).toContain('  Known names: line-items, posts, users.');
    expect(h.err.text()).not.toContain('Did you mean');
  });

  it('rule 5: lists ten names, counts the rest, and suggests one beyond the ten', async () => {
    const keys = Array.from(
      { length: 12 },
      (_, at) => `t${String(at + 1).padStart(2, '0')}: 0`,
    ).join(', ');
    const h = projectOf({
      config: [
        "import { DatabasePlugin } from '@setu-ts/database-plugin';",
        'export function createApp() {',
        '  const app = createApplication();',
        '  app.register(DatabasePlugin({',
        "    type: 'drizzle',",
        `    options: { drizzleTables: { ${keys} } },`,
        '  }));',
        '  return app;',
        '}',
      ].join('\n'),
      files: {
        'src/orders.service.ts':
          "import { DatabaseService } from '@setu-ts/database-plugin';\nexport const read = (db: DatabaseService): unknown => db.getRepository('t11x');",
      },
    });
    expect(await h.run([]), h.err.text()).toBe(0);
    expect(h.err.text()).toContain(
      '  Known names: t01, t02, t03, t04, t05, t06, t07, t08, t09, t10, and 2 more. Did you mean t11?',
    );
  });

  it('rule 5: names the empty map', async () => {
    const h = projectOf({
      config: EMPTY_MAP_CONFIG,
      files: { 'src/orders.service.ts': CALL_FILE },
    });
    expect(await h.run([]), h.err.text()).toBe(0);
    expect(h.err.text()).toContain(REPORTED_HEAD);
    expect(h.err.text()).toContain('  The table map is empty.');
  });

  it('rule 5: names the schema that exports no table yet', async () => {
    const h = clientProject({ [DATABASE_SCHEMA_PATH]: databaseSchemaFile('postgresql').contents });
    expect(await h.run([]), h.err.text()).toBe(0);
    expect(h.err.text()).toContain(REPORTED_HEAD);
    expect(h.err.text()).toContain(`  No table is exported from ${DATABASE_SCHEMA_PATH} yet.`);
  });

  it('rule 6: exits 0 without --strict and 1 with it, as a warning', async () => {
    const plain = mapProject();
    expect(await plain.run([]), plain.err.text()).toBe(0);
    expect(plain.err.text()).toContain(REPORTED_HEAD);
    const strict = mapProject();
    expect(await strict.run(['--strict'])).toBe(1);
    expect(strict.err.text()).toContain(
      `error setu.W013: src/orders.service.ts:2 asks for the repository user, and the Drizzle table map has no such entry.`,
    );
  });

  it('rule 6: .setu-ts/check.json silences it', async () => {
    const h = mapProject({}, { '.setu-ts/check.json': JSON.stringify({ silence: ['setu.W013'] }) });
    expect(await h.run(['--strict']), h.err.text()).toBe(0);
    expect(h.err.text()).not.toContain('setu.W013');
    expect(h.log.text()).toContain('1 silenced');
  });

  it('rule 6: --json carries the finding, its severity and its rendered lines', async () => {
    interface Document {
      readonly projects: readonly {
        readonly errors: number;
        readonly findings: readonly {
          readonly id: string;
          readonly severity: string;
          readonly path: string;
          readonly message: string;
          readonly lines: readonly string[];
          readonly docsUrl: string;
          readonly repair: string;
        }[];
      }[];
    }
    const h = mapProject();
    expect(await h.run(['--json']), h.err.text()).toBe(0);
    const document = JSON.parse(h.log.text()) as Document;
    expect(document.projects).toHaveLength(1);
    expect(document.projects[0]!.findings).toEqual([
      {
        id: 'setu.W013',
        severity: 'warning',
        path: 'src/orders.service.ts',
        message: REPORTED_HEAD.slice('warning setu.W013: '.length),
        lines: [MAP_KNOWN_LINE],
        docsUrl: 'https://setu-ts.dev/packages/cli/check-repairs/#setuw013',
        repair: 'node_modules/@setu-ts/cli/skills/setu-check/SKILL.md#setuw013',
      },
    ]);
    expect(await h.run(['--json', '--strict'])).toBe(1);
    const strict = JSON.parse(h.log.text()) as Document;
    expect(strict.projects[0]!.errors).toBe(1);
    expect(strict.projects[0]!.findings[0]!.severity).toBe('error');
  });

  it.each(['rest', 'full-stack'])(
    'rule 1b: the command that writes the client and this check cannot drift apart: %s',
    async (template) => {
      const fs = createFakeFs();
      const out = createRecorder();
      const err = createRecorder();
      const run = (argv: readonly string[], cwd: string) => {
        (out.lines as string[]).length = 0;
        (err.lines as string[]).length = 0;
        return runCli(argv, { fs, cwd, now: () => 0, log: out.sink, error: err.sink });
      };
      expect(await run(['new', 'svc', '--yes', '--template', template], '/work'), err.text()).toBe(
        0,
      );
      expect(await run(['add', 'database', '--type', 'drizzle'], '/work/svc'), err.text()).toBe(0);
      const write = (path: string, text: string) =>
        fs.writeFile(`/work/svc/${path}`, new TextEncoder().encode(text));
      await write(
        DATABASE_SCHEMA_PATH,
        "export const users = pgTable('users', { id: text('id').primaryKey() });\n",
      );
      await write(
        'src/orders.service.ts',
        "import { DatabaseService } from '@setu-ts/database-plugin';\n" +
          "export const read = (db: DatabaseService): unknown => db.getRepository('userz');\n",
      );
      const check = {
        err,
        run: (args: readonly string[]) => run(['check', ...args], '/work/svc'),
      };
      expect(await check.run([]), check.err.text()).toBe(0);
      expect(check.err.text()).toContain(
        'asks for the repository userz, and the Drizzle table map has no such entry.',
      );
      expect(check.err.text()).toContain(
        '  src/database/schema.ts exports: users. Did you mean users?',
      );
      expect(await check.run(['--strict'])).toBe(1);
    },
  );
});

describe('the table reader', () => {
  it('rule 1a: reads the keys of the one object-literal map', async () => {
    const ast = await parseConfigAst(MAP_CONFIG);
    expect(await drizzleTables(MAP_CONFIG, ast, createConfigParseBudget())).toEqual({
      kind: 'map',
      names: ['line-items', 'posts', 'users'],
    });
  });

  it('rule 1: reads a starter arm, and refuses two registrations, an unreadable config, and none', async () => {
    const starter = await parseConfigAst(STARTER_CONFIG);
    expect(await drizzleTables(STARTER_CONFIG, starter, createConfigParseBudget())).toEqual({
      kind: 'map',
      names: ['users'],
    });
    const unset = [
      "import { createRestApp } from '@setu-ts/rest-starter';",
      'export function createApp() {',
      '  return createRestApp({});',
      '}',
    ].join('\n');
    expect(
      await drizzleTables(unset, await parseConfigAst(unset), createConfigParseBudget()),
    ).toEqual({ kind: 'unknown' });
    const twice = await parseConfigAst(TWO_CONFIG);
    expect(await drizzleTables(TWO_CONFIG, twice, createConfigParseBudget())).toEqual({
      kind: 'unknown',
    });
    const bare = [
      "import { DatabasePlugin } from '@setu-ts/database-plugin';",
      'export function createApp() {',
      '  const app = createApplication();',
      "  app.register(DatabasePlugin({ type: 'drizzle' }));",
      '  return app;',
      '}',
    ].join('\n');
    expect(
      await drizzleTables(bare, await parseConfigAst(bare), createConfigParseBudget()),
    ).toEqual({ kind: 'unknown' });
    const broken = 'class {';
    const failed = await parseConfigAst(broken);
    expect(await drizzleTables(broken, failed, createConfigParseBudget())).toEqual({
      kind: 'unknown',
    });
    const plain = await parseConfigAst(PLAIN_CONFIG);
    expect(await drizzleTables(PLAIN_CONFIG, plain, createConfigParseBudget())).toEqual({
      kind: 'unknown',
    });
  });

  it('rule 1b: answers schema when the options call is the generated factory', async () => {
    const ast = await parseConfigAst(CLIENT_CONFIG);
    expect(await drizzleTables(CLIENT_CONFIG, ast, createConfigParseBudget())).toEqual({
      kind: 'schema',
    });
  });

  it('rule 2: a declaration that shadows a name the reader follows is not read through', async () => {
    const config = [
      "import { DatabasePlugin } from '@setu-ts/database-plugin';",
      "import { databaseOptions } from './src/database/client.ts';",
      'export function createApp() {',
      '  const app = createApplication();',
      '  const databaseOptions = () => ({ drizzleTables: { users } });',
      "  app.register(DatabasePlugin({ type: 'drizzle', options: databaseOptions() }));",
      '  return app;',
      '}',
    ].join('\n');
    expect(
      await drizzleTables(config, await parseConfigAst(config), createConfigParseBudget()),
    ).toEqual({ kind: 'unknown' });
  });

  it('rule 1: reads a type written as const', async () => {
    const config = MAP_CONFIG.replace("type: 'drizzle',", "type: 'drizzle' as const,");
    const ast = await parseConfigAst(config);
    expect(await drizzleTables(config, ast, createConfigParseBudget())).toEqual({
      kind: 'map',
      names: ['line-items', 'posts', 'users'],
    });
  });

  it('rule 7: answers nothing once the parser budget is spent', async () => {
    const ast = await parseConfigAst(MAP_CONFIG);
    expect(await drizzleTables(MAP_CONFIG, ast, SPENT_BUDGET)).toEqual({ kind: 'unknown' });
  });

  it('rule 7: throws the parse timeout for the caller to report', async () => {
    const ast = await parseConfigAst(MAP_CONFIG);
    const attempt = withConfigParseTimeBudget(
      () => drizzleTables(MAP_CONFIG, ast, createConfigParseBudget()),
      0,
    );
    await expect(attempt).rejects.toBeInstanceOf(ConfigParseTimeoutError);
  });
});

describe('the table reader answers unknown when it cannot tell', () => {
  const mapWith = (options: string): string => MAP_CONFIG.replace(MAP_OPTIONS, options);
  const inFactory = (line: string): string =>
    MAP_CONFIG.replace('  const app = createApplication();', `  ${line}\n$&`);
  it.each([
    ['a numeric key', mapWith('options: { drizzleTables: { 1: users } }')],
    ['a __proto__ key', mapWith('options: { drizzleTables: { __proto__: tables } }')],
    ['options without a map', mapWith('options: { drizzleInstance: db }')],
    ['options held in a variable', mapWith('options: shared')],
    ['options a member call builds', mapWith('options: database.options()')],
    [
      'a registration held in a variable',
      MAP_CONFIG.replace(/DatabasePlugin\(\{[\s\S]*?\}\)\);/, 'DatabasePlugin(shared));'),
    ],
    [
      'no options argument',
      MAP_CONFIG.replace(/DatabasePlugin\(\{[\s\S]*?\}\)\);/, 'DatabasePlugin());'),
    ],
    ['no type', MAP_CONFIG.replace("    type: 'drizzle',\n", '')],
    [
      'a parameter named as the plugin',
      inFactory('const wrap = (DatabasePlugin) => DatabasePlugin;'),
    ],
    ['a function named as the plugin', inFactory('function DatabasePlugin() {}')],
    ['a class named as the plugin', inFactory('class DatabasePlugin {}')],
    [
      'a starter arm that is off',
      STARTER_CONFIG.replace(/database: \{[\s\S]*?\n {4}\},/, 'database: false,'),
    ],
    [
      'a starter arm held in a variable',
      STARTER_CONFIG.replace(/database: \{[\s\S]*?\n {4}\},/, 'database: shared,'),
    ],
    ['a callback with a bare return', callbackConfig('{ return; }')],
    [
      'two calls on one line',
      MAP_CONFIG.replace(
        MAP_CONFIG_CALL,
        "  DatabasePlugin({ type: 'drizzle', options: { drizzleTables: { a } } }); app.register(DatabasePlugin({ type: 'drizzle', options: { drizzleTables: { b } } }));",
      ),
    ],
  ])('%s', async (_label, config) => {
    const ast = await parseConfigAst(config);
    expect(await drizzleTables(config, ast, createConfigParseBudget())).toEqual({
      kind: 'unknown',
    });
  });
});

describe('the schema reader', () => {
  const clientSources = (schema: string, files: Readonly<Record<string, string>> = {}) =>
    sourcesOf({ [DATABASE_CLIENT_PATH]: CLIENT_TEXT, [DATABASE_SCHEMA_PATH]: schema, ...files });

  it('rule 1b: answers every value export of the schema module', async () => {
    expect(
      await schemaTableNames(await clientSources(SCHEMA_WITH_TABLES), createConfigParseBudget()),
    ).toEqual({ known: true, names: ['posts', 'users'] });
  });

  it('rule 1b: follows a whole-module re-export, and takes a named one without following it', async () => {
    const schema = "export * from './tables.ts';\nexport { helper as extra } from './more.ts';\n";
    const sources = await clientSources(schema, {
      'src/database/tables.ts': SCHEMA_WITH_TABLES,
      'src/database/more.ts': 'export const helper = 1;\nexport const unused = 2;\n',
    });
    expect(await schemaTableNames(sources, createConfigParseBudget())).toEqual({
      known: true,
      names: ['extra', 'posts', 'users'],
    });
  });

  it.each([
    [
      'an edited client module',
      () =>
        clientSources(SCHEMA_WITH_TABLES, { [DATABASE_CLIENT_PATH]: `${CLIENT_TEXT}\n// mine\n` }),
    ],
    [
      'a client module that is missing',
      () => sourcesOf({ [DATABASE_SCHEMA_PATH]: SCHEMA_WITH_TABLES }),
    ],
    ['a schema module that is missing', () => sourcesOf({ [DATABASE_CLIENT_PATH]: CLIENT_TEXT })],
    ['a schema that is not parsable', () => clientSources('export const users = pgTable(;\n')],
    ['a re-export from a package', () => clientSources("export * from 'drizzle-orm/pg-core';\n")],
    ['a re-export whose target is missing', () => clientSources("export * from './gone.ts';\n")],
  ])('rule 2: answers not known for %s', async (_label, sources) => {
    expect(await schemaTableNames(await sources(), createConfigParseBudget())).toEqual({
      known: false,
    });
  });

  it('rule 1b: survives a schema that re-exports itself, answering the exports it read', async () => {
    const sources = await clientSources("export * from './schema.ts';\nexport const users = 1;\n");
    expect(await schemaTableNames(sources, createConfigParseBudget())).toEqual({
      known: true,
      names: ['users'],
    });
  });

  it('rule 7: answers not known once the parser budget is spent', async () => {
    const sources = await clientSources(SCHEMA_WITH_TABLES);
    expect(await schemaTableNames(sources, SPENT_BUDGET)).toEqual({ known: false });
  });

  it('rule 7: throws the parse timeout while following the schema', async () => {
    const sources = await clientSources(SCHEMA_WITH_TABLES);
    const attempt = withConfigParseTimeBudget(
      () => schemaTableNames(sources, createConfigParseBudget()),
      0,
    );
    await expect(attempt).rejects.toBeInstanceOf(ConfigParseTimeoutError);
  });
});

describe('the call scan', () => {
  it('reads a file whose expression nests deeper than the call stack', async () => {
    const long = Array.from({ length: 12_000 }, () => "'a'").join(' + ');
    const sources = await sourcesOf({
      'src/orders.service.ts': `${CALL_FILE}\nexport const text = ${long};\n`,
    });
    const found = await unknownRepositoryFindings(
      { kind: 'map', names: ['users'] },
      sources,
      createConfigParseBudget(),
    );
    expect(found).toHaveLength(1);
  });

  it('lists the calls of several files in path order', async () => {
    const sources = await sourcesOf({ 'src/b.ts': CALL_FILE, 'src/a.ts': CALL_FILE });
    const found = await unknownRepositoryFindings(
      { kind: 'map', names: ['users'] },
      sources,
      createConfigParseBudget(),
    );
    expect(found.map((finding) => 'path' in finding && finding.path)).toEqual([
      'src/a.ts',
      'src/b.ts',
    ]);
  });

  const map = { kind: 'map' as const, names: ['line-items', 'posts', 'users'] };

  it('rule 5: reports the sorted known names with the file and line of every call', async () => {
    const sources = await sourcesOf({ 'src/orders.service.ts': CALL_FILE });
    expect(await unknownRepositoryFindings(map, sources, createConfigParseBudget())).toEqual([
      {
        kind: 'unknown-repository',
        path: 'src/orders.service.ts',
        line: 2,
        name: 'user',
        known: ['line-items', 'posts', 'users'],
        origin: 'map',
      },
    ]);
  });

  it('rule 1b: reports against the schema exports, and says when none is exported yet', async () => {
    const sources = await sourcesOf({
      [DATABASE_CLIENT_PATH]: CLIENT_TEXT,
      [DATABASE_SCHEMA_PATH]: databaseSchemaFile('postgresql').contents,
      'src/orders.service.ts': CALL_FILE,
    });
    expect(
      await unknownRepositoryFindings({ kind: 'schema' }, sources, createConfigParseBudget()),
    ).toEqual([
      {
        kind: 'unknown-repository',
        path: 'src/orders.service.ts',
        line: 2,
        name: 'user',
        known: [],
        origin: 'schema',
      },
    ]);
  });

  it('rule 1: a map that cannot be told reports nothing', async () => {
    const sources = await sourcesOf({ 'src/orders.service.ts': CALL_FILE });
    expect(
      await unknownRepositoryFindings({ kind: 'unknown' }, sources, createConfigParseBudget()),
    ).toEqual([]);
    expect(
      await unknownRepositoryFindings({ kind: 'unknown' }, sources, createConfigParseBudget()),
    ).toEqual([]);
  });

  it('rule 4: a project whose sources were not all read is left alone', async () => {
    const sources = await sourcesOf({ 'src/orders.service.ts': CALL_FILE });
    expect(
      await unknownRepositoryFindings(
        map,
        { ...sources, complete: false },
        createConfigParseBudget(),
      ),
    ).toEqual([]);
  });

  it('rule 7: reports nothing once the parser budget is spent', async () => {
    const sources = await sourcesOf({ 'src/orders.service.ts': CALL_FILE });
    expect(await unknownRepositoryFindings(map, sources, SPENT_BUDGET)).toEqual([]);
  });

  it('rule 7: throws the parse timeout while scanning the calls', async () => {
    const sources = await sourcesOf({ 'src/orders.service.ts': CALL_FILE });
    const attempt = withConfigParseTimeBudget(
      () => unknownRepositoryFindings(map, sources, createConfigParseBudget()),
      0,
    );
    await expect(attempt).rejects.toBeInstanceOf(ConfigParseTimeoutError);
  });

  it.each([
    ['a function', 'export function getRepository(name: string): unknown {\n  return name;\n}\n'],
    [
      'a method',
      'export class Db {\n  getRepository(name: string): unknown {\n    return name;\n  }\n}\n',
    ],
    [
      'a private method',
      'export class Db {\n  #getRepository(): string {\n    return "x";\n  }\n}\n',
    ],
    [
      'an interface signature',
      'export interface Db {\n  getRepository(name: string): unknown;\n}\n',
    ],
    ['a binding', 'export const getRepository = (name: string): unknown => name;\n'],
    [
      'an object member',
      'export const handlers = { getRepository: (name: string): unknown => name };\n',
    ],
  ])(
    'rule 4: stays silent when a source file declares its own getRepository as %s',
    async (_label, source) => {
      const sources = await sourcesOf({ 'src/orders.service.ts': CALL_FILE, 'src/own.ts': source });
      expect(await unknownRepositoryFindings(map, sources, createConfigParseBudget())).toEqual([]);
    },
  );

  it('rule 4: stays silent for a file that imports nothing from a @setu-ts package', async () => {
    const sources = await sourcesOf({
      'src/orders.service.ts': CALL_WITHOUT_PACKAGE_FILE,
    });
    expect(await unknownRepositoryFindings(map, sources, createConfigParseBudget())).toEqual([]);
  });

  it('rule 4: stays silent when no source names getRepository at all', async () => {
    const sources = await sourcesOf({ 'src/orders.service.ts': 'export const read = 1;\n' });
    expect(await unknownRepositoryFindings(map, sources, createConfigParseBudget())).toEqual([]);
  });

  it('rule 1: stays silent for a call whose name the map holds', async () => {
    const sources = await sourcesOf({
      'src/orders.service.ts':
        "import { DatabaseService } from '@setu-ts/database-plugin';\nexport const read = (db: DatabaseService): unknown => db.getRepository('users');",
    });
    expect(await unknownRepositoryFindings(map, sources, createConfigParseBudget())).toEqual([]);
  });

  it('rule 4: stays silent when a source file cannot be parsed', async () => {
    const sources = await sourcesOf({
      'src/orders.service.ts': CALL_FILE,
      'src/broken.ts': 'const broken = getRepository(;\n',
    });
    expect(await unknownRepositoryFindings(map, sources, createConfigParseBudget())).toEqual([]);
  });
});
