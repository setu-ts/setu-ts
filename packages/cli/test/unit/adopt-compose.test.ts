import { describe, expect, it } from 'vitest';

import { parseArgs } from '../../src/args.ts';
import { runCli } from '../../src/cli.ts';
import { runAdoptCommand } from '../../src/commands/adopt.ts';
import { devEntryPort, renderDevEntry } from '../../src/devtool/dev-entry.ts';
import { SERVICE_PORT_EXPORT } from '../../src/workspace/discovery-module.ts';
import { ADOPTED_ENTRIES } from '../../src/workspace/adopt.ts';
import {
  composeFileName,
  composeHostPorts,
  projectComposeName,
} from '../../src/workspace/compose-name.ts';
import { withTestSecrets } from '../../src/templates/env-test-file.ts';
import { renderDockerignore } from '../../src/workspace/compose.ts';
import { readWorkspaceManifest } from '../../src/workspace/manifest.ts';
import { createFakeFs, createRecorder, type FakeFs } from '../fixtures/fake-fs.ts';

const CONFIG = '/work/shop/setu.config.ts';

/** A plugin-list configuration registering the given messaging and queue calls. */
function config(messaging: string, queue = 'QueuePlugin()'): string {
  return [
    "import { MessagingPlugin } from '@setu-ts/messaging-plugin';",
    "import { QueuePlugin } from '@setu-ts/queue-plugin';",
    "import { nodeRedisClient } from './src/node-redis.ts';",
    'export function createApp() {',
    `  return createApplication({ plugins: [${messaging}, ${queue}] });`,
    '}',
    '',
  ].join('\n');
}

const PROJECT: Readonly<Record<string, string>> = {
  '/work/shop/package.json': JSON.stringify({
    scripts: { start: 'node dist/main.js' },
    dependencies: { '@setu-ts/messaging-plugin': '^0.15.0', '@setu-ts/queue-plugin': '^0.15.0' },
  }),
  [CONFIG]: config('MessagingPlugin()'),
  '/work/shop/src/index.ts': 'export {};\n',
};

async function adopt(
  seed: Readonly<Record<string, string>>,
  ...argv: string[]
): Promise<{ code: number; fs: FakeFs; out: string; err: string }> {
  const fs = createFakeFs({ ...PROJECT, ...seed });
  const out = createRecorder();
  const err = createRecorder();
  const code = await runAdoptCommand(parseArgs(argv), {
    fs,
    cwd: '/work/shop',
    log: out.sink,
    error: err.sink,
  });
  return { code, fs, out: out.text(), err: err.text() };
}

interface RecordedManifest {
  readonly name: string;
  readonly broker: string;
  readonly brokerUrl?: string;
  readonly redisClient?: string;
  readonly libsDockerignore?: readonly string[];
  readonly members: readonly {
    readonly devtoolPort?: number;
    readonly deploy?: { readonly dockerignore?: readonly string[] };
  }[];
}

function manifestOf(fs: FakeFs): RecordedManifest {
  return JSON.parse(fs.read('/work/shop/setu.workspace.json')) as RecordedManifest;
}

describe("the project's own deployment files", () => {
  const OWN: Readonly<Record<string, string>> = {
    '/work/shop/docker/compose.yaml': 'name: shop\nservices:\n  db:\n    image: postgres:17\n',
    '/work/shop/docker/Dockerfile': 'FROM scratch\n',
    '/work/shop/docker/init/01.sql': 'select 1;\n',
    '/work/shop/Dockerfile': 'FROM node:24\n',
    '/work/shop/.env.test': 'SESSION_SECRET=x\n',
    '/work/shop/public/favicon.svg': '<svg/>\n',
    '/work/shop/drizzle.config.ts': 'export default {};\n',
    '/work/shop/drizzle/0000_init.sql': 'create table t();\n',
    '/work/shop/prisma.config.ts': 'export default {};\n',
    '/work/shop/prisma/schema.prisma': 'model T {}\n',
    '/work/shop/components.json': '{}\n',
    '/work/shop/.setu-ts/check.json': '{}\n',
    '/work/shop/config/credentials.json': '{"v":1}\n',
  };

  it('moves every one of them with the member, byte for byte', async () => {
    const { code, fs, err } = await adopt(OWN, '--name', 'web');
    expect(code, err).toBe(0);
    for (const [path, contents] of Object.entries(OWN)) {
      expect(fs.read(path.replace('/work/shop/', '/work/shop/apps/web/')), path).toBe(contents);
    }
    // The workspace wrote its own beside them.
    expect(fs.read('/work/shop/docker/compose.yaml')).toContain('dockerfile: docker/Dockerfile');
    expect(fs.has('/work/shop/docker/init/01.sql')).toBe(false);
    expect(fs.has('/work/shop/config/credentials.json')).toBe(false);
  });

  it('keeps its Compose name, so the workspace takes another', async () => {
    const same = await adopt(OWN, '--name', 'web');
    expect(manifestOf(same.fs).name).toBe('shop-workspace');
    const other = await adopt({ '/work/shop/docker/compose.yaml': 'name: "legacy"\n' });
    expect(manifestOf(other.fs).name).toBe('shop');
    // A Compose file at the root stays there, and is named after the folder unless it says.
    const root = await adopt({ '/work/shop/docker-compose.yml': 'services: {}\n' });
    expect(manifestOf(root.fs).name).toBe('shop-workspace');
    expect(root.fs.read('/work/shop/docker-compose.yml')).toBe('services: {}\n');
  });

  it.each(['k8s/README.md', 'k8s/members.yaml', 'scripts/dev.mjs', 'scripts/test.mjs'])(
    'refuses before the first move when %s is the project’s',
    async (path) => {
      for (const argv of [[], ['--dry-run']]) {
        const { code, fs, err } = await adopt({ [`/work/shop/${path}`]: 'mine\n' }, ...argv);
        expect(code).toBe(1);
        expect(err).toContain(`/work/shop/${path}`);
        expect(fs.read(`/work/shop/${path}`)).toBe('mine\n');
        expect(fs.projectWrites).toEqual([]);
        expect(fs.has(CONFIG)).toBe(true);
      }
    },
  );

  it('refuses a destination that already holds a file, in both run modes', async () => {
    for (const argv of [[], ['--dry-run']]) {
      const seed = { '/work/shop/apps/shop/src/index.ts': 'mine\n' };
      const { code, fs, err } = await adopt(seed, ...argv);
      expect(code).toBe(1);
      expect(err).toContain('/work/shop/apps/shop/src/index.ts');
      expect(fs.read('/work/shop/src/index.ts')).toBe('export {};\n');
      expect(fs.has(CONFIG)).toBe(true);
    }
  });

  it('lists what it leaves at the root, and names the brief’s command', async () => {
    const seed = {
      '/work/shop/AGENTS.md': '# brief\n',
      '/work/shop/seeds/a.json': '{}\n',
      '/work/shop/package-lock.json': '{}\n',
    };
    const real = await adopt(seed);
    expect(real.out).toContain('Left at the root: AGENTS.md, package-lock.json, seeds');
    expect(real.out).toMatch(/AGENTS\.md describes the project as it was: run `.* agents`/);
    expect(real.fs.read('/work/shop/AGENTS.md')).toBe('# brief\n');
    const dry = await adopt(seed, '--dry-run');
    expect(dry.out).toContain('would leave at the root: AGENTS.md, package-lock.json, seeds');
  });

  // The state after any number of moves is one a stopped run can leave behind.
  it('finishes a stopped run from every point before the configuration moved', async () => {
    const whole = await adopt(OWN, '--name', 'web');
    const moved = whole.out
      .split('\n')
      .flatMap((line) => /^moved (\S+) -> (\S+)$/.exec(line)?.slice(1, 3) ?? []);
    const pairs: [string, string][] = [];
    for (let index = 0; index < moved.length; index += 2)
      pairs.push([moved[index]!, moved[index + 1]!]);
    const at = pairs.findIndex(([from]) => from === 'setu.config.ts');
    expect(at).toBeGreaterThan(0);
    expect(pairs.length).toBeGreaterThan(at + 5);
    const seed: Record<string, string> = { ...PROJECT, ...OWN };
    for (let done = 0; done <= pairs.length; done++) {
      const fs = createFakeFs(
        Object.fromEntries(
          Object.entries(seed).map(([path, contents]) => {
            const pair = pairs.slice(0, done).find(([from]) => path === `/work/shop/${from}`);
            return [pair === undefined ? path : `/work/shop/${pair[1]}`, contents];
          }),
        ),
      );
      const err = createRecorder();
      const code = await runAdoptCommand(parseArgs(['--name', 'web']), {
        fs,
        cwd: '/work/shop',
        log: () => undefined,
        error: err.sink,
      });
      if (done <= at) {
        expect(code, `${done} moved: ${err.text()}`).toBe(0);
        for (const path of whole.fs.projectWrites.filter((name) => whole.fs.has(name)))
          expect(fs.read(path), `${done} moved: ${path}`).toBe(whole.fs.read(path));
      } else {
        // Nothing left at the root says what the project registered, so it stops.
        expect(code, `${done} moved`).not.toBe(0);
        expect(err.text()).toContain('an earlier setu adopt was probably killed');
        expect(fs.projectWrites).toEqual([]);
      }
    }
  });

  it('moves the configuration before every entry whose facts it is read with', () => {
    const at = ADOPTED_ENTRIES.indexOf('setu.config.ts');
    for (const entry of ['docker', 'Dockerfile', '.dockerignore', 'main.dev.ts', 'prisma'])
      expect(ADOPTED_ENTRIES.indexOf(entry), entry).toBeGreaterThan(at);
  });
});

