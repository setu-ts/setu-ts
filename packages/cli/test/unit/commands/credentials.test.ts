/**
 * `setu credentials init`: the encrypted credentials file it creates, where its
 * key lands (the project's dotenv file when it loads one, stdout when it does
 * not), and every refusal — driven through `runCredentialsCommand` on the
 * in-memory filesystem, and through `runCli` for the dispatcher's own refusals.
 * The write runs under the project lock, so two concurrent runs leave exactly
 * one file and one key.
 *
 * @module
 */
import { stat, rm } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { createNodeRuntimeServices } from '@setu-ts/runtime';
import { openCredentials } from '@setu-ts/secrets-plugin';
import { parseArgs } from '../../../src/args.ts';
import { runCli } from '../../../src/cli.ts';
import { runCredentialsCommand } from '../../../src/commands/credentials.ts';
import type { ICredentialsCommandDependencies } from '../../../src/commands/credentials.ts';
import { EXIT_INTERRUPTED } from '../../../src/constants.ts';
import { joinPath } from '../../../src/utils/file-writer.ts';
import { withRegularFileReads } from '../../../src/utils/node-regular-file.ts';
import { tempDir } from '../../../../../test/node-helpers.ts';
import { createFakeFs } from '../../fixtures/fake-fs.ts';
import type { FakeFs } from '../../fixtures/fake-fs.ts';

const PROJECT = '/app';
const TARGET = `${PROJECT}/config/credentials.json`;
/** A credentials key: 32 random bytes, unpadded base64url — 43 characters. */
const KEY_LINE = /^[A-Za-z0-9_-]{43}$/;

/**
 * A Deno project whose configuration declares no dotenv file: its start task
 * loads none, so the command has nowhere to write the key and prints it.
 */
const NO_DOTENV: Readonly<Record<string, string>> = {
  '/app/deno.json': '{}',
  '/app/setu.config.ts': '// no envFilePath: this project loads no dotenv file\n',
};

interface Harness {
  readonly fs: FakeFs;
  readonly out: string[];
  readonly err: string[];
  run(argv: readonly string[]): Promise<number>;
  cli(argv: readonly string[]): Promise<number>;
}

function harness(
  seed: Readonly<Record<string, string>> = { '/app/package.json': '{}' },
  interrupt?: AbortSignal,
): Harness {
  const fs = createFakeFs(seed);
  const out: string[] = [];
  const err: string[] = [];
  const deps: ICredentialsCommandDependencies = {
    fs,
    cwd: PROJECT,
    log: (line: string) => out.push(line),
    error: (line: string) => err.push(line),
    ...(interrupt === undefined ? {} : { interrupt }),
  };
  return {
    fs,
    out,
    err,
    run: (argv) => runCredentialsCommand(parseArgs(argv), deps),
    cli: (argv) =>
      runCli(argv, {
        fs,
        cwd: PROJECT,
        now: () => 0,
        log: (line: string) => out.push(line),
        error: (line: string) => err.push(line),
      }),
  };
}

/** The lines of a collector's output that look like a credentials key. */
function keyLines(lines: readonly string[]): string[] {
  return lines.filter((line) => KEY_LINE.test(line));
}

/** The value the run wrote into a dotenv file under `name`. */
function assigned(fs: FakeFs, path: string, name: string): string {
  const line = fs
    .read(path)
    .split('\n')
    .find((entry) => entry.startsWith(`${name}=`));
  expect(line, `${name} in ${path}`).toBeDefined();
  return line!.slice(name.length + 1);
}

/**
 * A scaffolded Bun workspace at `/app/ws` with one rest member, optionally
 * retargeted to a custom dotenv name exactly as a developer editing the
 * configuration would (the defect state: the manifest does not know the name).
 *
 * @param envFile - The custom `envFilePath`, or undefined for the generated `.env`
 * @returns The harness, with `cli` for commands other than `credentials init`
 */
async function workspaceMember(envFile?: string): Promise<Harness> {
  const fs = createFakeFs({});
  const out: string[] = [];
  const err: string[] = [];
  const log = (line: string): void => {
    out.push(line);
  };
  const error = (line: string): void => {
    err.push(line);
  };
  const cli = (argv: readonly string[]): Promise<number> =>
    runCli(argv, { fs, cwd: PROJECT, now: () => 0, log, error });
  expect(await cli(['new', 'ws', '--workspace', '--runtime', 'bun']), err.join('\n')).toBe(0);
  expect(
    await cli(['g', 'app', 'api', '--template', 'rest', '--dir', '/app/ws']),
    err.join('\n'),
  ).toBe(0);
  if (envFile !== undefined) {
    const path = '/app/ws/apps/api/setu.config.ts';
    const config = fs.read(path);
    expect(config).toContain("envFilePath: '.env'");
    await fs.writeFile(
      path,
      new TextEncoder().encode(config.replace("envFilePath: '.env'", `envFilePath: '${envFile}'`)),
    );
  }
  out.length = 0;
  err.length = 0;
  return {
    fs,
    out,
    err,
    run: (argv) => runCredentialsCommand(parseArgs(argv), { fs, cwd: PROJECT, log, error }),
    cli,
  };
}

/** Rewrites the scaffolded manifest with a dotenv path the reader rejects. */
async function breakManifest(h: Harness): Promise<void> {
  const path = '/app/ws/setu.workspace.json';
  const manifest = JSON.parse(h.fs.read(path)) as {
    members: Array<Record<string, unknown>>;
  };
  manifest.members[0]!['envFilePaths'] = ['../../outside.env'];
  await h.fs.writeFile(path, new TextEncoder().encode(`${JSON.stringify(manifest, null, 2)}\n`));
}

/**
 * Installs the CLI's regular-file writer on the fake, refusing one path as a
 * read-only file does: before any mutation, so the target keeps its bytes.
 *
 * @param fs - The fake filesystem
 * @param refused - The path whose write is refused
 */
function refuseRegularFile(fs: FakeFs, refused: string): void {
  fs.writeRegularFile = async (path, bytes) => {
    if (path === refused) throw new Error(`${path}: not writable`);
    let before: Uint8Array | undefined;
    try {
      before = Uint8Array.from(await fs.readFile(path));
    } catch (cause) {
      const code = cause instanceof Error && 'code' in cause ? cause.code : undefined;
      if (code !== 'ENOENT') throw cause;
    }
    await fs.writeFile(path, bytes);
    return { before };
  };
}

