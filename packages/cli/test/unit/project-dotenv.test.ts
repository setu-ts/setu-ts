/**
 * The dotenv loading plugin commands boot against: which files the
 * configuration's declaration selects, in which order, what the precedence
 * rule decides, and the lines an unreadable declaration, an unreadable
 * configuration or an unreadable dotenv file produce.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createFakeFs, createRecorder } from '../fixtures/fake-fs.ts';
import { isFileSystemFailure } from '../../src/utils/filesystem-errors.ts';
import { loadProjectDotenv } from '../../src/utils/project-dotenv.ts';

const CONFIG = '/app/setu.config.ts';

/** The stderr line for a declaration the CLI cannot read, whatever the cause. */
const UNREADABLE_LINE =
  'Cannot read the envFilePath declaration from /app/setu.config.ts; no dotenv file was loaded.';

/** A configuration that declares no `envFilePath`. */
const CONFIG_ABSENT = [
  "import { createApplication } from '@setu-ts/kernel';",
  'export function createApp() { return createApplication({}); }',
].join('\n');

/** A configuration declaring two dotenv files, in that order. */
const CONFIG_TWO_PATHS = [
  "import { createApplication } from '@setu-ts/kernel';",
  "import { ConfigPlugin } from '@setu-ts/config-plugin';",
  'export function createApp() {',
  '  return createApplication({',
  "    plugins: [ConfigPlugin({ envFilePath: ['first.env', 'second.env'], envFileOptional: true })],",
  '  });',
  '}',
  '',
].join('\n');

/** A configuration whose `envFilePath` is a variable: unreadable by design. */
const CONFIG_UNREADABLE = [
  "import { createApplication } from '@setu-ts/kernel';",
  "import { ConfigPlugin } from '@setu-ts/config-plugin';",
  'const chosen = pickEnvFile();',
  'export function createApp() {',
  '  return createApplication({ plugins: [ConfigPlugin({ envFilePath: chosen })] });',
  '}',
  '',
].join('\n');

/** A Node project: a `start` script that is not Bun's. */
const NODE_PROJECT: Readonly<Record<string, string>> = {
  '/app/package.json': '{"scripts":{"start":"node dist/main.js"}}',
};

/** A Bun project: a `start` script beginning with `bun`. */
const BUN_PROJECT: Readonly<Record<string, string>> = {
  '/app/package.json': '{"scripts":{"start":"bun run src/main.ts"}}',
};

/** A Deno project: its manifest decides the runtime. */
const DENO_PROJECT: Readonly<Record<string, string>> = {
  '/app/deno.json': '{"nodeModulesDir":"auto"}',
};

/** A Cloudflare Workers project: the Wrangler config decides the runtime. */
const WORKERS_PROJECT: Readonly<Record<string, string>> = {
  '/app/wrangler.toml': 'name = "app"',
};

/** Every seeded dotenv file assigns FROM and SHARED, so the merged record names the winner. */
const DOTENV_FILES: Readonly<Record<string, string>> = {
  '/app/.env': 'FROM=dotenv-env\n',
  '/app/first.env': 'FROM=first-env\nSHARED=from-first\nFIRST_ONLY=first\n',
  '/app/second.env': 'FROM=second-env\nSHARED=from-second\nSECOND_ONLY=second\n',
};

/** One row of the selection table: the files on disk, and what must land in the record. */
interface DotenvRow {
  readonly name: string;
  readonly files: Readonly<Record<string, string>>;
  /** The exact record contents after the run. */
  readonly env: Readonly<Record<string, string>>;
  /** The exact stderr lines; empty unless stated. */
  readonly stderr?: readonly string[];
}

