/**
 * Keyed integrity: the canonical JSON is stable under key order at
 * every depth and excludes the stamp; every field of a signed entry is
 * covered by the MAC; swapping two entries' stamps fails both; a rotated key
 * verifies its entries when both keys are supplied; a malformed key set is
 * refused when `AuditPlugin(...)` is called, with no key bytes in any message;
 * the MAC is compared byte for byte, so a near-miss fails; and all four
 * storages round-trip the stamp exactly — a read-back entry verifies as
 * `valid` from every one of them.
 */
import { describe, expect, it } from 'vitest';
import * as nodeFs from 'node:fs/promises';
import { tempDir } from '../../../../test/node-helpers.ts';
import type { IFileSystem, ILogger, IRuntimeServices, LogMetadata } from '@setu-ts/common';
import { createRedactionService } from '@setu-ts/common';
import {
  AuditPlugin,
  AuditService,
  DatabaseAuditStorage,
  FileAuditStorage,
  LogAuditStorage,
  MemoryAuditStorage,
  verifyAuditEntries,
} from '../../src/index.ts';
import type { AuditIntegrityOptions, StoredAuditEntry } from '../../src/index.ts';
import type { IAuditStorage } from '../../src/interfaces/index.ts';
import { canonicalAuditJson, signAuditEntry } from '../../src/integrity/integrity.ts';
import { freezeAuditRecord } from '../../src/storage/audit-record.ts';
import { FakeAuditDbClient } from '../fixtures/fake-audit-db-client.ts';

const SECRET = 'integrity-secret-that-is-at-least-32-bytes';
const OTHER_SECRET = 'second-secret-that-is-also-at-least-32-bytes';
const KEYS: AuditIntegrityOptions['keys'] = { k1: SECRET, k2: OTHER_SECRET };
const subtle = globalThis.crypto.subtle;

/** A fake runtime with the REAL `subtle` — signing is the behaviour under test. */
function makeRuntime(): IRuntimeServices {
  return {
    platform: () => 'node' as never,
    version: () => '1.0.0',
    hostname: () => 'localhost',
    uuid: () => 'test-uuid-1234',
    randomBytes: () => new Uint8Array([1, 2]),
    subtle,
    now: () => 1700000000000,
    hrtime: () => 12345,
    setTimeout: () => 1 as never,
    clearTimeout: () => {},
    setInterval: () => 2 as never,
    clearInterval: () => {},
    env: {},
    exit: () => {
      throw new Error('exit called');
    },
  };
}

/** One entry carrying EVERY optional field, for the field-by-field edits. */
const FULL_ENTRY: StoredAuditEntry = {
  id: 'entry-1',
  timestamp: 1700000000000,
  action: 'user.update',
  resource: 'user',
  resourceId: 'r1',
  userId: 'u1',
  result: 'success',
  before: { name: 'old', nested: { depth: 1 } },
  after: { name: 'new', tags: ['z', 'a'] },
  metadata: { ip: '10.0.0.1', count: 2 },
};

/** The node-backed `IFileSystem` for the file round trip. */
const nodeFsAdapter: IFileSystem = {
  readFile: async (path) => new Uint8Array(await nodeFs.readFile(path)),
  writeFile: async (path, data) => {
    await nodeFs.writeFile(path, data);
  },
  stat: async (path) => {
    const stats = await nodeFs.stat(path);
    return { isFile: stats.isFile(), isDirectory: stats.isDirectory(), size: stats.size };
  },
  readdir: async (path) => await nodeFs.readdir(path),
  mkdir: async (path, options) => {
    await nodeFs.mkdir(path, options);
  },
  rm: async (path, options) => {
    await nodeFs.rm(path, options);
  },
};

