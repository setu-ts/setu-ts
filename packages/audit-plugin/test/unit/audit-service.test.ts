/**
 * Tests for AuditService — verifies log() stamps id/timestamp, freezes, and
 * delegates to storage.append.
 */
import { describe, expect, it } from 'vitest';
import { AuditService } from '../../src/services/audit-service.ts';
import type {
  AuditIntegrityOptions,
  AuditQuery,
  IAuditStorage,
  StoredAuditEntry,
} from '../../src/interfaces/index.ts';
import type { IRuntimeServices } from '@setu-ts/common';
import { createRedactionService } from '@setu-ts/common';
import { vi } from 'vitest';
import {
  AuditScopeUnsupportedError,
  MemoryAuditStorage,
  LogAuditStorage,
  FileAuditStorage,
  verifyAuditEntries,
} from '../../src/index.ts';

/** A key of the declared shape and length — the same convention the integrity tests use. */
const SECRET = 'integrity-secret-that-is-at-least-32-bytes';

describe('AuditService', () => {
  it('refuses scopes on memory, log and file without calling append or writing', async () => {
    const writeFile = vi.fn(() => Promise.resolve());
    const fs = {
      readFile: () => Promise.resolve(new Uint8Array()),
      writeFile,
      stat: () => Promise.resolve({ isFile: true, isDirectory: false, size: 0 }),
      readdir: () => Promise.resolve([]),
      mkdir: () => Promise.resolve(),
      rm: () => Promise.resolve(),
    };
    const scope = {
      getRepository: vi.fn(() => ({ create: () => Promise.reject(new Error('unreachable')) })),
    };
    for (const storage of [
      new MemoryAuditStorage(),
      new LogAuditStorage(),
      new FileAuditStorage({ fs }),
    ]) {
      const append = vi.spyOn(storage, 'append');
      const service = new AuditService(storage, fakeRuntime);
      await expect(
        service.log({ action: 'update', resource: 'account', result: 'success' }, { scope }),
      ).rejects.toBeInstanceOf(AuditScopeUnsupportedError);
      expect(append).not.toHaveBeenCalled();
      expect(await storage.query()).toEqual([]);
    }
    expect(writeFile).not.toHaveBeenCalled();
    expect(scope.getRepository).not.toHaveBeenCalled();
    expect(new AuditScopeUnsupportedError().name).toBe('AuditScopeUnsupportedError');
  });
  const fakeRuntime: IRuntimeServices = {
    platform: () => 'node' as never,
    version: () => '1.0.0',
    hostname: () => 'localhost',
    uuid: () => 'test-uuid-1234',
    randomBytes: () => new Uint8Array([1, 2]),
    subtle: {} as SubtleCrypto,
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

  function makeFakeStorage(): {
    storage: IAuditStorage;
    appends: StoredAuditEntry[];
  } {
    const appends: StoredAuditEntry[] = [];
    const storage: IAuditStorage = {
      append(entry: StoredAuditEntry): Promise<void> {
        appends.push(entry);
        return Promise.resolve();
      },
      query(_criteria?: AuditQuery): Promise<StoredAuditEntry[]> {
        return Promise.resolve(appends);
      },
      isReady() {
        return true;
      },
      close() {
        return Promise.resolve();
      },
    };
    return { storage, appends };
  }

  it('log() calls storage.append with stamped & frozen record', async () => {
    const { storage, appends } = makeFakeStorage();
    const service = new AuditService(storage, fakeRuntime);

    await service.log({
      action: 'user.delete',
      resource: 'user',
      resourceId: 'r1',
      userId: 'u1',
      result: 'success',
    });

    expect(appends.length).toBe(1);
    const entry = appends[0];
    expect(entry.id).toBe('test-uuid-1234');
    expect(entry.timestamp).toBe(1700000000000);
    expect(entry.action).toBe('user.delete');
    expect(entry.result).toBe('success');

    // Verify frozen — mutation should throw.
    expect(() => {
      // biome-ignore lint/perf/noMutation: testing immutability
      (entry as unknown as Record<string, unknown>).id = 'modified';
    }).toThrow();
  });

  it('passes failure result through', async () => {
    const { storage, appends } = makeFakeStorage();
    const service = new AuditService(storage, fakeRuntime);

    await service.log({
      action: 'login',
      resource: 'auth',
      result: 'failure',
    });

    expect(appends[0].result).toBe('failure');
  });

  it('propagates storage rejection', async () => {
    const storage: IAuditStorage = {
      append(): Promise<void> {
        throw new Error('storage down');
      },
      query(): Promise<StoredAuditEntry[]> {
        return Promise.resolve([]);
      },
      close() {
        return Promise.resolve();
      },
      isReady() {
        return true;
      },
    };
    const service = new AuditService(storage, fakeRuntime);

    await expect(service.log({ action: 'x', resource: 'y', result: 'success' })).rejects.toThrow(
      'storage down',
    );
  });

  it('each log gets a fresh id', async () => {
    let counter = 0;
    const { storage, appends } = makeFakeStorage();
    const svc = new AuditService(storage, {
      ...fakeRuntime,
      uuid: () => 'uuid-' + ++counter,
    });

    await svc.log({ action: 'a', resource: 'r', result: 'success' });
    await svc.log({ action: 'b', resource: 'r', result: 'success' });

    expect(appends[0].id).not.toBe(appends[1].id);
  });

  it('redacts before, after, and metadata before freezing the record', async () => {
    const { storage, appends } = makeFakeStorage();
    const service = new AuditService(
      storage,
      fakeRuntime,
      createRedactionService({ fields: { password: 'secret', 'profile.email': 'pii' } }),
    );

    await service.log({
      action: 'user.update',
      resource: 'user',
      result: 'success',
      before: { password: 'old' },
      after: { profile: { email: 'user@example.test' } },
      metadata: { password: 'metadata-secret' },
    });

    expect(appends[0]?.before).toEqual({ password: '[Redacted]' });
    expect(appends[0]?.after).toEqual({ profile: { email: '[Redacted]' } });
    expect(appends[0]?.metadata).toEqual({ password: '[Redacted]' });
    expect(Object.isFrozen(appends[0])).toBe(true);
  });

  it('redacts a class instance in metadata by its own fields', async () => {
    const { storage, appends } = makeFakeStorage();
    const service = new AuditService(
      storage,
      fakeRuntime,
      createRedactionService({ fields: { '**.password': 'secret' } }),
    );

    class Credentials {
      readonly password = 'metadata-secret';
    }

    await service.log({
      action: 'user.update',
      resource: 'user',
      result: 'success',
      metadata: { credentials: new Credentials() },
    });

    expect(appends[0]?.metadata).toEqual({ credentials: { password: '[Redacted]' } });
  });

  it('keeps all optional bodies unchanged when no redaction service is supplied', async () => {
    const { storage, appends } = makeFakeStorage();
    const service = new AuditService(storage, fakeRuntime);
    const before = { password: 'before' };
    const after = { password: 'after' };
    const metadata = { password: 'metadata' };

    await service.log({
      action: 'user.update',
      resource: 'user',
      result: 'success',
      before,
      after,
      metadata,
    });

    expect(appends[0]?.before).toEqual(before);
    expect(appends[0]?.after).toEqual(after);
    expect(appends[0]?.metadata).toEqual(metadata);
  });

  it('normalizes bigint and binary values in before, after and metadata', async () => {
    const { storage, appends } = makeFakeStorage();
    const service = new AuditService(storage, fakeRuntime);
    // A view over the MIDDLE of a buffer: the bytes of the VIEW, never the
    // whole backing buffer.
    const offsetView = new Uint8Array([9, 1, 2, 3, 8]).subarray(1, 4);

    await service.log({
      action: 'ledger.update',
      resource: 'account',
      result: 'success',
      before: { balance: 9007199254740991n, tags: ['old'] },
      after: {
        balance: 9007199254740993n,
        proof: new Uint8Array([1, 2, 3]),
        tail: offsetView,
        window: new DataView(new Uint8Array([1, 2, 3]).buffer),
        nested: { list: [1n, new Uint8Array([7, 7])] },
      },
      metadata: { blob: new Uint8Array([1, 2, 3]).buffer, seen: new Date(1700000000000) },
    });

    const entry = appends[0];
    expect(entry?.before).toEqual({ balance: '9007199254740991', tags: ['old'] });
    expect(entry?.after).toEqual({
      balance: '9007199254740993',
      proof: 'AQID',
      tail: 'AQID',
      window: 'AQID',
      nested: { list: ['1', 'Bwc='] },
    });
    // The ArrayBuffer becomes the base64 of its bytes; the Date is NOT a
    // plain object and is left to the existing pipeline.
    expect(entry?.metadata).toEqual({ blob: 'AQID', seen: new Date(1700000000000) });
    expect(entry?.metadata?.['seen']).toBeInstanceOf(Date);
  });

  it("leaves the caller's objects unmutated and non-plain objects untouched", async () => {
    const { storage, appends } = makeFakeStorage();
    const service = new AuditService(storage, fakeRuntime);
    class Credentials {
      readonly balance = 5n;
    }
    const creds = new Credentials();
    const after = { balance: 7n, creds };

    await service.log({
      action: 'ledger.update',
      resource: 'account',
      result: 'success',
      after,
    });

    // The caller's own object keeps its bigint: normalization rebuilt copies.
    expect(after.balance).toBe(7n);
    // The class instance is NOT plain: the normalizer did not walk it, so
    // the bigint inside it survived untouched.
    const storedCreds = appends[0]?.after?.['creds'] as { balance: bigint };
    expect(storedCreds.balance).toBe(5n);
  });

  it('keeps an own __proto__ key of a JSON-parsed body as an own key, and it verifies', async () => {
    const { storage, appends } = makeFakeStorage();
    const integrity: AuditIntegrityOptions = { keys: { k1: SECRET }, current: 'k1' };
    const service = new AuditService(
      storage,
      { ...fakeRuntime, subtle: globalThis.crypto.subtle },
      undefined,
      integrity,
    );
    // `JSON.parse` makes `__proto__` an OWN key of the body; a copy built
    // with plain assignment runs the inherited setter and makes it the
    // copy's PROTOTYPE, dropping the key from the copy.
    const before = JSON.parse('{"__proto__":{"x":1},"a":1}') as Record<string, unknown>;

    await service.log({
      action: 'user.update',
      resource: 'user',
      result: 'success',
      before,
    });

    const storedBefore = appends[0]?.before;
    expect(storedBefore).toBeDefined();
    expect(Object.hasOwn(storedBefore!, '__proto__')).toBe(true);
    // The key is an own data property carrying its value — the copy's
    // prototype is still Object.prototype, not the key's value.
    expect(Object.getPrototypeOf(storedBefore!)).toBe(Object.prototype);
    expect(storedBefore!['__proto__']).toEqual({ x: 1 });
    // With integrity on, the stored entry verifies.
    const verification = await verifyAuditEntries(
      [appends[0]],
      integrity.keys,
      globalThis.crypto.subtle,
    );
    expect(verification.valid).toBe(true);
  });

  it('the constructor refuses an empty integrity key set', () => {
    const { storage } = makeFakeStorage();
    expect(
      () => new AuditService(storage, fakeRuntime, undefined, { keys: {}, current: 'k1' }),
    ).toThrow('AuditPlugin integrity requires at least one key');
  });

  it('the constructor refuses a current that names no configured key', () => {
    const { storage } = makeFakeStorage();
    expect(
      () =>
        new AuditService(storage, fakeRuntime, undefined, {
          keys: { k1: SECRET },
          current: 'nope',
        }),
    ).toThrow("AuditPlugin integrity current key 'nope' is not one of the configured keys");
  });
});
