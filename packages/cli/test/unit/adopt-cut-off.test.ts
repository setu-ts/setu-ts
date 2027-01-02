import { parseEnv } from '@setu-ts/common';
import { describe, expect, it } from 'vitest';

import { runCli } from '../../src/cli.ts';
import { splitRootOnlyFields } from '../../src/workspace/root-only-fields.ts';
import type { ICliFileSystem } from '../../src/utils/file-writer.ts';
import { createFakeFs, createRecorder } from '../fixtures/fake-fs.ts';

const ROOT = '/w/shop';

async function run(fs: ICliFileSystem, args: readonly string[], cwd = ROOT) {
  const out = createRecorder();
  const err = createRecorder();
  const code = await runCli([...args], {
    fs,
    cwd,
    now: () => 0,
    log: out.sink,
    error: err.sink,
    portAvailable: () => Promise.resolve(true),
  });
  return { code, out: out.text(), err: err.text() };
}

/** Every file below a directory, with its text. */
async function tree(fs: ICliFileSystem, dir = ROOT): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const entry of await fs.readdir(dir)) {
    const path = `${dir}/${entry}`;
    if ((await fs.stat(path)).isDirectory) Object.assign(files, await tree(fs, path));
    else files[path] = new TextDecoder().decode(await fs.readFile(path));
  }
  return files;
}

/** The same store, where the process is gone after `limit` changes: later calls never answer. */
function killedAfter(
  fs: ICliFileSystem,
  limit: number,
): { fs: ICliFileSystem; killed: Promise<void> } {
  let left = limit;
  let kill = (): void => {};
  const killed = new Promise<void>((resolve) => {
    kill = resolve;
  });
  const changing = new Set(['writeFile', 'writeRegularFile', 'createNewFile', 'renameFile', 'rm']);
  return {
    killed,
    fs: new Proxy(fs, {
      get(target, key) {
        const value: unknown = Reflect.get(target, key);
        if (typeof value !== 'function') return value;
        return (...args: readonly unknown[]): unknown => {
          if (left <= 0) {
            kill();
            return new Promise(() => {});
          }
          if (changing.has(String(key))) left -= 1;
          return value.apply(target, args) as unknown;
        };
      },
    }),
  };
}

async function project(runtime = 'node'): Promise<Record<string, string>> {
  const fs = createFakeFs();
  const made = await run(fs, ['new', 'shop', '--template', 'rest', '--runtime', runtime], '/w');
  expect(made.code).toBe(0);
  return await tree(fs);
}

