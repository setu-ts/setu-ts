/** A damaged or changed trail is read whole, and the check names what is wrong. */
import { describe, expect, it } from 'vitest';
import type { IRuntimeServices } from '@setu-ts/common';
import {
  AuditService,
  DatabaseAuditStorage,
  FileAuditStorage,
  LogAuditStorage,
  verifyAuditEntries,
} from '../../src/index.ts';
import type { AuditIntegrityOptions, StoredAuditEntry } from '../../src/index.ts';
import { FakeAuditDbClient } from '../fixtures/fake-audit-db-client.ts';

const integrity: AuditIntegrityOptions = {
  current: 'k1',
  keys: { k1: 'integrity-secret-that-is-at-least-32-bytes' },
};
const { subtle } = globalThis.crypto;

function runtime(): IRuntimeServices {
  let id = 0;
  return {
    uuid: () => `id-${++id}`,
    now: () => 1_700_000_000_000 + id,
    subtle,
    env: {},
  } as unknown as IRuntimeServices;
}

const reasons = async (entries: readonly StoredAuditEntry[]): Promise<string[]> => {
  const result = await verifyAuditEntries(entries, integrity.keys);
  return result.failures.map((failure) => failure.reason);
};

async function filled(storage: ConstructorParameters<typeof AuditService>[0]) {
  const service = new AuditService(storage, runtime(), undefined, integrity);
  for (let i = 0; i < 5; i++) {
    await service.log({
      action: 'pay',
      resource: 'order',
      result: 'success',
      metadata: { amount: i },
    });
  }
}

describe('a changed trail', () => {
  it('in a file: a damaged line stays in the list and fails the check', async () => {
    let text = '';
    const fs = {
      readFile: () => Promise.resolve(new TextEncoder().encode(text)),
      appendFile: (_path: string, data: Uint8Array) => {
        text += new TextDecoder().decode(data);
        return Promise.resolve();
      },
      writeFile: (_path: string, data: Uint8Array) => {
        text = new TextDecoder().decode(data);
        return Promise.resolve();
      },
      mkdir: () => Promise.resolve(),
    };
    const storage = new FileAuditStorage({ fs: fs as never });
    await filled(storage);
    expect(await reasons(await storage.query({}))).toEqual([]);
    const lines = text.trimEnd().split('\n');
    lines[2] = lines[2]!.slice(0, 20);
    text = `${lines.join('\n')}\n`;
    const entries = await storage.query({});
    expect(entries).toHaveLength(5);
    expect(entries[2]).toMatchObject({ action: 'unreadable', result: 'failure' });
    expect(entries[2]!.timestamp).toBe(entries[1]!.timestamp);
    expect(await reasons(entries)).toHaveLength(1);
  });

  it('in a table: a changed result, broken text and a copied row are all found', async () => {
    const client = new FakeAuditDbClient();
    const storage = new DatabaseAuditStorage({ client });
    await filled(storage);
    expect(await reasons(await storage.query({}))).toEqual([]);
    // The fake keeps the objects it was given, as a table keeps its rows.
    const rows = await client.select('audit_logs');
    rows[0]!.result = 'refused';
    rows[1]!.metadata = '{not json';
    await client.insert('audit_logs', { ...rows[4]! });
    const entries = await storage.query({});
    expect(entries).toHaveLength(6);
    expect(entries.map((entry) => entry.result)).not.toContain('refused');
    expect((await reasons(entries)).sort()).toEqual(['mac-mismatch', 'mac-mismatch', 'repeated']);
  });
});

describe('the log storage', () => {
  it("writes at the logger's own level when that is higher, so no entry is dropped", async () => {
    const written: string[] = [];
    const at = (level: string) => (): void => void written.push(level);
    const logger = {
      level: 'error',
      fatal: at('fatal'),
      error: at('error'),
      warn: at('warn'),
      info: at('info'),
      debug: at('debug'),
      trace: at('trace'),
      child: () => logger,
    };
    const storage = new LogAuditStorage({ logger: logger as never, level: 'info' });
    await storage.append({ id: '1', timestamp: 1, action: 'a', resource: 'r', result: 'success' });
    expect(written).toEqual(['error']);
  });
});
