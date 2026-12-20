/**
 * The audit table's integrity configuration and the read-back check the
 * `GET /audit/verify` route serves.
 *
 * The integrity key is a named secret, `AUDIT_SIGNING_KEY`, sealed in the
 * credentials file beside the other secrets. `AuditPlugin` resolves it from the
 * secrets capability at start (a missing or short one refuses the start), and
 * the verify route reads the same value back through the same source.
 *
 * @module
 */
import { CAPABILITIES } from '@setu-ts/common';
import type { IServiceRegistry } from '@setu-ts/common';
import { DatabaseAuditStorage, verifyAuditEntries } from '@setu-ts/audit-plugin';
import type { AuditVerification } from '@setu-ts/audit-plugin';
import { databaseAuditClient } from './client.ts';

/** The entity audit rows live in. */
export const AUDIT_TABLE = 'audit_logs';

/** The key id new audit entries are stamped with. */
export const AUDIT_KEY_ID = 'audit-key';

/** The secret the audit integrity key is sealed under in the credentials file. */
export const AUDIT_SECRET_NAME = 'AUDIT_SIGNING_KEY';

/** The `integrity` option `AuditPlugin` signs with: one key, named by its secret. */
export const AUDIT_INTEGRITY = {
  keys: { [AUDIT_KEY_ID]: { secretName: AUDIT_SECRET_NAME } },
  current: AUDIT_KEY_ID,
} as const;

/**
 * Reads the audit key the way `AuditPlugin` resolved it at start: the secrets
 * manager first, then the runtime environment. (This example registers no
 * configuration plugin, the source the audit plugin would try in between.)
 *
 * @param services - The service registry
 * @returns The key's value
 * @throws {Error} When neither source holds it; the start would have refused
 */
async function readAuditKey(services: IServiceRegistry): Promise<string> {
  const managed = await services
    .get(CAPABILITIES.SECRETS)
    .get(AUDIT_SECRET_NAME)
    .catch(() => '');
  if (managed !== '') return managed;
  const fromEnv = services.get(CAPABILITIES.RUNTIME).env[AUDIT_SECRET_NAME];
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv;
  throw new Error(`${AUDIT_SECRET_NAME} is not set.`);
}

/**
 * Reads every stored audit entry back through the audit storage and verifies
 * its keyed MAC with the key the audit plugin signs under.
 *
 * @param services - The service registry, holding the database, the secrets and runtime
 * @returns `valid: true` for an untouched trail; otherwise one failure per
 *   edited, unstamped or unknown-key entry
 */
export async function verifyAuditTrail(services: IServiceRegistry): Promise<AuditVerification> {
  const runtime = services.get(CAPABILITIES.RUNTIME);
  const keys = { [AUDIT_KEY_ID]: await readAuditKey(services) };
  const storage = new DatabaseAuditStorage({
    client: databaseAuditClient(() => services.get(CAPABILITIES.DATABASE)),
    table: AUDIT_TABLE,
  });
  return await verifyAuditEntries(await storage.query(), keys, runtime.subtle);
}