describe('setu adopt after a run that was killed', () => {
  it.each(['node', 'bun', 'deno'])(
    'loses no file and never calls an unfinished %s conversion a workspace',
    async (runtime) => {
      const seed: Record<string, string> = {
        ...(await project(runtime)),
        [`${ROOT}/.env`]: 'SECRET=mine\n',
      };
      const own = seed[`${ROOT}/package.json`];
      // Fields the root takes over, whichever run moves the manifest.
      if (own !== undefined)
        seed[`${ROOT}/package.json`] = JSON.stringify({
          ...(JSON.parse(own) as Record<string, unknown>),
          overrides: { ms: '2.1.2' },
        });
      const whole = createFakeFs(seed);
      expect((await run(whole, ['adopt'])).code).toBe(0);
      const expected = await tree(whole);

      const seen = { finished: 0, refused: 0, copying: 0, workspace: 0 };
      for (let limit = 1; ; limit += 1) {
        const fs = createFakeFs(seed);
        const cut = killedAfter(fs, limit);
        const ended = await Promise.race([
          run(cut.fs, ['adopt']).then(() => true),
          cut.killed.then(() => false),
        ]);
        if (ended) break;
        await fs.rm(`${ROOT}/.setu-ts/write.lock`, { recursive: true });
        const left = await tree(fs);
        for (const [path, text] of Object.entries(seed)) {
          const member = `${ROOT}/apps/shop${path.slice(ROOT.length)}`;
          // At its old place, at its new one, or rewritten there as a finished run writes it.
          const texts = [left[path], left[member]];
          const kept =
            texts.includes(text) ||
            left[member] === expected[member] ||
            // The manifest is rewritten in two steps; the fields stay in it until the last one.
            (path === `${ROOT}/package.json` &&
              left[member] !== undefined &&
              (JSON.parse(left[member]) as { overrides?: unknown }).overrides !== undefined);
          expect([limit, path, kept]).toEqual([limit, path, true]);
        }

        const again = await run(fs, ['adopt']);
        if (again.code === 0) {
          seen.finished += 1;
          expect(await tree(fs)).toEqual(expected);
          continue;
        }
        expect(await tree(fs)).toEqual(left);
        if (again.err.includes('this IS a workspace')) {
          seen.workspace += 1;
          expect(left).toEqual(expected);
        } else if (again.err.includes('Refusing to overwrite')) {
          // It was copying one of the few files that move before the configuration.
          seen.copying += 1;
          expect(left[`${ROOT}/apps/shop/setu.config.ts`]).toBeUndefined();
        } else {
          seen.refused += 1;
          expect(again.err).toContain('apps/shop/setu.config.ts exists and setu.workspace.json');
          expect(again.err).toContain('Before you restore anything from Git');
        }
      }
      expect(seen.finished).toBeGreaterThan(0);
      expect(seen.refused).toBeGreaterThan(10);
      expect(seen.copying).toBeLessThan(5);
      expect(seen.workspace).toBeGreaterThan(0);
    },
  );

  it('refuses the configuration at both places and changes nothing', async () => {
    const fs = createFakeFs({
      [`${ROOT}/apps/shop/setu.config.ts`]: 'export {};\n',
      [`${ROOT}/apps/shop/.env`]: 'SECRET=mine\n',
      [`${ROOT}/apps/.gitkeep`]: '',
      [`${ROOT}/setu.config.ts`]: 'export {};\n',
    });
    const before = await tree(fs);
    const refused = await run(fs, ['adopt']);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain('an earlier setu adopt was probably killed');
    expect(refused.err).toContain('uncommitted work, from apps/shop/.');
    expect(await tree(fs)).toEqual(before);
  });

  it.each([
    ['the planned name', ['adopt']],
    ['another name', ['adopt', '--name', 'billing']],
    ['--dry-run', ['adopt', '--dry-run']],
  ])(
    'answers not a Setu project for a configuration with no manifest, %s',
    async (_label, args) => {
      const fs = createFakeFs({
        [`${ROOT}/apps/shop/setu.config.ts`]: 'export {};\n',
        [`${ROOT}/apps/shop/.env`]: 'SECRET=mine\n',
        [`${ROOT}/apps/.gitkeep`]: '',
      });
      const before = await tree(fs);
      const refused = await run(fs, args);
      expect(refused.code).toBe(1);
      expect(refused.err).toContain('so this is not a Setu project');
      expect(refused.err).not.toContain('an earlier setu adopt was probably killed');
      expect(await tree(fs)).toEqual(before);
    },
  );

  it('reports a killed run when the configuration and manifest have both moved', async () => {
    const fs = createFakeFs({
      [`${ROOT}/apps/shop/setu.config.ts`]: 'export {};\n',
      [`${ROOT}/apps/shop/package.json`]: '{}\n',
    });
    const refused = await run(fs, ['adopt']);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain('an earlier setu adopt was probably killed');
    expect(refused.err).toContain('apps/shop/setu.config.ts exists');
  });

  it('names every service it could be when the configuration has moved', async () => {
    const fs = createFakeFs({
      [`${ROOT}/apps/billing/setu.config.ts`]: 'export {};\n',
      [`${ROOT}/apps/billing/package.json`]: '{}\n',
      [`${ROOT}/apps/shop/setu.config.ts`]: 'export {};\n',
      [`${ROOT}/apps/shop/package.json`]: '{}\n',
    });
    const refused = await run(fs, ['adopt']);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain('apps/billing/setu.config.ts and apps/shop/setu.config.ts exist');
    expect(refused.err).toContain('from the one of these folders adopt made.');
  });

  it.each(['node', 'deno'])('never splits a %s project between two names', async (runtime) => {
    const seed = await project(runtime);
    const manifest = runtime === 'deno' ? 'deno.json' : 'package.json';
    let refusals = 0;
    for (let limit = 1; ; limit += 1) {
      const fs = createFakeFs(seed);
      const cut = killedAfter(fs, limit);
      await Promise.race([run(cut.fs, ['adopt', '--name', 'first']), cut.killed]);
      await fs.rm(`${ROOT}/.setu-ts/write.lock`, { recursive: true });
      const left = await tree(fs);
      if (left[`${ROOT}/setu.config.ts`] === undefined) break;
      const again = await run(fs, ['adopt']);
      if (left[`${ROOT}/${manifest}`] !== undefined) continue;
      refusals += 1;
      expect(again.code).toBe(1);
      expect(again.err).toContain(`apps/first/${manifest} exists and setu.workspace.json`);
      expect(await tree(fs)).toEqual(left);
    }
    expect(refusals).toBeGreaterThan(0);
  });

  it('finishes a run beside another service that has its own manifest', async () => {
    const { [`${ROOT}/package.json`]: manifest, ...rest } = await project();
    const fs = createFakeFs({
      ...rest,
      [`${ROOT}/apps/shop/package.json`]: manifest!,
      [`${ROOT}/apps/billing/package.json`]: '{}',
    });
    expect((await run(fs, ['adopt'])).code).toBe(0);
  });

  it('converts a project that has another service under apps/', async () => {
    const other = `${ROOT}/apps/billing/setu.config.ts`;
    const fs = createFakeFs({ ...(await project()), [other]: 'export {};\n' });
    expect((await run(fs, ['adopt'])).code).toBe(0);
    expect(fs.read(other)).toBe('export {};\n');
  });

  it('refuses a folder that is not a Setu project, with or without apps/', async () => {
    for (const files of [
      { [`${ROOT}/a.txt`]: '' },
      { [`${ROOT}/apps/web/index.html`]: '' },
      { [`${ROOT}/apps`]: '' },
    ]) {
      const refused = await run(createFakeFs(files), ['adopt']);
      expect(refused.code).toBe(1);
      expect(refused.err).toContain('so this is not a Setu project');
    }
  });

  it('converts beside a self-pointing link under apps/', async () => {
    const fs = createFakeFs({
      ...(await project()),
      [`${ROOT}/apps/self`]: '',
    });
    const loop: ICliFileSystem = {
      ...fs,
      stat: (path) =>
        path === `${ROOT}/apps/self`
          ? Promise.reject(
              Object.assign(new Error('ELOOP: too many levels of symbolic links'), {
                code: 'ELOOP',
              }),
            )
          : fs.stat(path),
    };
    expect((await run(loop, ['adopt'])).code).toBe(0);
  });

  it('names the secrets of the adopted member without giving them a value', async () => {
    const seed = await project();
    delete seed[`${ROOT}/.env.example`];
    const fs = createFakeFs({
      ...seed,
      [`${ROOT}/.env.example`]: 'SESSION_SECRET=\nTRUSTED_PROXIES=\nPORT=3000\n',
    });
    expect((await run(fs, ['adopt'])).code).toBe(0);
    const secrets = fs.read(`${ROOT}/k8s/secrets/shop/.env`)!;
    expect(secrets).toContain('\n# SESSION_SECRET=\n# TRUSTED_PROXIES=\n');
    // A deploy counts an entry without a value as given, so there must be none.
    expect(parseEnv(secrets)).toEqual({});
    expect(fs.has(`${ROOT}/k8s/secrets/.gitignore`)).toBe(false);
  });

  it('keeps the secrets folder out of Git when the project ignores only its own /.env', async () => {
    const seed = await project();
    delete seed[`${ROOT}/.env.example`];
    delete seed[`${ROOT}/.gitignore`];
    const fs = createFakeFs({
      ...seed,
      [`${ROOT}/.env.example`]: 'SESSION_SECRET=\n',
      [`${ROOT}/.gitignore`]: '/.env\n',
    });
    expect((await run(fs, ['adopt'])).code).toBe(0);
    expect(fs.read(`${ROOT}/.gitignore`)).toBe('/.env\n');
    expect(fs.read(`${ROOT}/k8s/secrets/.gitignore`)).toContain('\n*\n');
  });

  it('writes no operator secrets file when the example declares no empty names', async () => {
    const seed = await project();
    delete seed[`${ROOT}/.env.example`];
    const fs = createFakeFs({ ...seed, [`${ROOT}/.env.example`]: 'PORT=3000\n' });
    expect((await run(fs, ['adopt'])).code).toBe(0);
    expect(fs.has(`${ROOT}/k8s/secrets/shop/.env`)).toBe(false);
  });

  it('reports a member it cannot look at', async () => {
    const fs = createFakeFs(await project());
    const broken: ICliFileSystem = {
      ...fs,
      stat: (path) =>
        path.endsWith('apps/shop/setu.config.ts')
          ? Promise.reject(new Error('no access'))
          : fs.stat(path),
    };
    const refused = await run(broken, ['adopt']);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain('no access');
  });
});

