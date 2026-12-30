import { describe, expect, it } from 'vitest';

import { readDenoEntry } from '../../src/types/deno-entry.ts';
import { createFakeFs } from '../fixtures/fake-fs.ts';

const read = (files: Readonly<Record<string, string>>, path = '/app/src/t.ts') =>
  readDenoEntry(createFakeFs(files), '/app', path);
const listing = (...types: unknown[]) => JSON.stringify({ compilerOptions: { types } });

describe('readDenoEntry', () => {
  // Measured with Deno 2.9.6: which spellings make `deno check` read the file.
  it.each([
    ['./src/t.ts', 'listed'],
    ['./src/a/../t.ts', 'listed'],
    ['./src/%74.ts', 'listed'],
    ['./../app/src/t.ts', 'listed'],
    ['file:///app/src/t.ts', 'listed'],
    ['file:///other/src/t.ts', 'missing'],
    ['file:./src/t.ts', 'missing'],
    ['file:src/t.ts', 'missing'],
    ['file://host/app/src/t.ts', 'missing'],
    ['src/t.ts', 'missing'],
    ['./src/other.ts', 'missing'],
    ['./src/t.ts#x', 'missing'],
    ['./src/t.ts?x', 'missing'],
    ['./src/%zz.ts', 'missing'],
    [7, 'missing'],
  ])('reads the entry %j as %s', async (entry, kind) => {
    expect((await read({ '/app/deno.json': listing('vite/client', entry) })).kind).toBe(kind);
  });

  it('reads deno.json alone when both files exist, as Deno does', async () => {
    const files = { '/app/deno.json': '{}', '/app/deno.jsonc': listing('./src/t.ts') };
    expect(await read(files)).toMatchObject({
      kind: 'missing',
      message: expect.stringContaining('in deno.json:'),
    });
    expect((await read({ '/app/deno.jsonc': listing('./src/t.ts') })).kind).toBe('listed');
    expect((await read({})).kind).toBe('missing');
  });

  it('counts a types that is not a list as missing, which is how Deno treats it', async () => {
    const files = { '/app/deno.json': '{"compilerOptions":{"types":"./src/t.ts"}}' };
    expect(await read(files)).toMatchObject({
      kind: 'missing',
      message: expect.stringContaining('  "types": ["./src/t.ts"]'),
    });
  });

  it.each([
    ['{', 'cannot be read'],
    ['[]', 'is not an object'],
    ['{"compilerOptions":[]}', 'has a compilerOptions that is not an object'],
  ])('cannot tell from %s', async (contents, reason) => {
    const entry = await read({ '/app/deno.json': contents });
    expect(entry).toMatchObject({ kind: 'unknown', message: expect.stringContaining(reason) });
    expect(entry).toMatchObject({ message: expect.not.stringContaining('does not list') });
  });

  it('prints no control or direction character from a path or an entry', async () => {
    const entry = await read({ '/app/deno.json': listing('x\u202Ey') }, '/app/src/\u001b[31m.ts');
    expect(entry).toMatchObject({ message: expect.stringContaining('\\u202e') });
    expect(JSON.stringify(entry)).not.toContain('\u202E');
    expect((entry as { message: string }).message).not.toContain('\u001b');
  });
});
