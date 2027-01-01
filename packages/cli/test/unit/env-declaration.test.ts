import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

import {
  ConfigParseTimeoutError,
  loadConfigParser,
  parseFile,
  parseConfigAst,
  withConfigParseTimeBudget,
} from '../../src/diagnostics/config-ast.ts';
import { identifierName, nodeList, stringValue } from '../../src/diagnostics/ast.ts';
import { parseArgs } from '../../src/args.ts';
import { runCli } from '../../src/cli.ts';
import { runCredentialsCommand } from '../../src/commands/credentials.ts';
import type { ICredentialsCommandDependencies } from '../../src/commands/credentials.ts';
import { TARGET_RUNTIMES } from '../../src/constants.ts';
import {
  configuredEnvFilePath,
  envFileDeclaration,
  GENERATED_IMPORTS,
  type EnvFileDeclaration,
} from '../../src/diagnostics/env-declaration.ts';
import { FULL_STACK_TEMPLATE } from '../../src/templates/full-stack.ts';
import { projectFiles, resolveHost } from '../../src/templates/project-files.ts';
import { createFakeFs } from '../fixtures/fake-fs.ts';
import type { FakeFs } from '../fixtures/fake-fs.ts';
import {
  BASELINE_HOSTS,
  BASELINE_NAME,
  BASELINE_PAIRS,
} from '../fixtures/capture-template-baseline.ts';

const KERNEL_IMPORT = "import { createApplication } from '@setu-ts/kernel';";
const CONFIG_IMPORT = "import { ConfigPlugin, loadConfig } from '@setu-ts/config-plugin';";
const REST_IMPORT = "import { createRestApp } from '@setu-ts/rest-starter';";
const PATHS_LOCAL: EnvFileDeclaration = { kind: 'paths', paths: ['.env.local'] };
const PATHS_ENV: EnvFileDeclaration = { kind: 'paths', paths: ['.env'] };
const ABSENT: EnvFileDeclaration = { kind: 'absent' };
const UNREADABLE: EnvFileDeclaration = { kind: 'unreadable' };

function kernel(plugin: string): string {
  return `${KERNEL_IMPORT}
${CONFIG_IMPORT}
export function createApp() { return createApplication({ plugins: [${plugin}] }); }`;
}

function rest(options: string): string {
  return `${REST_IMPORT}\ncreateRestApp(${options});`;
}

