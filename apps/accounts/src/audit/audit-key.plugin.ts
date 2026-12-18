/**
 * Fills the audit integrity key from the credentials file at start.
 *
 * `AuditPlugin` validates its key set synchronously while the application is
 * composed, before the credentials file is opened, so the key record starts
 * with a labelled stand-in. This plugin replaces it from the secrets
 * capability in `onInit` and refuses to start when the file holds no key. No
 * request has run by then, so no audit entry was ever signed with the
 * stand-in.
 *
 * @module
 */
import { CAPABILITIES } from '@setu-ts/common';
import type { IPlugin } from '@setu-ts/common';

/** The key id new audit entries are stamped with. */
export const AUDIT_KEY_ID = 'credentials-key';

/** The credentials-file entry holding the audit integrity key. */
export const AUDIT_INTEGRITY_KEY_NAME = 'AUDIT_INTEGRITY_KEY';

/**
 * The value the record holds until the credentials file is read. It is public,
 * so a MAC made with it proves nothing; startup refuses unless it has been
 * replaced first.
 */
const STAND_IN = 'audit-key-not-yet-read-from-the-credentials-file';

/**
 * The key record handed to
 * `AuditPlugin({ integrity: { keys, current: AUDIT_KEY_ID } })`.
 *
 * @returns A mutable record, filled before the application serves
 */
export function createAuditIntegrityKeys(): Record<string, string> {
  return { [AUDIT_KEY_ID]: STAND_IN };
}

/**
 * Reads the audit key from the secrets capability and fills `keys`.
 *
 * @param keys - The record the audit service signs with
 * @returns The plugin to pass to `createApplication({ plugins: [...] })`
 */
export function AuditKeyPlugin(keys: Record<string, string>): IPlugin {
  return {
    name: 'audit-key',
    version: '0.1.0',
    dependencies: [CAPABILITIES.SECRETS],
    register(ctx) {
      ctx.lifecycle.onInit(async () => {
        const key = await ctx.services.get(CAPABILITIES.SECRETS).get(AUDIT_INTEGRITY_KEY_NAME);
        if (key === null || key === '') {
          throw new Error(
            `The credentials file has no ${AUDIT_INTEGRITY_KEY_NAME}; audit entries could not ` +
              'be signed or verified.',
          );
        }
        keys[AUDIT_KEY_ID] = key;
      });
    },
  };
}
