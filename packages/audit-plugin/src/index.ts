/**
 * @module
 *
 * Audit trail logging plugin with pluggable storage.
 *
 * Exports the plugin factory, service, four storage backends, option types,
 * and structural client interface.
 */

// ── Plugin factory ──────────────────────────────────────────────────────────

export { AuditPlugin } from './plugin/audit-plugin.ts';

// ── Service ─────────────────────────────────────────────────────────────────

export { AuditService } from './services/audit-service.ts';

// ── Storage backends ────────────────────────────────────────────────────────

export { MemoryAuditStorage } from './storage/memory-audit.ts';
export { LogAuditStorage } from './storage/log-audit.ts';
export { DatabaseAuditStorage } from './storage/database-audit.ts';
export { FileAuditStorage } from './storage/file-audit.ts';

// ── Storage record / query types ────────────────────────────────────────────

/** Stored entries and the criteria of `query`. */
export type { AuditQuery, StoredAuditEntry } from './interfaces/index.ts';
/** The contract of a storage of your own. @since 0.15.0 */
export type { IAuditStorage } from './interfaces/index.ts';

// ── Keyed integrity ───────────────────────────────────────────────

export { verifyAuditEntries } from './integrity/integrity.ts';
export type { AuditVerification } from './integrity/integrity.ts';

// ── Structural client interface (database backend) ──────────────────────────

export type { IAuditDbClient } from './interfaces/index.ts';

// ── Option types ────────────────────────────────────────────────────────────

export type {
  AuditPluginOptions,
  AuditStorageOptions,
  AuditStorageType,
  AuditIntegrityOptions,
  AuditPluginIntegrityOptions,
  AuditSecretKey,
  AuditRecordOptions,
  AuditAttribution,
  AuditAttributionResult,
} from './interfaces/index.ts';

// ── Re-exported from @setu-ts/common ────────────────────────────────

export type { AuditEntry, IAuditLogger } from '@setu-ts/common';
/** Types for scoped writes and store factories. @since 0.15.0 */
export type { IOutboxWriteScope, RegistryFactory } from '@setu-ts/common';
/** Transactional scope refusal. @since 0.14.0 */
export { AuditScopeUnsupportedError } from './errors.ts';
/** Automatic recording refusal. @since 0.14.0 */
export { AuditRecordingUnavailableError } from './errors.ts';
/** Attribution refusal — `record.dataChanges.attribute` without `createAsyncContext`. @since 0.14.0 */
export { AuditAttributionUnavailableError } from './errors.ts';