describe('dotenv declarations', () => {
  it.each([
    ['a string', kernel("ConfigPlugin({ envFilePath: '.env.local' })"), ['.env.local']],
    ['a quoted key', kernel('ConfigPlugin({ "envFilePath": ".env.local" })'), ['.env.local']],
    [
      'a list of paths in written order',
      kernel("ConfigPlugin({ envFilePath: ['.env.test', 'config/app.env', '.env'] as const })"),
      ['.env.test', 'config/app.env', '.env'],
    ],
    [
      'a parenthesised path with a type constraint',
      kernel("ConfigPlugin({ envFilePath: ('.env.local' satisfies string) })"),
      ['.env.local'],
    ],
    [
      'a plugin list with a leading type assertion',
      `${KERNEL_IMPORT}\n${CONFIG_IMPORT}
createApplication({ plugins: <IPlugin[]>[ConfigPlugin({ envFilePath: '.env.local' })] });`,
      ['.env.local'],
    ],
    [
      'an application inside a namespace',
      `${KERNEL_IMPORT}\n${CONFIG_IMPORT}
namespace App { createApplication({ plugins: [ConfigPlugin({ envFilePath: '.env.local' })] }); }`,
      ['.env.local'],
    ],
    [
      'the second argument of loadConfig',
      kernel("loadConfig(rt, { envFilePath: '.env.local' })"),
      ['.env.local'],
    ],
    ['a starter config arm', rest("{ config: { envFilePath: '.env.local' } }"), ['.env.local']],
    [
      'the options of the starter that takes a function first',
      `import { createFullStackAppFromConfig } from '@setu-ts/full-stack-starter';
createFullStackAppFromConfig(() => ({}), { config: { envFilePath: '.env.local' } });`,
      ['.env.local'],
    ],
    [
      'renamed imports',
      kernel("Cfg({ envFilePath: '.env.local' })").replace(
        '{ ConfigPlugin,',
        '{ ConfigPlugin as Cfg,',
      ),
      ['.env.local'],
    ],
    [
      'a directly spread object',
      kernel("ConfigPlugin({ ...{ envFilePath: '.env.local' } })"),
      ['.env.local'],
    ],
    [
      'generated devtool configuration options',
      `import { DEVTOOL_SOURCES } from './src/devtool/diagnostics.ts';
const sources = DEVTOOL_SOURCES;
${kernel("ConfigPlugin({ ...sources.config, envFilePath: '.env.local' })")}`,
      ['.env.local'],
    ],
  ] as const)('reads %s', async (_title, text, paths) => {
    expect(await envFileDeclaration(text)).toEqual({ kind: 'paths', paths });
  });

  it.each([
    ['an application without options', `${KERNEL_IMPORT}\ncreateApplication({})`],
    ['a bare loader', kernel('ConfigPlugin()')],
    ['loader options without the key', kernel('ConfigPlugin({ optional: true })')],
    ['a bare starter', rest('')],
    ['a comment mentioning the key', kernel('ConfigPlugin({ /* envFilePath */ })')],
    [
      'a type importing the configuration shape',
      `import type { Options } from './config.ts';\n${rest('{}')}`,
    ],
    [
      'a generated plugin list',
      `import { GENERATED_PLUGINS } from './src/plugins/index.ts';\n${kernel('...GENERATED_PLUGINS')}`,
    ],
    [
      'a Node module and an import type',
      `import { join } from 'node:path';\nimport type { Options } from '@shop/platform';\n${kernel('')}`,
    ],
  ])('establishes absence with %s', async (_title, text) => {
    expect(await envFileDeclaration(text)).toEqual(ABSENT);
  });

  it.each([
    [
      'a plugin list is asserted before use',
      `${KERNEL_IMPORT}\n${CONFIG_IMPORT}
const plugins = <IPlugin[]>[ConfigPlugin({ envFilePath: '.env.local' })];
createApplication({ plugins });`,
    ],
    [
      'an enum names the key',
      `enum Keys { envFilePath = '.env.local' }\n${kernel('ConfigPlugin()')}`,
    ],
    [
      'a require import could load a file',
      `import dotenv = require('dotenv');
dotenv.config({ path: '.env.local' });\n${kernel('ConfigPlugin()')}`,
    ],
    [
      'a namespace alias shadows the loader',
      `${KERNEL_IMPORT}\n${CONFIG_IMPORT}
namespace App { import ConfigPlugin = Own.plugin;
createApplication({ plugins: [ConfigPlugin({ envFilePath: '.env.local' })] }); }`,
    ],
    ['there is no application', `${CONFIG_IMPORT}\nConfigPlugin({ envFilePath: '.env' });`],
    ['the application name is unimported', 'createApplication({});'],
    [
      'there are two application calls',
      `${KERNEL_IMPORT}\ncreateApplication({}); createApplication({});`,
    ],
    [
      'the loader is outside the application call',
      `${CONFIG_IMPORT}\nConfigPlugin({ envFilePath: '.env' });\n${REST_IMPORT}\ncreateRestApp({});`,
    ],
    [
      'there are two loading calls',
      kernel("ConfigPlugin({}), ConfigPlugin({ envFilePath: '.env' })"),
    ],
    [
      'the starter already owns loading',
      rest("{ plugins: [ConfigPlugin({ envFilePath: '.env' })] }").replace(
        REST_IMPORT,
        `${CONFIG_IMPORT}\n${REST_IMPORT}`,
      ),
    ],
    [
      'the namespace import hides the call name',
      "import * as setu from '@setu-ts/kernel';\nsetu.createApplication({});",
    ],
    [
      'a local parameter shadows the imported loader',
      kernel("ConfigPlugin({ envFilePath: '.env' })").replace(
        'createApp()',
        'createApp(ConfigPlugin)',
      ),
    ],
    [
      'a destructured parameter shadows the imported application name',
      kernel('ConfigPlugin()').replace('createApp()', 'createApp({ createApplication })'),
    ],
    [
      'the path is held in a constant',
      `const file = '.env';\n${kernel('ConfigPlugin({ envFilePath: file })')}`,
    ],
    [
      'the options are held in a constant',
      `const options = { envFilePath: '.env' };\n${kernel('ConfigPlugin(options)')}`,
    ],
    [
      'the path is imported',
      `import { envFilePath as file } from './env.ts';\n${kernel('ConfigPlugin({ envFilePath: file })')}`,
    ],
    ['the declared path is undefined', kernel('ConfigPlugin({ envFilePath: undefined })')],
    ['the path is computed', kernel("ConfigPlugin({ envFilePath: '.env.' + name })")],
    ['the path is a template literal', kernel('ConfigPlugin({ envFilePath: `.env` })')],
    ['the path list is spread', kernel("ConfigPlugin({ envFilePath: ['.env', ...paths] })")],
    ['the path list has a hole', kernel("ConfigPlugin({ envFilePath: ['.env', , '.env.local'] })")],
    ['the path list is empty', kernel('ConfigPlugin({ envFilePath: [] })')],
    [
      'the options have an unknown spread',
      kernel("ConfigPlugin({ envFilePath: '.env', ...options })"),
    ],
    [
      'the starter options have an unknown spread',
      rest("{ config: { envFilePath: '.env' }, ...options }"),
    ],
    [
      'the starter takes its options from a parameter',
      `${REST_IMPORT}\nexport function createApp(options = {}) { return createRestApp(options); }`,
    ],
    [
      'the application takes its options from a parameter',
      `${KERNEL_IMPORT}\nexport function createApp(options = {}) { return createApplication(options); }`,
    ],
    [
      'the config-backed starter takes its options by name',
      `import { createFullStackAppFromConfig } from '@setu-ts/full-stack-starter';
export const createApp = (options) => createFullStackAppFromConfig(() => ({}), options);`,
    ],
    ['the loading options argument is missing', kernel('loadConfig(runtime)')],
    ['a starter option has a computed key', rest("{ [config]: { envFilePath: '.env' } }")],
    [
      'the loading options spread an object that is only named sources',
      kernel("ConfigPlugin({ ...sources.config, envFilePath: '.env' })"),
    ],
    [
      'the starter options spread an object that is only named sources',
      rest("{ config: { envFilePath: '.env' }, ...sources.app }"),
    ],
    ['the key is computed', kernel("ConfigPlugin({ ['envFilePath']: '.env' })")],
    ['the key is a getter', kernel("ConfigPlugin({ get envFilePath() { return '.env'; } })")],
    [
      'the key occurs outside the loader too',
      `const path = { envFilePath: '.env.old' };\n${kernel("ConfigPlugin({ envFilePath: '.env' })")}`,
    ],
    [
      'the key is written twice',
      kernel("ConfigPlugin({ envFilePath: '.env', envFilePath: '.env.local' })"),
    ],
    [
      'a hand-written module is imported and the key is absent',
      `import { extra } from './extra.ts';\n${kernel('extra()')}`,
    ],
    [
      'the plugin is given a loaded configuration',
      kernel("ConfigPlugin({ instance: shared, envFilePath: '.env' })"),
    ],
    ['the file does not parse', `${REST_IMPORT}\ncreateRestApp({`],
  ])('cannot tell when %s', async (_title, text) => {
    expect(await envFileDeclaration(text)).toEqual(UNREADABLE);
  });

  it.each([
    '',
    './.env',
    '/tmp/.env',
    '../.env',
    'dir//.env',
    'dir/../.env',
    'dir/@app.env',
    '.env.example',
    'bad name',
  ])('refuses the path %j even inside a list', async (path) => {
    expect(
      await envFileDeclaration(
        kernel(`ConfigPlugin({ envFilePath: ['.env', ${JSON.stringify(path)}] })`),
      ),
    ).toEqual(UNREADABLE);
  });

  it('returns just the single path from the same declaration', async () => {
    expect(
      await configuredEnvFilePath(kernel("ConfigPlugin({ envFilePath: ['.env.local'] })")),
    ).toBe('.env.local');
    expect(
      await configuredEnvFilePath(kernel("ConfigPlugin({ envFilePath: ['.env', '.env.local'] })")),
    ).toBeUndefined();
    expect(await configuredEnvFilePath(kernel('ConfigPlugin()'))).toBeUndefined();
  });

  it('returns unreadable on a timeout or reports it with the supplied path', async () => {
    const source = rest("{ config: { envFilePath: '.env' } }");
    expect(await withConfigParseTimeBudget(() => envFileDeclaration(source), 0)).toEqual(
      UNREADABLE,
    );
    const attempt = withConfigParseTimeBudget(
      () => envFileDeclaration(source, '/app/setu.config.ts'),
      0,
    );
    await expect(attempt).rejects.toBeInstanceOf(ConfigParseTimeoutError);
    await expect(attempt).rejects.toMatchObject({ path: '/app/setu.config.ts' });
  });

  it('reads one application after many bindings from a long specifier', async () => {
    const names = Array.from({ length: 40_000 }, (_, index) => `n${index}`).join(',');
    const specifier = `./src/${'a'.repeat(700_000)}/custom.ts`;
    const source = `import { ${names} } from '${specifier}';\n`;
    expect(
      await envFileDeclaration(source + kernel("ConfigPlugin({ envFilePath: '.env.local' })")),
    ).toEqual(PATHS_LOCAL);
  });

  it('reads a loading call across nested syntax', async () => {
    const source = kernel(
      `${'['.repeat(200)}ConfigPlugin({ envFilePath: '.env.local' })${']'.repeat(200)}`,
    );
    expect(await envFileDeclaration(source)).toEqual(PATHS_LOCAL);
  });

  it('keeps the wiring warning for an imported application builder', async () => {
    const source =
      "import { shared } from './shared.ts';\nexport function createApp() { return shared(); }";
    expect(await envFileDeclaration(source)).toEqual(UNREADABLE);
    expect((await parseConfigAst(source)).delegatedCreateApp?.reason).toContain('shared()');
  });
});

