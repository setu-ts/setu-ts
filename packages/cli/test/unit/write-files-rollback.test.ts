import { describe, expect, it } from 'vitest';
import type { IFileSystem } from '@setu-ts/common';
import { createFakeFs } from '../fixtures/fake-fs.ts';
import {
  findExisting,
  withFileTransaction,
  writeFiles,
  type ICliFileSystem,
} from '../../src/utils/file-writer.ts';
import { InterruptedError } from '../../src/utils/interruption.ts';

describe('relocation interruption journal', () => {
  it('forwards optional filesystem capabilities with their original receiver', async () => {
    const backing = createFakeFs({ '/project/a.ts': 'original' });
    const fs = {
      ...backing,
      realPath(path: string): Promise<string> {
        return Promise.resolve(this.read(path) === 'original' ? '/canonical/a.ts' : path);
      },
      async readStream(path: string, options?: { readonly start?: number; readonly end?: number }) {
        const data = await this.readFile(path);
        return new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(data.slice(options?.start, (options?.end ?? data.length - 1) + 1));
            controller.close();
          },
        });
      },
    };
    await withFileTransaction(fs, async (journal) => {
      expect(await journal.realPath!('/project/a.ts')).toBe('/canonical/a.ts');
      expect(
        await new Response(await journal.readStream!('/project/a.ts', { start: 1, end: 3 })).text(),
      ).toBe('rig');
    });
    // A filesystem offering neither optional capability: the journal must not
    // invent one.
    const bare: IFileSystem = { ...backing };
    delete bare.realPath;
    await withFileTransaction(bare, async (journal) => {
      expect(journal.realPath).toBeUndefined();
      expect(journal.readStream).toBeUndefined();
      expect(await journal.readFile('/project/a.ts')).toEqual(new TextEncoder().encode('original'));
    });
  });

  it('restores only mutated files and leaves an unrelated concurrent write intact', async () => {
    const fs = createFakeFs({ '/project/a.ts': 'original' });
    const controller = new AbortController();
    await expect(
      withFileTransaction(
        fs,
        async (journal) => {
          await journal.mkdir('/project/moved', { recursive: true });
          await journal.writeFile('/project/moved/a.ts', await journal.readFile('/project/a.ts'));
          await journal.rm('/project/a.ts');
          await fs.writeFile('/project/unrelated.ts', new TextEncoder().encode('concurrent'));
          controller.abort();
        },
        controller.signal,
      ),
    ).rejects.toBeInstanceOf(InterruptedError);
    expect(fs.read('/project/a.ts')).toBe('original');
    expect(fs.read('/project/unrelated.ts')).toBe('concurrent');
    expect(fs.has('/project/moved/a.ts')).toBe(false);
  });

  it('refuses recursive removal of an unrecorded file', async () => {
    const fs = createFakeFs({ '/project/src/a.ts': 'keep' });
    await expect(
      withFileTransaction(fs, (journal) => journal.rm('/project/src', { recursive: true })),
    ).rejects.toThrow('Refusing to remove unrecorded file');
    expect(fs.read('/project/src/a.ts')).toBe('keep');
  });

  it('reports paths whose recovery fails instead of claiming complete rollback', async () => {
    const fs = createFakeFs();
    const controller = new AbortController();
    const broken: IFileSystem = {
      ...fs,
      rm: (path, options) =>
        path.endsWith('a.ts') ? Promise.reject(new Error('cannot remove')) : fs.rm(path, options),
    };
    await expect(
      withFileTransaction(
        broken,
        async (journal) => {
          await journal.mkdir('/project');
          await journal.writeFile('/project/a.ts', new TextEncoder().encode('new'));
          controller.abort();
        },
        controller.signal,
      ),
    ).rejects.toThrow('rollback incomplete: /project/a.ts');
  });
});

