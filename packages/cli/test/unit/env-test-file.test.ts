import { parseEnv as parseNodeEnv } from 'node:util';

import { parseEnv } from '@setu-ts/common';
import { format } from 'prettier';
import { describe, expect, it } from 'vitest';

import { runCli } from '../../src/cli.ts';
import type { TargetRuntime } from '../../src/constants.ts';
import {
  renderTestServer,
  renderWorkersTestServerWithoutSecrets,
} from '../../src/schematics/test-harness.ts';
import {
  configNamesEnvTest,
  isEnvTestPath,
  isGeneratedEnvTest,
  withEnvTestFlag,
  withTestSecrets,
} from '../../src/templates/env-test-file.ts';
import type { GeneratedFile } from '../../src/utils/file-writer.ts';
import { planTestSecrets } from '../../src/utils/test-secrets.ts';
import { createFakeFs, type FakeFs } from '../fixtures/fake-fs.ts';

const VALUE = /^test-only-[0-9a-f]{64}$/;

/** Runs commands against one in-memory project and keeps what they printed. */
function project(seed: Readonly<Record<string, string>> = {}): {
  readonly fs: FakeFs;
  readonly out: string[];
  run(argv: readonly string[], cwd?: string): Promise<number>;
} {
  const fs = createFakeFs(seed);
  const out: string[] = [];
  return {
    fs,
    out,
    run: (argv, cwd = '/work/shop') =>
      runCli(argv, {
        fs,
        cwd,
        now: () => 0,
        log: (line) => void out.push(line),
        error: (line) => void out.push(line),
      }),
  };
}

async function scaffold(
  runtime: TargetRuntime,
  template: 'rest' | 'full-stack' = 'rest',
  ...flags: string[]
): Promise<ReturnType<typeof project>> {
  const shop = project();
  expect(
    await shop.run(
      ['new', 'shop', '--template', template, '--runtime', runtime, ...flags],
      '/work',
    ),
    shop.out.join('\n'),
  ).toBe(0);
  shop.out.length = 0;
  return shop;
}

function testScripts(fs: FakeFs, runtime: TargetRuntime): readonly string[] {
  const manifest = JSON.parse(
    fs.read(`/work/shop/${runtime === 'deno' ? 'deno.json' : 'package.json'}`),
  ) as { scripts?: Record<string, string>; tasks?: Record<string, string> };
  const scripts = (runtime === 'deno' ? manifest.tasks : manifest.scripts)!;
  return [scripts['test']!, scripts['test:e2e']!];
}

const lines = (fs: FakeFs, file: string): readonly string[] =>
  fs.read(`/work/shop/${file}`).split('\n');

