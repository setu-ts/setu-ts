/**
 * The audit table's integrity configuration and the read-back check the
 * `GET /audit/verify` route serves.
 *
 * `AuditPlugin` takes its keys as a synchronous record at composition, so the
 * key is read from `AUDIT_INTEGRITY_KEY` in the environment (the audit plugin's
 * README shows the same), and `setu.config.ts` registers the record the verify
 * route reads alongside the plugin.
 *
 * @module
 */
import { CAPABILITIES, createCapabilityToken } from '@setu-ts/common';
import type { IServiceRegistry } from '@setu-ts/common';
import { DatabaseAuditStorage, verifyAuditEntries } from '@setu-ts/audit-plugin';
import type { AuditVerification } from '@setu-ts/audit-plugin';
import { databaseAuditClient } from './client.ts';

/** The entity audit rows live in. */
export const AUDIT_TABLE = 'audit_logs';

/** The key id new audit entries are stamped with. */
export const AUDIT_KEY_ID = 'audit-key';

/** The integrity key record, registered for the verify route. */
export const AUDIT_INTEGRITY_KEYS = createCapabilityToken('audit.integrity-keys');

/**
 * The audit integrity keys by id: the record `AuditPlugin` signs with and
 * {@linkcode verifyAuditTrail} reads back under {@linkcode AUDIT_INTEGRITY_KEYS}.
 *
 * @param auditKey - The current audit key, stored under {@linkcode AUDIT_KEY_ID}
 * @returns The key record
 */
export function auditIntegrityKeys(auditKey: string): Record<string, string> {
  return { [AUDIT_KEY_ID]: auditKey };
}

/**
 * Reads every stored audit entry back through the audit storage and verifies
 * its keyed MAC with the record the audit plugin signs under.
 *
 * @param services - The service registry, holding the database, the key record and runtime
 * @returns `valid: true` for an untouched trail; otherwise one failure per
 *   edited, unstamped or unknown-key entry
 */
export async function verifyAuditTrail(services: IServiceRegistry): Promise<AuditVerification> {
  const runtime = services.get(CAPABILITIES.RUNTIME);
  const keys = services.get<Record<string, string>>(AUDIT_INTEGRITY_KEYS);
  const storage = new DatabaseAuditStorage({
    client: databaseAuditClient(() => services.get(CAPABILITIES.DATABASE)),
    table: AUDIT_TABLE,
  });
  return await verifyAuditEntries(await storage.query(), keys, runtime.subtle);
}