const DOTENV_ROWS: readonly DotenvRow[] = [
  {
    // Wrangler owns `.dev.vars`: a Workers project reads nothing, even with
    // declared files present on disk.
    name: 'a Workers project reads none',
    files: { ...WORKERS_PROJECT, [CONFIG]: CONFIG_TWO_PATHS, ...DOTENV_FILES },
    env: {},
  },
  {
    name: 'Node with no declaration reads .env',
    files: { ...NODE_PROJECT, [CONFIG]: CONFIG_ABSENT, ...DOTENV_FILES },
    env: { FROM: 'dotenv-env' },
  },
  {
    name: 'Bun with no declaration reads .env',
    files: { ...BUN_PROJECT, [CONFIG]: CONFIG_ABSENT, ...DOTENV_FILES },
    env: { FROM: 'dotenv-env' },
  },
  {
    name: 'Deno with no declaration reads nothing',
    files: { ...DENO_PROJECT, [CONFIG]: CONFIG_ABSENT, ...DOTENV_FILES },
    env: {},
  },
  {
    // Every file assigns FROM and SHARED, so the record proves the ORDER:
    // first-env wins over second-env, and the second file's own key is added.
    name: 'a declared envFilePath reads every path in the declared order',
    files: { ...NODE_PROJECT, [CONFIG]: CONFIG_TWO_PATHS, ...DOTENV_FILES },
    env: {
      FROM: 'first-env',
      SHARED: 'from-first',
      FIRST_ONLY: 'first',
      SECOND_ONLY: 'second',
    },
  },
  {
    name: 'no configuration text falls back to .env on Node',
    files: { ...NODE_PROJECT, ...DOTENV_FILES },
    env: { FROM: 'dotenv-env' },
  },
  {
    name: 'a file with no application reads nothing and says so once',
    files: {
      ...NODE_PROJECT,
      [CONFIG]: 'export function createApp() { return null; }',
      ...DOTENV_FILES,
    },
    env: {},
    stderr: [UNREADABLE_LINE],
  },
  {
    name: 'an unreadable declaration reads nothing and says so once',
    files: { ...NODE_PROJECT, [CONFIG]: CONFIG_UNREADABLE },
    env: {},
    stderr: [UNREADABLE_LINE],
  },
];

/**
 * Runs the loader against a fake project and a plain environment record.
 *
 * @param files - The fake project's files
 * @param env - The record the values land in, pre-set keys included
 * @returns The record after the run and the stderr lines
 */
async function runCase(
  files: Readonly<Record<string, string>>,
  env: Record<string, string | undefined> = {},
): Promise<{
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stderr: readonly string[];
}> {
  const fs = createFakeFs(files);
  const err = createRecorder();
  await loadProjectDotenv({ fs, error: err.sink, env }, '/app', undefined);
  return { env, stderr: err.lines };
}