describe('a scaffold that declares a secret', () => {
  it.each(['node', 'deno', 'bun', 'cloudflare-workers'] as const)(
    'commits a test value for it on %s',
    async (runtime) => {
      const { fs } = await scaffold(runtime, 'full-stack');
      const text = fs.read('/work/shop/.env.test');
      // Every parser that reads it agrees, comment marker included.
      for (const parsed of [parseEnv(text), parseNodeEnv(text)])
        expect(parsed['SESSION_SECRET']).toMatch(VALUE);
      const local = fs.read(
        runtime === 'cloudflare-workers' ? '/work/shop/.dev.vars' : '/work/shop/.env',
      );
      expect(parseEnv(local)['SESSION_SECRET']).not.toBe(parseEnv(text)['SESSION_SECRET']);
      expect(lines(fs, '.gitignore').indexOf('!/.env.test')).toBeGreaterThan(
        lines(fs, '.gitignore').indexOf('.env.*'),
      );
      const [test, e2e] = testScripts(fs, runtime);
      const flags = {
        node: 'tsx --env-file-if-exists=.env.test --test',
        deno: 'deno test -A --env-file=.env.test ',
        bun: 'bun test --env-file=.env.test --env-file=.env.test.local ',
        'cloudflare-workers': 'tsx --test',
      }[runtime];
      expect(test).toContain(flags);
      expect(e2e).toContain(flags);
      const manifest = fs.read(`/work/shop/${runtime === 'deno' ? 'deno.json' : 'package.json'}`);
      // No start command names it.
      expect(manifest.split('.env.test').length - 1).toBe(
        { node: 2, deno: 2, bun: 4, 'cloudflare-workers': 0 }[runtime],
      );
      if (runtime === 'cloudflare-workers')
        expect(fs.read('/work/shop/test/support/server.ts')).toContain('secrets: testSecrets(),');
    },
  );

  it('writes none where no secret is declared', async () => {
    const { fs } = await scaffold('node');
    expect(fs.has('/work/shop/.env.test')).toBe(false);
    expect(lines(fs, '.gitignore')).not.toContain('!/.env.test');
    expect(testScripts(fs, 'node').join()).not.toContain('.env.test');
  });

  it.each([
    ['above a rule that ignores it', '!/.env.test\n.env\n.env.*\n', 2],
    ['after the last such rule', '.env.*\n!/.env.test\ndist/\n', 1],
    ['above a rule for .env alone', '.env.*\n!/.env.test\n.env\n', 1],
    ['behind a space, which Git reads as part of the name', '.env.*\n !/.env.test\n', 1],
  ])('puts the exception where it wins when it stands %s', async (_where, ignore, count) => {
    const { fs, run } = await scaffold('node');
    await fs.writeFile('/work/shop/.gitignore', new TextEncoder().encode(ignore));
    expect(await run(['add', 'session'])).toBe(0);
    const rules = lines(fs, '.gitignore');
    expect(rules.filter((line) => line === '!/.env.test')).toHaveLength(count);
    expect(rules.lastIndexOf('!/.env.test')).toBeGreaterThan(rules.lastIndexOf('.env.*'));
  });

  it('gives a workspace member its own', async () => {
    const shop = project();
    expect(await shop.run(['new', 'shop', '--workspace'], '/work')).toBe(0);
    expect(await shop.run(['g', 'app', 'web', '--template', 'full-stack'])).toBe(0);
    expect(shop.fs.has('/work/shop/apps/web/.env.test')).toBe(true);
    expect(shop.fs.read('/work/shop/apps/web/.gitignore').split('\n')).toContain('!/.env.test');
  });

  it.each(['.env.test', '.ENV.test', 'config/.env.TEST'])(
    'refuses --dotenv %s in new and in generate app',
    async (path) => {
      const shop = project();
      expect(await shop.run(['new', 'shop', '--template', 'rest', '--dotenv', path], '/work')).toBe(
        2,
      );
      expect(shop.out.join('\n')).toContain('--dotenv must not be .env.test');
      expect(shop.fs.projectWrites).toEqual([]);
      expect(await shop.run(['new', 'shop', '--workspace'], '/work')).toBe(0);
      shop.out.length = 0;
      expect(await shop.run(['g', 'app', 'web', '--template', 'rest', '--dotenv', path])).toBe(2);
      expect(shop.out.join('\n')).toContain('--dotenv must not be .env.test');
    },
  );
});

