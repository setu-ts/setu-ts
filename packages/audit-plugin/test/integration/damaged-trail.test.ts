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
  /** A signed file trail whose text can be read and replaced between steps. */
  function signedFile(): {
    storage: FileAuditStorage;
    text: () => string;
    setText: (next: string) => void;
  } {
    let content = '';
    const fs = {
      readFile: () => Promise.resolve(new TextEncoder().encode(content)),
      appendFile: (_path: string, data: Uint8Array) => {
        content += new TextDecoder().decode(data);
        return Promise.resolve();
      },
      writeFile: (_path: string, data: Uint8Array) => {
        content = new TextDecoder().decode(data);
        return Promise.resolve();
      },
      mkdir: () => Promise.resolve(),
    };
    return {
      storage: new FileAuditStorage({ fs: fs as never }),
      text: () => content,
      setText: (next: string) => {
        content = next;
      },
    };
  }

  it('in a file: a damaged line stays in the list and fails the check', async () => {
    const file = signedFile();
    await filled(file.storage);
    expect(await reasons(await file.storage.query({}))).toEqual([]);
    const lines = file.text().trimEnd().split('\n');
    lines[2] = lines[2]!.slice(0, 20);
    file.setText(`${lines.join('\n')}\n`);
    const entries = await file.storage.query({});
    expect(entries).toHaveLength(5);
    expect(entries[2]).toMatchObject({ action: 'unreadable', result: 'failure' });
    expect(entries[2]!.timestamp).toBe(entries[1]!.timestamp);
    expect(await reasons(entries)).toHaveLength(1);
  });

  it('in a file: a damaged line stays in a filtered and limited read', async () => {
    const file = signedFile();
    await filled(file.storage);
    const lines = file.text().trimEnd().split('\n');
    lines[2] = lines[2]!.slice(0, 20);
    file.setText(`${lines.join('\n')}\n`);
    const filtered = await file.storage.query({ resource: 'order' });
    expect(filtered).toHaveLength(5);
    expect(filtered[2]).toMatchObject({ action: 'unreadable', result: 'failure' });
    expect(await reasons(filtered)).toHaveLength(1);
    const limited = await file.storage.query({ limit: 2 });
    expect(limited.map((entry) => entry.action)).toEqual(['unreadable', 'pay', 'pay']);
    expect(await reasons(limited)).toHaveLength(1);
  });

  /**
   * A signed file trail whose single line is changed by `tamper`, then read
   * back: its entries and verification result.
   */
  async function tamperedFile(
    tamper: (line: string) => string,
  ): Promise<{ entries: StoredAuditEntry[]; reasons: string[] }> {
    const file = signedFile();
    await filled(file.storage);
    const lines = file.text().trimEnd().split('\n');
    lines[2] = tamper(lines[2]!);
    file.setText(`${lines.join('\n')}\n`);
    const entries = await file.storage.query({});
    return { entries, reasons: await reasons(entries) };
  }

  it('an unchanged signed file record verifies', async () => {
    const { entries, reasons: failed } = await tamperedFile((line) => line);
    expect(entries).toHaveLength(5);
    expect(entries[2]!.action).toBe('pay');
    expect(failed).toEqual([]);
  });

  it('a record with an unknown field is reported', async () => {
    const { entries, reasons: failed } = await tamperedFile((line) =>
      line.replace(/}$/, ',"note":"added"}'),
    );
    expect(entries[2]).toMatchObject({ action: 'unreadable', result: 'failure', id: '' });
    expect(failed).toEqual(['mac-mismatch']);
  });

  it('a record with a repeated field is reported', async () => {
    const { entries, reasons: failed } = await tamperedFile((line) =>
      line.replace('"action":"pay"', '"action":"refund","action":"pay"'),
    );
    expect(entries[2]).toMatchObject({ action: 'unreadable', result: 'failure', id: '' });
    expect(failed).toEqual(['mac-mismatch']);
  });

  it('a record whose empty body was set to a non-object is reported', async () => {
    for (const value of ['false', '0', 'null']) {
      const { entries, reasons: failed } = await tamperedFile((line) =>
        line.replace(/}$/, `,"after":${value}}`),
      );
      expect(entries[2], value).toMatchObject({
        action: 'unreadable',
        result: 'failure',
        id: '',
      });
      expect(failed, value).toEqual(['mac-mismatch']);
    }
  });

  it('a record whose empty body was changed to another object fails the check', async () => {
    const { entries, reasons: failed } = await tamperedFile((line) =>
      line.replace(/}$/, ',"after":{"a":1}}'),
    );
    expect(entries[2]!.after).toEqual({ a: 1 });
    expect(failed).toEqual(['mac-mismatch']);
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

  it('in a table: a body column set to a non-object is reported', async () => {
    const client = new FakeAuditDbClient();
    const storage = new DatabaseAuditStorage({ client });
    await filled(storage);
    expect(await reasons(await storage.query({}))).toEqual([]);
    const rows = await client.select('audit_logs');
    rows[0]!.after = false;
    rows[1]!.after = 0;
    rows[2]!.after = 'null';
    const entries = await storage.query({});
    expect(entries.map((entry) => entry.after)).toEqual([
      { unreadable: true },
      { unreadable: true },
      { unreadable: true },
      undefined,
      undefined,
    ]);
    expect(await reasons(entries)).toEqual(['mac-mismatch', 'mac-mismatch', 'mac-mismatch']);
  });

  it('in a table: a damaged row stays in a time-filtered and limited read', async () => {
    const client = new FakeAuditDbClient();
    const storage = new DatabaseAuditStorage({ client });
    await filled(storage);
    const rows = await client.select('audit_logs');
    rows[0]!.integrity = '{not json';
    const from = Number(rows[1]!.timestamp);
    const filtered = await storage.query({ from });
    expect(filtered).toHaveLength(5);
    expect(filtered[0]!.integrity).toEqual({ keyId: '', mac: '' });
    expect(await reasons(filtered)).toEqual(['mac-mismatch']);
    const limited = await storage.query({ limit: 2 });
    expect(limited).toHaveLength(3);
    expect(limited[0]!.integrity).toEqual({ keyId: '', mac: '' });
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
