import type { AuditIntegrityOptions } from '@setu-ts/audit-plugin';

/**
 * The integrity signing key. It is committed ONLY because this is a disposable
 * example; a deployment reads its keys from its secrets, never from the tree.
 */
const AUDIT_SIGNING_KEY = 'database-example-audit-signing-key-0123456789';

/**
 * Keyed integrity over the stored trail: every audit row is signed with an
 * HMAC-SHA-256 over its canonical JSON, and `GET /audit/verify` re-signs and
 * compares each stored entry against this key set.
 */
export const AUDIT_INTEGRITY: AuditIntegrityOptions = {
  keys: { 'example-1': AUDIT_SIGNING_KEY },
  current: 'example-1',
};
