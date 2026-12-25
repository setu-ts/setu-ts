import { describe, expect, it } from 'vitest';
import { plannedFileSystem } from '../../src/utils/planned-file-system.ts';
import type { ICliFileSystem } from '../../src/utils/file-writer.ts';
import { createFakeFs } from '../fixtures/fake-fs.ts';

const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
const missing = expect.objectContaining({ code: 'ENOENT' });

const SEED = { '/app/package.json': '{}', '/app/src/index.ts': 'old', '/app/src/a.ts': 'a' };
const PLAN = [
  { path: '/app/src/index.ts', contents: 'new' },
  { path: '/app/src/modules/orders/index.ts', contents: 'orders' },
  { path: '/app/raw.bin', contents: '', bytes: new Uint8Array([1, 2]) },
];

describe('the planned view of a project', () => {
  it('reads planned bytes over the disk and passes every other path through', async () => {
    const view = await plannedFileSystem(createFakeFs(SEED), PLAN);
    expect(text(await view.readFile('/app/src/index.ts'))).toBe('new');
    expect(text(await view.readFile('/app/src/modules/orders/index.ts'))).toBe('orders');
    expect(await view.readFile('/app/raw.bin')).toEqual(new Uint8Array([1, 2]));
    expect(text(await view.readFile('/app/src/a.ts'))).toBe('a');
    await expect(view.readFile('/app/none.ts')).rejects.toEqual(missing);
  });

  it('reports planned files, the directories a plan creates, and absent paths', async () => {
    const view = await plannedFileSystem(createFakeFs(SEED), PLAN);
    expect(await view.stat('/app/src/index.ts')).toEqual({
      isFile: true,
      isDirectory: false,
      size: 3,
    });
    expect(await view.stat('/app/src/modules')).toMatchObject({ isFile: false, isDirectory: true });
    expect(await view.stat('/app/src')).toMatchObject({ isDirectory: true });
    expect(await view.stat('/app/src/a.ts')).toMatchObject({ isFile: true, size: 1 });
    await expect(view.stat('/app/none.ts')).rejects.toEqual(missing);
  });

  it('lists planned names once beside the ones on disk', async () => {
    const fs = createFakeFs(SEED);
    const view = await plannedFileSystem(fs, PLAN);
    expect([...(await view.readdir('/app/src'))].sort()).toEqual(['a.ts', 'index.ts', 'modules']);
    expect(await view.readdir('/app/src/modules')).toEqual(['orders']);
    expect(await view.readdir('/elsewhere')).toEqual([]);
    // A real filesystem refuses to list a directory that does not exist yet.
    const listed = fs.readdir.bind(fs);
    fs.readdir = (path) =>
      path === '/app/src/modules'
        ? Promise.reject(Object.assign(new Error('gone'), { code: 'ENOENT' }))
        : listed(path);
    expect(await view.readdir('/app/src/modules')).toEqual(['orders']);
  });

  it('surfaces a failure that is not a missing path', async () => {
    const fs = createFakeFs(SEED);
    const view = await plannedFileSystem(fs, PLAN);
    const denied = Object.assign(new Error('denied'), { code: 'EACCES' });
    fs.readdir = () => Promise.reject(denied);
    fs.stat = () => Promise.reject(denied);
    await expect(view.readdir('/app/src')).rejects.toBe(denied);
    await expect(view.stat('/app/src/modules')).rejects.toBe(denied);
  });

  it('resolves a path only the plan creates, and answers at the real path of a linked root', async () => {
    const fs = createFakeFs({ '/real/app/src/a.ts': 'a' });
    // `/link` is a link to `/real`.
    const realPath = fs.realPath!.bind(fs);
    fs.realPath = (path) => realPath(path.replace(/^\/link/, '/real'));
    const view = await plannedFileSystem(fs, [
      { path: '/link/app/src/modules/index.ts', contents: 'barrel' },
    ]);
    const real = await view.realPath!('/link/app/src/modules/index.ts');
    expect(real).toBe('/real/app/src/modules/index.ts');
    expect(text(await view.readFile(real))).toBe('barrel');
    expect(await view.stat('/real/app/src/modules')).toMatchObject({ isDirectory: true });
    await expect(view.realPath!('/link/app/none.ts')).rejects.toEqual(missing);
  });

  it('keeps the bounded reader when the filesystem has one, and claims no link check it lacks', async () => {
    const plain = createFakeFs(SEED);
    delete plain.realPath;
    const bounded: [string, number][] = [];
    const base: ICliFileSystem = {
      ...plain,
      readRegularFile: (path, maxBytes) => {
        bounded.push([path, maxBytes]);
        return plain.readFile(path);
      },
    };
    const view = await plannedFileSystem(base, PLAN);
    expect(text(await view.readRegularFile!('/app/src/index.ts', 10))).toBe('new');
    await expect(view.readRegularFile!('/app/src/index.ts', 2)).rejects.toThrow('at most 2 bytes');
    expect(text(await view.readRegularFile!('/app/src/a.ts', 10))).toBe('a');
    expect(bounded).toEqual([['/app/src/a.ts', 10]]);
    expect(view.realPath).toBeUndefined();
    expect((await plannedFileSystem(createFakeFs(SEED), PLAN)).readRegularFile).toBeUndefined();
  });

  it('refuses every write', async () => {
    const fs = createFakeFs(SEED);
    const view = await plannedFileSystem(fs, PLAN);
    for (const refused of [
      view.writeFile('/app/x', new Uint8Array()),
      view.mkdir('/app/x'),
      view.rm('/app/src/a.ts'),
    ])
      await expect(refused).rejects.toThrow('read-only');
    expect(fs.writes).toEqual([]);
    expect(fs.has('/app/src/a.ts')).toBe(true);
  });
});