function nestedSecretProject(envFile: string, files: Readonly<Record<string, string>>): Harness {
  return harness({
    '/app/package.json': '{}',
    '/app/setu.config.ts':
      "import { createApplication } from '@setu-ts/kernel';\n" +
      "import { ConfigPlugin } from '@setu-ts/config-plugin';\n" +
      `export function createApp() { return createApplication({ plugins: [ConfigPlugin({ envFilePath: '${envFile}' })] }); }\n`,
    ...files,
  });
}

describe('secret dotenv paths with nested ignore files', () => {
  it.each([
    ['a rule for another name', 'conf/app.env', '', { '/app/conf/.gitignore': '*.log\n' }],
    [
      'a later rule for the file',
      'conf/app.env',
      '',
      { '/app/conf/.gitignore': '!app.env\napp.env\n' },
    ],
    [
      'a deeper rule for the file',
      'conf/deep/app.env',
      '',
      {
        '/app/conf/.gitignore': '!deep/app.env\n',
        '/app/conf/deep/.gitignore': 'app.env\n',
      },
    ],
    [
      'a rule in a folder Git skips',
      'conf/app.env',
      'conf/\n',
      { '/app/conf/.gitignore': '!app.env\n' },
    ],
    ['a rule with different case', 'conf/app.env', '', { '/app/conf/.gitignore': '!App.env\n' }],
  ] as const)('writes the credentials key with %s', async (_title, envFile, rootIgnore, rules) => {
    const h = nestedSecretProject(envFile, { '/app/.gitignore': rootIgnore, ...rules });
    expect(await h.run(['init']), h.err.join('\n')).toBe(0);
    expect(assigned(h.fs, `/app/${envFile}`, 'SETU_CREDENTIALS_KEY')).toMatch(KEY_LINE);
    expect(keyLines(h.out)).toEqual([]);
    expect(h.fs.read('/app/.gitignore').split('\n')).toContain(envFile);
  });

  it.each([false, true])(
    'uses manual setup for a visible dotenv file with dry run %s',
    async (dryRun) => {
      const h = nestedSecretProject('conf/app.env', {
        '/app/conf/.gitignore': '!app.env\n',
        '/app/conf/app.env': 'OTHER=kept\n',
        '/app/.gitignore': 'node_modules\n',
      });
      expect(await h.run(['init', ...(dryRun ? ['--dry-run'] : [])]), h.err.join('\n')).toBe(0);
      expect(h.out.join('\n')).toContain(
        'Set SETU_CREDENTIALS_KEY in the environment: conf/.gitignore',
      );
      expect(keyLines(h.out)).toHaveLength(dryRun ? 0 : 1);
      expect(h.fs.has(TARGET)).toBe(!dryRun);
      expect(h.fs.read('/app/conf/app.env')).toBe('OTHER=kept\n');
      expect(h.fs.has('/app/conf/app.env.example')).toBe(false);
      expect(h.fs.projectWrites).not.toContain('/app/conf/app.env');
      expect(h.fs.read('/app/.gitignore')).toBe('node_modules\n');
      if (dryRun) {
        expect(h.out.join('\n')).toContain('config/credentials.json');
        expect(h.out.filter((line) => line.startsWith('would ')).join('\n')).not.toContain(
          'conf/app.env',
        );
      }
    },
  );

  it('checks a folder that a nearer ignore file restores', async () => {
    const h = nestedSecretProject('conf/deep/app.env', {
      '/app/.gitignore': 'conf/deep/\n',
      '/app/conf/.gitignore': '!deep/\n',
      '/app/conf/deep/.gitignore': '!app.env\n',
    });
    expect(await h.run(['init']), h.err.join('\n')).toBe(0);
    expect(h.out.join('\n')).toContain(
      'Set SETU_CREDENTIALS_KEY in the environment: conf/deep/.gitignore',
    );
    expect(h.fs.has('/app/conf/deep/app.env')).toBe(false);
    expect(keyLines(h.out)).toHaveLength(1);
  });

  it.each(['auth', 'session'] as const)('uses manual setup in add %s', async (plugin) => {
    const h = nestedSecretProject('conf/app.env', { '/app/conf/.gitignore': '!app.env\n' });
    const setting = plugin === 'auth' ? 'JWT_SECRET' : 'SESSION_SECRET';
    expect(await h.cli(['add', plugin, '--yes']), h.err.join('\n')).toBe(0);
    expect(h.out.join('\n')).toContain(`Set ${setting} in the environment: conf/.gitignore`);
    expect(h.fs.has('/app/conf/app.env')).toBe(false);
    expect(h.fs.has('/app/conf/app.env.example')).toBe(false);
    expect(h.fs.read('/app/setu.config.ts')).not.toContain(
      plugin === 'auth' ? 'AuthPlugin(' : 'SessionPlugin(',
    );
  });

  it('names both settings when signed values need manual setup in a dry run', async () => {
    const h = nestedSecretProject('conf/app.env', { '/app/conf/.gitignore': '!app.env\n' });
    expect(await h.cli(['add', 'auth', '--signed-values', '--dry-run', '--yes'])).toBe(0);
    const out = h.out.join('\n');
    expect(out).toContain('Set JWT_SECRET in the environment: conf/.gitignore');
    expect(out).toContain('Set SIGNING_SECRET in the environment: conf/.gitignore');
    expect(out).toContain('signedValues was not added');
    expect(h.out.filter((line) => line.startsWith('would ')).join('\n')).not.toContain(
      'conf/app.env',
    );
    expect(h.fs.has('/app/conf/app.env')).toBe(false);
  });

  it.each(['link', 'size', 'encoding'])(
    'refuses an unreadable nested ignore file: %s',
    async (reason) => {
      const path = '/app/conf/.gitignore';
      const h = nestedSecretProject('conf/app.env', {
        [path]: reason === 'size' ? '#'.repeat(1_048_577) : '# ignore rules\n',
      });
      if (reason === 'link') {
        const realPath = h.fs.realPath!.bind(h.fs);
        h.fs.realPath = (file) =>
          file === path ? Promise.resolve('/app/other-ignore') : realPath(file);
      }
      if (reason === 'encoding') await h.fs.writeFile(path, Uint8Array.of(0xff));
      expect(await h.run(['init'])).toBe(1);
      expect(h.err.join('\n')).toContain('Cannot read conf/.gitignore');
      expect(h.fs.has(TARGET)).toBe(false);
      expect(h.fs.has('/app/conf/app.env')).toBe(false);
      expect(keyLines(h.out)).toHaveLength(0);
    },
  );
});

