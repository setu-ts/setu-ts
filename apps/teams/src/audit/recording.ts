/**
 * Audit recording and attribution for the team management example.
 *
 * Three application choices live here:
 *
 * 1. **Attribution** — `record.dataChanges.attribute` decides who performed
 *    each recorded row: the authenticated principal
 *    (`request.request.user?.id`) and the workspace from the resolved
 *    tenant. Outside a request (a job, a script) the hook returns `{}` and
 *    the entry carries no actor. This is an application choice: the
 *    framework itself records no actor.
 * 2. **Signing** — `integrity` stamps every entry with an HMAC over its
 *    canonical JSON, keyed from `TEAMS_AUDIT_KEY` (≥ 32 bytes). A
 *    tampered or forged row is detected by `verifyAuditEntries`; DELETED
 *    rows are not (that needs append-only storage).
 * 3. **Refusal entries** — `refuse()` in `src/shared/access/refusals.ts`
 *    writes `result: 'failure'` entries as their own write when an
 *    operation is refused; see that module.
 *
 * Every one of these is application code the developer owns and can change.
 *
 * @module
 */
import { AuditPlugin } from '@setu-ts/audit-plugin';
import type { IPlugin } from '@setu-ts/common';
import type { IDatabaseService } from '@setu-ts/database-plugin';
import type { IRequestContext } from '@setu-ts/common';
import { databaseAuditClient } from './audit-db-client.ts';
import { AUDIT_TABLE } from '../modules/entities.ts';
import {
  INVITATIONS_ENTITY,
  ROLE_GRANTS_ENTITY,
  TENANT_ROLES_ENTITY,
} from '../modules/entities.ts';

/** The config key id the trail's HMAC stamps carry. */
export const AUDIT_KEY_ID = 'teams-audit-v1';

/**
 * The audit plugin wiring: database storage over the application's own
 * database (so a change and its audit row commit or roll back together),
 * automatic recording of the three watched entities with before states,
 * attribution of every recorded row to the acting principal + workspace, and
 * keyed integrity for tamper evidence.
 *
 * @param database - Returns the application database once started
 * @param auditKey - The `TEAMS_AUDIT_KEY` config value (≥ 32 bytes)
 * @returns The configured `AuditPlugin`
 */
export function teamsAuditPlugin(database: () => IDatabaseService, auditKey: string): IPlugin {
  return AuditPlugin({
    storage: 'database',
    options: {
      client: databaseAuditClient(database),
      table: AUDIT_TABLE,
    },
    record: {
      dataChanges: {
        entities: [ROLE_GRANTS_ENTITY, TENANT_ROLES_ENTITY, INVITATIONS_ENTITY],
        before: true,
        // WHO did it (D2): the acting principal from the request, plus the
        // workspace and request id as context. The framework records no
        // actor by itself; this hook is the application's decision.
        attribute: (request: IRequestContext | undefined) => {
          if (request === undefined) return {};
          const userId = request.request.user?.id;
          const workspace = request.request.tenant?.id;
          return {
            ...(userId === undefined ? {} : { userId }),
            metadata: {
              ...(workspace === undefined ? {} : { workspace }),
              requestId: request.id,
            },
          };
        },
      },
    },
    // Tamper evidence (D4): every entry is HMAC-stamped with
    // TEAMS_AUDIT_KEY; `verifyAuditEntries` detects edited or forged rows.
    integrity: { keys: { [AUDIT_KEY_ID]: auditKey }, current: AUDIT_KEY_ID },
  });
}