describe('the package.json fields only a workspace root may say', () => {
  it('move to the root, and the output says so', async () => {
    const seed = await project();
    const own = JSON.parse(seed[`${ROOT}/package.json`]!);
    const fields = { overrides: { ms: '2.1.2' }, allowScripts: { esbuild: true } };
    const fs = createFakeFs({
      ...seed,
      [`${ROOT}/package.json`]: JSON.stringify({ ...own, ...fields }),
    });
    const line =
      'overrides and allowScripts to the root package.json: the package manager reads them only there';
    expect((await run(fs, ['adopt', '--dry-run'])).out).toContain(`would move ${line}`);
    const adopted = await run(fs, ['adopt']);
    expect(adopted.code).toBe(0);
    expect(adopted.out).toContain(`moved ${line}`);
    expect(JSON.parse(fs.read(`${ROOT}/package.json`))).toMatchObject({
      workspaces: ['apps/*', 'libs/*'],
      ...fields,
    });
    const member = JSON.parse(fs.read(`${ROOT}/apps/shop/package.json`));
    expect(member.overrides).toBeUndefined();
    expect(member.allowScripts).toBeUndefined();
    expect(member.dependencies).toEqual(own.dependencies);
  });

  it('write a $name version out, because the root has no such dependency', () => {
    const manifest = {
      dependencies: { ms: '2.1.2' },
      overrides: { ms: '$ms', debug: { ms: '$ms', other: '$gone' } },
    };
    expect(splitRootOnlyFields(manifest, 'node')).toEqual({
      fields: { overrides: { ms: '2.1.2', debug: { ms: '2.1.2', other: '$gone' } } },
      member: { dependencies: { ms: '2.1.2' } },
    });
  });

  it('are the ones of the project package manager', () => {
    const manifest = {
      overrides: { ms: '2.1.2' },
      resolutions: { ms: '2.1.2' },
      trustedDependencies: ['esbuild'],
      allowScripts: { esbuild: true },
    };
    expect(Object.keys(splitRootOnlyFields(manifest, 'node').fields)).toEqual([
      'overrides',
      'allowScripts',
    ]);
    expect(splitRootOnlyFields(manifest, 'bun').fields).toEqual({
      overrides: { ms: '2.1.2' },
      resolutions: { ms: '2.1.2' },
      trustedDependencies: ['esbuild'],
    });
    expect(splitRootOnlyFields(manifest, 'deno').fields).toEqual({});
  });
});