describe('writeFiles rollback', () => {
  it('writes nothing when already interrupted', async () => {
    const fs = createFakeFs();
    const controller = new AbortController();
    controller.abort();
    await expect(
      writeFiles(fs, [{ path: 'a.ts', contents: 'A' }], { root: '/', signal: controller.signal }),
    ).rejects.toBeInstanceOf(InterruptedError);
    expect(fs.writes).toEqual([]);
  });

  it('rolls back when interruption arrives during the final write', async () => {
    const fs = createFakeFs({ 'project/existing.ts': 'before' });
    const controller = new AbortController();
    const wrapped: IFileSystem = {
      ...fs,
      async writeFile(path, data) {
        await fs.writeFile(path, data);
        if (path.endsWith('last.ts')) controller.abort();
      },
    };
    await expect(
      writeFiles(
        wrapped,
        [
          { path: 'project/existing.ts', contents: 'after', managed: true },
          { path: 'project/last.ts', contents: 'last' },
        ],
        { root: '/', signal: controller.signal },
      ),
    ).rejects.toBeInstanceOf(InterruptedError);
    expect(fs.read('project/existing.ts')).toBe('before');
    expect(fs.has('project/last.ts')).toBe(false);
  });

  it('removes new files and nested directories after a partially written file rejects', async () => {
    const fs = createFakeFs();
    await fs.mkdir('project');
    const failure = new Error('disk full');
    const failing: IFileSystem = {
      ...fs,
      async writeFile(path, data) {
        await fs.writeFile(path, data.slice(0, 1));
        if (path.endsWith('b.ts')) throw failure;
      },
    };
    await expect(
      writeFiles(
        failing,
        [
          { path: 'project/src/deep/a.ts', contents: 'AAA' },
          { path: 'project/src/deep/b.ts', contents: 'BBB' },
        ],
        { root: '/' },
      ),
    ).rejects.toBe(failure);
    expect(fs.has('project/src/deep/a.ts')).toBe(false);
    expect(fs.has('project/src/deep/b.ts')).toBe(false);
    await expect(fs.stat('project/src/deep')).rejects.toThrow();
    await expect(fs.stat('project/src')).rejects.toThrow();
    expect((await fs.stat('project')).isDirectory).toBe(true);
  });

  it('restores original bytes, including the failed managed write, and permits retry', async () => {
    const fs = createFakeFs({ 'project/barrel.ts': 'old barrel' });
    const bytes = new Uint8Array([0, 255, 128, 1]);
    await fs.writeFile('project/binary', bytes);
    let failed = false;
    const failing: IFileSystem = {
      ...fs,
      async writeFile(path, data) {
        await fs.writeFile(path, data);
        if (path.endsWith('barrel.ts') && !failed) {
          failed = true;
          throw new Error('write interrupted');
        }
      },
    };
    const files = [
      { path: 'project/new.ts', contents: 'new' },
      { path: 'project/binary', contents: 'changed', managed: true },
      { path: 'project/barrel.ts', contents: 'new barrel', managed: true },
    ];
    await expect(writeFiles(failing, files, { root: '/' })).rejects.toThrow('write interrupted');
    expect(await fs.readFile('project/binary')).toEqual(bytes);
    expect(fs.read('project/barrel.ts')).toBe('old barrel');
    expect(await findExisting(fs, files)).toEqual([]);
    await writeFiles(failing, files, { root: '/' });
    expect(fs.read('project/barrel.ts')).toBe('new barrel');
  });

  it('preserves a file that arrived after preflight, even without managed', async () => {
    const fs = createFakeFs();
    const files = [
      { path: 'arrived', contents: 'new' },
      { path: 'failure', contents: 'x' },
    ];
    expect(await findExisting(fs, files)).toEqual([]);
    await fs.writeFile('arrived', new TextEncoder().encode('concurrent file'));
    await expect(
      writeFiles(
        {
          ...fs,
          writeFile: (path, data) =>
            path === 'failure' ? Promise.reject(new Error('disk full')) : fs.writeFile(path, data),
        },
        files,
        { root: '/' },
      ),
    ).rejects.toThrow('disk full');
    expect(fs.read('arrived')).toBe('concurrent file');
  });

  it('does not overwrite an existing file it cannot snapshot', async () => {
    const fs = createFakeFs({ private: 'precious' });
    await expect(
      writeFiles(
        {
          ...fs,
          readFile: () => Promise.reject(new Error('permission denied')),
        },
        [{ path: 'private', contents: 'destroyed' }],
        { root: '/' },
      ),
    ).rejects.toThrow('permission denied');
    expect(fs.read('private')).toBe('precious');
    expect(fs.writes).toEqual([]);
  });

  it('reports all cleanup failures alongside the original and continues cleanup', async () => {
    const fs = createFakeFs({ managed: 'original' });
    let failed = false;
    const failing: IFileSystem = {
      ...fs,
      writeFile(path, data) {
        if (failed) return Promise.reject(new Error('restore denied'));
        if (path === 'fail') {
          failed = true;
          return Promise.reject(new Error('disk full'));
        }
        return fs.writeFile(path, data);
      },
      rm(path, options) {
        if (path === 'left') return Promise.reject(new Error('unlink denied'));
        return fs.rm(path, options);
      },
    };
    await expect(
      writeFiles(
        failing,
        [
          { path: 'removed', contents: 'a' },
          { path: 'left', contents: 'b' },
          { path: 'managed', contents: 'c', managed: true },
          { path: 'fail', contents: 'd' },
        ],
        { root: '/' },
      ),
    ).rejects.toThrow(
      /disk full[\s\S]*managed[\s\S]*restore denied[\s\S]*left[\s\S]*unlink denied/,
    );
    expect(fs.has('removed')).toBe(false);
  });
});

