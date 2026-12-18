/**
 * The audit table's integrity configuration, and the read-back check the
 * `GET /audit/verify` route serves.
 *
 * @module
 */
import { CAPABILITIES } from '@setu-ts/common';
import type { IServiceRegistry } from '@setu-ts/common';
import { DatabaseAuditStorage, verifyAuditEntries } from '@setu-ts/audit-plugin';
import type { AuditIntegrityOptions, AuditVerification } from '@setu-ts/audit-plugin';
import { databaseAuditClient } from './client.ts';

/** The entity audit rows live in. */
export const AUDIT_TABLE = 'audit_logs';

/**
 * The demo integrity keys. The current key signs new entries; every listed
 * key still verifies, which is what makes a rotation possible without
 * rewriting the trail. The values are demo keys, not secrets to protect
 * anything real.
 */
export const AUDIT_INTEGRITY: AuditIntegrityOptions = {
  keys: { 'demo-key-2026': 'accounts-example-audit-integrity-key-at-least-32-bytes' },
  current: 'demo-key-2026',
};

/**
 * Reads every stored audit entry back through the audit storage and verifies
 * its keyed MAC.
 *
 * @param services - The service registry, holding the database and runtime
 * @returns `valid: true` for an untouched trail; otherwise one failure per
 *   edited, unstamped or unknown-key entry
 */
export async function verifyAuditTrail(services: IServiceRegistry): Promise<AuditVerification> {
  const runtime = services.get(CAPABILITIES.RUNTIME);
  const storage = new DatabaseAuditStorage({
    client: databaseAuditClient(() => services.get(CAPABILITIES.DATABASE)),
    table: AUDIT_TABLE,
  });
  return await verifyAuditEntries(await storage.query(), AUDIT_INTEGRITY.keys, runtime.subtle);
}