describe('a project that gains a secret', () => {
  it.each(['node', 'deno', 'bun', 'cloudflare-workers'] as const)(
    'writes the test value, the ignore line and the flag once on %s',
    async (runtime) => {
      const { fs, run, out } = await scaffold(runtime);
      expect(await run(['add', 'auth', '--signed-values']), out.join('\n')).toBe(0);
      const first = parseEnv(fs.read('/work/shop/.env.test'));
      expect(Object.keys(first)).toEqual(['JWT_SECRET', 'SIGNING_SECRET']);
      expect(first['JWT_SECRET']).toMatch(VALUE);
      expect(first['SIGNING_SECRET']).toMatch(VALUE);
      expect(first['SIGNING_SECRET']).not.toBe(first['JWT_SECRET']);
      const scripts = testScripts(fs, runtime);
      if (runtime === 'node' || runtime === 'deno')
        for (const script of scripts) expect(script).toContain('.env.test ');

      // The second secret joins the file; the first keeps its value, and a line
      // the developer took out of .gitignore stays out.
      await fs.writeFile(
        '/work/shop/.gitignore',
        new TextEncoder().encode(fs.read('/work/shop/.gitignore').replace('!/.env.test\n', '')),
      );
      expect(await run(['add', 'session'])).toBe(0);
      const second = parseEnv(fs.read('/work/shop/.env.test'));
      expect(second).toMatchObject(first);
      expect(second['SESSION_SECRET']).toMatch(VALUE);
      expect(lines(fs, '.gitignore')).not.toContain('!/.env.test');
      expect(testScripts(fs, runtime)).toEqual(scripts);

      const settled = fs.projectWrites.length;
      expect(await run(['add', 'session'])).toBe(0);
      expect(
        fs.projectWrites.slice(settled).filter((path) => !path.includes('write.lock')),
      ).toEqual([]);
    },
  );

  it('covers the secrets an earlier release left without a test value', async () => {
    const { fs, run } = await scaffold('node', 'full-stack');
    await fs.rm('/work/shop/.env.test');
    expect(await run(['add', 'auth'])).toBe(0);
    expect(Object.keys(parseEnv(fs.read('/work/shop/.env.test')))).toEqual([
      'SESSION_SECRET',
      'JWT_SECRET',
    ]);
  });

  it('gives a Deno project without a dotenv file one for its tests', async () => {
    const { fs, run } = await scaffold('deno');
    await fs.writeFile(
      '/work/shop/setu.config.ts',
      new TextEncoder().encode(
        fs.read('/work/shop/setu.config.ts').replace(/ConfigPlugin\(\{[^}]*\}\)/, 'ConfigPlugin()'),
      ),
    );
    await fs.writeFile(
      '/work/shop/deno.json',
      new TextEncoder().encode(fs.read('/work/shop/deno.json').replaceAll('--env-file=.env ', '')),
    );
    expect(await run(['add', 'auth'])).toBe(0);
    expect(parseEnv(fs.read('/work/shop/.env.test'))['JWT_SECRET']).toMatch(VALUE);
    for (const script of testScripts(fs, 'deno'))
      expect(script).toContain('deno test -A --env-file=.env.test ');
  });

  it('never changes or un-ignores a file the project wrote', async () => {
    const { fs, run, out } = await scaffold('node');
    const own = 'STRIPE_KEY=sk_live\n# JWT_SECRET=\n';
    await fs.writeFile('/work/shop/.env.test', new TextEncoder().encode(own));
    expect(await run(['add', 'auth', '--signed-values'])).toBe(0);
    expect(fs.read('/work/shop/.env.test')).toBe(own);
    expect(lines(fs, '.gitignore')).not.toContain('!/.env.test');
    expect(out.join('\n')).toContain('set SIGNING_SECRET there');
  });

  it('writes nothing when the configuration loads the file itself', async () => {
    const { fs, run, out } = await scaffold('node');
    await fs.writeFile(
      '/work/shop/setu.config.ts',
      new TextEncoder().encode(
        fs.read('/work/shop/setu.config.ts').replace("'.env'", "['.env', '.ENV.test']"),
      ),
    );
    expect(await run(['add', 'auth'])).toBe(0);
    expect(fs.has('/work/shop/.env.test')).toBe(false);
    // The same file as `.env.test` on macOS and Windows.
    expect(fs.has('/work/shop/.ENV.test')).toBe(false);
    expect(parseEnv(fs.read('/work/shop/.env'))['JWT_SECRET']).toMatch(/^.{32,}$/);
    expect(out.join('\n')).toContain('the application would load a committed value');
  });

  it('never advises a value in a file the configuration loads', async () => {
    const { fs, run, out } = await scaffold('node');
    const write = (path: string, text: string) =>
      fs.writeFile(`/work/shop/${path}`, new TextEncoder().encode(text));
    await write(
      'setu.config.ts',
      fs.read('/work/shop/setu.config.ts').replace("'.env'", "['.env', '.env.test']"),
    );
    await write('.env.test', 'KEY=1\n');
    expect(await run(['add', 'auth'])).toBe(0);
    expect(fs.read('/work/shop/.env.test')).toBe('KEY=1\n');
    expect(out.join('\n')).toContain(
      '.env.test was left without JWT_SECRET: setu.config.ts names it',
    );
    expect(out.join('\n')).not.toContain('set JWT_SECRET there');
  });

  it.each([
    [
      'auth',
      'Set JWT_SECRET in the environment: setu.config.ts loads no dotenv file but .env.test',
    ],
    ['session', 'Set SESSION_SECRET in the environment: setu.config.ts loads no dotenv file but'],
    [
      'queue --queue redis',
      'setu.config.ts loads no dotenv file but .env.test, which is for tests',
    ],
  ])(
    'writes no value of add %s when .env.test is all the configuration loads',
    async (add, line) => {
      const { fs, run, out } = await scaffold('node');
      await fs.writeFile(
        '/work/shop/setu.config.ts',
        new TextEncoder().encode(
          fs.read('/work/shop/setu.config.ts').replace("'.env'", "['.env.test']"),
        ),
      );
      const before = fs.has('/work/shop/.env') ? fs.read('/work/shop/.env') : undefined;
      expect(await run(['add', ...add.split(' ')])).toBe(0);
      expect(fs.has('/work/shop/.env.test')).toBe(false);
      expect(fs.has('/work/shop/.env') ? fs.read('/work/shop/.env') : undefined).toBe(before);
      expect(out.join('\n')).toContain(line);
    },
  );

  it('prints the flag for a script that was edited, and for a manifest with comments', async () => {
    const edited = await scaffold('node');
    await edited.fs.writeFile(
      '/work/shop/package.json',
      new TextEncoder().encode(
        edited.fs
          .read('/work/shop/package.json')
          .replace(/"test": "[^"]*"/, '"test": "vitest run"'),
      ),
    );
    expect(await edited.run(['add', 'auth'])).toBe(0);
    expect(edited.out.join('\n')).toContain(
      'Add --env-file-if-exists=.env.test after any other env-file flag of test in package.json, which was edited.',
    );
    expect(testScripts(edited.fs, 'node')[0]).toBe('vitest run');
    expect(testScripts(edited.fs, 'node')[1]).toContain('--env-file-if-exists=.env.test');
  });

  it('names every edited script, with the flag Bun takes', async () => {
    const edited = await scaffold('bun');
    const manifest = JSON.parse(edited.fs.read('/work/shop/package.json')) as {
      scripts: Record<string, string>;
    };
    manifest.scripts['test'] = 'vitest run';
    manifest.scripts['test:e2e'] = 'vitest run e2e';
    await edited.fs.writeFile(
      '/work/shop/package.json',
      new TextEncoder().encode(JSON.stringify(manifest)),
    );
    expect(await edited.run(['add', 'auth'])).toBe(0);
    expect(edited.out.join('\n')).toContain(
      'Add --env-file=.env.test after any other env-file flag of test and test:e2e in package.json, which were edited.',
    );
  });

  /** Plans the test secrets of a project on disk, without a command around it. */
  const planFor = async (
    fs: Pick<FakeFs, 'stat' | 'readFile'>,
    runtime: TargetRuntime,
  ): Promise<{ done: string | undefined; errors: string[]; edits: GeneratedFile[] }> => {
    const errors: string[] = [];
    const edits: GeneratedFile[] = [];
    const done = await planTestSecrets(
      {
        fs: { ...createFakeFs(), ...fs },
        log: () => {},
        error: (line) => void errors.push(line),
      },
      {
        dir: '/work/shop',
        runtime,
        config: undefined,
        envFile: '.env',
        names: ['JWT_SECRET'],
        secret: () => 'x',
        edits,
      },
    );
    return { done, errors, edits };
  };

  it('adds the exception on a line of its own', async () => {
    const { edits } = await planFor(createFakeFs({ '/work/shop/.gitignore': '.env.*' }), 'node');
    expect(edits.find(({ path }) => path === '/work/shop/.gitignore')?.contents).toBe(
      '.env.*\n!/.env.test\n',
    );
  });

  it.each([
    ['.env.test', 'node'],
    ['.env.example', 'node'],
    ['.gitignore', 'node'],
    ['package.json', 'node'],
    ['deno.jsonc', 'deno'],
    ['test/support/server.ts', 'cloudflare-workers'],
  ] as const)('stops when %s cannot be read, and names it', async (file, runtime) => {
    const path = `/work/shop/${file}`;
    const fs = createFakeFs();
    const { done, errors } = await planFor(
      {
        stat: (at) => (at === path ? Promise.reject(new Error('EACCES')) : fs.stat(at)),
        readFile: (at) => (at === path ? Promise.reject(new Error('EACCES')) : fs.readFile(at)),
      },
      runtime,
    );
    expect(done).toBeUndefined();
    expect(errors).toEqual([expect.stringContaining(`Cannot read ${file}`)]);
  });

  it('leaves an edited Workers test server alone and says what to pass', async () => {
    const { fs, run, out } = await scaffold('cloudflare-workers');
    const path = '/work/shop/test/support/server.ts';
    // The text 0.14 wrote, as its own formatter and as the project's laid it out.
    for (const [options, plugin] of [
      [{ singleQuote: true, printWidth: 100 }, 'auth'],
      [{ singleQuote: false, useTabs: true, trailingComma: 'none' }, 'session'],
    ] as const) {
      const earlier = await scaffold('cloudflare-workers');
      const text = await format(renderWorkersTestServerWithoutSecrets(), {
        parser: 'typescript',
        ...options,
      });
      await earlier.fs.writeFile(path, new TextEncoder().encode(text));
      expect(await earlier.run(['add', plugin])).toBe(0);
      expect(earlier.fs.read(path), plugin).toContain('testSecrets()');
    }

    const own = `${renderWorkersTestServerWithoutSecrets()}// mine\n`;
    await fs.writeFile(path, new TextEncoder().encode(own));
    out.length = 0;
    expect(await run(['add', 'session'])).toBe(0);
    expect(fs.read(path)).toBe(own);
    expect(out.join('\n')).toContain('to createTestHarness()');
  });

  it('never writes the credentials key into it', async () => {
    const { fs, run } = await scaffold('node', 'full-stack');
    const before = fs.read('/work/shop/.env.test');
    await run(['credentials', 'init']);
    expect(fs.read('/work/shop/.env.test')).toBe(before);
  });
});

