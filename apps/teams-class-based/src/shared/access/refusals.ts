/**
 * Refusal entries: when the application REFUSES an operation — the
 * escalation check, an owner rule, an accept refused for an address
 * mismatch, a role name already taken, a member whose role no longer exists,
 * or any named refusal inside the fence (see `refusalOf`) — it writes ONE audit
 * entry `result: 'failure'` with the actor, the action and the reason, as
 * its OWN write (never inside the rolled-back unit of work, which would
 * destroy the refusal together with the refused change).
 *
 * A refusal entry that cannot be written must not change the response: the
 * helper logs a warning naming nothing about the refused operation and the
 * original error is thrown unchanged.
 *
 * The entry is the application's choice (like attribution): `resource` is
 * the protected `'workspace'` and `resourceId` carries the workspace prefix,
 * so the audit view's per-workspace window shows it next to the automatic
 * before/after rows.
 *
 * Application code in `apps/teams-class-based/`; the developer owns and changes it.
 *
 * @module
 */
import { HttpError } from '@setu-ts/exceptions';
import type { AuditEntry, IAuditLogger, ILogger, IRuntimeServices } from '@setu-ts/common';
import { scopedRowId } from '../../modules/entities.ts';

/** What one refusal records, beside the actor and the workspace. */
export interface AuditRefusal {
  /** The refused operation (for example `'invite'`, `'leave'`, `'role-edit'`). */
  readonly action: string;
  /** Why it was refused (for example `'escalation'`, `'owner-rule'`, `'last-owner'`). */
  readonly reason: string;
  /** The role the refusal is about, when the refusal names one. */
  readonly role?: string;
}

/**
 * Builds the refusal recorder for one operation: `refuse(reason, role?)`
 * writes the failure entry as its own write and never throws — a failure to
 * record is logged at `warn` (naming nothing about the operation) and the
 * caller's original error is thrown unchanged.
 *
 * @param audit - The audit logger (`CAPABILITIES.AUDIT`)
 * @param logger - The application logger (the failure-to-record warning)
 * @param runtime - The runtime facilities (ids for the entry's key)
 * @param tenantId - The workspace the refusal happened in
 * @param userId - The refused actor's principal id
 * @param action - The refused operation
 * @returns The `refuse(reason, role?)` recorder
 */
export function refusalRecorder(
  audit: IAuditLogger,
  logger: ILogger,
  runtime: IRuntimeServices,
  tenantId: string,
  userId: string,
  action: string,
): (reason: string, role?: string) => Promise<void> {
  return async (reason: string, role?: string): Promise<void> => {
    const entry: AuditEntry = {
      action,
      resource: 'workspace',
      resourceId: scopedRowId(tenantId, `refusal-${runtime.uuid()}`),
      userId,
      result: 'failure',
      metadata: {
        workspace: tenantId,
        reason,
        ...(role === undefined ? {} : { role }),
      },
    };
    try {
      await audit.log(entry);
    } catch {
      logger.warn('audit refusal entry could not be written');
    }
  };
}

/**
 * Reads the refusal token a refusal-carrying error was built with — and
 * NOTHING else: a refusal is an `HttpError` with status 403 or 409, the
 * statuses the checks and the fences throw to refuse an operation. Every
 * 403/409 thrown inside a fence carries `details.refusal` naming the distinct
 * cause (`'authority'`, `'owner-rule'`, `'last-owner'`, `'duplicate-invitation'`,
 * `'already-member'`, `'invitation-not-pending'`, `'role-exists'`,
 * `'role-in-use'`, `'stale-state'`). The checks before a fence
 * (`assertCanGrant`, `assertOwner`, the address match on accept) throw
 * untokened 403s, and their callers pass the reason (`'escalation'`,
 * `'owner-rule'`, `'email-mismatch'`) themselves; the two 409s before a fence
 * (a role name already taken, a member whose role no longer exists) are
 * recorded by a direct `refuse()` call. Any other untokened 403/409
 * falls back to `'refused'`/`'conflict'`.
 * Anything else — a database outage, a timeout, a bug inside the unit of
 * work — is NOT a refusal and names no entry.
 *
 * @param error - The error a check or a fence threw
 * @returns The refusal token, or `undefined` when the error is not a refusal
 */
export function refusalOf(error: unknown): string | undefined {
  if (!(error instanceof HttpError) || (error.statusCode !== 403 && error.statusCode !== 409)) {
    return undefined;
  }
  const refusal = error.details?.['refusal'];
  if (typeof refusal === 'string' && refusal !== '') return refusal;
  return error.statusCode === 409 ? 'conflict' : 'refused';
}

/**
 * Records a refusal entry ONLY when the caught error IS a refusal (an
 * `HttpError` with status 403 or 409 — see {@linkcode refusalOf}). Any other
 * error — a database outage, a timeout, a bug inside the unit of work —
 * propagates with NO entry: recording it as the actor's refusal would be
 * false. EVERY catch that records a refusal goes through this helper.
 *
 * @param refuse - The operation's refusal recorder (`refusalRecorder`)
 * @param error - The caught error, rethrown unchanged by the caller
 * @param reason - The refusal reason, when the catch names it itself (the
 *   pre-fence checks: `'escalation'`, `'owner-rule'`); omitted for fence
 *   catches, which read the error's own token
 * @param role - The role the refusal is about, when one is named
 */
export async function recordIfRefusal(
  refuse: (reason: string, role?: string) => Promise<void>,
  error: unknown,
  reason?: string,
  role?: string,
): Promise<void> {
  const refusal = refusalOf(error);
  if (refusal === undefined) return;
  // The role the error names (the in-fence refusals attach it) when the
  // caller names none, so one refusal records one shape wherever it is caught.
  const named = error instanceof HttpError ? error.details?.['role'] : undefined;
  await refuse(reason ?? refusal, role ?? (typeof named === 'string' ? named : undefined));
}