/** The answer every generated template project must read as, by pair. */
const TEMPLATE_DECLARATIONS: Readonly<Record<string, EnvFileDeclaration>> = {
  'rest/node': PATHS_ENV,
  'rest/deno': PATHS_ENV,
  'rest/bun': PATHS_ENV,
  // Wrangler owns `.dev.vars`: the Workers config registers ConfigPlugin bare.
  'rest/cloudflare-workers': ABSENT,
  'microservice/node': PATHS_ENV,
  'microservice/deno': PATHS_ENV,
  'microservice/bun': PATHS_ENV,
  'microservice/cloudflare-workers': ABSENT,
  'class-based/node': PATHS_ENV,
  'class-based/deno': PATHS_ENV,
  'class-based/bun': PATHS_ENV,
  'class-based/cloudflare-workers': ABSENT,
  'minimal/node': ABSENT,
  'minimal/deno': ABSENT,
  'minimal/bun': ABSENT,
  'minimal/cloudflare-workers': ABSENT,
  'full-stack/node': PATHS_ENV,
  'full-stack/deno': PATHS_ENV,
  'full-stack/bun': PATHS_ENV,
  'full-stack/cloudflare-workers': ABSENT,
};

/** The answer every example application must read as, by app directory. */
const APP_DECLARATIONS: Readonly<Record<string, EnvFileDeclaration>> = {
  accounts: UNREADABLE,
  'accounts-decorators': UNREADABLE,
  'ai-chat': PATHS_ENV,
  'background-jobs': UNREADABLE,
  'background-jobs-decorators': UNREADABLE,
  cloudflare: UNREADABLE,
  'compiled-binary': ABSENT,
  cqrs: UNREADABLE,
  'cqrs-decorators': ABSENT,
  'data-retention': PATHS_ENV,
  database: UNREADABLE,
  'di-decorators': UNREADABLE,
  'durable-agent': PATHS_ENV,
  'full-stack': PATHS_ENV,
  'graphql-demo': UNREADABLE,
  grpc: UNREADABLE,
  'grpc-workspace/apps/billing': PATHS_ENV,
  'grpc-workspace/apps/orders': PATHS_ENV,
  'mcp-tools': PATHS_ENV,
  'mcp-tools-decorators': PATHS_ENV,
  minimal: ABSENT,
  'multi-tenant': ABSENT,
  'plugin-development': ABSENT,
  realtime: ABSENT,
  'realtime-clients': ABSENT,
  'realtime-clients-decorators': ABSENT,
  'rest-api': UNREADABLE,
  'rest-api-decorators': UNREADABLE,
  'semantic-search': PATHS_ENV,
  'static-site': ABSENT,
  teams: PATHS_ENV,
  'teams-class-based': PATHS_ENV,
  webhooks: UNREADABLE,
  'webhooks-decorators': UNREADABLE,
  'worker-pool': ABSENT,
};