describe('adopting a project with a test file', () => {
  it('carries the ignore line over only when the root still has it', async () => {
    for (const kept of [true, false]) {
      const { fs, run, out } = await scaffold('node', 'full-stack');
      if (!kept)
        await fs.writeFile(
          '/work/shop/.gitignore',
          new TextEncoder().encode(fs.read('/work/shop/.gitignore').replace('!/.env.test\n', '')),
        );
      expect(await run(['adopt', '--name', 'web']), out.join('\n')).toBe(0);
      expect(fs.has('/work/shop/apps/web/.env.test')).toBe(true);
      const rules = fs.read('/work/shop/apps/web/.gitignore').split('\n');
      expect(rules).toContain('/.env');
      expect(rules.includes('!/.env.test')).toBe(kept);
    }
  });

  it('keeps a hand-written one, and one the configuration loads, ignored', async () => {
    const own = await scaffold('node', 'full-stack');
    await own.fs.writeFile('/work/shop/.env.test', new TextEncoder().encode('KEY=real\n'));
    expect(await own.run(['adopt', '--name', 'web'])).toBe(0);
    expect(own.fs.read('/work/shop/apps/web/.gitignore')).not.toContain('!');

    const loaded = await scaffold('node');
    await loaded.fs.writeFile(
      '/work/shop/setu.config.ts',
      new TextEncoder().encode(
        loaded.fs.read('/work/shop/setu.config.ts').replace("'.env'", "'.env.test'"),
      ),
    );
    await loaded.fs.writeFile('/work/shop/.env.test', new TextEncoder().encode('KEY=real\n'));
    expect(await loaded.run(['adopt', '--name', 'web'])).toBe(0);
    const rules = loaded.fs.read('/work/shop/apps/web/.gitignore').split('\n');
    expect(rules).toContain('/.env.test');
    expect(rules).not.toContain('!/.env.test');
  });
});

