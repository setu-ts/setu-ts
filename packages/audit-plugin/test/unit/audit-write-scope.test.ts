/**
 * The audit write scope is a unit of work, never the database service: the
 * service also has `getRepository`, but its repository writes outside the
 * caller's transaction. `log` refuses the service with a `TypeError` before
 * anything is stamped, redacted or signed, and before the storage's
 * scope-support check, whatever the storage; a refused call inside a
 * transaction rolls the business write back.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { AuditEntry, IOutboxWriteScope, IRuntimeServices } from '@setu-ts/common';
import { DatabaseService, MemoryAdapter } from '@setu-ts/database-plugin';

import { AuditService } from '../../src/services/audit-service.ts';
import { DatabaseAuditStorage } from '../../src/storage/database-audit.ts';
import { MemoryAuditStorage } from '../../src/index.ts';
import { AuditScopeUnsupportedError } from '../../src/errors.ts';
import { FakeAuditDbClient } from '../fixtures/fake-audit-db-client.ts';

const ENTRY: AuditEntry = { action: 'update', resource: 'account', result: 'success' };

/** A runtime whose `subtle.sign` throws, so a signature attempt is observable. */
function runtime(): IRuntimeServices {
  return {
    platform: () => 'node' as never,
    version: () => 'test',
    hostname: () => 'localhost',
    uuid: () => 'audit-uuid',
    randomBytes: () => new Uint8Array(32),
    subtle: {
      importKey: () => Promise.resolve({} as CryptoKey),
      sign: () => {
        throw new Error('the entry was signed');
      },
    } as unknown as SubtleCrypto,
    now: () => 1_700_000_000_000,
    hrtime: () => 0,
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

async function memoryDb(): Promise<DatabaseService> {
  const adapter = new MemoryAdapter();
  await adapter.connect();
  return new DatabaseService(adapter, (entity) => adapter.createDataSource(entity), 'memory');
}

describe('the audit write scope', () => {
  it('refuses the database service whatever the storage, before the scope-support check', async () => {
    const db = await memoryDb();
    const scope = db as unknown as IOutboxWriteScope;
    // A storage WITHOUT appendIn: a valid unit of work is refused as
    // unsupported, but the service is refused as a TypeError first.
    const memory = new AuditService(new MemoryAuditStorage(), runtime());
    await expect(memory.log(ENTRY, { scope })).rejects.toBeInstanceOf(TypeError);
    await expect(
      memory.log(ENTRY, {
        scope: { getRepository: () => ({ create: () => Promise.resolve() }) },
      }),
    ).rejects.toBeInstanceOf(AuditScopeUnsupportedError);
    // A storage WITH appendIn: the service is still refused, and nothing is
    // appended through the client.
    const client = new FakeAuditDbClient();
    const database = new AuditService(new DatabaseAuditStorage({ client }), runtime());
    await expect(database.log(ENTRY, { scope })).rejects.toThrow(
      /unit of work the transaction\(\.\.\.\) callback received/,
    );
    expect(client.inserts).toEqual([]);
  });

  it('refuses the service before signing when integrity is configured', async () => {
    const db = await memoryDb();
    const service = new AuditService(new MemoryAuditStorage(), runtime(), undefined, {
      keys: { k: 'an-integrity-key-that-is-at-least-32-bytes' },
      current: 'k',
    });
    // The runtime's `subtle.sign` throws; reaching it would surface that error
    // instead of the scope TypeError.
    await expect(
      service.log(ENTRY, { scope: db as unknown as IOutboxWriteScope }),
    ).rejects.toBeInstanceOf(TypeError);
  });

  it('refuses the service inside a transaction and rolls the business write back', async () => {
    const db = await memoryDb();
    const service = new AuditService(
      new DatabaseAuditStorage({ client: new FakeAuditDbClient() }),
      runtime(),
    );
    await expect(
      db.transaction(async (uow) => {
        await uow.getRepository('Order').create({ id: 'o-1' });
        await service.log(ENTRY, { scope: db as unknown as IOutboxWriteScope });
      }),
    ).rejects.toBeInstanceOf(TypeError);
    expect(await db.getRepository('Order').findAll()).toEqual([]);
    expect(await db.getRepository('audit_logs').findAll()).toEqual([]);
  });

  it('accepts the unit of work and commits the audit row with the business write', async () => {
    const db = await memoryDb();
    const service = new AuditService(
      new DatabaseAuditStorage({ client: new FakeAuditDbClient() }),
      runtime(),
    );
    await db.transaction(async (uow) => {
      await uow.getRepository('Order').create({ id: 'o-1' });
      await service.log(ENTRY, { scope: uow });
    });
    expect(await db.getRepository('Order').findAll()).toHaveLength(1);
    expect(await db.getRepository('audit_logs').findAll()).toHaveLength(1);
  });
});
