/**
 * One `AuditQuery` meaning on every queryable storage (V13-297): a present
 * equality field filters, an empty string included; only an omitted field
 * leaves the query unconstrained.
 */

import { describe, expect, it } from 'vitest';
import type { IFileSystem } from '@setu-ts/common';
import type { AuditQuery, IAuditStorage, StoredAuditEntry } from '../../src/interfaces/index.ts';
import { DatabaseAuditStorage } from '../../src/storage/database-audit.ts';
import { FileAuditStorage } from '../../src/storage/file-audit.ts';
import { MemoryAuditStorage } from '../../src/storage/memory-audit.ts';
import { FakeAuditDbClient } from '../fixtures/fake-audit-db-client.ts';

function memoryFs(): IFileSystem {
  const files: Record<string, string> = {};
  return {
    readFile: (path: string) => {
      const contents = files[path];
      return contents === undefined
        ? Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))
        : Promise.resolve(new TextEncoder().encode(contents));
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

const STORAGES: ReadonlyArray<readonly [string, () => IAuditStorage]> = [
  ['memory', () => new MemoryAuditStorage()],
  ['file', () => new FileAuditStorage({ fs: memoryFs() })],
  ['database', () => new DatabaseAuditStorage({ client: new FakeAuditDbClient() })],
];

const ENTRIES: readonly StoredAuditEntry[] = [
  {
    id: '1',
    timestamp: 1,
    action: 'a',
    resource: 'r',
    resourceId: 'r1',
    userId: 'alice',
    result: 'success',
  },
  { id: '2', timestamp: 2, action: 'b', resource: 's', userId: 'bob', result: 'failure' },
  { id: '3', timestamp: 3, action: 'c', resource: 't', result: 'success' },
];

const EMPTY_FILTERS: readonly AuditQuery[] = [
  { action: '' },
  { resource: '' },
  { resourceId: '' },
  { userId: '' },
];

for (const [name, make] of STORAGES) {
  describe(`${name} audit storage — AuditQuery`, () => {
    for (const criteria of EMPTY_FILTERS) {
      it(`${JSON.stringify(criteria)} matches nothing rather than every row`, async () => {
        const storage = make();
        for (const entry of ENTRIES) {
          await storage.append(entry);
        }
        expect(await storage.query(criteria)).toEqual([]);
      });
    }

    it('an omitted field still leaves the query unconstrained', async () => {
      const storage = make();
      for (const entry of ENTRIES) {
        await storage.append(entry);
      }
      expect((await storage.query({})).map((entry) => entry.id).sort()).toEqual(['1', '2', '3']);
      expect((await storage.query({ userId: 'alice' })).map((entry) => entry.id)).toEqual(['1']);
    });
  });
}