/** The baseline's pairs, and the project without a template on every runtime. */
const HOST_PAIRS = [
  ...BASELINE_PAIRS.filter(([host]) => host !== 'minimal'),
  ...TARGET_RUNTIMES.map((runtime) => ['minimal', runtime] as const),
];

/** The template pairs the table answers, plus the full-stack's. */
const TEMPLATE_PAIRS: readonly string[] = [
  ...HOST_PAIRS.map(([host, runtime]) => `${host}/${runtime}`),
  ...TARGET_RUNTIMES.map((runtime) => `full-stack/${runtime}`),
];

describe('generated projects keep being read', () => {
  it('pins exactly the template pairs the table answers', () => {
    expect([...TEMPLATE_PAIRS].sort()).toEqual(Object.keys(TEMPLATE_DECLARATIONS).sort());
  });

  it('pins exactly the example apps that carry a configuration', async () => {
    const apps = new URL('../../../../apps/', import.meta.url);
    const directories = async (root: URL): Promise<string[]> =>
      (await readdir(root, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
    const configured: string[] = [];
    for (const app of await directories(apps)) {
      if (existsSync(new URL(`${app}/setu.config.ts`, apps))) configured.push(app);
      const members = new URL(`${app}/apps/`, apps);
      if (!existsSync(members)) continue;
      for (const member of await directories(members))
        if (existsSync(new URL(`${member}/setu.config.ts`, members)))
          configured.push(`${app}/apps/${member}`);
    }
    configured.sort();
    expect(configured).toEqual(Object.keys(APP_DECLARATIONS).sort());
  });

  for (const [hostName, runtime] of HOST_PAIRS) {
    it(`reads what the ${hostName} template loads on ${runtime}`, async () => {
      const files = projectFiles(
        BASELINE_NAME,
        runtime,
        resolveHost(BASELINE_HOSTS[hostName], runtime),
      );
      const config = files.find((file) => file.path === 'setu.config.ts');
      if (config === undefined)
        throw new Error(`the ${hostName} template renders no setu.config.ts`);
      expect(await envFileDeclaration(config.contents)).toEqual(
        TEMPLATE_DECLARATIONS[`${hostName}/${runtime}`],
      );
    });
  }

  for (const runtime of TARGET_RUNTIMES) {
    it(`reads what the full-stack template loads on ${runtime}`, async () => {
      const files = projectFiles('proxy-shop', runtime, resolveHost(FULL_STACK_TEMPLATE, runtime));
      const config = files.find((file) => file.path === 'setu.config.ts');
      if (config === undefined)
        throw new Error('the full-stack template renders no setu.config.ts');
      expect(await envFileDeclaration(config.contents)).toEqual(
        TEMPLATE_DECLARATIONS[`full-stack/${runtime}`],
      );
    });
  }

  it.each([
    ['no template', [], ABSENT],
    ['rest', ['--template', 'rest'], PATHS_ENV],
    ['rest, a dotenv file', ['--template', 'rest', '--dotenv', '.env.local'], PATHS_LOCAL],
    ['microservice', ['--template', 'microservice'], PATHS_ENV],
  ])('reads a project written with --devtool: %s', async (_title, flags, expected) => {
    for (const runtime of ['node', 'deno']) {
      const fs = createFakeFs({});
      const out: string[] = [];
      const log = (line: string): void => void out.push(line);
      const code = await runCli(['new', 'shop', '--runtime', runtime, '--devtool', ...flags], {
        fs,
        cwd: '/work',
        now: () => 0,
        log,
        error: log,
      });
      expect(code, out.join('\n')).toBe(0);
      const config = fs.read('/work/shop/setu.config.ts');
      // Only a project with a ConfigPlugin has a source list for the devtool to extend.
      expect(config.includes('DEVTOOL_SOURCES'), runtime).toBe(expected !== ABSENT);
      expect(await envFileDeclaration(config), runtime).toEqual(expected);
    }
  });

  // A module missing from the list turns a new project into "cannot tell"; one
  // that no project imports would trust a hand-written file.
  it('trusts exactly the modules that generated configurations import', async () => {
    const parser = await loadConfigParser();
    const found = new Map<string, Set<string>>();
    const templates = [
      [],
      ['--template', 'rest'],
      ['--template', 'microservice'],
      ['--template', 'class-based'],
      ['--template', 'full-stack'],
    ];
    const variants = [
      [],
      ['--devtool'],
      ['--broker', 'redis', '--redis-client', 'node-redis'],
      ['--queue', 'rabbitmq'],
    ];
    let configurations = 0;
    for (const runtime of TARGET_RUNTIMES)
      for (const template of templates)
        for (const variant of variants)
          for (const member of [false, true]) {
            const fs = createFakeFs({});
            const quiet = { fs, now: () => 0, log: () => {}, error: () => {} };
            const flags = [...template, ...variant];
            if (member) {
              const create = ['new', 'shop', '--workspace', '--runtime', runtime, '--yes'];
              // Workers has no workspace, so the command refuses to create one.
              if ((await runCli(create, { ...quiet, cwd: '/work' })) !== 0) continue;
            }
            const code = member
              ? await runCli(['generate', 'app', 'api', ...flags], { ...quiet, cwd: '/work/shop' })
              : await runCli(['new', 'shop', '--runtime', runtime, ...flags, '--yes'], {
                  ...quiet,
                  cwd: '/work',
                });
            // A combination the command refuses writes no configuration.
            if (code !== 0) continue;
            configurations++;
            const root = `/work/shop${member ? '/apps/api' : ''}`;
            const path = `${root}/setu.config.ts`;
            // The first class-based module adds a second name to its import.
            if (template.includes('class-based') && variant.length === 0)
              expect(await runCli(['generate', 'module', 'billing'], { ...quiet, cwd: root })).toBe(
                0,
              );
            const parsed = parseFile(parser, fs.read(path));
            if (parsed === undefined) throw new Error(`${path} does not parse`);
            for (const statement of nodeList(parsed.program.body)) {
              const specifier = stringValue(statement.source);
              if (specifier === undefined || /^(?:@setu-ts\/|node:)/.test(specifier)) continue;
              expect([statement.type, statement.importKind], specifier).toEqual([
                'ImportDeclaration',
                'value',
              ]);
              const names = found.get(specifier) ?? new Set<string>();
              for (const entry of nodeList(statement.specifiers))
                names.add(identifierName(entry.imported) ?? '');
              found.set(specifier, names);
            }
          }
    // The other combinations are refused; a new refusal changes the count.
    expect(configurations).toBe(63);
    const sorted = (entries: Iterable<readonly [string, Iterable<string>]>) =>
      Object.fromEntries([...entries].map(([module, names]) => [module, [...names].sort()]));
    expect(sorted(found)).toEqual(sorted(GENERATED_IMPORTS));
    // It writes 63 projects, so it gets more than the suite's 30 seconds.
  }, 90_000);

  for (const [app, expected] of Object.entries(APP_DECLARATIONS)) {
    it(`reads what apps/${app} loads`, async () => {
      const source = await readFile(
        new URL(`../../../../apps/${app}/setu.config.ts`, import.meta.url),
        'utf8',
      );
      expect(await envFileDeclaration(source)).toEqual(expected);
    });
  }
});

/** Seeds a Node project whose configuration is the given text. */
function projectWith(config: string): Readonly<Record<string, string>> {
  return { '/app/package.json': '{}', '/app/setu.config.ts': config };
}

/** Runs `setu credentials init` on the project and collects its output. */
async function credentialsInit(
  files: Readonly<Record<string, string>>,
): Promise<{ code: number; out: readonly string[]; fs: FakeFs }> {
  const fs = createFakeFs(files);
  const out: string[] = [];
  const deps: ICredentialsCommandDependencies = {
    fs,
    cwd: '/app',
    log: (line) => out.push(line),
    error: () => {},
  };
  const code = await runCredentialsCommand(parseArgs(['init']), deps);
  return { code, out, fs };
}

/** Runs `setu add auth` on the project and collects its output. */
async function addAuth(
  files: Readonly<Record<string, string>>,
): Promise<{ code: number; out: readonly string[]; fs: FakeFs }> {
  const fs = createFakeFs(files);
  const out: string[] = [];
  const log = (line: string): void => void out.push(line);
  const code = await runCli(['add', 'auth', '--yes'], {
    fs,
    now: () => 0,
    cwd: '/app',
    log,
    error: log,
  });
  return { code, out, fs };
}

/** Modules that may load a dotenv file the configuration does not show. */
const UNSEEN_MODULES = [
  [
    'a list from a workspace library',
    `import { shared } from '@shop/platform';\n${kernel('...shared')}`,
  ],
  [
    'a list behind a # alias',
    `import { shared } from '#shared/plugins.ts';\n${kernel('...shared')}`,
  ],
  ['a list behind an @/ alias', `import { shared } from '@/plugins.ts';\n${kernel('...shared')}`],
  [
    'a list loaded with import()',
    `${KERNEL_IMPORT}
export async function createApp() {
  const { shared } = await import('./plugins.ts');
  return createApplication({ plugins: [...shared] });
}`,
  ],
  ['a package imported for its effect', `import 'dotenv/config';\n${kernel('')}`],
  [
    'a hand-written src/<name>/index.ts',
    `import { shared } from './src/shared/index.ts';\n${kernel('...shared')}`,
  ],
  [
    'another name from a module the CLI writes',
    `import { plugins } from './src/plugins/index.ts';\n${kernel('...plugins')}`,
  ],
  ['a module passed on', `export { env } from './src/load-env.ts';\n${kernel('')}`],
  [
    'an import whose names are all types',
    `import { type Env } from './src/load-env.ts';\n${kernel('')}`,
  ],
] as const;

describe('modules the reader cannot look into', () => {
  it.each(UNSEEN_MODULES)('cannot tell with %s and no written path', async (_title, text) => {
    expect(await envFileDeclaration(text)).toEqual(UNREADABLE);
  });

  it('still reads a path written beside a library', async () => {
    const text = `import { shared } from '@shop/platform';\n${kernel("ConfigPlugin({ envFilePath: '.env.local' }), ...shared")}`;
    expect(await envFileDeclaration(text)).toEqual({ kind: 'paths', paths: ['.env.local'] });
  });

  it.each(UNSEEN_MODULES)('credentials init prints the key with %s', async (_title, text) => {
    const { code, out, fs } = await credentialsInit(projectWith(text));
    expect(code, out.join('\n')).toBe(0);
    expect(out.filter((line) => /^[A-Za-z0-9_-]{43}$/.test(line))).toHaveLength(1);
    expect(fs.has('/app/.env')).toBe(false);
  });

  it.each(UNSEEN_MODULES)('add auth writes no secret with %s', async (_title, text) => {
    const { code, out, fs } = await addAuth(projectWith(text));
    expect(code, out.join('\n')).toBe(0);
    expect(out.join('\n')).toContain(
      'Set JWT_SECRET where the app reads configuration; its dotenv path could not be determined.',
    );
    expect(fs.has('/app/.env')).toBe(false);
  });
});

describe('credentials init against the reader', () => {
  it('prints the key and writes no dotenv file for a computed path', async () => {
    const { code, out, fs } = await credentialsInit(
      projectWith(
        ["const name = 'local';", kernel("ConfigPlugin({ envFilePath: '.env.' + name })"), ''].join(
          '\n',
        ),
      ),
    );
    expect(code).toBe(0);
    expect(
      out.some((line) => /^[A-Za-z0-9_-]{43}$/.test(line)),
      out.join('\n'),
    ).toBe(true);
    expect(fs.has('/app/.env')).toBe(false);
    expect(fs.has('/app/.env.local')).toBe(false);
    expect(fs.has('/app/.env.')).toBe(false);
  });

  it('prints the key when the application is passed to an imported helper', async () => {
    const source = `${KERNEL_IMPORT}
import { setup } from './plugins.ts';
export function createApp() { const app = createApplication({}); setup(app); return app; }`;
    const { code, out, fs } = await credentialsInit(projectWith(source));
    expect(code).toBe(0);
    expect(out.filter((line) => /^[A-Za-z0-9_-]{43}$/.test(line))).toHaveLength(1);
    expect(fs.has('/app/.env')).toBe(false);
  });

  it('writes the key into the file named in the loading call', async () => {
    const { code, out, fs } = await credentialsInit(
      projectWith(kernel("ConfigPlugin({ envFilePath: '.env.local' })")),
    );
    expect(code, out.join('\n')).toBe(0);
    expect(out.join('\n')).toContain('Wrote SETU_CREDENTIALS_KEY to .env.local');
    const line = fs
      .read('/app/.env.local')
      .split('\n')
      .find((entry) => entry.startsWith('SETU_CREDENTIALS_KEY='));
    expect(line).toMatch(/^SETU_CREDENTIALS_KEY=[A-Za-z0-9_-]{43}$/);
    expect(fs.has('/app/.env')).toBe(false);
  });
});