describe('the file’s own rules', () => {
  it('recognises the name in any letter case, as the last segment only', () => {
    for (const path of ['.env.test', '.Env.Test', 'a/.ENV.TEST'])
      expect(isEnvTestPath(path), path).toBe(true);
    for (const path of ['.env', '.env.test.local', '.env.test/x', 'env.test'])
      expect(isEnvTestPath(path), path).toBe(false);
    expect(configNamesEnvTest('envFilePath: `config/.env.TEST`')).toBe(true);
    expect(configNamesEnvTest("envFilePath: '.env.test.local'")).toBe(false);
  });

  it('keeps line endings, a missing last newline and every value distinct', () => {
    const first = withTestSecrets(undefined, ['A', 'A', 'B', 'C'], () => 'same')!;
    expect(isGeneratedEnvTest(`\uFEFF${first}`)).toBe(true);
    expect(new Set(Object.values(parseEnv(first))).size).toBe(3);
    expect(withTestSecrets(first, ['A', 'B'], () => 'same')).toBeUndefined();
    const crlf = withTestSecrets('X=1\r\nY=2', ['A'], () => 'v');
    expect(crlf).toBe('X=1\r\nY=2\r\nA=test-only-v # gitleaks:allow\r\n');
  });

  it.each([
    // What each release's scaffold wrote.
    ['node', "tsx --test '**/!(*.e2e).test.ts'", true],
    ['node', "npm run css && tsx --test --test-force-exit '**/*.e2e.test.ts'", true],
    ['node', "tsx --env-file-if-exists=.env --test --test-force-exit '**/*.e2e.test.ts'", true],
    ['node', 'vitest run', false],
    ['node', "tsx --test --test-force-exit '**/*.test.ts' && echo done", false],
    ['deno', "deno test -A --ignore='**/*.e2e.test.ts'", true],
    ['deno', "deno task css && deno test -A --env-file=local.env '**/*.e2e.test.ts'", true],
    ['deno', 'deno test', false],
    ['bun', 'bun test --env-file=local.env .e2e.test', true],
    ['bun', 'vitest', false],
  ] as const)('adds the %s flag to %j: %s', (runtime, command, known) => {
    const updated = withEnvTestFlag(command, runtime);
    if (!known) return expect(updated).toBeUndefined();
    const flag = runtime === 'node' ? '--env-file-if-exists=.env.test ' : '--env-file=.env.test ';
    expect(updated).toContain(flag);
    expect(updated!.replace(flag, '')).toBe(command);
    expect(withEnvTestFlag(updated!, runtime)).toBe(updated);
  });

  it('leaves a Bun command that loads it by itself unchanged', () => {
    expect(withEnvTestFlag('bun test .e2e.test', 'bun')).toBe('bun test .e2e.test');
  });

  it('gives no socket target the Workers read', () => {
    expect(renderTestServer('node')).not.toContain('testSecrets');
  });

  it('adds a plain value once, unmarked, and keeps one the project set', () => {
    const values = { DATABASE_URL: 'file:./test.db' };
    const written = withTestSecrets(undefined, [], () => 'unused', values)!;
    expect(written).toMatch(/\nDATABASE_URL=file:\.\/test\.db\n$/);
    expect(withTestSecrets(written, [], () => 'unused', values)).toBeUndefined();
    expect(withTestSecrets('DATABASE_URL=mine\n', [], () => 'unused', values)).toBeUndefined();
    const both = withTestSecrets('A=1\r\n', ['B'], () => 'x', values)!;
    expect(both).toMatch(/^A=1\r\nB=.*\r\nDATABASE_URL=file:\.\/test\.db\r\n$/);
  });
});