describe('setu credentials init', () => {
  it('creates the file, writes the key into .env, and the file opens empty', async () => {
    const h = harness();
    expect(await h.run(['init'])).toBe(0);
    const key = assigned(h.fs, `${PROJECT}/.env`, 'SETU_CREDENTIALS_KEY');
    expect(key).toMatch(KEY_LINE);
    // The key is in the ignored, owner-only dotenv file, so it is never printed.
    expect(keyLines(h.out)).toEqual([]);
    expect(h.out).toEqual([
      'Added .env to .gitignore: it holds SETU_CREDENTIALS_KEY.',
      'Wrote SETU_CREDENTIALS_KEY to .env; set it in your production secret store too.',
      'Register it with SecretsPlugin({ provider: \'credentials-file\', options: { credentialsFile: { path: "config/credentials.json" } } }).',
    ]);
    expect({ ...(await openCredentials(crypto.subtle, key, h.fs.read(TARGET))) }).toEqual({});
    // The committed example carries the name and no value, and the dotenv file
    // is listed in .gitignore exactly as `setu add auth` lists its own.
    expect(h.fs.read(`${PROJECT}/.env.example`)).toContain('SETU_CREDENTIALS_KEY=\n');
    expect(h.fs.read(`${PROJECT}/.env.example`)).not.toContain(key);
    expect(h.fs.read(`${PROJECT}/.gitignore`)).toContain('.env\n');
    expect(h.fs.projectWrites).toEqual([
      TARGET,
      `${PROJECT}/.env`,
      `${PROJECT}/.env.example`,
      `${PROJECT}/.gitignore`,
    ]);
  });

  it('writes a key that decodes to 32 bytes', async () => {
    const h = harness();
    expect(await h.run(['init'])).toBe(0);
    const key = assigned(h.fs, `${PROJECT}/.env`, 'SETU_CREDENTIALS_KEY');
    const bytes = Uint8Array.from(
      atob(key.replaceAll('-', '+').replaceAll('_', '/')),
      (character) => character.charCodeAt(0),
    );
    expect(bytes).toHaveLength(32);
  });

  it('appends to a dotenv file the project already has, keeping its other rows', async () => {
    const h = harness({
      '/app/package.json': '{}',
      '/app/.env': 'OTHER=kept\n',
      '/app/.gitignore': 'node_modules\n.env\n',
    });
    expect(await h.run(['init'])).toBe(0);
    const text = h.fs.read(`${PROJECT}/.env`);
    expect(text.startsWith('OTHER=kept\n')).toBe(true);
    expect(text).toContain('SETU_CREDENTIALS_KEY=');
    // Already listed, so .gitignore is left byte-for-byte as it is.
    expect(h.fs.read(`${PROJECT}/.gitignore`)).toBe('node_modules\n.env\n');
    expect(h.fs.projectWrites).not.toContain(`${PROJECT}/.gitignore`);
  });

  it('refuses when the dotenv file already assigns the key, naming file and variable', async () => {
    for (const existing of [
      'SETU_CREDENTIALS_KEY=already-set\n',
      '# SETU_CREDENTIALS_KEY=commented-out\n',
    ]) {
      const h = harness({ '/app/package.json': '{}', '/app/.env': existing });
      expect(await h.run(['init'])).toBe(1);
      const message = h.err.join('\n');
      expect(message).toContain('.env');
      expect(message).toContain('SETU_CREDENTIALS_KEY');
      expect(message).toContain('never overwrites');
      expect(h.out).toEqual([]);
      expect(h.fs.projectWrites).toEqual([]);
      expect(h.fs.has(TARGET)).toBe(false);
    }
  });

  it('prints the key once for a project that loads no dotenv file', async () => {
    const h = harness(NO_DOTENV);
    expect(await h.run(['init'])).toBe(0);
    expect(h.out).toHaveLength(3);
    const [key] = h.out;
    expect(key).toMatch(KEY_LINE);
    expect(h.out[1]).toBe(
      'Store this key as SETU_CREDENTIALS_KEY in your secret store and export it before ' +
        'starting the app; it is the only way to open config/credentials.json. ' +
        'It was not written anywhere.',
    );
    expect(h.out[2]).toBe(
      'Register it with SecretsPlugin({ provider: \'credentials-file\', options: { credentialsFile: { path: "config/credentials.json" } } }).',
    );
    expect({ ...(await openCredentials(crypto.subtle, key!, h.fs.read(TARGET))) }).toEqual({});
    expect(h.fs.has(`${PROJECT}/.env`)).toBe(false);
  });

  it('writes .dev.vars on Cloudflare Workers and the configured path elsewhere', async () => {
    const workers = harness({ '/app/package.json': '{}', '/app/wrangler.toml': '' });
    expect(await workers.run(['init'])).toBe(0);
    expect(workers.out[0]).toBe('Added .dev.vars to .gitignore: it holds SETU_CREDENTIALS_KEY.');
    expect(workers.out[1]).toBe(
      'Wrote SETU_CREDENTIALS_KEY to .dev.vars; set it in your production secret store too.',
    );
    expect(assigned(workers.fs, `${PROJECT}/.dev.vars`, 'SETU_CREDENTIALS_KEY')).toMatch(KEY_LINE);
    const declared = harness({
      '/app/package.json': '{}',
      '/app/setu.config.ts':
        "import { createApplication } from '@setu-ts/kernel';\n" +
        "import { ConfigPlugin } from '@setu-ts/config-plugin';\n" +
        "export function createApp() { return createApplication({ plugins: [ConfigPlugin({ envFilePath: 'config/secrets.env' })] }); }\n",
    });
    expect(await declared.run(['init'])).toBe(0);
    expect(declared.out[0]).toBe(
      'Added config/secrets.env to .gitignore: it holds SETU_CREDENTIALS_KEY.',
    );
    expect(declared.out[1]).toBe(
      'Wrote SETU_CREDENTIALS_KEY to config/secrets.env; set it in your production secret store too.',
    );
    expect(assigned(declared.fs, `${PROJECT}/config/secrets.env`, 'SETU_CREDENTIALS_KEY')).toMatch(
      KEY_LINE,
    );
  });

  it('resolves --file and --dir against the project through resolveDir', async () => {
    const h = harness({ '/app/member/package.json': '{}' });
    expect(await h.run(['init', '--dir', 'member', '--file', 'secrets/creds.json'])).toBe(0);
    const key = assigned(h.fs, '/app/member/.env', 'SETU_CREDENTIALS_KEY');
    expect({
      ...(await openCredentials(crypto.subtle, key, h.fs.read('/app/member/secrets/creds.json'))),
    }).toEqual({});
    expect(h.fs.has('/app/member/config/credentials.json')).toBe(false);
    const defaulted = harness({ '/app/member/package.json': '{}' });
    expect(await defaulted.run(['init', '--dir', 'member'])).toBe(0);
    expect(defaulted.fs.has('/app/member/config/credentials.json')).toBe(true);
  });

  it('refuses an existing file with exit 1, names it, and writes nothing', async () => {
    const handwritten = '{"handwritten":true}\n';
    const h = harness({ '/app/package.json': '{}', [TARGET]: handwritten });
    expect(await h.run(['init'])).toBe(1);
    const message = h.err.join('\n');
    expect(message).toContain('config/credentials.json');
    expect(message).toContain('never overwrites');
    expect(message).toContain('editing script');
    expect(message).toContain('secrets-plugin README');
    expect(message).toContain('delete the file and run this again');
    expect(h.out).toEqual([]);
    expect(h.fs.projectWrites).toEqual([]);
    expect(h.fs.read(TARGET)).toBe(handwritten);
  });

  it('prints no key when the file appears between the check and the write', async () => {
    const h = harness();
    const competing = '{"written":"elsewhere"}';
    const createNewFile = h.fs.createNewFile.bind(h.fs);
    h.fs.createNewFile = async (path, bytes, options) => {
      if (path === TARGET) {
        // Another program creates the target after the writer's check: the
        // exclusive create must keep it, never replace it.
        await h.fs.writeFile(TARGET, new TextEncoder().encode(competing));
      }
      return createNewFile(path, bytes, options);
    };
    expect(await h.run(['init'])).toBe(1);
    const message = h.err.join('\n');
    expect(message).toContain('config/credentials.json');
    expect(message).toContain('never overwrites');
    expect(message).toContain('delete the file and run this again');
    expect(message).not.toContain('rollback incomplete');
    // The refused run printed no key, and no "Added" line for an edit it rolled back.
    expect(keyLines(h.out)).toEqual([]);
    expect(h.out.filter((line) => line.startsWith('Added '))).toEqual([]);
    expect(h.fs.read(TARGET)).toBe(competing);
    // The refused run left no key behind in the dotenv file either.
    expect(h.fs.has(`${PROJECT}/.env`)).toBe(false);
  });

  it('rolls the dotenv rows back when the sealed file cannot be written', async () => {
    const h = harness();
    const createNewFile = h.fs.createNewFile.bind(h.fs);
    h.fs.createNewFile = (path, bytes, options) =>
      path === TARGET
        ? Promise.reject(new Error('disk full'))
        : createNewFile(path, bytes, options);
    expect(await h.run(['init'])).toBe(1);
    expect(h.err.join('\n')).toContain('disk full');
    expect(h.fs.has(TARGET)).toBe(false);
    expect(h.fs.has(`${PROJECT}/.env`)).toBe(false);
    expect(keyLines([...h.out, ...h.err])).toEqual([]);
  });

  it('says where the registration path is relative to when --dir names the project', async () => {
    const h = harness({ '/app/member/package.json': '{}' });
    expect(await h.run(['init', '--dir', 'member'])).toBe(0);
    expect(h.out.at(-1)).toBe(
      'The path is relative to /app/member: start the application from there.',
    );
    const plain = harness();
    expect(await plain.run(['init'])).toBe(0);
    expect(plain.out.join('\n')).not.toContain('The path is relative to');
    const absolute = harness({ '/app/member/package.json': '{}' });
    expect(
      await absolute.run(['init', '--dir', 'member', '--file', '/app/member/config/c.json']),
    ).toBe(0);
    expect(absolute.out.join('\n')).not.toContain('The path is relative to');
  });

  it('refuses to write on a file system without an exclusive create', async () => {
    const h = harness();
    Object.defineProperty(h.fs, 'createNewFile', { value: undefined });
    expect(await h.run(['init'])).toBe(1);
    expect(h.err.join('\n')).toContain('cannot create a file exclusively');
    expect(h.out).toEqual([]);
    expect(h.fs.projectWrites).toEqual([]);
  });

  it('refuses the dry run too on a file system without an exclusive create', async () => {
    const h = harness();
    Object.defineProperty(h.fs, 'createNewFile', { value: undefined });
    expect(await h.run(['init', '--dry-run'])).toBe(1);
    expect(h.err.join('\n')).toContain('cannot create a file exclusively');
    expect(h.out).toEqual([]);
  });

  it('prints a registration line whose path survives a quote', async () => {
    const h = harness();
    expect(await h.run(['init', '--file', "it's.json"])).toBe(0);
    expect(h.out.join('\n')).toContain(`path: ${JSON.stringify("it's.json")}`);
  });

  it('names the image copy only for another file in a Node project', async () => {
    const node = harness();
    expect(await node.run(['init', '--file', 'config/other.json'])).toBe(0);
    expect(node.out.join('\n')).toContain('add a COPY line for config/other.json');
    const usual = harness();
    expect(await usual.run(['init'])).toBe(0);
    expect(usual.out.join('\n')).not.toContain('COPY');
  });

  it('lets exactly one of two concurrent inits create the file', async () => {
    const fs = createFakeFs({ '/app/package.json': '{}' });
    const first = { out: [] as string[], err: [] as string[] };
    const second = { out: [] as string[], err: [] as string[] };
    const codes = await Promise.all(
      [first, second].map((collector) =>
        runCredentialsCommand(parseArgs(['init']), {
          fs,
          cwd: PROJECT,
          log: (line: string) => collector.out.push(line),
          error: (line: string) => collector.err.push(line),
        }),
      ),
    );
    expect(codes.filter((code) => code === 0)).toHaveLength(1);
    expect(codes.filter((code) => code !== 0)).toHaveLength(1);
    const winner = codes[0] === 0 ? first : second;
    const loser = codes[0] === 0 ? second : first;
    const key = assigned(fs, `${PROJECT}/.env`, 'SETU_CREDENTIALS_KEY');
    expect(key).toMatch(KEY_LINE);
    expect({ ...(await openCredentials(crypto.subtle, key, fs.read(TARGET))) }).toEqual({});
    expect(keyLines(winner.out)).toEqual([]);
    expect(keyLines(loser.out)).toEqual([]);
    expect(loser.err.join('\n')).toContain('Another setu command');
  });

  it('refuses outside a Setu-TS project, an unreadable manifest and a workspace root', async () => {
    const h = harness({});
    expect(await h.run(['init'])).toBe(1);
    expect(h.err.join('\n')).toContain('holds no deno.json');
    expect(h.fs.projectWrites).toEqual([]);
    const unreadable = harness({ '/app/package.json': '{' });
    expect(await unreadable.run(['init'])).toBe(1);
    expect(unreadable.err.join('\n')).toContain('Cannot read /app/package.json');
    expect(unreadable.fs.projectWrites).toEqual([]);
    const workspace = harness({ '/app/setu.workspace.json': '{}' });
    expect(await workspace.run(['init'])).toBe(1);
    expect(workspace.err.join('\n')).toContain('in a member');
    expect(workspace.fs.projectWrites).toEqual([]);
  });

  it('stores the key under --key-name or the default name, and refuses a bad one', async () => {
    const h = harness();
    expect(await h.run(['init', '--key-name', 'MY_CREDS'])).toBe(0);
    expect(h.out[0]).toBe('Added .env to .gitignore: it holds MY_CREDS.');
    expect(h.out[1]).toBe('Wrote MY_CREDS to .env; set it in your production secret store too.');
    expect(h.out[2]).toBe(
      'Register it with SecretsPlugin({ provider: \'credentials-file\', options: { credentialsFile: { path: "config/credentials.json", keyName: "MY_CREDS" } } }).',
    );
    expect(assigned(h.fs, `${PROJECT}/.env`, 'MY_CREDS')).toMatch(KEY_LINE);
    expect(h.fs.read(`${PROJECT}/.env.example`)).toContain('MY_CREDS=\n');
    for (const name of ['my-creds', '9KEY', 'KEY NAME', '']) {
      const bad = harness();
      expect(await bad.run(['init', '--key-name', name])).toBe(2);
      expect(bad.err.join('\n')).toContain('--key-name');
      expect(bad.fs.writes).toEqual([]);
    }
  });

  it('dry-runs: prints the plan with the dotenv files, generates no key, writes nothing', async () => {
    const h = harness();
    expect(await h.run(['init', '--dry-run'])).toBe(0);
    expect(h.out).toEqual([
      `would create ${TARGET}`,
      `would create ${PROJECT}/.env`,
      `would create ${PROJECT}/.env.example`,
      `would create ${PROJECT}/.gitignore`,
    ]);
    expect(keyLines(h.out)).toEqual([]);
    expect(h.fs.writes).toEqual([]);
    expect(h.fs.has(TARGET)).toBe(false);
    expect(h.fs.has(`${PROJECT}/.env`)).toBe(false);
  });

  it('dry-runs only the files the real run would change', async () => {
    // The committed example already assigns the key, so the real run leaves it
    // untouched and the plan must not promise it.
    const h = harness({
      '/app/package.json': '{}',
      '/app/.env.example': 'SETU_CREDENTIALS_KEY=placeholder\n',
    });
    expect(await h.run(['init', '--dry-run'])).toBe(0);
    expect(h.out).toEqual([
      `would create ${TARGET}`,
      `would create ${PROJECT}/.env`,
      `would create ${PROJECT}/.gitignore`,
    ]);
    const writes = h.fs.projectWrites.length;
    expect(await h.run(['init'])).toBe(0);
    expect(h.fs.projectWrites.slice(writes)).toEqual([
      TARGET,
      `${PROJECT}/.env`,
      `${PROJECT}/.gitignore`,
    ]);
    expect(h.fs.read(`${PROJECT}/.env.example`)).toBe('SETU_CREDENTIALS_KEY=placeholder\n');
  });

  it('dry-runs a scaffolded project as updates, not refusals, matching the real run', async () => {
    // A scaffold already has every file the run edits; the plan reports them
    // as updates, as the real run then performs them.
    const h = harness({
      '/app/package.json': '{}',
      '/app/.env': 'OTHER=kept\n',
      '/app/.env.example': 'OTHER=\n',
      '/app/.gitignore': 'node_modules\n',
      '/app/.dockerignore': 'node\n',
    });
    expect(await h.run(['init', '--dry-run'])).toBe(0);
    expect(h.err).toEqual([]);
    expect(h.out).toEqual([
      `would create ${TARGET}`,
      `would update ${PROJECT}/.env`,
      `would update ${PROJECT}/.env.example`,
      `would update ${PROJECT}/.gitignore`,
      `would update ${PROJECT}/.dockerignore`,
    ]);
    expect(h.fs.writes).toEqual([]);
    const writes = h.fs.projectWrites.length;
    expect(await h.run(['init'])).toBe(0);
    expect([...h.fs.projectWrites.slice(writes)].sort()).toEqual(
      [
        TARGET,
        `${PROJECT}/.env`,
        `${PROJECT}/.env.example`,
        `${PROJECT}/.gitignore`,
        `${PROJECT}/.dockerignore`,
      ].sort(),
    );
  });

  it('refuses the dry run a dotenv path through a symbolic link, as the real run does', async () => {
    const files = {
      '/app/package.json': '{}',
      '/app/setu.config.ts':
        "import { createApplication } from '@setu-ts/kernel';\n" +
        "import { ConfigPlugin } from '@setu-ts/config-plugin';\n" +
        "export function createApp() { return createApplication({ plugins: [ConfigPlugin({ envFilePath: 'config/secrets.env' })] }); }\n",
    };
    for (const argv of [['init', '--dry-run'], ['init']]) {
      const h = harness(files);
      h.fs.realPath = (path) =>
        Promise.resolve(
          path.startsWith(`${PROJECT}/config/secrets.env`)
            ? path.replace(`${PROJECT}/config`, '/elsewhere')
            : path,
        );
      expect(await h.run(argv), argv.join(' ')).not.toBe(0);
      expect(h.err.join('\n'), argv.join(' ')).toContain('symbolic link');
      expect(
        h.out.filter((line) => line.startsWith('would ')),
        argv.join(' '),
      ).toEqual([]);
      // The real run's transaction rolls the sealed file back: nothing is left.
      expect(h.fs.has(TARGET), argv.join(' ')).toBe(false);
      expect(h.fs.has(`${PROJECT}/config/secrets.env`), argv.join(' ')).toBe(false);
    }
  });

  it('refuses when .gitignore cannot be read, in the real run and the dry run', async () => {
    const unreadable = (): FakeFs => {
      // The file exists, so the read is the only thing that can fail; a
      // missing file would plan the append without ever reading it.
      const h = harness({ '/app/package.json': '{}', '/app/.gitignore': 'node_modules\n' });
      const readFile = h.fs.readFile.bind(h.fs);
      h.fs.readFile = (path) =>
        path === `${PROJECT}/.gitignore`
          ? Promise.reject(
              Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }),
            )
          : readFile(path);
      return h.fs;
    };
    for (const argv of [['init'], ['init', '--dry-run']]) {
      const fs = unreadable();
      const out: string[] = [];
      const err: string[] = [];
      const code = await runCredentialsCommand(parseArgs(argv), {
        fs,
        cwd: PROJECT,
        log: (line) => out.push(line),
        error: (line) => err.push(line),
      });
      expect(code, argv.join(' ')).toBe(1);
      expect(err.join('\n')).toContain('Cannot read .gitignore');
      expect(out).toEqual([]);
      expect(fs.has(TARGET)).toBe(false);
      expect(fs.has(`${PROJECT}/.env`)).toBe(false);
    }
  });

  it('logs the .gitignore entry, the tracked hint and the .dockerignore row it added', async () => {
    const h = harness({
      '/app/package.json': '{}',
      '/app/.env': 'OTHER=kept\n',
      '/app/.gitignore': 'node_modules\n',
      '/app/.dockerignore': 'node\n',
    });
    expect(await h.run(['init'])).toBe(0);
    expect(h.out).toContain('Added .env to .gitignore: it holds SETU_CREDENTIALS_KEY.');
    expect(h.out).toContain(
      'If Git already tracks .env, run `git rm --cached .env`: an ignore rule does not untrack a file.',
    );
    expect(h.out).toContain('Added .env to .dockerignore: images must not copy it.');
    expect(h.fs.read(`${PROJECT}/.gitignore`)).toBe('node_modules\n.env\n');
    expect(h.fs.read(`${PROJECT}/.dockerignore`)).toBe('node\n.env\n');
  });

  it('refuses usage: subcommands, positionals, empty and unknown flags', async () => {
    const h = harness();
    for (const argv of [[], ['bogus'], ['INIT']]) {
      expect(await h.run(argv), argv.join(' ')).toBe(2);
      expect(h.err.at(-1), argv.join(' ')).toContain('Usage: setu credentials init');
      expect(h.fs.writes).toEqual([]);
    }
    for (const flag of ['--file', '--key-name', '--dir']) {
      expect(await h.run(['init', flag])).toBe(2);
      expect(h.err.at(-1)).toBe(`Option ${flag} requires a value.`);
      expect(h.fs.writes).toEqual([]);
    }
    expect(await h.cli(['credentials', 'init', 'extra'])).toBe(2);
    expect(h.err.at(-1)).toContain('takes no arguments');
    expect(await h.cli(['credentials', 'init', '--bogus'])).toBe(2);
    expect(h.err.at(-1)).toContain('Unknown option');
    expect(await h.cli(['credentials', 'init', '--file='])).toBe(2);
    expect(h.err.at(-1)).toContain('needs a value');
    expect(h.fs.writes).toEqual([]);
  });

  it('prints help through both spellings without a project', async () => {
    for (const flag of ['--help', '-h']) {
      const h = harness({});
      expect(await h.run([flag])).toBe(0);
      const text = h.out.join('\n');
      expect(text).toContain('Usage: setu credentials init');
      expect(text).toContain('--file <path>');
      expect(text).toContain('--key-name <name>');
      expect(text).toContain('--dir <path>');
      expect(text).toContain('--dry-run');
      expect(h.err).toEqual([]);
    }
  });

  it('opens the written file and refuses a second init byte-for-byte', async () => {
    const h = harness();
    expect(await h.run(['init'])).toBe(0);
    const key = assigned(h.fs, `${PROJECT}/.env`, 'SETU_CREDENTIALS_KEY');
    const text = h.fs.read(TARGET);
    expect({ ...(await openCredentials(crypto.subtle, key, text)) }).toEqual({});
    const writes = h.fs.projectWrites.length;
    const printed = h.out.length;
    expect(await h.run(['init'])).toBe(1);
    expect(h.fs.read(TARGET)).toBe(text);
    expect(h.fs.projectWrites.length).toBe(writes);
    expect(h.out.slice(printed)).toEqual([]);
    expect(h.err.join('\n')).not.toContain(key);
    expect(keyLines(h.err)).toEqual([]);
  });

  it('never prints a key on an error path', async () => {
    for (const seed of [
      {},
      { '/app/package.json': '{}', [TARGET]: 'existing' },
      { '/app/setu.workspace.json': '{}' },
    ]) {
      const h = harness(seed);
      expect(await h.run(['init'])).not.toBe(0);
      expect(keyLines([...h.out, ...h.err])).toEqual([]);
    }
    const usage = harness();
    expect(await usage.run(['init', '--key-name', 'nope'])).toBe(2);
    expect(usage.out).toEqual([]);
    expect(keyLines(usage.err)).toEqual([]);
    const dry = harness();
    expect(await dry.run(['init', '--dry-run'])).toBe(0);
    expect(keyLines(dry.out)).toEqual([]);
  });

  it('refuses a symlink at the target and a target outside the project', async () => {
    const h = harness();
    h.fs.realPath = (path) =>
      Promise.resolve(path === TARGET ? '/elsewhere/credentials.json' : path);
    expect(await h.run(['init'])).toBe(1);
    expect(h.err.join('\n')).toContain('symbolic link');
    expect(h.fs.writes).toEqual([]);
    const outside = harness();
    expect(await outside.run(['init', '--file', '../outside.json'])).toBe(2);
    expect(outside.err.join('\n')).toContain('outside');
    expect(outside.fs.writes).toEqual([]);
  });

  it('reports a write failure and a non-Error failure, without a key', async () => {
    const h = harness();
    const createNewFile = h.fs.createNewFile.bind(h.fs);
    h.fs.createNewFile = (path, bytes, options) =>
      path === TARGET
        ? Promise.reject(new Error('disk full'))
        : createNewFile(path, bytes, options);
    expect(await h.run(['init'])).toBe(1);
    expect(h.err.join('\n')).toContain('disk full');
    expect(h.fs.has(TARGET)).toBe(false);
    expect(keyLines(h.err)).toEqual([]);
    const raw = harness();
    const rawCreateNewFile = raw.fs.createNewFile.bind(raw.fs);
    raw.fs.createNewFile = (path, bytes, options) =>
      path === TARGET ? Promise.reject('disk on fire') : rawCreateNewFile(path, bytes, options);
    expect(await raw.run(['init'])).toBe(1);
    expect(raw.err.join('\n')).toContain('disk on fire');
    expect(raw.fs.has(TARGET)).toBe(false);
  });

  it('exits 130 and writes nothing when interrupted', async () => {
    const controller = new AbortController();
    controller.abort();
    const h = harness({ '/app/package.json': '{}' }, controller.signal);
    expect(await h.run(['init'])).toBe(EXIT_INTERRUPTED);
    expect(h.err.join('\n')).toContain('Interrupted');
    expect(h.fs.projectWrites).toEqual([]);
    expect(h.fs.has(TARGET)).toBe(false);
  });

  it('writes through a live interrupt signal', async () => {
    const h = harness({ '/app/package.json': '{}' }, new AbortController().signal);
    expect(await h.run(['init'])).toBe(0);
    expect(h.fs.has(TARGET)).toBe(true);
    expect(assigned(h.fs, `${PROJECT}/.env`, 'SETU_CREDENTIALS_KEY')).toMatch(KEY_LINE);
  });

  it('dispatches as a built-in: help, refusal and a real run through runCli', async () => {
    const h = harness();
    expect(await h.cli(['credentials', '--help'])).toBe(0);
    expect(h.out.join('\n')).toContain('Usage: setu credentials init');
    expect(await h.cli(['credentials'])).toBe(2);
    expect(h.err.at(-1)).toContain('Usage: setu credentials init');
    expect(await h.cli(['credentials', 'init'])).toBe(0);
    const key = assigned(h.fs, `${PROJECT}/.env`, 'SETU_CREDENTIALS_KEY');
    expect({ ...(await openCredentials(crypto.subtle, key, h.fs.read(TARGET))) }).toEqual({});
  });
});