describe('create-only exclusive create', () => {
  it('creates a create-only file through createNewFile, threading the secret flag', async () => {
    const fs = createFakeFs();
    const seen: { readonly path: string; readonly secret: boolean | undefined }[] = [];
    const createNewFile = fs.createNewFile.bind(fs);
    const wrapped: ICliFileSystem = {
      ...fs,
      createNewFile(path, bytes, options) {
        seen.push({ path, secret: options?.secret });
        return createNewFile(path, bytes, options);
      },
    };
    const outcomes = await writeFiles(
      wrapped,
      [
        { path: 'new.ts', contents: 'new', createOnly: true },
        { path: 'secret.env', contents: 'S=1\n', createOnly: true, secret: true },
      ],
      { root: '/' },
    );
    expect(outcomes).toEqual([
      { path: 'new.ts', outcome: 'created' },
      { path: 'secret.env', outcome: 'created' },
    ]);
    expect(seen).toEqual([
      { path: 'new.ts', secret: undefined },
      { path: 'secret.env', secret: true },
    ]);
    expect(fs.read('new.ts')).toBe('new');
    expect(fs.read('secret.env')).toBe('S=1\n');
  });

  it("reports unchanged and keeps the other writer's bytes when createNewFile refuses", async () => {
    const fs = createFakeFs();
    const theirs = new TextEncoder().encode('the other writer');
    const wrapped: ICliFileSystem = {
      ...fs,
      async createNewFile(path, bytes, options) {
        if (path === 'race.ts') {
          // Another writer creates the target after the pre-check and before
          // this exclusive create: it must be kept, never replaced.
          await fs.writeFile(path, theirs);
          return false;
        }
        return fs.createNewFile(path, bytes, options);
      },
    };
    const outcomes = await writeFiles(
      wrapped,
      [{ path: 'race.ts', contents: 'ours', createOnly: true }],
      { root: '/' },
    );
    expect(outcomes).toEqual([{ path: 'race.ts', outcome: 'unchanged' }]);
    expect(fs.read('race.ts')).toBe('the other writer');
  });

  it('removes a file created through createNewFile when a later write in the batch fails', async () => {
    const fs = createFakeFs();
    const created: string[] = [];
    const createNewFile = fs.createNewFile.bind(fs);
    const wrapped: ICliFileSystem = {
      ...fs,
      async createNewFile(path, bytes, options) {
        const result = await createNewFile(path, bytes, options);
        if (result) created.push(path);
        return result;
      },
      writeFile(path, data) {
        if (path === 'second.ts') return Promise.reject(new Error('disk full'));
        return fs.writeFile(path, data);
      },
    };
    await expect(
      writeFiles(
        wrapped,
        [
          { path: 'first.ts', contents: 'first', createOnly: true },
          { path: 'second.ts', contents: 'second' },
        ],
        { root: '/' },
      ),
    ).rejects.toThrow('disk full');
    expect(created).toEqual(['first.ts']);
    expect(fs.has('first.ts')).toBe(false);
  });

  it('removes a file created through createNewFile when the transaction fails', async () => {
    const fs = createFakeFs();
    const created: string[] = [];
    const createNewFile = fs.createNewFile.bind(fs);
    const backing: ICliFileSystem = {
      ...fs,
      async createNewFile(path, bytes, options) {
        const result = await createNewFile(path, bytes, options);
        if (result) created.push(path);
        return result;
      },
      writeFile(path, data) {
        if (path === 'second.ts') return Promise.reject(new Error('disk full'));
        return fs.writeFile(path, data);
      },
    };
    await expect(
      withFileTransaction(backing, (journal) =>
        writeFiles(
          journal,
          [
            { path: 'first.ts', contents: 'first', createOnly: true },
            { path: 'second.ts', contents: 'second' },
          ],
          { root: '/' },
        ),
      ),
    ).rejects.toThrow('disk full');
    expect(created).toEqual(['first.ts']);
    expect(fs.has('first.ts')).toBe(false);
  });
});

