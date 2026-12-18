/**
 * The audit table's integrity check, served by `GET /audit/verify`.
 *
 * @module
 */
import { CAPABILITIES } from '@setu-ts/common';
import type { IServiceRegistry } from '@setu-ts/common';
import { DatabaseAuditStorage, verifyAuditEntries } from '@setu-ts/audit-plugin';
import type { AuditVerification } from '@setu-ts/audit-plugin';
import { databaseAuditClient } from './client.ts';
import { AUDIT_INTEGRITY_KEY_NAME, AUDIT_KEY_ID } from './audit-key.plugin.ts';

/** The entity audit rows live in. */
export const AUDIT_TABLE = 'audit_logs';

/**
 * Reads every stored audit entry back through the audit storage and verifies
 * its keyed MAC against the key in the credentials file.
 *
 * @param services - The service registry, holding the database, secrets and runtime
 * @returns `valid: true` for an untouched trail; otherwise one failure per
 *   edited, unstamped or unknown-key entry
 */
export async function verifyAuditTrail(services: IServiceRegistry): Promise<AuditVerification> {
  const runtime = services.get(CAPABILITIES.RUNTIME);
  const key = await services.get(CAPABILITIES.SECRETS).get(AUDIT_INTEGRITY_KEY_NAME);
  if (key === null || key === '') {
    throw new Error(
      `The credentials file has no ${AUDIT_INTEGRITY_KEY_NAME}; the audit trail cannot be verified.`,
    );
  }
  const storage = new DatabaseAuditStorage({
    client: databaseAuditClient(() => services.get(CAPABILITIES.DATABASE)),
    table: AUDIT_TABLE,
  });
  return await verifyAuditEntries(await storage.query(), { [AUDIT_KEY_ID]: key }, runtime.subtle);
}
