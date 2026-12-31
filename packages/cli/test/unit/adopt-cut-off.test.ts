import { describe, expect, it } from 'vitest';

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createNodeRuntimeServices } from '@setu-ts/runtime';

import { runCli } from '../../src/cli.ts';
import { ADOPT_RECORD, readAdoptRecord } from '../../src/workspace/adopt-record.ts';
import { splitRootOnlyFields } from '../../src/workspace/root-only-fields.ts';
import { withRegularFileReads } from '../../src/utils/node-regular-file.ts';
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

/** Runs with the project on the real disk, in a folder of the given name. */
async function withDisk(
  seed: Record<string, string>,
  name: string,
  use: (disk: { fs: ICliFileSystem; root: string }) => Promise<void>,
): Promise<void> {
  const parent = await mkdtemp(join(tmpdir(), 'adopt-cut-off-'));
  try {
    const root = join(parent, name);
    for (const [path, text] of Object.entries(seed)) {
      const target = join(root, path.slice(ROOT.length));
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, text);
    }
    await use({ fs: withRegularFileReads(createNodeRuntimeServices().fs!), root });
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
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
        expect([limit, done ? 1 : 0, again.err]).toEqual([
          limit,
          again.code,
          done ? again.err : '',
        ]);
        if (again.out.includes('Put back the files')) resumed += 1;
        const { [`${ROOT}/${ADOPT_RECORD}`]: _record, ...files } = await tree(fs);
        expect(files).toEqual(expected);
      }
      expect(resumed).toBeGreaterThan(30);
    },
    120_000,
  );

  it('starts again when some files were in the member before the run', async () => {
    const seed = await project();
    for (const path of ['package.json', 'tsconfig.json', 'main.ts']) {
      seed[`${ROOT}/apps/shop/${path}`] = seed[`${ROOT}/${path}`]!;
      delete seed[`${ROOT}/${path}`];
    }
    const whole = createFakeFs(seed);
    expect(await run(whole, ['adopt'])).toMatchObject({ code: 0, err: '' });
    const expected = await tree(whole);
    let rewritten = 0;
    for (let limit = 1; ; limit += 1) {
      const fs = createFakeFs(seed);
      const cut = killedAfter(fs, limit);
      const ended = await Promise.race([
        run(cut.fs, ['adopt']).then(() => true),
        cut.killed.then(() => false),
      ]);
      if (ended) break;
      await fs.rm(`${ROOT}/.setu-ts/write.lock`, { recursive: true });
      if (fs.has(`${ROOT}/${ADOPT_RECORD}`) && !fs.has(`${ROOT}/setu.workspace.json`)) {
        const record = await readAdoptRecord(fs, ROOT);
        if (record?.written['apps/shop/main.ts'] !== undefined) rewritten += 1;
        const again = await run(fs, ['adopt']);
        expect([limit, again.code, again.err]).toEqual([limit, 0, '']);
        expect(await tree(fs)).toEqual(expected);
      }
    }
    expect(rewritten).toBeGreaterThan(0);
  }, 60_000);

  it('starts again after the run that was putting files back is stopped too', async () => {
    const seed = await project();
    const whole = createFakeFs(seed);
    await run(whole, ['adopt']);
    const expected = await tree(whole);
    const first = createFakeFs(seed);
    const cutFirst = killedAfter(first, 60);
    void run(cutFirst.fs, ['adopt']);
    await cutFirst.killed;
    await first.rm(`${ROOT}/.setu-ts/write.lock`, { recursive: true });
    const stopped = await tree(first);
    let putBack = 0;
    for (let limit = 1; limit <= 70; limit += 1) {
      const fs = createFakeFs(stopped);
      const cut = killedAfter(fs, limit);
      void run(cut.fs, ['adopt']);
      await cut.killed;
      await fs.rm(`${ROOT}/.setu-ts/write.lock`, { recursive: true });
      const again = await run(fs, ['adopt']);
      expect([limit, again.code, again.err]).toEqual([limit, 0, '']);
      if (again.out.includes('Put back the files')) putBack += 1;
      expect(await tree(fs)).toEqual(expected);
    }
    expect(putBack).toBeGreaterThan(30);
  });

  it('takes a project whose files start with a byte order mark', async () => {
    const seed = await project();
    seed[`${ROOT}/main.ts`] = `\uFEFF${seed[`${ROOT}/main.ts`]}`;
    const fs = createFakeFs(seed);
    const cut = killedAfter(fs, 45);
    void run(cut.fs, ['adopt']);
    await cut.killed;
    expect(fs.has(`${ROOT}/apps/shop/main.ts`)).toBe(true);
    await fs.rm(`${ROOT}/.setu-ts/write.lock`, { recursive: true });
    expect(await run(fs, ['adopt'])).toMatchObject({ code: 0, err: '' });
  });

  it.each([
    ['apps/shop/src/controllers/greeting.controller.ts', 'src/controllers/greeting.controller.ts'],
    ['main.ts', 'main.ts'],
  ])('keeps an edit of %s when only %s is back at the root', async (edited, back) => {
    const seed = await project();
    const fs = createFakeFs(seed);
    const cut = killedAfter(fs, 45);
    void run(cut.fs, ['adopt']);
    await cut.killed;
    await fs.rm(`${ROOT}/.setu-ts/write.lock`, { recursive: true });
    const encode = (text: string) => new TextEncoder().encode(text);
    await fs.writeFile(`${ROOT}/${back}`, encode(seed[`${ROOT}/${back}`]!));
    await fs.writeFile(`${ROOT}/${edited}`, encode(`${seed[`${ROOT}/${back}`]}// mine\n`));
    const before = await tree(fs);
    const refused = await run(fs, ['adopt']);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain(`${edited} changed after that`);
    expect(await tree(fs)).toEqual(before);
  });

  it('starts again on a real disk, where files are replaced and renamed', async () => {
    const seed = await project();
    await withDisk(seed, 'shop', async (whole) => {
      expect((await run(whole.fs, ['adopt'], whole.root)).code).toBe(0);
      const expected = await tree(whole.fs, whole.root);
      for (const limit of [10, 25, 40, 50]) {
        await withDisk(seed, 'shop', async ({ fs, root }) => {
          const cut = killedAfter(fs, limit);
          void run(cut.fs, ['adopt'], root);
          await cut.killed;
          await fs.rm(`${root}/.setu-ts/write.lock`, { recursive: true });
          const again = await run(fs, ['adopt'], root);
          expect(again.err).toBe('');
          expect(again.out).toContain('Put back the files');
          expect(Object.values(await tree(fs, root)).sort()).toEqual(
            Object.values(expected).sort(),
          );
        });
      }
    });
  }, 60_000);

  it.each([
    ['two files', ['src/controllers/greeting.controller.ts', 'tsconfig.json']],
    ['main.ts', ['main.ts']],
    ['main.ts and another file', ['main.ts', 'src/controllers/greeting.controller.ts']],
    ['every file', undefined],
  ])('starts again after Git brought back %s', async (_label, names) => {
    const seed = await project();
    const whole = createFakeFs(seed);
    await run(whole, ['adopt']);
    const paths = names?.map((name) => `${ROOT}/${name}`) ?? Object.keys(seed);
    for (const limit of [40, 58]) {
      const fs = createFakeFs(seed);
      const cut = killedAfter(fs, limit);
      void run(cut.fs, ['adopt']);
      await cut.killed;
      await fs.rm(`${ROOT}/.setu-ts/write.lock`, { recursive: true });
      for (const path of paths) await fs.writeFile(path, new TextEncoder().encode(seed[path]!));
      expect(await run(fs, ['adopt'])).toMatchObject({ code: 0, err: '' });
      expect(await tree(fs)).toEqual(await tree(whole));
    }
  });

  it('keeps shortened files after Git brought the project back', async () => {
    const seed = await project();
    const encode = (text: string) => new TextEncoder().encode(text);
    const names = ['README.md', 'tsconfig.json'];
    let compared = 0;
    for (const limit of [30, 40, 50, 58]) {
      const fs = createFakeFs(seed);
      const cut = killedAfter(fs, limit);
      void run(cut.fs, ['adopt']);
      await cut.killed;
      await fs.rm(`${ROOT}/.setu-ts/write.lock`, { recursive: true });
      for (const [path, text] of Object.entries(seed)) await fs.writeFile(path, encode(text));
      const copies = names.map((name) => `${ROOT}/apps/shop/${name}`);
      if (!copies.every((path) => fs.has(path))) continue;
      for (const path of copies) await fs.writeFile(path, encode(fs.read(path).slice(0, -5)));
      const before = await tree(fs);
      expect((await run(fs, ['adopt'])).code).toBe(1);
      expect(await tree(fs)).toEqual(before);
      compared += 1;
    }
    expect(compared).toBeGreaterThan(0);
  });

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

  it.each([['apps/shop/main.ts'], ['apps/shop/package.json'], ['package.json'], ['README.md']])(
    'keeps an edit of %s made after the conversion wrote it',
    async (edited) => {
      const seed = await project();
      const path = `${ROOT}/${edited}`;
      const original = seed[`${ROOT}/${edited.replace('apps/shop/', '')}`];
      for (let limit = 1; ; limit += 1) {
        const fs = createFakeFs(seed);
        const cut = killedAfter(fs, limit);
        const ended = await Promise.race([
          run(cut.fs, ['adopt']).then(() => true),
          cut.killed.then(() => false),
        ]);
        expect(ended).toBe(false);
        if (!fs.has(path) || fs.read(path) === original) continue;
        await fs.rm(`${ROOT}/.setu-ts/write.lock`, { recursive: true });
        await fs.writeFile(path, new TextEncoder().encode(`${fs.read(path)}\n// mine\n`));
        const before = await tree(fs);
        const refused = await run(fs, ['adopt']);
        expect(refused.code).toBe(1);
        expect(refused.err).toContain(`${edited} changed after that`);
        expect(await tree(fs)).toEqual(before);
        // What the message says to do ends in the same workspace.
        await fs.rm(path);
        if (original !== undefined)
          await fs.writeFile(
            `${ROOT}/${edited.replace('apps/shop/', '')}`,
            new TextEncoder().encode(original),
          );
        expect(await run(fs, ['adopt'])).toMatchObject({ code: 0, err: '' });
        const whole = createFakeFs(seed);
        await run(whole, ['adopt']);
        expect(await tree(fs)).toEqual(await tree(whole));
        return;
      }
    },
  );

  it('keeps an edit of a file that had not moved yet', async () => {
    const seed = await project();
    const fs = createFakeFs({
      ...seed,
      [`${ROOT}/${ADOPT_RECORD}`]: JSON.stringify({
        moves: [{ from: 'main.ts', to: 'apps/shop/main.ts' }],
        creates: [],
        originals: { 'main.ts': 'old text' },
        written: {},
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

  const MOVE = { from: 'main.ts', to: 'apps/shop/main.ts' };
  const SUM = 'a'.repeat(64);
  const record = (change: Record<string, unknown>): string =>
    JSON.stringify({ moves: [MOVE], creates: [], originals: {}, written: {}, ...change });
  const move = (from: unknown, to: unknown = `apps/shop/${from}`): string =>
    record({ moves: [MOVE, { from, to }] });

  it.each([
    'not JSON',
    'null',
    '{}',
    record({ moves: null }),
    record({ moves: [] }),
    record({ moves: [null] }),
    record({ creates: null }),
    record({ originals: null }),
    record({ written: null }),
    record({ written: undefined }),
    // A file moves once, to its own path below one member.
    move('a', null),
    move('../a'),
    move('/a'),
    move('a.ts', 'src/a.ts'),
    move('a.ts', 'apps/shop/b.ts'),
    move('a.ts', 'apps/a.ts'),
    move('a.ts', 'apps/other/a.ts'),
    move('main.ts'),
    record({ moves: [{ from: 'a.ts', to: 'apps/shop/src/a.ts' }] }),
    record({ moves: [{ from: 'a.ts', to: 'apps/Shop/a.ts' }] }),
    // Git's own folder, in every spelling a filesystem takes for it.
    ...[
      '.git/config',
      '.GIT/config',
      'src/.git/config',
      '.git./config',
      '.git /config',
      '.git',
      'GIT~1/config',
      '.git::$INDEX_ALLOCATION/config',
      '.g\u200cit/config',
      'src\\.git\\config',
    ].flatMap((path) => [
      move(path),
      record({ creates: [path] }),
      record({ originals: { [path]: '' } }),
      record({ written: { [path]: [SUM] } }),
    ]),
    // A path no conversion writes.
    ...['../a', '/a', 'src/a.ts', '.env', 'apps/other/.gitignore'].flatMap((path) => [
      record({ creates: [path] }),
      record({ originals: { [path]: '' } }),
      record({ written: { [path]: [SUM] } }),
    ]),
    record({ creates: ['README.md', 'README.md'] }),
    record({ originals: { 'main.ts': 1 } }),
    record({ written: { 'main.ts': 1 } }),
    record({ written: { 'main.ts': ['abc'] } }),
    record({ written: { 'main.ts': [1] } }),
  ])('refuses the record %s and leaves the project alone', async (text) => {
    const fs = createFakeFs({ ...(await project()), [`${ROOT}/${ADOPT_RECORD}`]: text });
    const before = await tree(fs);
    const refused = await run(fs, ['adopt']);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain(ADOPT_RECORD);
    expect(refused.err).toContain('Restore the project from Git, delete that file');
    expect(await tree(fs)).toEqual(before);
  });

  it('reads the records these are changed from', async () => {
    const whole = record({
      creates: ['README.md', 'apps/shop/.gitignore'],
      originals: { 'main.ts': '' },
      written: { 'apps/shop/main.ts': [SUM], 'README.md': [SUM] },
    });
    for (const text of [record({}), move('src/a.ts'), whole]) {
      const fs = createFakeFs({ [`${ROOT}/${ADOPT_RECORD}`]: text });
      expect(await readAdoptRecord(fs, ROOT)).toEqual(JSON.parse(text));
    }
  });

  it.each(
    ['node', 'bun', 'deno'].flatMap((runtime) => [
      [runtime, 'rest', []],
      ...['full-stack', 'microservice'].flatMap((template) => [
        [runtime, template, ['--broker', 'kafka']],
        [runtime, template, ['--broker', 'service-bus']],
        [runtime, template, ['--broker', 'redis', '--redis-client', 'node-redis']],
      ]),
    ]) as [string, string, string[]][],
  )('reads every record a %s %s project writes %s', async (runtime, template, flags) => {
    const made = createFakeFs();
    const created = await run(
      made,
      ['new', 'shop', '--template', template, '--runtime', runtime, ...flags],
      '/w',
    );
    expect(created).toMatchObject({ code: 0, err: '' });
    const texts: string[] = [];
    const keep = (path: string, data: Uint8Array): void => {
      if (path.endsWith(ADOPT_RECORD)) texts.push(new TextDecoder().decode(data));
    };
    const { writeRegularFile: _whole, ...fs } = made;
    const adopted = await run(
      {
        ...fs,
        writeFile: (path: string, data: Uint8Array) => {
          keep(path, data);
          return made.writeFile(path, data);
        },
      } as ICliFileSystem,
      ['adopt'],
    );
    expect(adopted).toMatchObject({ code: 0, err: '' });
    expect(texts.length).toBeGreaterThan(5);
    // The last one holds everything the earlier ones do.
    const disk = createFakeFs({ [`${ROOT}/${ADOPT_RECORD}`]: texts.at(-1)! });
    expect(await readAdoptRecord(disk, ROOT)).toEqual(JSON.parse(texts.at(-1)!));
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