describe('rollback boundaries', () => {
  it('keeps a pre-existing empty parent and rolls back on mkdir failure', async () => {
    const fs = createFakeFs();
    await fs.mkdir('existing');
    await expect(
      writeFiles(
        {
          ...fs,
          mkdir: (path, options) =>
            path === 'existing/blocked'
              ? Promise.reject(new Error('mkdir denied'))
              : fs.mkdir(path, options),
        },
        [
          { path: 'existing/new/a', contents: 'a' },
          { path: 'existing/blocked/b', contents: 'b' },
        ],
        { root: '/' },
      ),
    ).rejects.toThrow('mkdir denied');
    expect((await fs.stat('existing')).isDirectory).toBe(true);
    await expect(fs.stat('existing/new')).rejects.toThrow();
    expect(fs.has('existing/new/a')).toBe(false);
  });

  it('propagates a stat access error instead of claiming an existing directory', async () => {
    const fs = createFakeFs();
    await expect(
      writeFiles(
        { ...fs, stat: () => Promise.reject(new Error('stat denied')) },
        [
          {
            path: 'private/a',
            contents: 'a',
          },
        ],
        { root: '/' },
      ),
    ).rejects.toThrow('stat denied');
    expect(fs.mkdirs).toEqual([]);
    expect(fs.writes).toEqual([]);
  });

  it('preserves new content in a directory and reports its non-recursive cleanup failure', async () => {
    const fs = createFakeFs();
    const calls: string[] = [];
    await expect(
      writeFiles(
        {
          ...fs,
          writeFile: () => Promise.reject('original failure'),
          rm(path, options) {
            calls.push(path);
            expect(options?.recursive).not.toBe(true);
            if (path === 'new') return Promise.reject('not empty');
            return Promise.reject(Object.assign(new Error('missing'), { code: 'ENOENT' }));
          },
        },
        [{ path: 'new/a', contents: 'a' }],
        { root: '/' },
      ),
    ).rejects.toThrow('original failure; rollback incomplete: new: not empty');
    expect(calls).toEqual(['new/a', 'new']);
  });

  it('reports deletion failure for a new file and still removes the others', async () => {
    const fs = createFakeFs();
    await expect(
      writeFiles(
        {
          ...fs,
          writeFile: () => Promise.reject(new Error('write denied')),
          rm: () => Promise.reject(new Error('rm denied')),
        },
        [{ path: 'new', contents: 'a' }],
        { root: '/' },
      ),
    ).rejects.toThrow('new: rm denied');
  });

  it('restores an overwritten path that disappeared before rollback', async () => {
    const fs = createFakeFs({ original: 'original' });
    await expect(
      writeFiles(
        {
          ...fs,
          async writeFile(path, bytes) {
            if (path === 'fail') {
              await fs.rm('original');
              throw new Error('disk full');
            }
            await fs.writeFile(path, bytes);
          },
        },
        [
          { path: 'original', contents: 'change' },
          { path: 'fail', contents: '' },
        ],
        { root: '/' },
      ),
    ).rejects.toThrow('disk full');
    expect(fs.read('original')).toBe('original');
  });
});

it('keeps the relocation source and reports only the unlink error when permission is denied', async () => {
  const source = '/project/src/services/greeting.service.ts';
  const target = '/project/src/modules/billing/greeting.service.ts';
  const base = createFakeFs({ [source]: 'original' });
  const failure = Object.assign(new Error('EACCES: unlink greeting.service.ts'), {
    code: 'EACCES',
  });
  const fs: IFileSystem = {
    ...base,
    rm: (path, options) => (path === source ? Promise.reject(failure) : base.rm(path, options)),
    writeFile: (path, bytes) =>
      path === source
        ? Promise.reject(new Error('permission denied restoring source'))
        : base.writeFile(path, bytes),
  };
  await expect(
    withFileTransaction(fs, async (journal) => {
      await journal.mkdir('/project/src/modules/billing', { recursive: true });
      await journal.writeFile(target, await journal.readFile(source));
      await journal.rm(source);
    }),
  ).rejects.toBe(failure);
  expect(base.read(source)).toBe('original');
  expect(base.has(target)).toBe(false);
});