describe('the credentials file', () => {
  const SECRETS = "import { SecretsPlugin } from '@setu-ts/secrets-plugin';\n";
  const withPath = (path: string): string =>
    `${SECRETS}SecretsPlugin({ provider: 'credentials-file', options: { credentialsFile: { path: ${path} } } });\n`;

  it('moves from the path the configuration names', async () => {
    const { fs, out } = await adopt({
      [CONFIG]: withPath("'./secrets/prod.json'"),
      '/work/shop/secrets/prod.json': '{"v":1}\n',
      '/work/shop/config/credentials.json': 'other\n',
    });
    expect(fs.read('/work/shop/apps/shop/secrets/prod.json')).toBe('{"v":1}\n');
    expect(fs.read('/work/shop/config/credentials.json')).toBe('other\n');
    expect(out).toContain('Left at the root: config');
  });

  it('moves from the path a namespace import’s call names', async () => {
    const { fs } = await adopt({
      [CONFIG]: withPath("'secrets/prod.json'")
        .replace('{ SecretsPlugin }', '* as secrets')
        .replace('SecretsPlugin({', 'secrets.SecretsPlugin({'),
      '/work/shop/secrets/prod.json': '{"v":1}\n',
    });
    expect(fs.read('/work/shop/apps/shop/secrets/prod.json')).toBe('{"v":1}\n');
  });

  it.each([
    ['process.env.CREDENTIALS', 'which credentials file the app reads, so none was moved'],
    ["'../shared/credentials.json'", 'is outside the project'],
  ])('prints a step for %s', async (path, step) => {
    const { code, out } = await adopt({ [CONFIG]: withPath(path) });
    expect(code).toBe(0);
    expect(out).toContain(step);
  });

  it.each([
    [
      'only something else sets it',
      "export const tool = { credentialsFile: { path: 'vendor/credentials.json' } };\n",
    ],
    [
      'something else sets it too',
      withPath("'secrets/prod.json'") +
        "export const tool = { credentialsFile: { path: 'vendor/credentials.json' } };\n",
    ],
    [
      'another plugin of the app sets it',
      "import { createApplication } from '@setu-ts/kernel';\n" +
        "createApplication({ plugins: [Vendor({ credentialsFile: { path: 'vendor/credentials.json' } })] });\n",
    ],
    [
      'the app chooses between two',
      `${SECRETS}const prod = { credentialsFile: { path: 'secrets/prod.json' } };\n` +
        "SecretsPlugin({ provider: 'credentials-file', options: process.env.CI ? prod : " +
        "{ credentialsFile: { path: 'vendor/credentials.json' } } });\n",
    ],
  ])('is not guessed when %s', async (_, source) => {
    const { code, fs, out } = await adopt({
      [CONFIG]: source,
      '/work/shop/secrets/prod.json': 'one\n',
      '/work/shop/vendor/credentials.json': 'two\n',
    });
    expect(code).toBe(0);
    expect(fs.read('/work/shop/secrets/prod.json')).toBe('one\n');
    expect(fs.read('/work/shop/vendor/credentials.json')).toBe('two\n');
    expect(out).toContain('which credentials file the app reads, so none was moved');
  });

  it.each([
    [
      'createFullStackAppFromConfig',
      '@setu-ts/full-stack-starter',
      '{ app: () => ({ secrets: SECRETS }) }',
    ],
    ['createFullStackApp', '@setu-ts/full-stack-starter', '{ secrets: SECRETS }'],
    ['SecretsPlugin', 'npm:@setu-ts/secrets-plugin@^0.14', 'SECRETS'],
  ])('is read from what %s of %s is given', async (name, from, argument) => {
    const secrets =
      "{ provider: 'credentials-file', options: { credentialsFile: { path: 'secrets/prod.json' } } }";
    const { fs } = await adopt({
      [CONFIG]: `import { ${name} } from '${from}';\n${name}(${argument.replace('SECRETS', secrets)});\n`,
      '/work/shop/secrets/prod.json': 'the app\n',
    });
    expect(fs.read('/work/shop/apps/shop/secrets/prod.json')).toBe('the app\n');
  });

  it.each(['src/config/.env', 'src/node_modules/.env'])(
    'keeps an envFilePath of %s ignored, which moves with its folder, and gives no step',
    async (path) => {
      const { fs, out } = await adopt({
        [CONFIG]:
          "import { createApplication } from '@setu-ts/kernel';\n" +
          "import { ConfigPlugin } from '@setu-ts/config-plugin';\n" +
          `export function createApp() { return createApplication({ plugins: [ConfigPlugin({ envFilePath: '${path}' })] }); }\n`,
        [`/work/shop/${path}`]: 'A=1\n',
      });
      expect(fs.read(`/work/shop/apps/shop/${path}`)).toBe('A=1\n');
      expect(fs.read('/work/shop/apps/shop/.gitignore').split('\n')).toContain(`/${path}`);
      expect(out).not.toContain('envFilePath');
    },
  );

  it('is left in place when the path is a folder', async () => {
    const { fs, out } = await adopt({
      [CONFIG]: withPath("'vendor'"),
      '/work/shop/vendor/x/.git/config': 'mine\n',
    });
    expect(fs.read('/work/shop/vendor/x/.git/config')).toBe('mine\n');
    expect(out).toContain('The credentials file "vendor" is a folder, so it was not moved');
    expect(out).toContain('name the file, relative to apps/shop.');
  });

  it.each(['.git', '.GIT', 'node_modules', '.git/config'])(
    'leaves an envFilePath of %s in place',
    async (name) => {
      const { fs, out } = await adopt({
        [CONFIG]:
          "import { createApplication } from '@setu-ts/kernel';\n" +
          "import { ConfigPlugin } from '@setu-ts/config-plugin';\n" +
          `export function createApp() { return createApplication({ plugins: [ConfigPlugin({ envFilePath: '${name}' })] }); }\n`,
        [`/work/shop/${name}`]: 'gitdir: /elsewhere\n',
      });
      expect(fs.read(`/work/shop/${name}`)).toBe('gitdir: /elsewhere\n');
      expect(out).toContain(`envFilePath "${name}" belongs to Git or a tool, so it was not moved`);
    },
  );

  it('moves with a folder that moves, whatever folder it is in', async () => {
    const path = 'src/node_modules/cred.json';
    const { fs, out } = await adopt({
      [CONFIG]: withPath(`'${path}'`),
      [`/work/shop/${path}`]: 'mine\n',
    });
    expect(fs.read(`/work/shop/apps/shop/${path}`)).toBe('mine\n');
    expect(out).not.toContain('was not moved');
  });

  it.each([
    '.git/config',
    './.git/config',
    '.GIT/config',
    '.git/hooks/deep/x.json',
    'vendor/tool/.git/config',
    '.setu-ts/credentials.json',
    'node_modules/tool/credentials.json',
    '.git./config',
  ])('is not taken out of a folder another tool owns: %s', async (path) => {
    const file = `/work/shop/${path.replace(/^\.\//, '')}`;
    const seed = { [CONFIG]: withPath(`'${path}'`), [file]: 'mine\n' };
    const planned = await adopt(seed, '--dry-run');
    expect(planned.code, planned.err).toBe(0);
    expect(planned.out).not.toContain(path.replace(/^\.\//, ''));
    const { code, fs, out, err } = await adopt(seed);
    expect(code, err).toBe(0);
    expect(fs.read(file)).toBe('mine\n');
    expect(out).toContain(`"${path}" is in a folder that Git or a tool owns, so it was not moved`);
    expect(out).toContain('make its path in apps/shop/setu.config.ts relative to apps/shop');
  });

  it('is taken from a folder whose name only starts like one', async () => {
    const { fs } = await adopt({
      [CONFIG]: withPath("'.github/credentials.json'"),
      '/work/shop/.github/credentials.json': 'mine\n',
    });
    expect(fs.read('/work/shop/apps/shop/.github/credentials.json')).toBe('mine\n');
  });

  it('leaves an absolute path alone', async () => {
    const { code, out } = await adopt({ [CONFIG]: withPath("'/run/secrets/credentials.json'") });
    expect(code).toBe(0);
    expect(out).not.toContain('credentials');
  });
});

describe('the project’s .dockerignore', () => {
  const ignore = (text: string): Record<string, string> => ({ '/work/shop/.dockerignore': text });

  it('records the lines the project added and renders them under the member', async () => {
    const { code, fs } = await adopt(
      ignore(
        `${renderDockerignore('standalone')}\n# mine\n/secrets/\r\n  notes.txt  \nnotes.txt\ndata/**\n`,
      ),
    );
    expect(code).toBe(0);
    expect(manifestOf(fs).members[0]?.deploy?.dockerignore).toEqual([
      'secrets/',
      'notes.txt',
      'data/**',
    ]);
    const root = fs.read('/work/shop/.dockerignore').split('\n');
    for (const line of ['secrets/', 'notes.txt', 'data/**'])
      expect(root).toContain(`apps/shop/${line}`);
    // What the CLI wrote is what its own reader accepts.
    expect((await readWorkspaceManifest(fs, '/work/shop')).ok).toBe(true);
  });

  it('records nothing for a file an earlier release wrote', async () => {
    // v0.11.0 to v0.14.1 differ only in their comments.
    const released = [
      '# Generated by `setu`. The build context is the workspace ROOT, so this is',
      '# covered by these rules; add its path from here (apps/<member>/local.env).',
      '.git',
      '.gitignore',
      'coverage',
      '**/dist',
      '**/build',
      'main.dev.ts',
      'apps/*/main.dev.ts',
      '**/.env',
      '**/.env.*',
      '!**/.env.example',
      '**/.npmrc',
      'k8s',
      '**/*.md',
      'node_modules',
      'apps/*/node_modules',
      'libs/*/node_modules',
    ];
    const { fs } = await adopt(ignore(`\uFEFF${released.join('\n')}\n`));
    expect(manifestOf(fs).members[0]?.deploy).toBeUndefined();
  });

  it('drops a rule for the project itself, which Docker ignores', async () => {
    const { code, fs } = await adopt(ignore('.\n./\n/\nsecrets/\n'));
    expect(code).toBe(0);
    expect(manifestOf(fs).members[0]?.deploy?.dockerignore).toEqual(['secrets/']);
  });

  it('leaves a dotenv file the manifest already records to that record', async () => {
    const { fs } = await adopt({
      [CONFIG]:
        "import { createApplication } from '@setu-ts/kernel';\n" +
        "import { ConfigPlugin } from '@setu-ts/config-plugin';\n" +
        "export function createApp() { return createApplication({ plugins: [ConfigPlugin({ envFilePath: 'local.vars' })] }); }\n",
      '/work/shop/local.vars': 'A=1\n',
      ...ignore('local.vars\nother.vars\n'),
    });
    expect(manifestOf(fs).members[0]?.deploy?.dockerignore).toEqual(['other.vars']);
  });

  it.each([
    ['*\n!dist\n', '!dist'],
    ['  !.env.test\n', '!.env.test'],
    ['../shared\n', '../shared'],
  ])('refuses %j before the first move, naming the line', async (text, line) => {
    for (const argv of [[], ['--dry-run']]) {
      const { code, fs, err } = await adopt(ignore(text), ...argv);
      expect(code).toBe(1);
      expect(err).toContain(`"${line}"`);
      expect(fs.projectWrites).toEqual([]);
      expect(fs.read('/work/shop/.dockerignore')).toBe(text);
    }
  });
});

describe('a rule for the libs/ folder that stays at the root', () => {
  // What the CLI writes for every workspace.
  const ROOT_LIBS_RULES = ['node_modules', 'coverage', 'dist', 'build'].map(
    (folder) => `libs/*/${folder}`,
  );
  const project = (rules: string): Record<string, string> => ({
    '/work/shop/.dockerignore': rules,
    '/work/shop/libs/secret.key': 'k\n',
    '/work/shop/libs/money/index.ts': 'export {};\n',
  });
  const rendered = (fs: FakeFs): readonly string[] =>
    fs
      .read('/work/shop/.dockerignore')
      .split('\n')
      // The one rule every workspace has.
      .filter((line) => line.startsWith('libs/') && !ROOT_LIBS_RULES.includes(line));

  it.each([
    ['libs/secret.key', ['libs/secret.key']],
    ['/libs/secret.key', ['libs/secret.key']],
    ['**/*.key', ['libs/**/*.key']],
    ['secrets/', []],
  ])('%s is written for the root folder as %j', async (rule, lines) => {
    const { code, fs, out, err } = await adopt(project(`${rule}\n`));
    expect(code, err).toBe(0);
    expect(rendered(fs)).toEqual(lines);
    // The member keeps its own copy of the rule.
    expect(fs.read('/work/shop/.dockerignore').split('\n')).toContain(
      `apps/shop/${rule.replace(/^\//, '')}`,
    );
    expect(manifestOf(fs).libsDockerignore).toEqual(
      lines.length === 0 ? undefined : lines.map((line) => line.replace('libs/', '')),
    );
    expect(fs.read('/work/shop/libs/secret.key')).toBe('k\n');
    expect(out).not.toContain('leaves out all of libs/');
    expect((await readWorkspaceManifest(fs, '/work/shop')).ok).toBe(true);
  });

  it.each([
    ['libs', '**'],
    ['libs/*', '*'],
    ['libs/**/*', '**/*'],
    ['libs/?*', '?*'],
    ['libs/?**', '?**'],
    ['libs/*?*', '*?*'],
  ])('says so when %s leaves nothing in the folder', async (rule, recorded) => {
    const { fs, out } = await adopt(project(`${rule}\n`));
    expect(rendered(fs)).toEqual([`libs/${recorded}`]);
    expect(out).toContain('Your .dockerignore leaves out all of libs/');
    expect(out).toContain(`remove "${recorded}" from libsDockerignore`);
  });

  it.each(['libs/*.ts', 'libs/*/*', 'libs/a*'])('says nothing for %s', async (rule) => {
    const { out } = await adopt(project(`${rule}\n`));
    expect(out).not.toContain('leaves out all of libs/');
  });

  it.each([
    ['libs/x /', 'is empty or has spaces around it'],
    ['lib**../x', 'leaves the folder it is written for'],
    ['**/a^b', 'uses pattern syntax this CLI cannot carry to another folder'],
    ['lib[[:alpha:]]/x', 'uses pattern syntax this CLI cannot carry to another folder'],
  ])('refuses %j, which it could not record, before moving anything', async (rule, problem) => {
    for (const argv of [[], ['--dry-run']]) {
      const { code, fs, err } = await adopt(project(`${rule}\n`), ...argv);
      expect(code).toBe(1);
      expect(err).toContain(`has the line "${rule}", which ${problem}`);
      expect(fs.projectWrites).toEqual([]);
    }
  });

  it('keeps "ends with" for the member and for the folder', async () => {
    const { fs } = await adopt(project('**.key\n'));
    const lines = fs.read('/work/shop/.dockerignore').split('\n');
    expect(lines).toContain('apps/shop/**/*.key');
    expect(lines).toContain('libs/**/*.key');
    expect(lines).not.toContain('apps/shop/**.key');
  });

  it.each(['**l'.repeat(4000), '[^a]'.repeat(15_000)])(
    'refuses an overlong rule before reading it',
    async (rule) => {
      const { code, fs, err } = await adopt(project(`${rule}\n`));
      expect(code).toBe(1);
      expect(err).toContain('is longer than 4096 characters');
      expect(err.length).toBeLessThan(1000);
      expect(fs.projectWrites).toEqual([]);
    },
  );

  it('refuses a short rule that would record too many', async () => {
    const { code, fs, err } = await adopt(project(`${'**/'.repeat(1000)}x\n`));
    expect(code).toBe(1);
    expect(err).toContain('needs more than 64 KiB of rules for libs/');
    expect(fs.projectWrites).toEqual([]);
    expect((await adopt(project(`${'**/'.repeat(20)}x\n`))).code).toBe(0);
  });

  it('refuses a linked folder when there are rules to carry', async () => {
    const linked = async (rules: string) => {
      const fs = createFakeFs({ ...PROJECT, ...project(rules) });
      const realPath = fs.realPath?.bind(fs);
      fs.realPath = (path) =>
        path === '/work/shop/libs'
          ? Promise.resolve('/work/shop/packages')
          : (realPath?.(path) ?? Promise.resolve(path));
      const err = createRecorder();
      const sinks = { log: () => {}, error: err.sink };
      const code = await runAdoptCommand(parseArgs([]), { fs, cwd: '/work/shop', ...sinks });
      return { code, fs, err: err.text() };
    };
    const refused = await linked('packages/secret.key\n');
    expect(refused.code).toBe(1);
    expect(refused.err).toContain('/work/shop/libs resolves to /work/shop/packages');
    expect(refused.err).toContain('If libs/ is a link, the rules of the project');
    expect(refused.fs.projectWrites).toEqual([]);
    const plain = await linked('');
    expect(plain.code, plain.err).toBe(0);
  });

  it.each([
    ['**/.env.*\n', true],
    ['!**/.env.example\n**/.env.*\n', true],
    ['**/.env.*\n!**/.env.example\n', false],
    ['*.key\n', false],
  ])('keeps .env.example out only when %j did', async (rules, leftOut) => {
    const { fs, code, err } = await adopt(project(rules));
    expect(code, err).toBe(0);
    const lines = fs.read('/work/shop/.dockerignore').split('\n');
    for (const rule of ['apps/shop/**/.env.example', 'libs/**/.env.example']) {
      expect(lines.includes(rule)).toBe(leftOut);
      if (leftOut) expect(lines.indexOf(rule)).toBeGreaterThan(lines.indexOf('!**/.env.example'));
    }
  });

  it('writes a manifest it can read back for a rule that needs `./`', async () => {
    const { fs, code, err } = await adopt(project('libs/#x\n'));
    expect(code, err).toBe(0);
    expect((await readWorkspaceManifest(fs, '/work/shop')).ok).toBe(true);
  });

  it('records nothing for a project without the folder', async () => {
    const { fs, out } = await adopt({ '/work/shop/.dockerignore': '**/*.key\nlibs\n' });
    expect(manifestOf(fs).libsDockerignore).toBeUndefined();
    expect(rendered(fs)).toEqual([]);
    expect(out).not.toContain('leaves out all of libs/');
  });

  it('refuses when the folder cannot be inspected', async () => {
    const fs = createFakeFs({ ...PROJECT, ...project('libs/secret.key\n') });
    const stat = fs.stat.bind(fs);
    fs.stat = (path) =>
      path === '/work/shop/libs'
        ? Promise.reject(Object.assign(new Error('denied'), { code: 'EACCES' }))
        : stat(path);
    const err = createRecorder();
    const sinks = { log: () => {}, error: err.sink };
    expect(await runAdoptCommand(parseArgs([]), { fs, cwd: '/work/shop', ...sinks })).toBe(1);
    expect(err.text()).toContain('Failed to inspect existing files: /work/shop/libs (EACCES)');
    expect(fs.projectWrites).toEqual([]);
  });

  it.each([
    [['sync'], false],
    [['generate', 'app', 'billing'], true],
    [['generate', 'library', 'dates'], false],
    [['workspace', 'broker', 'redis'], true],
    [['workspace', 'rpc', 'shop', 'grpc'], true],
    [['workspace', 'ports', '--reallocate'], true],
  ])('survives setu %j, which rewrites the manifest: %s', async (argv, rewrites) => {
    const { fs } = await adopt(project('**/*.key\n'));
    // The lines `adopt` prints, without which a broker or RPC change is refused.
    await fs.writeFile(
      '/work/shop/apps/shop/setu.config.ts',
      new TextEncoder().encode(
        [
          "import { messagingOptions, queueOptions, runtimeOptions, transportPlugins } from './src/transport/index.ts';",
          'export const createApp = () => createApplication({ plugins: [',
          '  RuntimePlugin({ ...runtimeOptions() }), MessagingPlugin(messagingOptions()),',
          '  QueuePlugin({ ...queueOptions() }), ...transportPlugins(),',
          '] });',
          '',
        ].join('\n'),
      ),
    );
    const err = createRecorder();
    const before = fs.writes.length;
    const code = await runCli(argv, {
      fs,
      cwd: '/work/shop',
      now: () => 0,
      log: () => {},
      error: err.sink,
    });
    expect(code, err.text()).toBe(0);
    expect(fs.writes.slice(before).includes('/work/shop/setu.workspace.json')).toBe(rewrites);
    expect(manifestOf(fs).libsDockerignore).toEqual(['**/*.key']);
    expect(rendered(fs)).toEqual(['libs/**/*.key']);
  });
});

describe('the broker the project already uses', () => {
  const REDIS_MESSAGING =
    "MessagingPlugin({ broker: 'redis-streams', url: process.env.REDIS_URL })";
  const MESSAGING_LINE = '  MessagingPlugin(messagingOptions()),';
  const QUEUE_LINE = '  QueuePlugin({ processors: [...QUEUE_PROCESSORS], ...queueOptions() }),';

  it.each([
    ['MessagingPlugin()', 'memory'],
    ["MessagingPlugin({ broker: 'memory' })", 'memory'],
    [REDIS_MESSAGING, 'redis'],
    ["MessagingPlugin({ broker: 'rabbitmq', url: process.env.RABBITMQ_URL })", 'rabbitmq'],
    ["MessagingPlugin({ broker: 'nats', url: process.env.NATS_URL })", 'nats'],
    ["MessagingPlugin({ broker: 'kafka', brokers: [process.env.KAFKA_BROKERS] })", 'kafka'],
    ["MessagingPlugin({ broker: 'pubsub', projectId: process.env.PUBSUB_PROJECT_ID })", 'pubsub'],
    ["MessagingPlugin({ broker: 'service-bus', connectionString: x() })", 'service-bus'],
    ['MessagingPlugin({ broker: `redis-streams` })', 'redis'],
    ["MessagingPlugin(({ 'broker': 'nats' } as const))", 'nats'],
    ["MessagingPlugin({ ...{ broker: 'nats' } })", 'nats'],
    ["MessagingPlugin({ broker: 'nats', ...sources.messaging })", 'nats'],
    ["MessagingPlugin({ ...(tuned ? { prefetch: 5 } : {}), broker: 'rabbitmq' })", 'rabbitmq'],
  ])('records %s as %s and prints its line', async (messaging, broker) => {
    const { code, fs, out, err } = await adopt({ [CONFIG]: config(messaging) });
    expect(code, err).toBe(0);
    expect(manifestOf(fs).broker).toBe(broker);
    expect(out).toContain(MESSAGING_LINE);
  });

  it.each([
    // The queue reads the broker's address: the module's line keeps it where it is.
    [
      REDIS_MESSAGING,
      "QueuePlugin({ adapter: 'redis', url: process.env.REDIS_URL })",
      'redis',
      undefined,
    ],
    // A queue on memory beside a broker that backs one would be moved.
    [REDIS_MESSAGING, 'QueuePlugin()', 'redis', 'the queue is memory'],
    [REDIS_MESSAGING, "QueuePlugin({ adapter: 'rabbitmq' })", 'redis', 'the queue is rabbitmq'],
    ['MessagingPlugin()', "QueuePlugin({ adapter: 'redis' })", 'memory', 'the queue is redis'],
    // NATS backs no queue, so the module's queue stays in memory too.
    ["MessagingPlugin({ broker: 'nats' })", 'QueuePlugin()', 'nats', undefined],
  ])('%s with %s records %s', async (messaging, queue, broker, reason) => {
    const { fs, out } = await adopt({ [CONFIG]: config(messaging, queue) });
    expect(manifestOf(fs).broker).toBe(broker);
    if (reason === undefined) expect(out).toContain(QUEUE_LINE);
    else {
      expect(out).not.toContain(QUEUE_LINE);
      expect(out).toContain(`// queue: keep its own options; ${reason}`);
      // The import names the printed lines only.
      expect(out).toMatch(/import \{ runtimeOptions, messagingOptions, transportPlugins \}/);
    }
  });

  it.each([
    [
      "process.env.X ? MessagingPlugin({ broker: 'redis-streams' }) : other()",
      'registered under a condition',
    ],
    [`${REDIS_MESSAGING}, ${REDIS_MESSAGING}`, 'registered more than once'],
    ['MessagingPlugin({ broker: process.env.BROKER })', 'does not name its broker in a literal'],
    ['MessagingPlugin(options)', 'does not name its broker in a literal'],
    [
      "MessagingPlugin({ broker: 'redis-streams', ...options })",
      'does not name its broker in a literal',
    ],
    [
      "MessagingPlugin({ broker: 'redis-streams', ...(local ? { broker: 'memory' } : {}) })",
      'does not name its broker in a literal',
    ],
    [
      "MessagingPlugin({ broker: 'redis-streams', ...(local ? options : {}) })",
      'does not name its broker in a literal',
    ],
    [
      "MessagingPlugin({ broker: 'redis-streams', [option]: 'nats' })",
      'does not name its broker in a literal',
    ],
    ["MessagingPlugin({ broker: 'custom' })", 'uses "custom", which a workspace cannot record'],
  ])('records memory for %s, says so, and leaves its line out', async (messaging, reason) => {
    const { code, fs, out } = await adopt({ [CONFIG]: config(messaging) });
    expect(code).toBe(0);
    expect(manifestOf(fs).broker).toBe('memory');
    expect(out).toContain(`Recorded broker "memory" in setu.workspace.json`);
    expect(out).toContain(reason);
    expect(out).not.toContain(MESSAGING_LINE);
  });

  it('records a literal endpoint, and node-redis with its helper', async () => {
    const literal = await adopt({
      [CONFIG]: config(
        "MessagingPlugin({ broker: 'redis-streams', url: process.env.REDIS_URL || 'redis://cache:6379' })",
      ),
    });
    expect(manifestOf(literal.fs).brokerUrl).toBe('redis://cache:6379');
    const local = await adopt({
      [CONFIG]: config(
        "MessagingPlugin({ broker: 'redis-streams', url: 'redis://127.0.0.1:6379' })",
      ),
    });
    expect(manifestOf(local.fs).brokerUrl).toBeUndefined();
    const nodeRedis = await adopt({
      [CONFIG]: config(
        "MessagingPlugin({ broker: 'redis-streams', client: nodeRedisClient('redis://cache:6379') })",
      ),
    });
    expect(manifestOf(nodeRedis.fs)).toMatchObject({
      redisClient: 'node-redis',
      brokerUrl: 'redis://cache:6379',
    });
    expect(nodeRedis.fs.has('/work/shop/apps/shop/src/node-redis.ts')).toBe(true);
    expect(nodeRedis.out).not.toContain('does not pass');
  });

  it.each([
    ['redis-streams', 'redis://ada:canary@h:6379', 'REDIS_URL'],
    ['redis-streams', 'redis://:canary@h:6379', 'REDIS_URL'],
    ['redis-streams', 'redis://canary@h:6379', 'REDIS_URL'],
    ['redis-streams', 'redis://ada:canary%40x@h:6379/0', 'REDIS_URL'],
    ['redis-streams', 'redis://h:6379?password=canary', 'REDIS_URL'],
    ['redis-streams', 'redis://h:6379/0#canary', 'REDIS_URL'],
    ['redis-streams', 'ada:canary@h:6379', 'REDIS_URL'],
    ['rabbitmq', 'amqp://ada:canary@h:5672/%2F', 'RABBITMQ_URL'],
    ['rabbitmq', 'amqp://h:5672?password=canary', 'RABBITMQ_URL'],
    ['nats', 'nats://canary@h:4222', 'NATS_URL'],
    ['nats', 'nats://a:4222,nats://u:canary@b:4222', 'NATS_URL'],
    ['nats', 'nats://h:4222?token=canary', 'NATS_URL'],
  ])('copies no credential from a %s address: %s', async (broker, address, variable) => {
    for (const url of [`'${address}'`, `process.env.${variable} || '${address}'`]) {
      const source = config(`MessagingPlugin({ broker: '${broker}', url: ${url} })`);
      const { code, fs, out, err } = await adopt({ [CONFIG]: source });
      expect(code, err).toBe(0);
      expect(manifestOf(fs).broker).toBe(broker.replace('-streams', ''));
      expect(out).toContain(`may hold a password and was not copied: set ${variable} to it`);
      expect(`${out}${err}`).not.toContain('canary');
      // Only the config the project already had still says it.
      const holding = [...new Set(fs.writes)].filter(
        (path) => fs.has(path) && fs.read(path).includes('canary'),
      );
      expect(holding).toEqual(['/work/shop/apps/shop/setu.config.ts']);
    }
  });

  it.each([
    'redis://cache:6379/2',
    'cache.internal:6379',
    'redis://[::1]:6379',
    'rediss://10.0.0.4',
    'redis://cache:6379/a/b/',
  ])('still records the plain address %s', async (address) => {
    const { fs, out } = await adopt({
      [CONFIG]: config(`MessagingPlugin({ broker: 'redis-streams', url: '${address}' })`),
    });
    expect(manifestOf(fs).brokerUrl).toBe(address);
    expect(out).not.toContain('was not copied');
  });

  it('says a microservice starter keeps its own address', async () => {
    const { code, fs, out, err } = await adopt({
      '/work/shop/package.json': '{"dependencies":{"@setu-ts/microservice-starter":"^0.14.0"}}\n',
      [CONFIG]: `import { createMicroserviceApp } from '@setu-ts/microservice-starter';
export const createApp = () =>
  createMicroserviceApp({ messaging: { broker: 'redis-streams', url: 'redis://ada:canary@h' } });
`,
    });
    expect(code, err).toBe(0);
    expect(manifestOf(fs).broker).toBe('redis');
    expect(manifestOf(fs).brokerUrl).toBeUndefined();
    expect(out).toContain('was not copied: the service keeps its own');
    expect(out).not.toContain('REDIS_URL to it');
    expect(out).not.toContain('canary');
  });

  it('says when a starter reads the variable the workspace sets', async () => {
    const { fs, out } = await adopt({
      '/work/shop/package.json': '{"dependencies":{"@setu-ts/microservice-starter":"^0.14.0"}}\n',
      [CONFIG]: `import { createMicroserviceApp } from '@setu-ts/microservice-starter';
export const createApp = () => createMicroserviceApp({
  messaging: { broker: 'redis-streams', url: process.env.REDIS_URL ?? 'redis://:canary@cache' },
});
`,
    });
    expect(out).toContain('was not copied: the service reads REDIS_URL first');
    expect(out).not.toContain('canary');
    expect(fs.read('/work/shop/docker/compose.yaml')).toContain("REDIS_URL: 'redis://redis:6379'");
    expect(fs.read('/work/shop/k8s/members.yaml')).toContain('REDIS_URL');
  });

  it('does not advise about the address of a starter queue on another backend', async () => {
    const { out } = await adopt({
      '/work/shop/package.json': '{"dependencies":{"@setu-ts/microservice-starter":"^0.14.0"}}\n',
      [CONFIG]: `import { createMicroserviceApp } from '@setu-ts/microservice-starter';
export const createApp = () => createMicroserviceApp({
  messaging: { broker: 'redis-streams', url: 'redis://cache:6379' },
  queue: { adapter: 'rabbitmq', url: 'amqp://ada:canary@rabbit:5672' },
});
`,
    });
    expect(out).not.toContain('was not copied');
    expect(out).not.toContain('canary');
  });

  it('follows a namespace import', async () => {
    const { fs } = await adopt({
      [CONFIG]: `import * as bus from '@setu-ts/messaging-plugin';
createApplication({ plugins: [bus.MessagingPlugin({ broker: 'nats' }), other.MessagingPlugin()] });
`,
    });
    expect(manifestOf(fs).broker).toBe('nats');
  });

  it.each([
    ['service-bus', 'SERVICE_BUS_CONNECTION_STRING', 'connectionString'],
    ['pubsub', 'PUBSUB_PROJECT_ID', 'projectId'],
  ])('says a %s literal is not carried, without printing it', async (broker, variable, option) => {
    const { out } = await adopt({
      [CONFIG]: config(`MessagingPlugin({ broker: '${broker}', ${option}: 'canary' })`),
    });
    expect(out).toContain(
      `The transport module does not carry MessagingPlugin's connection literal: set ${variable} to it.`,
    );
    expect(out).not.toContain('canary');
  });

  it('names several dropped options, a method among them', async () => {
    const { out } = await adopt({
      [CONFIG]: config(
        "MessagingPlugin({ broker: 'nats', url: process.env.NATS_URL, group: 'a', onError() {} })",
      ),
    });
    expect(out).toContain('does not pass group, onError: keep them after its spread');
  });

  it('names what the printed line would drop', async () => {
    const { out } = await adopt({
      [CONFIG]: config(
        "MessagingPlugin({ broker: 'redis-streams', url: process.env.BUS_URL, consumerGroup: 'a' })",
        "QueuePlugin({ adapter: 'redis', url: process.env.BUS_URL, processors: [], prefix: 'q' })",
      ),
    });
    expect(out).toContain('does not pass consumerGroup');
    expect(out).toContain('does not pass prefix');
    expect(out).toContain('MessagingPlugin reads BUS_URL; the transport module reads REDIS_URL');
  });

  const BUS = "MessagingPlugin({ broker: 'redis-streams', url: process.env.BUS_URL })";

  it.each([
    ['process.env.JOBS_URL', false],
    ["'redis://jobs:6379'", false],
    ['jobsUrl', false],
    ["process.env.BUS_URL ?? 'redis://bus:6379'", false],
    ["process.env.BUS_URL ?? 'redis://localhost:6379'", true],
    ['process.env.BUS_URL ?? process.env.JOBS_URL', false],
    ['process.env.BUS_URL', true],
  ])('a queue reading %s beside a bus on BUS_URL gets the module’s line: %s', async (url, line) => {
    const { out } = await adopt({
      [CONFIG]: config(BUS, `QueuePlugin({ adapter: 'redis', url: ${url} })`),
    });
    expect(out.includes(QUEUE_LINE)).toBe(line);
    expect(out.includes('// queue: keep its own options; the queue has a connection')).toBe(!line);
    expect(out.includes('run no server for QueuePlugin, which keeps its own redis')).toBe(!line);
  });

  it.each([
    ['process.env.BUS_URL', undefined, false],
    ["'redis://bus:6379'", undefined, false],
    [undefined, 'process.env.JOBS_URL', false],
    [undefined, undefined, true],
    // Only one of the two follows the variable.
    ["process.env.REDIS_URL ?? 'redis://localhost:6379'", undefined, false],
    ["busUrl('REDIS', 0)", "busUrl('REDIS', 1)", false],
    ["config.get('REDIS_URL')", 'process.env.REDIS_URL', true],
    ["'redis://localhost:6379'", "'redis://127.0.0.1:6379'", true],
    ['settings.bus.url', 'settings.jobs.url', false],
    ["settings.bus ?? 'redis://a:6379'", "settings.jobs ?? 'redis://a:6379'", false],
    ['settings.bus.url', 'settings.bus.url', true],
    // One key in two objects, or behind two readers, is two values.
    ['BUS.URL', 'JOBS.URL', false],
    ['SECRETS.REDIS_URL', 'process.env.REDIS_URL', false],
    ["busEnv('URL')", "jobsEnv('URL')", false],
    ["env('REDIS_URL')", 'process.env.REDIS_URL', false],
    ['staging.env.REDIS_URL', 'production.env.REDIS_URL', false],
    ['staging().env.REDIS_URL', 'production().env.REDIS_URL', false],
    ["staging().get('REDIS_URL')", "production().get('REDIS_URL')", false],
    ["bus.env.get('REDIS_URL')", "jobs.env.get('REDIS_URL')", false],
    ["Deno.env.get('REDIS_URL')", "process.env['REDIS_URL']", true],
    ["config.getOrThrow<string>('REDIS_URL')", "config.get<string>('REDIS_URL')", true],
  ])('a bus on %s and a queue on %s are one server: %s', async (bus, queue, same) => {
    const option = (url: string | undefined): string => (url === undefined ? '' : `, url: ${url}`);
    const { out } = await adopt({
      [CONFIG]: config(
        `MessagingPlugin({ broker: 'redis-streams'${option(bus)} })`,
        `QueuePlugin({ adapter: 'redis'${option(queue)} })`,
      ),
    });
    expect(out.includes(QUEUE_LINE)).toBe(same);
    // Only an environment variable is named as one.
    expect(out).not.toMatch(/reads (url|URL|bus|jobs);/);
  });

  it('leaves a queue on a client of its own', async () => {
    const { out } = await adopt({
      [CONFIG]: config(BUS, "QueuePlugin({ adapter: 'redis', client: jobsClient })"),
    });
    expect(out).not.toContain(QUEUE_LINE);
    const kept = await adopt({
      [CONFIG]: config("MessagingPlugin({ broker: 'redis-streams', client: shared })"),
    });
    expect(kept.out).toContain('does not pass client');
    expect(kept.out).not.toContain('builds its connection in code');
  });

  it.each([
    ["{ broker: 'kafka', brokers: ['k1:9092', 'k2:9092'] }", 'KAFKA_BROKERS'],
    ["{ broker: 'kafka', brokers: hosts.split(',') }", 'KAFKA_BROKERS'],
    ["{ broker: 'redis-streams', url: busUrl }", 'REDIS_URL'],
    ["{ broker: 'redis-streams', url: `redis://${host}:6379` }", 'REDIS_URL'],
  ])('says the connection in %s is not carried', async (options, variable) => {
    const { out } = await adopt({ [CONFIG]: config(`MessagingPlugin(${options})`) });
    expect(out).toContain(
      `MessagingPlugin builds its connection in code; the transport module reads one address from ${variable}, so set that variable.`,
    );
  });

  it('names a processor list the printed line would replace', async () => {
    const printed = async (processors: string): Promise<boolean> =>
      (
        await adopt({
          [CONFIG]: config(
            REDIS_MESSAGING,
            `QueuePlugin({ adapter: 'redis', url: process.env.REDIS_URL, processors: ${processors} })`,
          ),
        })
      ).out.includes('does not pass processors');
    expect(await printed('[...QUEUE_PROCESSORS, auditJob]')).toBe(true);
    expect(await printed('[...QUEUE_PROCESSORS]')).toBe(false);
  });

  it('reads a full-stack starter’s options', async () => {
    const starter = (options: string): Record<string, string> => ({
      '/work/shop/package.json': JSON.stringify({
        scripts: { start: 'node dist/main.js' },
        dependencies: { '@setu-ts/full-stack-starter': '^0.15.0' },
      }),
      [CONFIG]: `import { createFullStackAppFromConfig } from '@setu-ts/full-stack-starter';
export const createApp = () => createFullStackAppFromConfig((config) => { return { ${options} }; });
`,
    });
    const both = await adopt(
      starter(
        "messaging: { broker: 'redis-streams', url: config.get<string>('REDIS_URL') || 'redis://127.0.0.1:6379' }, queue: { adapter: 'redis', url: config.get<string>('REDIS_URL') || 'redis://127.0.0.1:6379' }",
      ),
    );
    expect(manifestOf(both.fs).broker).toBe('redis');
    expect(both.out).toContain('messaging: messagingOptions(config),');
    expect(both.out).toContain('queue: { ...queueOptions(config) },');
    const jobs = await adopt(
      starter(
        "messaging: { broker: 'redis-streams' }, queue: { adapter: 'redis', processors: [...QUEUE_PROCESSORS] }",
      ),
    );
    expect(jobs.out).toContain(
      'queue: { processors: [...QUEUE_PROCESSORS], ...queueOptions(config) },',
    );
    // The starter runs an unset queue in memory, and the module's line would move it.
    const messagingOnly = await adopt(starter("messaging: { broker: 'redis-streams' }"));
    expect(messagingOnly.out).not.toContain('queueOptions');
    const queueOnly = await adopt(starter("queue: { adapter: 'redis' }"));
    expect(manifestOf(queueOnly.fs).broker).toBe('redis');
    expect(queueOnly.out).not.toContain('messagingOptions');
  });

  it.each([
    ["{ messaging: { broker: 'nats' } }", 'nats'],
    ["() => ({ messaging: { broker: 'nats' } })", 'nats'],
    // The inner function's return is not the options.
    [
      "() => { const f = () => { return { messaging: { broker: 'kafka' } }; }; return { messaging: { broker: 'nats' } }; }",
      'nats',
    ],
    ['{ messaging: undefined }', 'memory'],
    // Nothing here states the options.
    ['', 'memory'],
    ['options', 'memory'],
    ['() => { return build(); }', 'memory'],
    ['{ messaging() {} }', 'memory'],
  ])('reads starter options written as %s as %s', async (argument, broker) => {
    const { code, fs, err } = await adopt({
      '/work/shop/package.json': '{"dependencies":{"@setu-ts/microservice-starter":"^0.14.0"}}\n',
      [CONFIG]: `import { createMicroserviceApp } from '@setu-ts/microservice-starter';
export const createApp = () => createMicroserviceApp(${argument});
`,
    });
    expect(code, err).toBe(0);
    expect(manifestOf(fs).broker).toBe(broker);
  });

  it('compares ports with the whole root stack, members included', async () => {
    const { out } = await adopt({
      '/work/shop/docker/compose.yaml': "services:\n  app:\n    ports:\n      - '3000:3000'\n",
    });
    expect(out).toContain('both publish port 3000');
  });

  it('says when both stacks publish one port, and names both Service Bus topic files', async () => {
    const { out } = await adopt({
      [CONFIG]: config("MessagingPlugin({ broker: 'service-bus' })"),
      '/work/shop/docker/compose.yaml':
        "services:\n  bus:\n    ports:\n      - '127.0.0.1:${SERVICEBUS_PORT:-5672}:5672'\n",
      '/work/shop/docker/servicebus-config.json': '{}\n',
    });
    expect(out).toContain('both publish port 5672');
    expect(out).toContain('apps/shop/docker/servicebus-config.json');
  });
});

describe('the ignore rules of files that move', () => {
  const ignore = async (rules: string): Promise<string | undefined> => {
    const { code, fs, err } = await adopt({
      '/work/shop/.gitignore': rules,
      '/work/shop/prisma/dev.db': 'data',
    });
    expect(code, err).toBe(0);
    expect(fs.read('/work/shop/.gitignore')).toBe(rules);
    const path = '/work/shop/apps/shop/.gitignore';
    return fs.has(path) ? fs.read(path).split('\n').slice(1).join('\n') : undefined;
  };

  it.each(['/prisma/dev.db', 'prisma/*.db', '/prisma/', '/*.db', 'prisma/**/x'])(
    'repeats every rule, in order, when %s would stop matching',
    async (rule) => {
      expect(await ignore(`# mine\r\nnode_modules/\r\n${rule}\r\n!/prisma/keep.db\r\n`)).toBe(
        `node_modules/\n${rule}\n!/prisma/keep.db\n`,
      );
    },
  );

  it('keeps the last copy of a repeated rule, which is the one that decides', async () => {
    expect(await ignore('*.db\n/prisma/*.db\n!/prisma/prod.db\n*.db\n')).toBe(
      '/prisma/*.db\n!/prisma/prod.db\n*.db\n',
    );
  });

  it.each([
    ['/*\n!/src/\n', '/*'],
    ['*\n', '*'],
    ['apps/\n', 'apps/'],
    ['/*\n!/apps/\n', undefined],
    ['*\n!*/\n', undefined],
    ['/apps/*\n', '/apps/*'],
    ['apps/**\n', 'apps/**'],
    ['**/apps/\n', '**/apps/'],
    ['**/*\n', '**/*'],
    ['/apps/web/\n', undefined],
    ['*.db\n', undefined],
    // Git brings back nothing under a folder that stays ignored.
    ['/*\n!/apps/**\n', '/*'],
    ['/*\n!/apps/*\n', '/*'],
    ['/apps/*\n!/apps/\n', '/apps/*'],
    [`${'/'.repeat(200_000)}a\n`, undefined],
    ['shop\n', 'shop'],
  ])('names the rule of %j that hides the moved project: %s', async (rules, rule) => {
    const { out } = await adopt({ '/work/shop/.gitignore': rules });
    expect(out.includes('makes Git ignore the moved project')).toBe(rule !== undefined);
    if (rule !== undefined) expect(out).toContain(`The rule ${rule} in .gitignore`);
  });

  it('says that a test file of your own is ignored after the move', async () => {
    const run = (test: string) =>
      adopt({
        '/work/shop/.gitignore': '.env.*\n!/.env.test\n',
        '/work/shop/.env.test': test,
      });
    expect((await run('MINE=1\n')).out).toContain('does not cover apps/shop/.env.test');
    expect(
      (await run(withTestSecrets(undefined, ['SESSION_SECRET'], () => 'x')!)).out,
    ).not.toContain('does not cover');
  });

  it.each(['*.db', 'prisma/', '**/dev.db', '/tmp/cache', '# /prisma/dev.db'])(
    'writes nothing for %s, which matches as before or names nothing that moves',
    async (rule) => {
      expect(await ignore(`node_modules/\n${rule}\n`)).toBeUndefined();
    },
  );
});

describe('the development entry', () => {
  const generated = renderDevEntry({ devtoolPort: 4919 }, 'node');

  it('is rendered again for the member, on a port from the workspace’s range', async () => {
    const { code, fs, err } = await adopt({ '/work/shop/main.dev.ts': generated });
    expect(code, err).toBe(0);
    const port = manifestOf(fs).members[0]?.devtoolPort;
    expect(port).toBeTypeOf('number');
    expect(devEntryPort(fs.read('/work/shop/apps/shop/main.dev.ts'), true)).toBe(port);
    expect(fs.has('/work/shop/main.dev.ts')).toBe(false);
  });

  it('moves unchanged when it was edited, with the lines to change', async () => {
    const edited = `${generated}\n// mine\n`;
    const { fs, out } = await adopt({ '/work/shop/main.dev.ts': edited });
    expect(fs.read('/work/shop/apps/shop/main.dev.ts')).toBe(edited);
    expect(manifestOf(fs).members[0]?.devtoolPort).toBe(4919);
    expect(out).toContain('main.dev.ts was edited, so it moved unchanged');
    expect(out).toContain(`await app.start({ port: ${SERVICE_PORT_EXPORT} });`);
  });

  it.each([
    ['taken by the member itself', 'port: 3000,'],
    ['not a literal', 'port: Number(runtime.env.PORT),'],
    ['not a usable port', 'port: 70000,'],
  ])('records no port when the edited one is %s', async (_label, option) => {
    const { fs, out } = await adopt({
      '/work/shop/main.dev.ts': `${generated.replace('port: 4919,', option)}\n// mine\n`,
    });
    expect(manifestOf(fs).members[0]?.devtoolPort).toBeUndefined();
    expect(out).toContain('Its diagnostics port is not recorded');
  });

  it('records no port for an entry that does not parse', async () => {
    const { code, fs } = await adopt({ '/work/shop/main.dev.ts': 'const = ;\n' });
    expect(code).toBe(0);
    expect(manifestOf(fs).members[0]?.devtoolPort).toBeUndefined();
  });
});

describe('Compose names', () => {
  it.each([
    ['name: shop\n', 'shop'],
    ['services: {}\n\'name\' : "shop" # mine\n', 'shop'],
    ['name: ${COMPOSE_PROJECT_NAME:-shop}\r\n', 'shop'],
    ['services:\n  name: shop\n', undefined],
    ['name:\n', undefined],
  ])('reads %j as %s', (text, name) => {
    expect(composeFileName(text)).toBe(name);
  });

  it('reads the published ports of short-form entries', () => {
    const text = `ports:\n  - '127.0.0.1:\${P:-6379}:6379'\n  - 8080:80\n  - "9090:90"\n  - '\${ONLY}:1'\n`;
    expect([...composeHostPorts(text)]).toEqual(['6379', '8080', '9090']);
  });

  it('gives a member that shares its workspace’s name a name of its own', async () => {
    const workspace = (name: string): FakeFs =>
      createFakeFs({
        '/work/shop/setu.workspace.json': JSON.stringify({
          version: 2,
          name,
          runtime: 'node',
          basePort: 3000,
          broker: 'memory',
          members: [],
        }),
      });
    expect(await projectComposeName(workspace('shop'), '/work/shop/apps/shop')).toBe('shop-shop');
    expect(await projectComposeName(workspace('shop'), '/work/shop/apps/web')).toBe('web');
    expect(await projectComposeName(workspace('shop'), '/work/shop')).toBe('shop');
    expect(await projectComposeName(createFakeFs({}), '/work/shop/apps/shop')).toBe('shop');
  });
});
