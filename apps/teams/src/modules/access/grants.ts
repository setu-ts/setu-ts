/**
 * Row helpers over the grants and invitations — the ONE place that reads and
 * writes them. Every membership write (invite accept, role change, removal,
 * leave) goes through these, so the owner rules and the audit trail see the
 * same shapes on every path.
 *
 * Plain application code in `apps/teams/`; the developer owns and changes it.
 *
 * @module
 */
import type { IDatabaseService, IUnitOfWork } from '@setu-ts/database-plugin';
import { conflict } from '@setu-ts/exceptions';
import { ROLE_GRANTS_ENTITY, INVITATIONS_ENTITY, SCOPE_TYPE } from '../entities.ts';
import type { Invitation, RoleGrant } from '../entities.ts';

/**
 * The actor's grant, captured BEFORE the `can()` checks answer: those checks
 * were evaluated against this row, so the fence that commits the write
 * verifies the row is still exactly this one.
 */
export interface ActorGrant {
  /** The actor's principal id. */
  readonly userId: string;
  /** The grant's id, or `null` when the actor held no grant. */
  readonly grantId: string | null;
  /** The grant's role, or `null` when the actor held no grant. */
  readonly role: string | null;
}

/**
 * Captures the actor's grant before the `can()` escalation and owner checks
 * run, so the fence can verify the checks were answered against a grant that
 * still stands at commit time.
 *
 * @param db - The database service
 * @param tenantId - The workspace
 * @param userId - The actor's principal id
 * @returns The captured grant (`null` id and role when the actor holds none —
 *   the `can()` checks refuse a permission-less actor anyway)
 */
export async function captureActorGrant(
  db: IDatabaseService,
  tenantId: string,
  userId: string,
): Promise<ActorGrant> {
  const grant = await findGrant(db, tenantId, userId);
  return grant === null
    ? { userId, grantId: null, role: null }
    : { userId, grantId: grant.id, role: grant.role };
}

/**
 * Refuses (409) inside the fence when the actor's grant is gone or changed
 * since {@linkcode captureActorGrant}: the `can()` checks were answered
 * against it, and a demoted or removed actor must not finish an operation
 * they were authorised for under the old standing.
 *
 * @param unitOfWork - The open fence transaction
 * @param tenantId - The workspace
 * @param captured - The grant captured before the checks
 */
export async function assertActorGrantUnchanged(
  unitOfWork: IUnitOfWork,
  tenantId: string,
  captured: ActorGrant,
): Promise<void> {
  const current = await findGrantIn(unitOfWork, tenantId, captured.userId);
  const unchanged =
    captured.grantId === null
      ? current === null
      : current !== null && current.id === captured.grantId && current.role === captured.role;
  if (!unchanged) {
    throw conflict('Your own access changed while the operation was running; try again.');
  }
}

/**
 * Finds a member's grant in one workspace, or `null` when they hold none.
 *
 * @param db - The database service
 * @param tenantId - The workspace
 * @param userId - The member's principal id
 * @returns The grant row, or `null`
 */
export async function findGrant(
  db: IDatabaseService,
  tenantId: string,
  userId: string,
): Promise<RoleGrant | null> {
  return await findGrantIn(db, tenantId, userId);
}

/**
 * The same lookup through a transaction's unit of work, so it reads the
 * transaction's own view of the row.
 *
 * @param unitOfWork - The open transaction
 * @param tenantId - The workspace
 * @param userId - The member's principal id
 * @returns The grant row, or `null`
 */
export async function findGrantIn(
  unitOfWork: IUnitOfWork,
  tenantId: string,
  userId: string,
): Promise<RoleGrant | null> {
  const rows = await unitOfWork
    .getRepository<RoleGrant>(ROLE_GRANTS_ENTITY)
    .findAll({ where: { subject: userId, scopeType: SCOPE_TYPE, scopeId: tenantId } });
  return rows[0] ?? null;
}

/**
 * Counts the workspace's owners. Inside the owner fence this answers how
 * many owners a change would leave.
 *
 * @param unitOfWork - The open transaction
 * @param tenantId - The workspace
 * @returns The number of `owner` grants
 */
export async function countOwnersIn(unitOfWork: IUnitOfWork, tenantId: string): Promise<number> {
  return await unitOfWork
    .getRepository<RoleGrant>(ROLE_GRANTS_ENTITY)
    .count({ where: { role: 'owner', scopeType: SCOPE_TYPE, scopeId: tenantId } });
}

/**
 * Revokes every PENDING invitation a member SENT, in the transaction the
 * member's own change is running in (decision D5): once someone leaves or
 * loses their standing, the invitations they handed out must not stay
 * redeemable. The revoked status changes the invitation's token binding, so
 * a mailed link stops verifying.
 *
 * @param unitOfWork - The open transaction
 * @param tenantId - The workspace
 * @param senderId - The member whose sent invitations are revoked
 */
export async function revokePendingInvitationsSentBy(
  unitOfWork: IUnitOfWork,
  tenantId: string,
  senderId: string,
): Promise<void> {
  const invitations = unitOfWork.getRepository<Invitation>(INVITATIONS_ENTITY);
  const pending = await invitations.findAll({
    where: { tenantId, invitedBy: senderId, status: 'pending' },
  });
  for (const row of pending) {
    await invitations.update(row.id, { status: 'revoked' });
  }
}