describe('setu credentials init and a refused .dockerignore', () => {
  it('does not call an untouched .dockerignore an incomplete rollback', async () => {
    const h = harness({ '/app/package.json': '{}', '/app/.dockerignore': 'node_modules\n' });
    refuseRegularFile(h.fs, '/app/.dockerignore');
    expect(await h.run(['init'])).toBe(1);
    expect(h.err.join('\n')).toContain('/app/.dockerignore: not writable');
    expect(h.err.join('\n')).not.toContain('rollback incomplete');
    expect(h.fs.read('/app/.dockerignore')).toBe('node_modules\n');
    expect(h.fs.has('/app/config/credentials.json')).toBe(false);
    expect(h.fs.has('/app/.env')).toBe(false);
    expect(h.fs.has('/app/.env.example')).toBe(false);
    expect(h.fs.has('/app/.gitignore')).toBe(false);
  });
});

describe('setu credentials init in a workspace member', () => {
  it('records a custom dotenv path and the root .dockerignore keeps it across sync', async () => {
    const h = await workspaceMember('secrets.env');
    expect(await h.run(['init', '--dir', '/app/ws/apps/api']), h.err.join('\n')).toBe(0);
    const manifest = JSON.parse(h.fs.read('/app/ws/setu.workspace.json')) as {
      members: Array<{ name: string; envFilePaths?: readonly string[] }>;
    };
    expect(manifest.members[0]!.envFilePaths).toEqual(['secrets.env']);
    expect(h.fs.read('/app/ws/.dockerignore')).toContain('apps/api/secrets.env');
    expect(assigned(h.fs, '/app/ws/apps/api/secrets.env', 'SETU_CREDENTIALS_KEY')).toMatch(
      KEY_LINE,
    );
    // The manifest is the container files' input, so regenerating them from it
    // keeps the exact member path the run recorded.
    expect(await h.cli(['sync', '--dir', '/app/ws']), h.err.join('\n')).toBe(0);
    expect(h.fs.read('/app/ws/.dockerignore')).toContain('apps/api/secrets.env');
    const after = JSON.parse(h.fs.read('/app/ws/setu.workspace.json')) as {
      members: Array<{ envFilePaths?: readonly string[] }>;
    };
    expect(after.members[0]!.envFilePaths).toEqual(['secrets.env']);
  });

  it('stops until an edited root .dockerignore lists the custom dotenv file', async () => {
    const h = await workspaceMember('secrets.env');
    const ignore = '/app/ws/.dockerignore';
    const write = (text: string) => h.fs.writeFile(ignore, new TextEncoder().encode(text));
    await write(`${h.fs.read(ignore)}*.pem\n`);
    const edited = h.fs.read(ignore);
    for (const extra of [[], ['--dry-run']]) {
      const before = h.fs.projectWrites.length;
      expect(await h.run(['init', '--dir', '/app/ws/apps/api', ...extra])).toBe(1);
      expect(h.err.join('\n')).toContain('Add apps/api/secrets.env as the last line');
      expect(h.fs.projectWrites.length).toBe(before);
    }
    await write(`${edited}apps/api/secrets.env\n`);
    expect(await h.run(['init', '--dir', '/app/ws/apps/api']), h.err.join('\n')).toBe(0);
    expect(h.fs.read(ignore)).toBe(`${edited}apps/api/secrets.env\n`);
  });

  it('dry-runs the workspace record, listing both files and writing nothing', async () => {
    const h = await workspaceMember('secrets.env');
    const manifestBefore = h.fs.read('/app/ws/setu.workspace.json');
    const ignoreBefore = h.fs.read('/app/ws/.dockerignore');
    const writes = h.fs.projectWrites.length;
    expect(await h.run(['init', '--dir', '/app/ws/apps/api', '--dry-run']), h.err.join('\n')).toBe(
      0,
    );
    expect(h.out).toContain('would update /app/ws/setu.workspace.json');
    expect(h.out).toContain('would update /app/ws/.dockerignore');
    expect(h.fs.projectWrites.length).toBe(writes);
    expect(h.fs.read('/app/ws/setu.workspace.json')).toBe(manifestBefore);
    expect(h.fs.read('/app/ws/.dockerignore')).toBe(ignoreBefore);
  });

  it('leaves the manifest and root .dockerignore alone for the generated .env name', async () => {
    const h = await workspaceMember();
    const manifestBefore = h.fs.read('/app/ws/setu.workspace.json');
    const ignoreBefore = h.fs.read('/app/ws/.dockerignore');
    expect(await h.run(['init', '--dir', '/app/ws/apps/api']), h.err.join('\n')).toBe(0);
    expect(h.fs.read('/app/ws/setu.workspace.json')).toBe(manifestBefore);
    expect(h.fs.read('/app/ws/.dockerignore')).toBe(ignoreBefore);
    expect(assigned(h.fs, '/app/ws/apps/api/.env', 'SETU_CREDENTIALS_KEY')).toMatch(KEY_LINE);
  });

  it('does not rewrite a manifest that already records the name', async () => {
    const h = await workspaceMember('secrets.env');
    expect(await h.run(['init', '--dir', '/app/ws/apps/api']), h.err.join('\n')).toBe(0);
    // Make a second init possible: the sealed file and the key line are gone.
    await h.fs.rm('/app/ws/apps/api/config/credentials.json');
    await h.fs.writeFile('/app/ws/apps/api/secrets.env', new TextEncoder().encode('OTHER=kept\n'));
    const writes = h.fs.projectWrites.length;
    expect(await h.run(['init', '--dir', '/app/ws/apps/api']), h.err.join('\n')).toBe(0);
    const second = h.fs.projectWrites.slice(writes);
    expect(second).not.toContain('/app/ws/setu.workspace.json');
    expect(second).not.toContain('/app/ws/.dockerignore');
  });

  it('rolls every workspace edit back when the manifest cannot be written', async () => {
    const h = await workspaceMember('secrets.env');
    const manifestBefore = h.fs.read('/app/ws/setu.workspace.json');
    const ignoreBefore = h.fs.read('/app/ws/.dockerignore');
    const gitignoreBefore = h.fs.read('/app/ws/apps/api/.gitignore');
    refuseRegularFile(h.fs, '/app/ws/setu.workspace.json');
    expect(await h.run(['init', '--dir', '/app/ws/apps/api'])).toBe(1);
    expect(h.err.join('\n')).toContain('not writable');
    expect(h.err.join('\n')).not.toContain('rollback incomplete');
    expect(h.fs.has('/app/ws/apps/api/config/credentials.json')).toBe(false);
    expect(h.fs.has('/app/ws/apps/api/secrets.env')).toBe(false);
    expect(h.fs.has('/app/ws/apps/api/secrets.env.example')).toBe(false);
    expect(h.fs.read('/app/ws/apps/api/.gitignore')).toBe(gitignoreBefore);
    expect(h.fs.read('/app/ws/setu.workspace.json')).toBe(manifestBefore);
    expect(h.fs.read('/app/ws/.dockerignore')).toBe(ignoreBefore);
  });

  it('rolls every workspace edit back when a root container file is refused', async () => {
    const h = await workspaceMember('secrets.env');
    const ignoreBefore = h.fs.read('/app/ws/.dockerignore');
    const manifestBefore = h.fs.read('/app/ws/setu.workspace.json');
    refuseRegularFile(h.fs, '/app/ws/.dockerignore');
    expect(await h.run(['init', '--dir', '/app/ws/apps/api'])).toBe(1);
    expect(h.err.join('\n')).toContain('not writable');
    expect(h.err.join('\n')).not.toContain('rollback incomplete');
    expect(h.fs.read('/app/ws/.dockerignore')).toBe(ignoreBefore);
    expect(h.fs.read('/app/ws/setu.workspace.json')).toBe(manifestBefore);
    expect(h.fs.has('/app/ws/apps/api/config/credentials.json')).toBe(false);
    expect(h.fs.has('/app/ws/apps/api/secrets.env')).toBe(false);
  });
});