describe('dotenv selection', () => {
  for (const row of DOTENV_ROWS) {
    it(row.name, async () => {
      const { env, stderr } = await runCase(row.files);
      expect(env).toEqual({ ...row.env });
      expect(stderr).toEqual([...(row.stderr ?? [])]);
    });
  }

  it('skips a declared file the project has not created', async () => {
    // The first declared file is absent, the second is there: the skip keeps
    // the order and continues with what remains.
    const twoFiles = await runCase({
      ...NODE_PROJECT,
      [CONFIG]: CONFIG_TWO_PATHS,
      '/app/second.env': DOTENV_FILES['/app/second.env']!,
    });
    expect(twoFiles.env).toEqual({
      FROM: 'second-env',
      SHARED: 'from-second',
      SECOND_ONLY: 'second',
    });
    expect(twoFiles.stderr).toEqual([]);
    // The `.env` convention skips too: a fresh clone has no dotenv file.
    const noDotenv = await runCase({ ...NODE_PROJECT, [CONFIG]: CONFIG_ABSENT });
    expect(noDotenv.env).toEqual({});
    expect(noDotenv.stderr).toEqual([]);
  });

  it('skips a dotenv file a bounded-reader refusal rejects, and reads the next declared file', async () => {
    // Each row is one shape the bounded regular-file reader refuses, as the
    // production wiring (`withRegularFileReads`) rejects it: a link, a file
    // over 1 MiB, bytes that are not UTF-8. None carries an errno code, so
    // none is a filesystem failure — the refusal is that file's alone: one
    // line names it, the values behind it are not loaded, and the declared
    // order continues, the second file's values proving the run went on.
    const refusals: readonly Error[] = [
      new Error('/app/first.env: is a symbolic link; Setu does not read through links'),
      new Error('/app/first.env: expected a regular file at most 1 MiB'),
      Object.assign(new TypeError('The encoded data is not valid to decode'), {
        code: 'ERR_ENCODING_INVALID_ENCODED_DATA',
      }),
    ];
    for (const refusal of refusals) {
      const fs = createFakeFs({ ...NODE_PROJECT, [CONFIG]: CONFIG_TWO_PATHS, ...DOTENV_FILES });
      fs.readRegularFile = (path) =>
        path === '/app/first.env'
          ? Promise.reject(refusal)
          : Promise.resolve(new TextEncoder().encode(fs.read(path)));
      const err = createRecorder();
      const env: Record<string, string | undefined> = {};
      await loadProjectDotenv({ fs, error: err.sink, env }, '/app', undefined);
      expect(err.lines, refusal.message).toEqual([
        'Cannot read the dotenv file /app/first.env; it was not loaded.',
      ]);
      expect(env, refusal.message).toEqual({
        FROM: 'second-env',
        SHARED: 'from-second',
        SECOND_ONLY: 'second',
      });
    }
  });

  it('propagates a stat failure that is not a missing path', async () => {
    // An errno failure, matched by code and never by message text, is the
    // environment's and not the bounded reader's refusal class: it propagates,
    // as every other filesystem failure does.
    const fs = createFakeFs({ ...NODE_PROJECT, [CONFIG]: CONFIG_ABSENT });
    const stat = fs.stat.bind(fs);
    fs.stat = (path) => {
      if (path === '/app/.env') {
        return Promise.reject(
          Object.assign(new Error('EACCES: permission denied, stat'), { code: 'EACCES' }),
        );
      }
      return stat(path);
    };
    const err = createRecorder();
    await expect(
      loadProjectDotenv({ fs, error: err.sink, env: {} }, '/app', undefined),
    ).rejects.toThrow('EACCES');
  });

  it('propagates a resolution failure that carries an errno code', async () => {
    // The containment check resolves the declared path before it is read, and
    // a non-missing `realPath` failure — a directory without search
    // permission, EACCES for one — arrives wrapped in the path-escape
    // refusal, which carries no errno code of its own. The wrapped error is
    // the environment's: the command must refuse, exactly as it did before
    // the containment check existed, rather than boot without the values it
    // could not read. Only a path that really resolves outside the project is
    // skipped with the one-line warning.
    const fs = createFakeFs({ ...NODE_PROJECT, [CONFIG]: CONFIG_ABSENT, ...DOTENV_FILES });
    // The fixture always defines `realPath`; the interface carries it optional
    // for filesystems that cannot resolve links.
    const realPath = fs.realPath!.bind(fs);
    fs.realPath = (path: string) =>
      path === '/app/.env'
        ? Promise.reject(
            Object.assign(new Error('EACCES: permission denied, realpath'), { code: 'EACCES' }),
          )
        : realPath(path);
    const err = createRecorder();
    const thrown = await loadProjectDotenv(
      { fs, error: err.sink, env: {} },
      '/app',
      undefined,
    ).then(
      () => undefined,
      (cause: unknown) => cause,
    );
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toContain('EACCES');
    // The ORIGINAL errno error propagates, exactly as it did before the
    // containment check existed — the wrapper around it is not thrown on.
    expect(isFileSystemFailure(thrown)).toBe(true);
    // Nothing was reported: the refusal is the thrown failure, not a warning.
    expect(err.lines).toEqual([]);
  });

  it('skips a looping dotenv link with one line instead of stopping the command', async () => {
    // `.env -> .env` fails `realPath` with ELOOP before the bounded reader is
    // reached. That is a symbolic link the loader refuses, so the file is
    // named once and skipped, exactly as the reader's own link refusal is.
    const fs = createFakeFs({ ...NODE_PROJECT, [CONFIG]: CONFIG_ABSENT, ...DOTENV_FILES });
    const realPath = fs.realPath!.bind(fs);
    fs.realPath = (path: string) =>
      path === '/app/.env'
        ? Promise.reject(
            Object.assign(new Error('ELOOP: too many symbolic links encountered, realpath'), {
              code: 'ELOOP',
            }),
          )
        : realPath(path);
    const err = createRecorder();
    const env: Record<string, string | undefined> = {};
    await loadProjectDotenv({ fs, error: err.sink, env }, '/app', undefined);
    expect(err.lines).toHaveLength(1);
    expect(err.lines[0]).toContain('/app/.env');
    expect(err.lines[0]).not.toContain('ELOOP');
    expect(Object.keys(env)).toEqual([]);
  });

  it('keeps a set key, lets the first file win, and adds a key only the second file has', async () => {
    // The shell set SHARED before either file was read.
    const { env } = await runCase(
      { ...NODE_PROJECT, [CONFIG]: CONFIG_TWO_PATHS, ...DOTENV_FILES },
      { SHARED: 'shell-value' },
    );
    expect(env['SHARED']).toBe('shell-value');
    expect(env['FROM']).toBe('first-env');
    expect(env['FIRST_ONLY']).toBe('first');
    expect(env['SECOND_ONLY']).toBe('second');
  });

  it('reports an unreadable configuration as an unknown declaration, without refusing', async () => {
    // The CLI's bounded reader refuses what `loadApp` accepts; the loader
    // prints one line and reads nothing, so boot continues as before.
    const fs = createFakeFs({ ...NODE_PROJECT, [CONFIG]: CONFIG_ABSENT, ...DOTENV_FILES });
    fs.readRegularFile = () =>
      Promise.reject(
        new Error('/app/setu.config.ts: is a symbolic link; Setu does not read through links'),
      );
    const err = createRecorder();
    const env: Record<string, string | undefined> = {};
    await loadProjectDotenv({ fs, error: err.sink, env }, '/app', undefined);
    expect(err.lines).toEqual([UNREADABLE_LINE]);
    expect(env).toEqual({});
  });

  it('propagates an errno failure while reading the configuration', async () => {
    // An unreadable configuration (EACCES on the read, for one) is the
    // environment's, not the bounded reader's refusal class: the command
    // refuses — the same rule the declared-file reads follow — rather than
    // booting silently without the declaration's values.
    const fs = createFakeFs({ ...NODE_PROJECT, [CONFIG]: CONFIG_ABSENT, ...DOTENV_FILES });
    const readFile = fs.readFile.bind(fs);
    fs.readFile = (path: string) =>
      path === CONFIG
        ? Promise.reject(
            Object.assign(new Error('EACCES: permission denied, read'), { code: 'EACCES' }),
          )
        : readFile(path);
    const err = createRecorder();
    const thrown = await loadProjectDotenv(
      { fs, error: err.sink, env: {} },
      '/app',
      undefined,
    ).then(
      () => undefined,
      (cause: unknown) => cause,
    );
    expect(isFileSystemFailure(thrown)).toBe(true);
    expect((thrown as Error).message).toContain('EACCES');
    expect(err.lines).toEqual([]);
  });
});