describe('canonicalAuditJson', () => {
  it('is stable under key order at every depth, and pinned to the sorted form', () => {
    const shuffled: StoredAuditEntry = {
      metadata: { count: 2, ip: '10.0.0.1' },
      result: 'success',
      resource: 'user',
      resourceId: 'r1',
      userId: 'u1',
      action: 'user.update',
      timestamp: 1700000000000,
      id: 'entry-1',
      before: { nested: { depth: 1 }, name: 'old' },
      after: { tags: ['z', 'a'], name: 'new' },
    };
    expect(canonicalAuditJson(shuffled)).toBe(canonicalAuditJson(FULL_ENTRY));
    expect(canonicalAuditJson(FULL_ENTRY)).toBe(
      '{"action":"user.update","after":{"name":"new","tags":["z","a"]},' +
        '"before":{"name":"old","nested":{"depth":1}},' +
        '"id":"entry-1","metadata":{"count":2,"ip":"10.0.0.1"},' +
        '"resource":"user","resourceId":"r1","result":"success",' +
        '"timestamp":1700000000000,"userId":"u1"}',
    );
  });

  it('drops keys whose value is undefined', () => {
    const withUndefined: StoredAuditEntry = {
      id: '1',
      timestamp: 0,
      action: 'a',
      resource: 'r',
      result: 'success',
      metadata: { x: undefined, y: 1 },
    };
    const withoutKey: StoredAuditEntry = {
      id: '1',
      timestamp: 0,
      action: 'a',
      resource: 'r',
      result: 'success',
      metadata: { y: 1 },
    };
    expect(canonicalAuditJson(withUndefined)).toBe(canonicalAuditJson(withoutKey));
    expect(canonicalAuditJson(withUndefined)).toBe(
      '{"action":"a","id":"1","metadata":{"y":1},"resource":"r","result":"success","timestamp":0}',
    );
  });

  it('excludes the integrity stamp and keeps array order', () => {
    const stamped: StoredAuditEntry = {
      ...FULL_ENTRY,
      integrity: { keyId: 'k1', mac: 'ff'.repeat(32) },
    };
    expect(canonicalAuditJson(stamped)).toBe(canonicalAuditJson(FULL_ENTRY));
    // An array is NOT sorted: its order is part of the signed content.
    expect(canonicalAuditJson(FULL_ENTRY)).toContain('"tags":["z","a"]');
  });

  it('serializes an undefined array element as null, exactly as JSON does', () => {
    const withHole: StoredAuditEntry = { ...FULL_ENTRY, metadata: { list: ['a', undefined, 'b'] } };
    expect(canonicalAuditJson(withHole)).toContain('"list":["a",null,"b"]');
  });
});

describe('signAuditEntry', () => {
  it('returns the key id and a 64-character lowercase hex MAC', async () => {
    const stamp = await signAuditEntry(FULL_ENTRY, 'k1', SECRET, subtle);
    expect(stamp.keyId).toBe('k1');
    expect(stamp.mac).toMatch(/^[0-9a-f]{64}$/);
  });

  it('signs a string key and its UTF-8 bytes identically', async () => {
    const fromString = await signAuditEntry(FULL_ENTRY, 'k1', SECRET, subtle);
    const fromBytes = await signAuditEntry(
      FULL_ENTRY,
      'k1',
      new TextEncoder().encode(SECRET),
      subtle,
    );
    expect(fromBytes.mac).toBe(fromString.mac);
  });
});

