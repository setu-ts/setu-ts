/**
 * Tests for FileAuditStorage.
 */
import { describe, expect, it } from 'vitest';
import { FileAuditStorage } from '../../src/storage/file-audit.ts';
import type { IFileSystem } from '@setu-ts/common';
import type { StoredAuditEntry } from '../../src/index.ts';

describe('FileAuditStorage', () => {
  function makeFakeFs(files: Record<string, string>): IFileSystem {
    return {
      readFile: (path: string) => {
        const content = files[path];
        if (content === undefined)
          return Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
        return Promise.resolve(new TextEncoder().encode(content));
      },
      writeFile: (path: string, data: Uint8Array) => {
        files[path] = new TextDecoder().decode(data);
        return Promise.resolve();
      },
      stat: () => Promise.resolve({ isFile: true, isDirectory: false, size: 0 }),
      readdir: () => Promise.resolve([]),
      mkdir: () => Promise.resolve(),
      rm: () => Promise.resolve(),
    };
  }

  it('throws when constructed without fs', () => {
    const fakeFs = undefined as never;
    expect(() => new FileAuditStorage({ fs: fakeFs })).toThrow(
      'FileAuditStorage requires runtime.fs which is absent on edge platforms',
    );
  });

  it('append does read-modify-write', async () => {
    const files: Record<string, string> = {};
    const fs = makeFakeFs(files);
    const storage = new FileAuditStorage({ fs });

    await storage.append({
      id: '1',
      timestamp: 100,
      action: 'a',
      resource: 'r',
      result: 'success',
    });

    const content = files['./audit.log'];
    const lines = content!.split('\n').filter((l) => l.trim().length > 0);
    expect(lines.length).toBe(1);
    expect(JSON.parse(lines[0]).id).toBe('1');
  });

  it('reads back an entry given with a field it does not store', async () => {
    const storage = new FileAuditStorage({ fs: makeFakeFs({}) });
    const entry = { id: '1', timestamp: 100, action: 'a', resource: 'r', result: 'success' };
    await storage.append({ ...entry, traceId: 't' } as unknown as StoredAuditEntry);
    const [read] = await storage.query({});
    expect(read).toMatchObject(entry);
    expect(read).not.toHaveProperty('traceId');
  });

  it('multiple appends accumulate lines', async () => {
    const files: Record<string, string> = {};
    const fs = makeFakeFs(files);
    const storage = new FileAuditStorage({ fs });

    await storage.append({
      id: '1',
      timestamp: 100,
      action: 'a',
      resource: 'r',
      result: 'success',
    });
    await storage.append({
      id: '2',
      timestamp: 200,
      action: 'b',
      resource: 'r',
      result: 'failure',
    });

    const content = files['./audit.log'];
    const lines = content!.split('\n').filter((l) => l.trim().length > 0);
    expect(lines.length).toBe(2);
  });

  it('absent file treated as empty', async () => {
    const files: Record<string, string> = {};
    const fs = makeFakeFs(files);
    const storage = new FileAuditStorage({ fs, path: './nonexistent.log' });

    await storage.append({
      id: '1',
      timestamp: 100,
      action: 'a',
      resource: 'r',
      result: 'success',
    });

    const expected =
      JSON.stringify({
        id: '1',
        timestamp: 100,
        action: 'a',
        resource: 'r',
        result: 'success',
      }) + '\n';
    expect(files['./nonexistent.log']).toBe(expected);
  });

  it('query reads, filters, returns frozen records', async () => {
    const files: Record<string, string> = {};
    const fs = makeFakeFs(files);
    const storage = new FileAuditStorage({ fs });

    await storage.append({
      id: '1',
      timestamp: 100,
      action: 'user.create',
      resource: 'user',
      result: 'success',
    });
    await storage.append({
      id: '2',
      timestamp: 200,
      action: 'user.delete',
      resource: 'user',
      result: 'failure',
    });

    const results = await storage.query({ action: 'user.create' });
    expect(results.length).toBe(1);
    expect(results[0].id).toBe('1');

    // Verify frozen.
    expect(() => {
      // biome-ignore lint/perf/noMutation: testing immutability
      (results[0] as unknown as Record<string, unknown>).id = 'tampered';
    }).toThrow();
  });

  it('query returns [] for missing file', async () => {
    const files: Record<string, string> = {};
    const fs = makeFakeFs(files);
    const storage = new FileAuditStorage({ fs, path: './missing.log' });
    const results = await storage.query();
    expect(results).toEqual([]);
  });

  it('appended record matches query by timestamp range', async () => {
    const files: Record<string, string> = {};
    const fs = makeFakeFs(files);
    const storage = new FileAuditStorage({ fs });

    await storage.append({
      id: '1',
      timestamp: 100,
      action: 'a',
      resource: 'r',
      result: 'success',
    });
    await storage.append({
      id: '2',
      timestamp: 200,
      action: 'b',
      resource: 'r',
      result: 'success',
    });
    await storage.append({
      id: '3',
      timestamp: 300,
      action: 'c',
      resource: 'r',
      result: 'success',
    });

    const results = await storage.query({ from: 150, to: 250 });
    expect(results.length).toBe(1);
    expect(results[0].id).toBe('2');
  });

  it('query with 2-of-3 limit returns newest two', async () => {
    const files: Record<string, string> = {};
    const fs = makeFakeFs(files);
    const storage = new FileAuditStorage({ fs });

    for (let i = 1; i <= 3; i++) {
      await storage.append({
        id: String(i),
        timestamp: i * 100,
        action: 'a',
        resource: 'r',
        result: 'success',
      });
    }

    const results = await storage.query({ limit: 2 });
    expect(results.length).toBe(2);
    expect(results[0].id).toBe('2');
    expect(results[1].id).toBe('3');
  });

  it('append adds newline separator when existing content has no trailing newline', async () => {
    const files: Record<string, string> = {
      './test.log': '{"id":"old","timestamp":1,"action":"x","resource":"r","result":"success"}',
    };
    const fs = makeFakeFs(files);
    const storage = new FileAuditStorage({ fs, path: './test.log' });

    await storage.append({
      id: '2',
      timestamp: 200,
      action: 'b',
      resource: 'r',
      result: 'success',
    });

    const content = files['./test.log'];
    const lines = content.split('\n').filter((l) => l.trim().length > 0);
    expect(lines.length).toBe(2);
    // Verify the newline separator was added (not just concatenation)
    expect(content).toContain('\n');
  });

  it('query with limit 3-of-5 returns last three', async () => {
    const files: Record<string, string> = {};
    const fs = makeFakeFs(files);
    const storage = new FileAuditStorage({ fs });

    for (let i = 1; i <= 5; i++) {
      await storage.append({
        id: String(i),
        timestamp: i * 100,
        action: 'a',
        resource: 'r',
        result: 'success',
      });
    }

    const results = await storage.query({ limit: 3 });
    expect(results.length).toBe(3);
    expect(results[0].id).toBe('3');
    expect(results[1].id).toBe('4');
    expect(results[2].id).toBe('5');
  });

  it('isReady returns true', () => {
    const files: Record<string, string> = {};
    const fs = makeFakeFs(files);
    const storage = new FileAuditStorage({ fs });
    expect(storage.isReady()).toBe(true);
  });

  it('close() awaits the in-flight write chain', async () => {
    const files: Record<string, string> = {};
    const fs = makeFakeFs(files);
    const storage = new FileAuditStorage({ fs });

    // Fire-and-forget append (not awaited), then close() must drain it.
    void storage.append({ id: '1', timestamp: 100, action: 'a', resource: 'r', result: 'success' });
    await storage.close();

    const lines = files['./audit.log']!.split('\n').filter((l) => l.trim().length > 0);
    expect(lines.length).toBe(1);
    expect(JSON.parse(lines[0]).id).toBe('1');
  });

  function makeRecordingFs(
    files: Record<string, string>,
    mkdirCalls: Array<{ path: string; recursive: boolean }>,
  ): IFileSystem {
    return {
      readFile: (path: string) => {
        const content = files[path];
        return content === undefined
          ? Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))
          : Promise.resolve(new TextEncoder().encode(content));
      },
      writeFile: (path: string, data: Uint8Array) => {
        files[path] = new TextDecoder().decode(data);
        return Promise.resolve();
      },
      stat: () => Promise.resolve({ isFile: true, isDirectory: false, size: 0 }),
      readdir: () => Promise.resolve([]),
      mkdir: (path: string, options?: { recursive?: boolean }) => {
        mkdirCalls.push({ path, recursive: options?.recursive ?? false });
        return Promise.resolve();
      },
      rm: () => Promise.resolve(),
    };
  }

  it('creates the parent directory recursively on first write', async () => {
    const files: Record<string, string> = {};
    const mkdirCalls: Array<{ path: string; recursive: boolean }> = [];
    const fs = makeRecordingFs(files, mkdirCalls);
    const storage = new FileAuditStorage({ fs, path: './logs/nested/audit.log' });

    await storage.append({
      id: '1',
      timestamp: 100,
      action: 'a',
      resource: 'r',
      result: 'success',
    });

    expect(mkdirCalls).toEqual([{ path: './logs/nested', recursive: true }]);
    expect(files['./logs/nested/audit.log']).toBeDefined();
  });

  it('does not mkdir for a bare filename (no directory component)', async () => {
    const files: Record<string, string> = {};
    const mkdirCalls: Array<{ path: string; recursive: boolean }> = [];
    const fs = makeRecordingFs(files, mkdirCalls);
    const storage = new FileAuditStorage({ fs, path: 'audit.log' });

    await storage.append({
      id: '1',
      timestamp: 100,
      action: 'a',
      resource: 'r',
      result: 'success',
    });

    expect(mkdirCalls.length).toBe(0);
    expect(files['audit.log']).toBeDefined();
  });

  it('does not mkdir a filesystem root (leading-separator path)', async () => {
    const files: Record<string, string> = {};
    const mkdirCalls: Array<{ path: string; recursive: boolean }> = [];
    const fs = makeRecordingFs(files, mkdirCalls);
    const storage = new FileAuditStorage({ fs, path: '/audit.log' });

    await storage.append({
      id: '1',
      timestamp: 100,
      action: 'a',
      resource: 'r',
      result: 'success',
    });

    expect(mkdirCalls.length).toBe(0);
    expect(files['/audit.log']).toBeDefined();
  });

  it('creates the parent directory only once across multiple appends', async () => {
    const files: Record<string, string> = {};
    const mkdirCalls: Array<{ path: string; recursive: boolean }> = [];
    const fs = makeRecordingFs(files, mkdirCalls);
    const storage = new FileAuditStorage({ fs, path: './logs/audit.log' });

    await storage.append({
      id: '1',
      timestamp: 100,
      action: 'a',
      resource: 'r',
      result: 'success',
    });
    await storage.append({
      id: '2',
      timestamp: 200,
      action: 'b',
      resource: 'r',
      result: 'failure',
    });

    expect(mkdirCalls.length).toBe(1);
  });

  it('append writes entry even when readFile throws ENOENT', async () => {
    const files: Record<string, string> = {};
    const fs = {
      readFile: () => Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })),
      writeFile: (_path: string, data: Uint8Array) => {
        files[_path] = new TextDecoder().decode(data);
        return Promise.resolve();
      },
      stat: () => Promise.resolve({ isFile: true, isDirectory: false, size: 0 }),
      readdir: () => Promise.resolve([]),
      mkdir: () => Promise.resolve(),
      rm: () => Promise.resolve(),
    };
    const storage = new FileAuditStorage({ fs, path: './throwing.log' });

    await storage.append({
      id: '1',
      timestamp: 100,
      action: 'a',
      resource: 'r',
      result: 'success',
    });

    // Verify the file was written despite the initial read throwing.
    expect(files['./throwing.log']).toBeDefined();
    const lines = files['./throwing.log']!.split('\n').filter((l) => l.trim().length > 0);
    expect(lines.length).toBe(1);
    expect(JSON.parse(lines[0]).id).toBe('1');
  });

  it('concurrent appends serialize and persist both entries', async () => {
    const files: Record<string, string> = {};
    const fs = makeFakeFs(files);
    const storage = new FileAuditStorage({ fs });

    // Fire two concurrent appends.
    await Promise.all([
      storage.append({ id: 'a', timestamp: 100, action: 'x', resource: 'r', result: 'success' }),
      storage.append({ id: 'b', timestamp: 200, action: 'y', resource: 'r', result: 'failure' }),
    ]);

    // Both entries should be persisted in serialized order.
    const content = files['./audit.log'];
    const lines = content!.split('\n').filter((l) => l.trim().length > 0);
    expect(lines.length).toBe(2);
    expect(JSON.parse(lines[0]).id).toBe('a');
    expect(JSON.parse(lines[1]).id).toBe('b');
  });

  it('recover from transient write error — chain resets after one rejection', async () => {
    const files: Record<string, string> = {};
    let callCount = 0;
    const fs: IFileSystem = {
      readFile: (path: string) => {
        const content = files[path];
        if (content === undefined)
          return Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
        return Promise.resolve(new TextEncoder().encode(content));
      },
      writeFile: (_path: string, data: Uint8Array) => {
        callCount++;
        if (callCount === 1) {
          // First write fails with a transient error.
          return Promise.reject(new Error('EIO'));
        }
        // Subsequent writes succeed.
        files[_path] = new TextDecoder().decode(data);
        return Promise.resolve();
      },
      stat: () => Promise.resolve({ isFile: true, isDirectory: false, size: 0 }),
      readdir: () => Promise.resolve([]),
      mkdir: () => Promise.resolve(),
      rm: () => Promise.resolve(),
    };
    const storage = new FileAuditStorage({ fs });

    // Append A should reject because writeFile throws on first call.
    const appendA = storage.append({
      id: 'A',
      timestamp: 100,
      action: 'a',
      resource: 'r',
      result: 'success',
    });
    await expect(appendA).rejects.toThrow('EIO');

    // Append B should succeed and the chain must have recovered.
    await storage.append({
      id: 'B',
      timestamp: 200,
      action: 'b',
      resource: 'r',
      result: 'failure',
    });

    // Read back and confirm B persisted.
    const content = files['./audit.log'];
    const lines = content!.split('\n').filter((l) => l.trim().length > 0);
    expect(lines.length).toBe(1);
    expect(JSON.parse(lines[0]).id).toBe('B');
  });

  describe('a stored line the reader refuses', () => {
    /** Reads one stored line back through the storage. */
    function readStoredLine(line: string): Promise<StoredAuditEntry[]> {
      const files: Record<string, string> = { '/audit.log': `${line}\n` };
      const storage = new FileAuditStorage({ fs: makeFakeFs(files), path: '/audit.log' });
      return storage.query();
    }

    // No object, a truncated one, an unquoted key, a missing colon, an open
    // string, text after the object, a repeated or nested repeated field.
    const REFUSED = [
      'not json at all',
      '[1,2]',
      '{',
      "{'a':1}",
      '{"a" 1}',
      '{"action":"pay',
      '{"a":1} x',
      '{"action":"a","action":"b"}',
      '{"after":{"total":1,"total":2}}',
    ];

    it('reports an unreadable entry instead of the line', async () => {
      for (const line of REFUSED) {
        const entries = await readStoredLine(line);
        expect(entries, line).toEqual([
          {
            id: '',
            timestamp: 0,
            action: 'unreadable',
            resource: 'unreadable',
            resourceId: undefined,
            userId: undefined,
            result: 'failure',
            before: undefined,
            after: undefined,
            metadata: undefined,
            integrity: { keyId: '', mac: '' },
          },
        ]);
      }
    });

    it('keeps an unreadable entry in a filtered and limited read', async () => {
      const first = { action: 'pay', resource: 'order', result: 'success', id: 'a', timestamp: 1 };
      const last = { action: 'pay', resource: 'order', result: 'success', id: 'c', timestamp: 3 };
      const files: Record<string, string> = {
        '/audit.log': `${JSON.stringify(first)}\nnot json at all\n${JSON.stringify(last)}\n`,
      };
      const storage = new FileAuditStorage({ fs: makeFakeFs(files), path: '/audit.log' });
      const filtered = await storage.query({ resource: 'order' });
      expect(filtered.map((entry) => entry.id)).toEqual(['a', '', 'c']);
      const limited = await storage.query({ limit: 1 });
      expect(limited.map((entry) => entry.id)).toEqual(['', 'c']);
    });

    it('reads an empty object line as an empty record', async () => {
      expect(await readStoredLine('{}')).toEqual([{}]);
    });

    it('reads back every value the writer can store', async () => {
      const after = {
        10: 'b',
        2: 'a',
        é: '\u2028\ud800',
        n: [-0, 1e21, 1.5e-7, null, true],
        d: {},
      };
      const line = JSON.stringify({ action: 'a', resource: 'r', result: 'success', after });
      expect(await readStoredLine(line)).toEqual([JSON.parse(line)]);
    });

    it('reads a line whose string holds escaped quotes with the value intact', async () => {
      const entries = await readStoredLine('{"metadata":{"note":"say \\"hi\\""}}');
      expect(entries).toEqual([{ metadata: { note: 'say "hi"' } }]);
    });
  });

  it('isHealthy answers true for a bare filename without looking at the filesystem', async () => {
    let stats = 0;
    const fs: IFileSystem = {
      ...makeFakeFs({}),
      stat: () => {
        stats++;
        return Promise.resolve({ isFile: true, isDirectory: true, size: 0 });
      },
    };
    const storage = new FileAuditStorage({ fs, path: 'audit.log' });
    expect(await storage.isHealthy()).toBe(true);
    expect(stats).toBe(0);
  });
});
