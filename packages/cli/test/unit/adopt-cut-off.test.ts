import { describe, expect, it } from 'vitest';

import { runCli } from '../../src/cli.ts';
import { ADOPT_RECORD, readAdoptRecord } from '../../src/workspace/adopt-record.ts';
import { splitRootOnlyFields } from '../../src/workspace/root-only-fields.ts';
import type { ICliFileSystem } from '../../src/utils/file-writer.ts';
import { createFakeFs, createRecorder, type FakeFs } from '../fixtures/fake-fs.ts';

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
async function tree(fs: FakeFs, dir = ROOT): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const entry of await fs.readdir(dir)) {
    const path = `${dir}/${entry}`;
    if ((await fs.stat(path)).isDirectory) Object.assign(files, await tree(fs, path));
    else files[path] = fs.read(path);
  }
  return files;
}

/** The same store, where the process is gone after `limit` changes: later calls never answer. */
function killedAfter(fs: FakeFs, limit: number): { fs: ICliFileSystem; killed: Promise<void> } {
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
    'ends in the same workspace wherever a %s run stopped',
    async (runtime) => {
      const seed = await project(runtime);
      const whole = createFakeFs(seed);
      expect((await run(whole, ['adopt'])).code).toBe(0);
      const expected = await tree(whole);
      expect(expected[`${ROOT}/${ADOPT_RECORD}`]).toBeUndefined();

      let limit = 1;
      let resumed = 0;
      for (; ; limit += 1) {
        const fs = createFakeFs(seed);
        const cut = killedAfter(fs, limit);
        const ended = await Promise.race([
          run(cut.fs, ['adopt']).then(() => true),
          cut.killed.then(() => false),
        ]);
        if (ended) break;
        await fs.rm(`${ROOT}/.setu-ts/write.lock`, { recursive: true });
        const again = await run(fs, ['adopt']);
        // Only the lock and the record were left to remove when this one stopped.
        const done = again.err.includes('this IS a workspace');
        expect([limit, done ? 1 : 0]).toEqual([limit, again.code]);
        if (again.out.includes('Put back the files')) resumed += 1;
        const { [`${ROOT}/${ADOPT_RECORD}`]: _record, ...files } = await tree(fs);
        expect(files).toEqual(expected);
      }
      expect(resumed).toBeGreaterThan(30);
    },
    120_000,
  );

  it('keeps what was edited after Git brought the project back', async () => {
    const seed = await project();
    const fs = createFakeFs(seed);
    const cut = killedAfter(fs, 40);
    void run(cut.fs, ['adopt']);
    await cut.killed;
    await fs.rm(`${ROOT}/.setu-ts/write.lock`, { recursive: true });
    const encode = (text: string) => new TextEncoder().encode(text);
    for (const [path, text] of Object.entries(seed)) await fs.writeFile(path, encode(text));
    await fs.writeFile(`${ROOT}/README.md`, encode('# mine\n'));
    const before = await tree(fs);
    const refused = await run(fs, ['adopt']);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain(`delete ${ADOPT_RECORD}`);
    expect(await tree(fs)).toEqual(before);
  });

  it('keeps an edit of a file that had not moved yet', async () => {
    const seed = await project();
    const fs = createFakeFs({
      ...seed,
      [`${ROOT}/${ADOPT_RECORD}`]: JSON.stringify({
        moves: [{ from: 'main.ts', to: 'apps/shop/main.ts' }],
        creates: [],
        originals: { 'main.ts': 'old text' },
      }),
    });
    const refused = await run(fs, ['adopt']);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain('main.ts changed after that');
    expect(fs.read(`${ROOT}/main.ts`)).toBe(seed[`${ROOT}/main.ts`]);
  });

  it.each([['sync'], ['adopt']])(
    'drops the record of a finished conversion in %s',
    async (command) => {
      const fs = createFakeFs(await project());
      await run(fs, ['adopt']);
      await fs.writeFile(`${ROOT}/${ADOPT_RECORD}`, new TextEncoder().encode('{}'));
      await run(fs, [command]);
      expect((await tree(fs))[`${ROOT}/${ADOPT_RECORD}`]).toBeUndefined();
    },
  );

  it('says what a dry run cannot do, and changes nothing', async () => {
    const fs = createFakeFs(await project());
    const cut = killedAfter(fs, 12);
    void run(cut.fs, ['adopt']);
    await cut.killed;
    const before = await tree(fs);
    const dry = await run(fs, ['adopt', '--dry-run']);
    expect(dry.code).toBe(1);
    expect(dry.err).toContain('Run it without --dry-run');
    expect(await tree(fs)).toEqual(before);
  });

  it.each([
    'not JSON',
    'null',
    '{}',
    '{"moves":[{"from":"a"}],"creates":[],"originals":{}}',
    '{"moves":[null],"creates":[],"originals":{}}',
    '{"moves":[],"creates":["../a"],"originals":{}}',
    '{"moves":[],"creates":["/a"],"originals":{}}',
    '{"moves":[],"creates":[],"originals":null}',
    '{"moves":[],"creates":[],"originals":{"a/../../b":""}}',
    '{"moves":[],"creates":[],"originals":{"a":1}}',
  ])('refuses the record %s and leaves the project alone', async (record) => {
    const fs = createFakeFs({ ...(await project()), [`${ROOT}/${ADOPT_RECORD}`]: record });
    const before = await tree(fs);
    const refused = await run(fs, ['adopt']);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain('Restore the project from Git, delete that file');
    expect(await tree(fs)).toEqual(before);
  });

  it('reports a record it cannot look at', async () => {
    const fs = createFakeFs(await project());
    const broken: ICliFileSystem = {
      ...fs,
      stat: (path) =>
        path.endsWith(ADOPT_RECORD) ? Promise.reject(new Error('no access')) : fs.stat(path),
    };
    await expect(readAdoptRecord(broken, ROOT)).rejects.toThrow('no access');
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
  ])('gives the member a PostgreSQL service for %s', async (_label, url, expected) => {
    const fs = createFakeFs({ ...(await project()), [`${ROOT}/.env`]: `DATABASE_URL=${url}\n` });
    expect((await run(fs, ['adopt'])).code).toBe(0);
    expect(fs.read(`${ROOT}/docker/compose.yaml`).includes('shop-postgres')).toBe(expected);
  });
});