describe('AuditService integrity', () => {
  it('signs the final frozen record and stores the stamp frozen beside it', async () => {
    const storage = new MemoryAuditStorage();
    const service = new AuditService(storage, makeRuntime(), undefined, {
      keys: KEYS,
      current: 'k1',
    });
    await service.log({
      action: 'user.update',
      resource: 'user',
      resourceId: 'r1',
      userId: 'u1',
      result: 'success',
      before: { name: 'old' },
      after: { name: 'new' },
      metadata: { ip: '10.0.0.1' },
    });
    const [entry] = await storage.query();
    expect(entry?.integrity?.keyId).toBe('k1');
    expect(entry?.integrity?.mac).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.isFrozen(entry)).toBe(true);
    expect(Object.isFrozen(entry?.integrity)).toBe(true);
    expect((await verifyAuditEntries([entry!], KEYS)).valid).toBe(true);
  });

  it('signs the REDACTED body, so the stored record verifies as-is', async () => {
    const storage = new MemoryAuditStorage();
    const service = new AuditService(
      storage,
      makeRuntime(),
      createRedactionService({ fields: { password: 'secret' } }),
      { keys: KEYS, current: 'k1' },
    );
    await service.log({
      action: 'user.update',
      resource: 'user',
      result: 'success',
      before: { password: 'plain-before' },
      after: { password: 'plain-after' },
    });
    const [entry] = await storage.query();
    expect(entry?.before).toEqual({ password: '[Redacted]' });
    expect((await verifyAuditEntries([entry!], KEYS)).valid).toBe(true);
  });

  it('writes the stamped record through appendIn when a scope is given', async () => {
    const rows: StoredAuditEntry[] = [];
    const storage: IAuditStorage = {
      append: () => Promise.resolve(),
      appendIn: (_scope, entry) => {
        rows.push(entry);
        return Promise.resolve();
      },
      query: () => Promise.resolve([]),
      isReady: () => true,
      close: () => Promise.resolve(),
    };
    const service = new AuditService(storage, makeRuntime(), undefined, {
      keys: KEYS,
      current: 'k1',
    });
    const scope = { getRepository: () => ({ create: () => Promise.resolve({}) }) };
    await service.log({ action: 'a', resource: 'r', result: 'success' }, { scope });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.integrity?.keyId).toBe('k1');
    expect((await verifyAuditEntries(rows, KEYS)).valid).toBe(true);
  });

  it('leaves the stamp absent when integrity is not configured', async () => {
    const storage = new MemoryAuditStorage();
    const service = new AuditService(storage, makeRuntime());
    await service.log({ action: 'a', resource: 'r', result: 'success' });
    const [entry] = await storage.query();
    expect(entry?.integrity).toBeUndefined();
  });
});