describe('the real process.env', () => {
  const workspace = fileURLToPath(new URL('../../../../', import.meta.url));
  const usedKeys = ['GAP5_PRESET', 'GAP5_FIRST', 'GAP5_SHARED', 'GAP5_SECOND'] as const;
  let dir: string | undefined;
  const saved = new Map<string, string | undefined>();

  beforeEach(() => {
    // A shell that exports one of the probe keys would win the precedence
    // rule over every file, so each key starts unset whatever the
    // environment carried in.
    for (const key of usedKeys) {
      saved.set(key, process.env[key]);
      delete process.env[key];
    }
  });

  afterEach(async () => {
    for (const key of usedKeys) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    saved.clear();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
      dir = undefined;
    }
  });

  it('keeps a pre-set variable, lets the first file win, and adds the second file', async () => {
    await mkdir(`${workspace}.tmp`, { recursive: true });
    dir = await mkdtemp(`${workspace}.tmp/project-dotenv-real-`);
    const first = 'GAP5_PRESET=from-first\nGAP5_FIRST=first-value\nGAP5_SHARED=from-first\n';
    const second = 'GAP5_PRESET=from-second\nGAP5_SHARED=from-second\nGAP5_SECOND=second-value\n';
    await writeFile(`${dir}/first.env`, first);
    await writeFile(`${dir}/second.env`, second);
    // A variable already set in the shell wins over every file.
    process.env['GAP5_PRESET'] = 'shell-value';
    // The loader reads the configuration and the files through deps.fs; the
    // fixture mirrors the real files so both views agree. No env record:
    // the default — `process.env` — is what runs here.
    const fs = createFakeFs({
      [`${dir}/setu.config.ts`]: CONFIG_TWO_PATHS,
      [`${dir}/first.env`]: first,
      [`${dir}/second.env`]: second,
    });
    const err = createRecorder();
    await loadProjectDotenv({ fs, error: err.sink }, dir, undefined);
    expect(err.lines).toEqual([]);
    expect(process.env['GAP5_PRESET']).toBe('shell-value');
    expect(process.env['GAP5_FIRST']).toBe('first-value');
    // The first file to assign a variable holds it.
    expect(process.env['GAP5_SHARED']).toBe('from-first');
    expect(process.env['GAP5_SECOND']).toBe('second-value');
  });
});