describe('setu credentials init with an unreadable workspace manifest', () => {
  it('refuses the real run before writing, naming the manifest and the problem', async () => {
    const h = await workspaceMember('secrets.env');
    await breakManifest(h);
    const before = {
      manifest: h.fs.read('/app/ws/setu.workspace.json'),
      dockerignore: h.fs.read('/app/ws/.dockerignore'),
      config: h.fs.read('/app/ws/apps/api/setu.config.ts'),
      gitignore: h.fs.read('/app/ws/apps/api/.gitignore'),
    };
    const writes = h.fs.projectWrites.length;
    expect(await h.run(['init', '--dir', '/app/ws/apps/api'])).toBe(1);
    const errors = h.err.join('\n');
    expect(errors).toContain('setu.workspace.json');
    expect(errors).toContain('is not a valid workspace manifest');
    expect(keyLines(h.out)).toEqual([]);
    expect(keyLines(h.err)).toEqual([]);
    expect(h.fs.projectWrites.length).toBe(writes);
    expect(h.fs.read('/app/ws/setu.workspace.json')).toBe(before.manifest);
    expect(h.fs.read('/app/ws/.dockerignore')).toBe(before.dockerignore);
    expect(h.fs.read('/app/ws/apps/api/setu.config.ts')).toBe(before.config);
    expect(h.fs.read('/app/ws/apps/api/.gitignore')).toBe(before.gitignore);
    expect(h.fs.has('/app/ws/apps/api/config/credentials.json')).toBe(false);
    expect(h.fs.has('/app/ws/apps/api/secrets.env')).toBe(false);
    expect(h.fs.has('/app/ws/apps/api/secrets.env.example')).toBe(false);
  });

  it('refuses the dry run too', async () => {
    const h = await workspaceMember('secrets.env');
    await breakManifest(h);
    const manifest = h.fs.read('/app/ws/setu.workspace.json');
    const writes = h.fs.projectWrites.length;
    expect(await h.run(['init', '--dir', '/app/ws/apps/api', '--dry-run'])).toBe(1);
    expect(h.err.join('\n')).toContain('setu.workspace.json');
    expect(h.err.join('\n')).toContain('is not a valid workspace manifest');
    expect(h.fs.projectWrites.length).toBe(writes);
    expect(h.fs.read('/app/ws/setu.workspace.json')).toBe(manifest);
    expect(h.out.join('\n')).not.toContain('would ');
  });

  it('runs in a nested project that is not a workspace member', async () => {
    const h = await workspaceMember();
    await breakManifest(h);
    await h.fs.writeFile('/app/ws/tools/x/package.json', new TextEncoder().encode('{}'));
    expect(await h.run(['init', '--dir', '/app/ws/tools/x']), h.err.join('\n')).toBe(0);
    expect(h.fs.has('/app/ws/tools/x/config/credentials.json')).toBe(true);
  });
});

describe.skipIf(typeof process.getuid !== 'function' || process.platform === 'win32')(
  'setu credentials init on the real filesystem',
  () => {
    it('writes the dotenv file owner-only (0600)', async () => {
      const dir = await tempDir({ prefix: 'credentials-mode-' });
      try {
        const fs = withRegularFileReads(createNodeRuntimeServices().fs!);
        await fs.writeFile(joinPath(dir, 'package.json'), new TextEncoder().encode('{}'));
        const out: string[] = [];
        const err: string[] = [];
        expect(
          await runCredentialsCommand(parseArgs(['init']), {
            fs,
            cwd: dir,
            log: (line) => out.push(line),
            error: (line) => err.push(line),
          }),
          err.join('\n'),
        ).toBe(0);
        expect((await stat(joinPath(dir, '.env'))).mode! & 0o777).toBe(0o600);
        // The committed example carries no key: it is created with the ordinary
        // process umask applied, not forced owner-only, so the expected mode is
        // the default creation mode masked by the umask — not a fixed 0600 test.
        expect((await stat(joinPath(dir, '.env.example'))).mode! & 0o777).toBe(
          0o666 & ~process.umask(),
        );
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  },
);