describe('verifyAuditEntries', () => {
  it('an edit to any signed field fails verification as mac-mismatch', async () => {
    const stamp = await signAuditEntry(FULL_ENTRY, 'k1', SECRET, subtle);
    const signed: StoredAuditEntry = { ...FULL_ENTRY, integrity: stamp };
    const edits: ReadonlyArray<readonly [string, StoredAuditEntry]> = [
      ['action', { ...signed, action: 'user.delete' }],
      ['resource', { ...signed, resource: 'account' }],
      ['resourceId', { ...signed, resourceId: 'r2' }],
      ['userId', { ...signed, userId: 'u2' }],
      ['result', { ...signed, result: 'failure' }],
      ['before', { ...signed, before: { name: 'changed' } }],
      ['after', { ...signed, after: { name: 'changed' } }],
      ['metadata', { ...signed, metadata: { ip: '10.0.0.2' } }],
      ['id', { ...signed, id: 'entry-2' }],
      ['timestamp', { ...signed, timestamp: 1700000000001 }],
    ];
    for (const [field, edited] of edits) {
      const result = await verifyAuditEntries([edited], KEYS);
      expect(result.valid, field).toBe(false);
      expect(result.failures, field).toEqual([{ id: edited.id, reason: 'mac-mismatch' }]);
    }
  });

  it("swapping two entries' stamps fails both", async () => {
    const entryA = { ...FULL_ENTRY, id: 'a' };
    const entryB = { ...FULL_ENTRY, id: 'b' };
    const stampA = await signAuditEntry(entryA, 'k1', SECRET, subtle);
    const stampB = await signAuditEntry(entryB, 'k1', SECRET, subtle);
    const result = await verifyAuditEntries(
      [
        { ...entryA, integrity: stampB },
        { ...entryB, integrity: stampA },
      ],
      KEYS,
    );
    expect(result.valid).toBe(false);
    expect(result.failures).toEqual([
      { id: 'a', reason: 'mac-mismatch' },
      { id: 'b', reason: 'mac-mismatch' },
    ]);
  });

  it('an entry stamped with a key the verifier does not hold reports unknown-key', async () => {
    const stamp = await signAuditEntry(FULL_ENTRY, 'k1', SECRET, subtle);
    const result = await verifyAuditEntries([{ ...FULL_ENTRY, integrity: stamp }], {
      k2: OTHER_SECRET,
    });
    expect(result).toEqual({ valid: false, failures: [{ id: 'entry-1', reason: 'unknown-key' }] });
  });

  it('an entry without a stamp reports missing, and an empty trail verifies', async () => {
    const result = await verifyAuditEntries([FULL_ENTRY], KEYS);
    expect(result).toEqual({ valid: false, failures: [{ id: 'entry-1', reason: 'missing' }] });
    expect(await verifyAuditEntries([], KEYS)).toEqual({ valid: true, failures: [] });
  });

  it('keeps rotation honest: entries signed under k1 then k2 verify with both keys', async () => {
    const storage = new MemoryAuditStorage();
    let count = 0;
    const runtime = { ...makeRuntime(), uuid: () => `uuid-${++count}` };
    const first = new AuditService(storage, runtime, undefined, { keys: KEYS, current: 'k1' });
    await first.log({ action: 'a', resource: 'r', result: 'success' });
    const second = new AuditService(storage, runtime, undefined, { keys: KEYS, current: 'k2' });
    await second.log({ action: 'b', resource: 'r', result: 'success' });
    const entries = await storage.query();
    expect(entries.map((entry) => entry.integrity?.keyId)).toEqual(['k1', 'k2']);
    expect((await verifyAuditEntries(entries, KEYS)).valid).toBe(true);
    // With only the old key supplied, the newer entry is unknown-key.
    const oldOnly = await verifyAuditEntries(entries, { k1: SECRET });
    expect(oldOnly.valid).toBe(false);
    expect(oldOnly.failures).toEqual([{ id: entries[1]!.id, reason: 'unknown-key' }]);
  });

  it('compares the MAC byte for byte: a near-miss differing only in the last character fails', async () => {
    const stamp = await signAuditEntry(FULL_ENTRY, 'k1', SECRET, subtle);
    // A comparison that stopped at the first differing byte, or compared only
    // a prefix, would still catch this — one that compared too LITTLE (a
    // truncated or partial MAC) would pass it. The stamp differs in exactly
    // one position, the last.
    const nearMiss = stamp.mac.slice(0, -1) + (stamp.mac.endsWith('0') ? '1' : '0');
    expect(nearMiss).not.toBe(stamp.mac);
    const result = await verifyAuditEntries(
      [{ ...FULL_ENTRY, integrity: { keyId: 'k1', mac: nearMiss } }],
      KEYS,
    );
    expect(result.failures).toEqual([{ id: 'entry-1', reason: 'mac-mismatch' }]);
  });

  it('a malformed or wrong-length stored MAC fails as mac-mismatch, never throws', async () => {
    const stamp = await signAuditEntry(FULL_ENTRY, 'k1', SECRET, subtle);
    const macs = ['z'.repeat(64), stamp.mac.slice(0, 63), stamp.mac.slice(0, 62)];
    for (const mac of macs) {
      const result = await verifyAuditEntries(
        [{ ...FULL_ENTRY, integrity: { keyId: 'k1', mac } }],
        KEYS,
      );
      expect(result.failures).toEqual([{ id: 'entry-1', reason: 'mac-mismatch' }]);
    }
  });

  it('a corrupted stamp is reported, never thrown, and verification of the other entries continues', async () => {
    const stamp = await signAuditEntry(FULL_ENTRY, 'k1', SECRET, subtle);
    const healthy: StoredAuditEntry = { ...FULL_ENTRY, integrity: stamp };
    const corrupted: ReadonlyArray<
      readonly [string, unknown, 'missing' | 'unknown-key' | 'mac-mismatch']
    > = [
      ['a null stamp', null, 'missing'],
      ['a string stamp', 'not-a-stamp', 'missing'],
      ['a number stamp', 7, 'missing'],
      ['a stamp without a keyId', { mac: 'ff'.repeat(32) }, 'unknown-key'],
      ['a stamp with a null keyId', { keyId: null, mac: 'ff'.repeat(32) }, 'unknown-key'],
      ['a stamp with a numeric keyId', { keyId: 42, mac: 'ff'.repeat(32) }, 'unknown-key'],
      ['a stamp without a mac', { keyId: 'k1' }, 'mac-mismatch'],
      ['a stamp with a null mac', { keyId: 'k1', mac: null }, 'mac-mismatch'],
      ['a stamp with a numeric mac', { keyId: 'k1', mac: 42 }, 'mac-mismatch'],
    ];
    for (const [label, integrity, reason] of corrupted) {
      // The corrupted entries sit on BOTH sides of the healthy one: a throw
      // would reject the whole call, and a loop that stopped at the first
      // failure would drop the trailing entry. The report must hold exactly
      // the two corrupted failures, in input order, and never the healthy one.
      const before = { ...FULL_ENTRY, id: 'bad-1', integrity } as unknown as StoredAuditEntry;
      const after = { ...FULL_ENTRY, id: 'bad-2', integrity } as unknown as StoredAuditEntry;
      const result = await verifyAuditEntries([before, healthy, after], KEYS);
      expect(result.valid, label).toBe(false);
      expect(result.failures, label).toEqual([
        { id: 'bad-1', reason },
        { id: 'bad-2', reason },
      ]);
    }
  });
});

