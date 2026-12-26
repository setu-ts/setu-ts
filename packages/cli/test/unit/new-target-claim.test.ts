import { describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import { runCli, type CliDependencies } from '../../src/cli.ts';
import { withNewTarget } from '../../src/utils/new-target.ts';
import { VERSION } from '../../src/version.ts';
import { createFakeFs, createRecorder, type FakeFs } from '../fixtures/fake-fs.ts';

const LOCK = '/work/app/.setu-ts/write.lock';
const repository = new URL('../../../../', import.meta.url);

/** The two ways a project is created, which share the claim. */
const COMMANDS = [
  ['new', 'app', '--template', 'rest'],
  ['new', 'app', '--example', 'minimal'],
] as const;

function harness(fs: FakeFs = createFakeFs()) {
  const err = createRecorder();
  const run = (argv: readonly string[], extra: Partial<CliDependencies> = {}) =>
    runCli(argv, {
      fs,
      cwd: '/work',
      now: () => 0,
      log: () => {},
      error: err.sink,
      fetch: async (input) =>
        new Response(await readFile(new URL(String(input).split(`/v${VERSION}/`)[1]!, repository))),
      ...extra,
    });
  return { fs, err, run };
}

describe('the folder a new project is written in', () => {
  for (const argv of COMMANDS) {
    const name = argv[2];

    it(`${name}: is claimed while it is written, and keeps no trace of the claim`, async () => {
      const h = harness();
      let held = 0;
      const fs = {
        ...h.fs,
        writeFile: async (path: string, data: Uint8Array) => {
          if (!path.startsWith(LOCK)) {
            expect((await h.fs.stat(LOCK)).isDirectory, path).toBe(true);
            held++;
          }
          return h.fs.writeFile(path, data);
        },
      };
      expect(await h.run(argv, { fs }), h.err.text()).toBe(0);
      expect(held).toBeGreaterThan(5);
      await expect(h.fs.stat('/work/app/.setu-ts')).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it(`${name}: goes to one of two runs that both found it free`, async () => {
      const h = harness();
      // Neither run may create the folder before both have checked it.
      let checks = 0;
      let release!: () => void;
      const both = new Promise<void>((resolve) => (release = resolve));
      const fs = {
        ...h.fs,
        mkdir: async (path: string, options?: { recursive?: boolean }) => {
          if (path === '/work/app' && ++checks <= 2) {
            if (checks === 2) release();
            await both;
          }
          return h.fs.mkdir(path, options);
        },
      };
      const codes = await Promise.all([h.run(argv, { fs }), h.run(argv, { fs })]);
      expect([...codes].sort(), h.err.text()).toEqual([0, 1]);
      expect(h.err.text()).toMatch(/is changing this project|already exists and is not empty/);
      // One run's files, each written once.
      expect(new Set(h.fs.projectWrites).size).toBe(h.fs.projectWrites.length);
    });

    it(`${name}: is refused when another run filled it between the check and the claim`, async () => {
      const h = harness();
      const fs = {
        ...h.fs,
        mkdir: async (path: string, options?: { recursive?: boolean }) => {
          if (path === LOCK)
            await h.fs.writeFile('/work/app/main.ts', new TextEncoder().encode('theirs'));
          return h.fs.mkdir(path, options);
        },
      };
      expect(await h.run(argv, { fs })).toBe(1);
      expect(h.err.text()).toContain('/work/app already exists and is not empty (1 entries)');
      expect(h.fs.read('/work/app/main.ts')).toBe('theirs');
      expect(h.fs.projectWrites).toEqual(['/work/app/main.ts']);
      await expect(h.fs.stat('/work/app/.setu-ts')).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it(`${name}: ignores the empty folder a deleted lock leaves`, async () => {
      const h = harness();
      await h.fs.mkdir('/work/app/.setu-ts', { recursive: true });
      expect(await h.run(argv), h.err.text()).toBe(0);
      // What a killed run wrote is called that, once its lock is deleted.
      const main = h.fs.read('/work/app/main.ts');
      const killed = harness(createFakeFs({ '/work/app/main.ts': main }));
      await killed.fs.mkdir('/work/app/.setu-ts', { recursive: true });
      expect(await killed.run(argv)).toBe(1);
      expect(killed.err.text()).toContain('is not empty (1 entries)');
      if (name === '--template') expect(killed.err.text()).toContain('delete /work/app');
    });

    for (const dry of [false, true])
      it(`${name}: names a held lock before calling the folder not empty, dry run ${dry}`, async () => {
        const owner = JSON.stringify({ pid: 321, command: 'new' });
        const h = harness(createFakeFs({ [`${LOCK}/owner.json`]: owner }));
        const flags = dry ? [...argv, '--dry-run'] : argv;
        const prefix = dry ? 'WOULD REFUSE: ' : '';
        expect(await h.run(flags, { isProcessAlive: () => true })).toBe(1);
        expect(h.err.lines).toEqual([
          `${prefix}Another setu command (new, pid 321) is changing this project; run this again when it finishes.`,
          `${prefix}If no setu command is running, delete ${LOCK} and run this again.`,
        ]);
        expect(await h.run(flags, { isProcessAlive: () => false })).toBe(1);
        expect(h.err.text()).toContain(
          `A setu command (new, pid 321) that is no longer running may have left ${LOCK}.`,
        );
        expect(h.fs.writes).toEqual([]);
      });

    it(`${name}: leaves no folder behind when the write fails, and keeps one that was there`, async () => {
      for (const existing of [false, true]) {
        const h = harness();
        if (existing) await h.fs.mkdir('/work/app');
        const fs = {
          ...h.fs,
          writeFile: (path: string, data: Uint8Array) =>
            path.startsWith(LOCK)
              ? h.fs.writeFile(path, data)
              : Promise.reject(new Error('disk full')),
        };
        expect(await h.run([...argv, '--dir', existing ? '.' : 'deep/er'], { fs })).toBe(1);
        expect(h.err.text()).toContain('disk full');
        if (existing) expect(await h.fs.readdir('/work/app')).toEqual([]);
        else await expect(h.fs.stat('/work/deep')).rejects.toMatchObject({ code: 'ENOENT' });
      }
    });

    it(`${name}: a dry run creates nothing`, async () => {
      const h = harness();
      expect(await h.run([...argv, '--dry-run'])).toBe(0);
      expect(h.fs.mkdirs).toEqual([]);
      expect(h.fs.writes).toEqual([]);
    });
  }

  it('is named when it cannot be created, and the parents this run made are removed', async () => {
    const h = harness();
    const fs = {
      ...h.fs,
      mkdir: (path: string, options?: { recursive?: boolean }) =>
        path === '/work/a/app' ? Promise.reject(new Error('EACCES')) : h.fs.mkdir(path, options),
    };
    expect(await h.run(['new', 'app', '--dir', 'a'], { fs })).toBe(1);
    expect(h.err.lines).toEqual(['Cannot create /work/a/app: EACCES']);
    await expect(h.fs.stat('/work/a')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('reports a parent or a folder it cannot read, and passes other failures through', async () => {
    const h = harness();
    const deps = { fs: h.fs, error: h.err.sink };
    const write = () => Promise.resolve(0);
    const unreadable = { ...h.fs, stat: () => Promise.reject('EIO') };
    expect(await withNewTarget({ ...deps, fs: unreadable }, '/work/app', write)).toBe(1);
    expect(h.err.lines).toEqual(['Cannot create /work/app: EIO']);
    const unlisted = { ...h.fs, readdir: () => Promise.reject(new Error('EIO')) };
    expect(await withNewTarget({ ...deps, fs: unlisted }, '/work/app', write)).toBe(1);
    expect(h.err.lines.at(-1)).toBe('Cannot inspect /work/app: EIO');
    const failure = new Error('callback failed');
    await expect(withNewTarget(deps, '/work/app', () => Promise.reject(failure))).rejects.toBe(
      failure,
    );
    await expect(h.fs.stat('/work/app')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('is not claimed twice when another run creates it first', async () => {
    const h = harness();
    let raced = false;
    const fs = {
      ...h.fs,
      mkdir: async (path: string, options?: { recursive?: boolean }) => {
        if (path === '/work/app' && !raced) {
          raced = true;
          await h.fs.mkdir(path);
        }
        return h.fs.mkdir(path, options);
      },
    };
    expect(
      await withNewTarget({ fs, error: h.err.sink }, '/work/app', () => Promise.resolve(1)),
    ).toBe(1);
    // Not created by this run, so not removed by it.
    expect((await h.fs.stat('/work/app')).isDirectory).toBe(true);
  });
});