describe('what setu adopt carries to the member', () => {
  it('ignores the folders a build and a test run write there', async () => {
    const fs = createFakeFs(await project());
    expect((await run(fs, ['adopt'])).code).toBe(0);
    const rules = fs.read(`${ROOT}/apps/shop/.gitignore`).split('\n');
    expect(rules).toEqual(expect.arrayContaining(['/dist/', '/coverage/']));
  });

  it.each([
    ['the address setu add writes', 'postgresql://postgres:postgres@127.0.0.1:5432/app', true],
    ['another address', 'postgresql://me@db.example.com/shop', false],
    [
      'the address of the last line when there are two',
      'postgresql://postgres:postgres@127.0.0.1:5432/app\nDATABASE_URL=postgresql://me@db.example.com/shop',
      false,
    ],
    ['a file that cannot be parsed', '"open', false],
  ])('gives the member a PostgreSQL service for %s', async (_label, url, expected) => {
    const fs = createFakeFs({ ...(await project()), [`${ROOT}/.env`]: `DATABASE_URL=${url}\n` });
    expect((await run(fs, ['adopt'])).code).toBe(0);
    expect(fs.read(`${ROOT}/docker/compose.yaml`).includes('shop-postgres')).toBe(expected);
  });

  it('takes the address from the dotenv file the application reads first', async () => {
    const seed = await project();
    const config = `${ROOT}/setu.config.ts`;
    const fs = createFakeFs({
      ...seed,
      [config]: seed[config]!.replace(
        "envFilePath: '.env'",
        "envFilePath: ['.env.shared', '.env']",
      ),
      [`${ROOT}/.env.shared`]: 'DATABASE_URL=postgresql://me@db.example.com/shop\n',
      [`${ROOT}/.env`]: 'DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/app\n',
    });
    expect((await run(fs, ['adopt'])).code).toBe(0);
    expect(fs.read(`${ROOT}/docker/compose.yaml`)).not.toContain('shop-postgres');
  });
});