describe('AuditPlugin integrity validation (at factory call)', () => {
  it('refuses short keys, an empty key set, or an unknown current key with RangeError', () => {
    const shortString = 'TOO-SHORT-SECRET';
    expect(() => AuditPlugin({ integrity: { keys: { k1: shortString }, current: 'k1' } })).toThrow(
      RangeError,
    );
    expect(() =>
      AuditPlugin({ integrity: { keys: { k1: new Uint8Array(31) }, current: 'k1' } }),
    ).toThrow(RangeError);
    expect(() => AuditPlugin({ integrity: { keys: {}, current: 'k1' } })).toThrow(RangeError);
    expect(() => AuditPlugin({ integrity: { keys: { k1: SECRET }, current: 'k2' } })).toThrow(
      RangeError,
    );
  });

  it('never puts key bytes in a refusal message', () => {
    const shortString = 'TOO-SHORT-SECRET';
    const refusals = [
      () => AuditPlugin({ integrity: { keys: { k1: shortString }, current: 'k1' } }),
      () => AuditPlugin({ integrity: { keys: { k1: new Uint8Array(31) }, current: 'k1' } }),
      () => AuditPlugin({ integrity: { keys: {}, current: 'k1' } }),
      () => AuditPlugin({ integrity: { keys: { k1: SECRET }, current: 'k2' } }),
    ];
    for (const refuse of refusals) {
      let message = '';
      try {
        refuse();
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).not.toContain(shortString);
      expect(message).not.toContain(SECRET);
      expect(message).not.toContain(OTHER_SECRET);
    }
  });

  it('counts a string key as its UTF-8 bytes', () => {
    // 16 two-byte characters are 32 UTF-8 bytes: accepted.
    expect(() =>
      AuditPlugin({ integrity: { keys: { k1: '\u00e9'.repeat(16) }, current: 'k1' } }),
    ).not.toThrow();
    // 16 one-byte characters are 16 bytes: refused.
    expect(() =>
      AuditPlugin({ integrity: { keys: { k1: 'a'.repeat(16) }, current: 'k1' } }),
    ).toThrow(RangeError);
    // Exactly 32 bytes: accepted.
    expect(() =>
      AuditPlugin({ integrity: { keys: { k1: 'a'.repeat(32) }, current: 'k1' } }),
    ).not.toThrow();
  });
});

