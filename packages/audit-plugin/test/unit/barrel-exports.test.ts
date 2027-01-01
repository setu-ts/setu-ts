/**
 * Barrel exports — every documented symbol is exported and defined.
 */
import { describe, expect, it } from 'vitest';

import {
  AuditAttributionUnavailableError,
  AuditPlugin,
  AuditRecordingUnavailableError,
  AuditScopeUnsupportedError,
  AuditService,
  DatabaseAuditStorage,
  FileAuditStorage,
  LogAuditStorage,
  MemoryAuditStorage,
  verifyAuditEntries,
} from '../../src/index.ts';
import type {
  AuditAttribution,
  AuditAttributionResult,
  AuditEntry,
  AuditIntegrityOptions,
  AuditPluginOptions,
  AuditQuery,
  AuditRecordOptions,
  AuditStorageOptions,
  AuditStorageType,
  AuditVerification,
  IAuditDbClient,
  IAuditLogger,
  IAuditStorage,
  IOutboxWriteScope,
  RegistryFactory,
  StoredAuditEntry,
} from '../../src/index.ts';

describe('barrel exports', () => {
  it('exports the transactional scope refusal', () => {
    expect(new AuditScopeUnsupportedError()).toBeInstanceOf(Error);
  });
  it('exports the recording refusal', () => {
    const error = new AuditRecordingUnavailableError('needs a source');
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('AuditRecordingUnavailableError');
    expect(error.message).toBe('needs a source');
  });
  it('exports the attribution refusal', () => {
    const error = new AuditAttributionUnavailableError('needs createAsyncContext');
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('AuditAttributionUnavailableError');
    expect(error.message).toBe('needs createAsyncContext');
  });
  it('exports AuditPlugin factory', () => {
    expect(AuditPlugin).toBeDefined();
    expect(typeof AuditPlugin).toBe('function');
  });

  it('exports AuditService class', () => {
    expect(AuditService).toBeDefined();
    expect(typeof AuditService).toBe('function');
  });

  it('exports MemoryAuditStorage class', () => {
    expect(MemoryAuditStorage).toBeDefined();
    expect(typeof MemoryAuditStorage).toBe('function');
  });

  it('exports LogAuditStorage class', () => {
    expect(LogAuditStorage).toBeDefined();
    expect(typeof LogAuditStorage).toBe('function');
  });

  it('exports DatabaseAuditStorage class', () => {
    expect(DatabaseAuditStorage).toBeDefined();
    expect(typeof DatabaseAuditStorage).toBe('function');
  });

  it('exports FileAuditStorage class', () => {
    expect(FileAuditStorage).toBeDefined();
    expect(typeof FileAuditStorage).toBe('function');
  });

  it('IAuditDbClient type compiles', () => {
    const _check: { _type: IAuditDbClient } | null = null;
    expect(_check).toBeNull();
  });

  it('AuditPluginOptions type compiles', () => {
    const opts: AuditPluginOptions = { storage: 'memory' };
    expect(opts.storage).toBe('memory');
  });

  it('names the custom storage contract, factory and scope from the barrel', () => {
    const factory: RegistryFactory<IAuditStorage> = () => new MemoryAuditStorage();
    const opts: AuditPluginOptions = { storage: factory };
    type ScopedWrite = (scope: IOutboxWriteScope, entry: StoredAuditEntry) => Promise<void>;
    const write: ScopedWrite = DatabaseAuditStorage.prototype.appendIn;
    expect(opts.storage).toBe(factory);
    expect(write).toBeTypeOf('function');
  });

  it('AuditStorageType type compiles', () => {
    const type: AuditStorageType = 'log';
    expect(type).toBe('log');
  });

  it('AuditStorageOptions type compiles', () => {
    const opts: AuditStorageOptions = { table: 'custom', path: './log.jsonl' };
    expect(opts.table).toBe('custom');
  });

  it('re-exported IAuditLogger and AuditEntry types compile', () => {
    const _check: { logger: IAuditLogger; entry: AuditEntry } | null = null;
    expect(_check).toBeNull();
  });

  // M70n X4-7: compile-time assertions declared against the BARREL — a
  // runtime-only assertion leaves a dropped type export green.
  it('StoredAuditEntry type is nameable from the barrel', () => {
    const entry: StoredAuditEntry = {
      id: 'entry-1',
      timestamp: 0,
      action: 'user.login',
      resource: 'session',
      result: 'success',
    };
    expect(entry.id).toBe('entry-1');
  });

  it('AuditQuery type is nameable from the barrel', () => {
    const query: AuditQuery = { action: 'user.login', limit: 10 };
    expect(query.limit).toBe(10);
  });

  it('storage query members are typed by the exported barrel types', () => {
    // The whole point of X4-7: the exported storage classes' `query` members'
    // parameter and return types must be NAMEABLE through the barrel.
    type QueryFn = (criteria?: AuditQuery) => Promise<StoredAuditEntry[]>;
    const query: QueryFn = MemoryAuditStorage.prototype.query;
    expect(typeof query).toBe('function');
  });

  // The integrity verifier, its result type, the two option types, and the
  // integrity stamp on `StoredAuditEntry` are all nameable through the
  // barrel — a runtime-only assertion would leave a dropped type export
  // green.
  it('exports the integrity verifier and its result type', () => {
    expect(verifyAuditEntries).toBeDefined();
    expect(typeof verifyAuditEntries).toBe('function');
    const _check: { _type: AuditVerification } | null = null;
    expect(_check).toBeNull();
  });

  it('AuditIntegrityOptions and AuditRecordOptions types compile', () => {
    const integrity: AuditIntegrityOptions = { keys: { k1: 'a'.repeat(32) }, current: 'k1' };
    const record: AuditRecordOptions = { dataChanges: { entities: ['orders'], before: true } };
    const opts: AuditPluginOptions = { storage: 'memory', integrity, record };
    expect(opts.integrity).toBe(integrity);
    expect(opts.record).toBe(record);
  });

  it('AuditAttribution and AuditAttributionResult types compile', async () => {
    // The hook: request context object inside a request, `undefined` outside.
    const attribute: AuditAttribution = (request) => {
      const userId = request?.request.user?.id;
      return {
        ...(userId === undefined ? {} : { userId }),
        metadata: { requestId: request?.id ?? 'none' },
      };
    };
    const result: AuditAttributionResult = await attribute(undefined);
    expect(result.userId).toBeUndefined();
    const record: AuditRecordOptions = {
      dataChanges: { entities: ['orders'], attribute },
    };
    expect(record.dataChanges?.attribute).toBe(attribute);
  });

  it('StoredAuditEntry carries the integrity stamp', () => {
    const entry: StoredAuditEntry = {
      id: 'entry-1',
      timestamp: 0,
      action: 'a',
      resource: 'r',
      result: 'success',
      integrity: { keyId: 'k1', mac: 'ab'.repeat(32) },
    };
    expect(entry.integrity?.keyId).toBe('k1');
  });
});