describe('integrity key shapes — refused at BOTH entry points', () => {
  const badKeys: ReadonlyArray<readonly [string, unknown]> = [
    ['a 1-byte ArrayBuffer', new ArrayBuffer(1)],
    ['a large ArrayBuffer', new ArrayBuffer(1024)],
    ['a number', 64],
    ['an object carrying a length property', { length: 64 }],
  ];

  it('the AuditPlugin factory refuses every undeclared key shape', () => {
    for (const [label, key] of badKeys) {
      expect(
        () => AuditPlugin({ integrity: { keys: { k1: key as Uint8Array }, current: 'k1' } }),
        label,
      ).toThrow(RangeError);
    }
  });

  it('the AuditService constructor refuses every undeclared key shape', () => {
    for (const [label, key] of badKeys) {
      expect(
        () =>
          new AuditService(new MemoryAuditStorage(), makeRuntime(), undefined, {
            keys: { k1: key as Uint8Array },
            current: 'k1',
          }),
        label,
      ).toThrow(RangeError);
    }
  });

  it('both entry points accept the declared key shapes', () => {
    const declared: ReadonlyArray<readonly [string, string | Uint8Array]> = [
      ['a 32-byte string', 'a'.repeat(32)],
      ['a 16-character string of 32 UTF-8 bytes', '\u00e9'.repeat(16)],
      ['a 32-byte Uint8Array', new Uint8Array(32)],
    ];
    for (const [label, key] of declared) {
      expect(
        () => AuditPlugin({ integrity: { keys: { k1: key }, current: 'k1' } }),
        label,
      ).not.toThrow();
      expect(
        () =>
          new AuditService(new MemoryAuditStorage(), makeRuntime(), undefined, {
            keys: { k1: key },
            current: 'k1',
          }),
        label,
      ).not.toThrow();
    }
  });
});

describe('integrity round trips — every storage persists and returns the stamp unchanged', () => {
  const entry = {
    action: 'user.update',
    resource: 'user',
    resourceId: 'r1',
    result: 'success',
    before: { name: 'old' },
    after: { name: 'new' },
    metadata: { ip: '10.0.0.1' },
  } as const;

  it('memory: the read-back entry verifies as valid', async () => {
    const storage = new MemoryAuditStorage();
    const service = new AuditService(storage, makeRuntime(), undefined, {
      keys: KEYS,
      current: 'k1',
    });
    await service.log(entry);
    const entries = await storage.query();
    expect(entries).toHaveLength(1);
    expect((await verifyAuditEntries(entries, KEYS)).valid).toBe(true);
  });

  it('file: the JSONL line carries the stamp and the read-back entry verifies', async () => {
    const dir = await tempDir({ prefix: 'audit-integrity-' });
    const path = `${dir}/audit.log`;
    const storage = new FileAuditStorage({ fs: nodeFsAdapter, path });
    const service = new AuditService(storage, makeRuntime(), undefined, {
      keys: KEYS,
      current: 'k1',
    });
    await service.log(entry);
    const entries = await storage.query();
    expect(entries).toHaveLength(1);
    expect((await verifyAuditEntries(entries, KEYS)).valid).toBe(true);
    // The stamp is in the line itself, not reconstructed on read.
    const raw = await nodeFs.readFile(path, 'utf8');
    expect(JSON.parse(raw).integrity).toEqual(entries[0]?.integrity);
  });

  it('a file line written by the released version, with optional fields left out, verifies', async () => {
    const entry: StoredAuditEntry = {
      action: 'pay',
      resource: 'order',
      result: 'success',
      id: 'old-1',
      timestamp: 1700000000000,
    };
    const stamp = await signAuditEntry(entry, 'k1', SECRET, subtle);
    const line = JSON.stringify(freezeAuditRecord({ ...entry, integrity: stamp }));
    expect(Object.keys(JSON.parse(line) as Record<string, unknown>)).toEqual([
      'action',
      'resource',
      'result',
      'integrity',
      'id',
      'timestamp',
    ]);
    const dir = await tempDir({ prefix: 'audit-released-' });
    const path = `${dir}/audit.log`;
    await nodeFs.writeFile(path, `${line}\n`);
    const storage = new FileAuditStorage({ fs: nodeFsAdapter, path });
    const entries = await storage.query();
    expect(entries).toHaveLength(1);
    expect(entries[0]?.id).toBe('old-1');
    expect(entries[0]?.integrity).toEqual(stamp);
    expect(await verifyAuditEntries(entries, KEYS)).toEqual({ valid: true, failures: [] });
  });

  it('log: the recorded record carries the stamp and verifies', async () => {
    const logged: unknown[] = [];
    const logger: ILogger = {
      level: 'info',
      fatal: () => {},
      error: () => {},
      warn: () => {},
      info: (_message: string, metadata?: LogMetadata) => {
        logged.push(metadata);
      },
      debug: () => {},
      trace: () => {},
      child: () => logger,
    };
    const storage = new LogAuditStorage({ logger });
    const service = new AuditService(storage, makeRuntime(), undefined, {
      keys: KEYS,
      current: 'k1',
    });
    await service.log(entry);
    expect(logged).toHaveLength(1);
    const record = logged[0] as StoredAuditEntry;
    expect(record.integrity?.keyId).toBe('k1');
    expect((await verifyAuditEntries([record], KEYS)).valid).toBe(true);
  });

  it('database: the row gains the integrity column and the read-back entry verifies', async () => {
    const client = new FakeAuditDbClient();
    const storage = new DatabaseAuditStorage({ client });
    const service = new AuditService(storage, makeRuntime(), undefined, {
      keys: KEYS,
      current: 'k1',
    });
    await service.log(entry);
    expect(client.inserts).toHaveLength(1);
    const row = client.inserts[0]!.row;
    expect(typeof row.integrity).toBe('string');
    expect(JSON.parse(String(row.integrity)).keyId).toBe('k1');
    const entries = await storage.query();
    expect(entries).toHaveLength(1);
    expect(entries[0]?.integrity).toEqual(JSON.parse(String(row.integrity)));
    expect((await verifyAuditEntries(entries, KEYS)).valid).toBe(true);
  });

  it('database: an unstamped entry writes no integrity column and comes back ABSENT', async () => {
    const client = new FakeAuditDbClient();
    const storage = new DatabaseAuditStorage({ client });
    const service = new AuditService(storage, makeRuntime());
    await service.log(entry);
    // No column at all, so an audit table created before integrity keeps working.
    expect(Object.hasOwn(client.inserts[0]!.row, 'integrity')).toBe(false);
    const entries = await storage.query();
    expect(entries[0]?.integrity).toBeUndefined();
    // Absent, never a different value: verification reports `missing`.
    const result = await verifyAuditEntries(entries, KEYS);
    expect(result.failures).toEqual([{ id: entries[0]!.id, reason: 'missing' }]);
  });

  it('database: an unreadable integrity column is one reported failure, never a thrown error', async () => {
    // The table IS the contract: every unreadable column form is
    // one failed entry — `mac-mismatch` — with the rest of the trail read
    // and verified normally.
    const corruptColumns: ReadonlyArray<readonly [string, string]> = [
      ['an unparseable column', '{not json'],
      ['a number column', '42'],
      ['a string column', '"x"'],
      ['a null JSON column', 'null'],
      ['an array column', '[1,2]'],
    ];
    for (const [label, column] of corruptColumns) {
      const client = new FakeAuditDbClient();
      const storage = new DatabaseAuditStorage({ client });
      let count = 0;
      const runtime = { ...makeRuntime(), uuid: () => `uuid-${++count}` };
      const service = new AuditService(storage, runtime, undefined, {
        keys: KEYS,
        current: 'k1',
      });
      await service.log(entry);
      // The corrupt row sits among good ones: a throw would reject the whole
      // query, and a read that stopped at the first failure would drop the
      // rows behind it.
      await client.insert('audit_logs', {
        id: 'corrupt-row',
        timestamp: 1700000000001,
        action: 'user.delete',
        resource: 'user',
        resource_id: null,
        user_id: null,
        result: 'success',
        before: null,
        after: null,
        metadata: null,
        integrity: column,
      });
      await service.log(entry);
      const entries = await storage.query();
      expect(entries, label).toHaveLength(3);
      const result = await verifyAuditEntries(entries, KEYS);
      expect(result.valid, label).toBe(false);
      expect(result.failures, label).toEqual([{ id: 'corrupt-row', reason: 'mac-mismatch' }]);
      // The corrupt row comes back as the empty stamp — the column's text
      // reaches no entry — and the report carries only ids and reasons.
      const corruptEntry = entries.find((candidate) => candidate.id === 'corrupt-row');
      expect(corruptEntry?.integrity, label).toEqual({ keyId: '', mac: '' });
      expect(JSON.stringify(result), label).not.toContain(column);
    }
  });

  it('database: a null integrity column still comes back ABSENT and reports missing', async () => {
    const client = new FakeAuditDbClient();
    const storage = new DatabaseAuditStorage({ client });
    await client.insert('audit_logs', {
      id: 'null-column',
      timestamp: 1700000000000,
      action: 'user.delete',
      resource: 'user',
      resource_id: null,
      user_id: null,
      result: 'success',
      before: null,
      after: null,
      metadata: null,
      integrity: null,
    });
    const entries = await storage.query();
    expect(entries[0]?.integrity).toBeUndefined();
    const result = await verifyAuditEntries(entries, KEYS);
    expect(result.failures).toEqual([{ id: 'null-column', reason: 'missing' }]);
  });
  it('database: an entry whose after holds a Date verifies after the round trip', async () => {
    const client = new FakeAuditDbClient();
    const storage = new DatabaseAuditStorage({ client });
    const service = new AuditService(storage, makeRuntime(), undefined, {
      keys: KEYS,
      current: 'k1',
    });
    await service.log({
      ...entry,
      after: { name: 'new', updatedAt: new Date('2026-12-09T00:00:00.000Z') },
    });
    const entries = await storage.query();
    expect(entries[0]?.after).toEqual({ name: 'new', updatedAt: '2026-12-09T00:00:00.000Z' });
    expect((await verifyAuditEntries(entries, KEYS)).valid).toBe(true);
  });

  it('a normalized bigint and binary entry verifies after a JSON round trip', async () => {
    // The bigint and binary normalization runs BEFORE signing, so the signed content is
    // already JSON-representable: the stored entry survives a
    // `JSON.parse(JSON.stringify(entry))` round trip and still verifies.
    const client = new FakeAuditDbClient();
    const storage = new DatabaseAuditStorage({ client });
    const service = new AuditService(storage, makeRuntime(), undefined, {
      keys: KEYS,
      current: 'k1',
    });
    await service.log({
      ...entry,
      after: {
        name: 'new',
        balance: 9007199254740993n,
        proof: new Uint8Array([1, 2, 3]),
        nested: { list: [4n] },
      },
    });
    const entries = await storage.query();
    expect(entries[0]?.after).toEqual({
      name: 'new',
      balance: '9007199254740993',
      proof: 'AQID',
      nested: { list: ['4'] },
    });
    const roundTripped = JSON.parse(JSON.stringify(entries)) as StoredAuditEntry[];
    expect((await verifyAuditEntries(roundTripped, KEYS)).valid).toBe(true);
  });
});
