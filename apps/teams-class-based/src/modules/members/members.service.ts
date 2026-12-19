/**
 * Members: list a workspace's memberships, change one, remove one, and let a
 * member leave.
 *
 * The rules this module enforces are APPLICATION code in
 * `apps/teams-class-based/` that the developer owns and can change — the
 * framework ships no team management. Three of them live here:
 *
 * - Escalation: changing or removing a member requires every permission
 *   of the member's CURRENT role as well as of the NEW one, through the one
 *   `assertCanGrant` check (`../../shared/access/escalation.ts`). An actor who could
 *   change a role they do not cover could otherwise swap themselves into it.
 *   The check is vacuous for a grant whose role no longer exists — changing
 *   such a member is refused, REMOVING them needs `members:manage` only.
 * - Owner rules: only an owner grants `owner`, demotes or removes an owner
 *   (`assertOwner` — a role check, not a permission check); the last owner
 *   cannot be demoted or removed (`409`).
 * - Sent invitations: removing or re-rolling a member revokes the pending
 *   invitations they sent, in the same transaction.
 *
 * The `can()` checks run before the fence (they need the request context);
 * every fact they were answered against — the actor's own grant and what it
 * still grants (`assertActorStillAuthorised`, the row-decided authority
 * check, `403`), the target's grant and role, the current and new role
 * definitions, the owner count — is re-read INSIDE the fence through the
 * unit of work, so a concurrent promotion, demotion, removal or role edit
 * refuses instead of committing a decision made on stale rows. The
 * workspace version is read ON ENTRY (`beginOwnerChange`), before those
 * decision reads, so the fence protects what it verifies.
 *
 * @module
 */
import { CAPABILITIES } from '@setu-ts/common';
import type { IAuditLogger, ILogger, IRuntimeServices, IRequestContext } from '@setu-ts/common';
import type { IDatabaseService } from '@setu-ts/database-plugin';
import { HttpError, badRequest, forbidden, notFound } from '@setu-ts/exceptions';
import { Inject, Injectable } from '@setu-ts/decorator-plugin';
import type { EscalationService } from '../../shared/access/escalation.ts';
import { ESCALATION_SERVICE } from '../../shared/access/escalation.ts';
import type { GrantsService } from '../../shared/access/grants.ts';
import { GRANTS_SERVICE } from '../../shared/access/grants.ts';
import type { OwnerFenceService } from '../../shared/access/workspace.ts';
import { OWNER_FENCE_SERVICE } from '../../shared/access/workspace.ts';
import { refusalRecorder, recordIfRefusal } from '../../shared/access/refusals.ts';
import { ROLE_GRANTS_ENTITY, USERS_ENTITY } from '../entities.ts';
import type { RoleGrant, User } from '../entities.ts';
import type { MemberResponse, UpdateMemberBody } from './members.schemas.ts';

/** The DI token `MembersService` is registered under. */
export const MEMBERS_SERVICE = 'members-service';

/** Maps a grant and its user to the response shape (`email` null when the user row is gone). */
function toMemberResponse(grant: RoleGrant, user: User | null): MemberResponse {
  return {
    userId: grant.subject,
    email: user?.email ?? null,
    role: grant.role,
    grantedAt: grant.createdAt,
  };
}

/**
 * The membership writes and reads: listing, changing and removing a member,
 * and leaving — each through the escalation check, the owner rules and the
 * owner fence.
 */
@Injectable({ token: MEMBERS_SERVICE })
@Inject(
  CAPABILITIES.DATABASE,
  CAPABILITIES.AUDIT,
  CAPABILITIES.LOGGER,
  CAPABILITIES.RUNTIME,
  ESCALATION_SERVICE,
  GRANTS_SERVICE,
  OWNER_FENCE_SERVICE,
)
export class MembersService {
  /**
   * @param db - The database service
   * @param escalation - The escalation and owner checks
   * @param grants - The grant row helpers (counting owners, sent-invitation
   *   revocation)
   * @param fence - The owner fence every owner-count-changing write runs in
   */
  constructor(
    private readonly db: IDatabaseService,
    private readonly audit: IAuditLogger,
    private readonly logger: ILogger,
    private readonly runtime: IRuntimeServices,
    private readonly escalation: EscalationService,
    private readonly grants: GrantsService,
    private readonly fence: OwnerFenceService,
  ) {}

  /**
   * Lists the workspace's members: one entry per `RoleGrant` row, joined with
   * the user's email.
   *
   * @param tenantId - The workspace
   * @returns The members
   */
  async listMembers(tenantId: string): Promise<MemberResponse[]> {
    const grants = await this.db.getRepository<RoleGrant>(ROLE_GRANTS_ENTITY).findAll({
      where: { scopeType: 'tenant', scopeId: tenantId },
      orderBy: { createdAt: 'asc' },
    });
    const users = this.db.getRepository<User>(USERS_ENTITY);
    const members: MemberResponse[] = [];
    for (const grant of grants) {
      const user = await users.findById(grant.subject);
      members.push(toMemberResponse(grant, user));
    }
    return members;
  }

  /**
   * Changes a member's role. The escalation check runs on the NEW role's and
   * the CURRENT role's permissions; only an owner grants `owner` or
   * demotes an owner; the last owner cannot be demoted. A change to the role
   * the member already holds is a NO-OP: the member is returned unchanged,
   * with no write, no sent-invitation revocation and no audit row. The
   * change and the revocation of the member's sent pending invitations
   * commit together inside the owner fence, where the actor's grant, the
   * target's grant and role, and both role definitions are re-read.
   *
   * @param ctx - The request context (the acting principal)
   * @param tenantId - The workspace
   * @param targetUserId - The member whose role changes
   * @param body - The validated body, carrying the new role
   * @returns The member as the route returns it
   * @throws {HttpError} 404 when the user is not a member of the workspace
   * @throws {HttpError} 400 when the new role is unknown
   * @throws {HttpError} 403 naming any permission the actor does not hold, or
   *   when the actor is not an owner and the rule needs one
   * @throws {HttpError} 409 when the change would leave no owner, or a
   *   concurrent change moved the rows the decision was made on
   */
  async changeMemberRole(
    ctx: IRequestContext,
    tenantId: string,
    targetUserId: string,
    body: UpdateMemberBody,
  ): Promise<MemberResponse> {
    const userId = ctx.request.user?.id;
    if (userId === undefined) throw forbidden('You are not signed in.');
    // The version on entry, before any decision read.
    const fence = await this.fence.beginOwnerChange(this.db, tenantId);

    const grant = await this.grants.findGrant(this.db, tenantId, targetUserId);
    if (grant === null) throw notFound('That user is not a member of this workspace.');
    // A no-op change writes nothing: no fence, no revocation, no audit
    // row.
    if (body.role === grant.role) {
      const user = await this.db.getRepository<User>(USERS_ENTITY).findById(grant.subject);
      return toMemberResponse(grant, user);
    }
    const refuse = refusalRecorder(
      this.audit,
      this.logger,
      this.runtime,
      tenantId,
      userId,
      'change-role',
    );
    const currentPermissions = await this.escalation.rolePermissions(this.db, tenantId, grant.role);
    if (currentPermissions === undefined) {
      await refuse('stale-state', body.role);
      throw new HttpError(
        409,
        'The member\u2019s current role no longer exists; remove them instead.',
        { refusal: 'stale-state' },
      );
    }
    const newPermissions = await this.escalation.rolePermissions(this.db, tenantId, body.role);
    if (newPermissions === undefined) throw badRequest(`Unknown role '${body.role}'.`);

    // The actor must cover the NEW role's permissions and the CURRENT
    // role's — without the latter they could remove a role they could not
    // hold.
    try {
      await this.escalation.assertCanGrant(ctx, tenantId, newPermissions);
      await this.escalation.assertCanGrant(ctx, tenantId, currentPermissions);
    } catch (error) {
      await recordIfRefusal(refuse, error, 'escalation', body.role);
      throw error;
    }

    const grantsOwner = body.role === 'owner' && grant.role !== 'owner';
    const demotesOwner = grant.role === 'owner' && body.role !== 'owner';
    if (grantsOwner || demotesOwner) {
      try {
        await this.escalation.assertOwner(ctx, tenantId);
      } catch (error) {
        await recordIfRefusal(refuse, error, 'owner-rule', 'owner');
        throw error;
      }
    }

    const role = body.role;
    try {
      return await this.fence.commitOwnerChange(this.db, fence, async (unitOfWork) => {
        const grants = unitOfWork.getRepository<RoleGrant>(ROLE_GRANTS_ENTITY);
        const current = await this.grants.findGrantIn(unitOfWork, tenantId, targetUserId);
        if (current === null || current.id !== grant.id) {
          throw new HttpError(
            409,
            'The member left the workspace while the operation was running.',
            {
              refusal: 'stale-state',
            },
          );
        }
        if (current.role !== grant.role) {
          throw new HttpError(
            409,
            'The member\u2019s role changed while the operation was running; try again.',
            { refusal: 'stale-state' },
          );
        }
        // Both definitions again, through the unit of work: the escalation
        // checks were answered against the sets read outside.
        await this.escalation.assertRolePermissionsUnchanged(
          this.db,
          unitOfWork,
          tenantId,
          role,
          newPermissions,
        );
        await this.escalation.assertRolePermissionsUnchanged(
          this.db,
          unitOfWork,
          tenantId,
          grant.role,
          currentPermissions,
        );
        // The DECISIVE authority check, from the rows: the `can()` checks above
        // answered from the guard's pre-request snapshot, so a demotion of the
        // ACTOR in the guard-to-fence window refuses here.
        await this.escalation.assertActorStillAuthorised(
          this.db,
          this.grants,
          unitOfWork,
          tenantId,
          userId,
          {
            permissions: ['members:manage', ...newPermissions, ...currentPermissions],
            ownerOnly: grantsOwner || demotesOwner,
          },
        );
        if (demotesOwner && (await this.grants.countOwnersIn(unitOfWork, tenantId)) <= 1) {
          throw new HttpError(409, 'The last owner of a workspace cannot be demoted.', {
            refusal: 'last-owner',
            role: 'owner',
          });
        }
        const updated = await grants.update(grant.id, { role });
        // A member whose standing changed loses the invitations they sent.
        await this.grants.revokePendingInvitationsSentBy(unitOfWork, tenantId, targetUserId);
        const user = await unitOfWork.getRepository<User>(USERS_ENTITY).findById(updated.subject);
        return toMemberResponse(updated, user);
      });
    } catch (error) {
      // Stale-state 409s (version moved, rows drifted) and the in-fence
      // authority 403 carry their refusal in `details.refusal`; each is
      // recorded here as its own write, outside the rolled-back fence.
      await recordIfRefusal(refuse, error, undefined, body.role);
      throw error;
    }
  }

  /**
   * Removes a member. The escalation check runs on the member's CURRENT role;
   * a grant naming a role that no longer EXISTS is removable without
   * it — there are no permissions left to cover, and the route guard already
   * required `members:manage`. Only an owner removes an owner (the `owner`
   * role is catalogue-fixed, so a grant naming a deleted role is never an
   * owner's); the last owner cannot be removed. The removal and the
   * revocation of the member's sent pending invitations commit together
   * inside the owner fence, where the actor's grant, the target's grant and
   * role, and the current role's definition are re-read.
   *
   * @param ctx - The request context (the acting principal)
   * @param tenantId - The workspace
   * @param targetUserId - The member to remove
   * @throws {HttpError} 404 when the user is not a member of the workspace
   * @throws {HttpError} 403 naming any permission the actor does not hold, or
   *   when the actor is not an owner and the rule needs one
   * @throws {HttpError} 409 when the removal would leave no owner, or a
   *   concurrent change moved the rows the decision was made on
   */
  async removeMember(ctx: IRequestContext, tenantId: string, targetUserId: string): Promise<void> {
    const userId = ctx.request.user?.id;
    if (userId === undefined) throw forbidden('You are not signed in.');
    const fence = await this.fence.beginOwnerChange(this.db, tenantId);

    const grant = await this.grants.findGrant(this.db, tenantId, targetUserId);
    if (grant === null) throw notFound('That user is not a member of this workspace.');
    const currentPermissions = await this.escalation.rolePermissions(this.db, tenantId, grant.role);
    // Vacuous when the role is gone: nothing of it can be covered, and
    // taking the grant away hands out nothing. `members:manage` (the route
    // guard) is the whole requirement then.
    const refuse = refusalRecorder(
      this.audit,
      this.logger,
      this.runtime,
      tenantId,
      userId,
      'remove',
    );
    try {
      if (currentPermissions !== undefined) {
        await this.escalation.assertCanGrant(ctx, tenantId, currentPermissions);
      }
    } catch (error) {
      await recordIfRefusal(refuse, error, 'escalation', grant.role);
      throw error;
    }
    if (grant.role === 'owner') {
      try {
        await this.escalation.assertOwner(ctx, tenantId);
      } catch (error) {
        await recordIfRefusal(refuse, error, 'owner-rule', 'owner');
        throw error;
      }
    }

    try {
      await this.fence.commitOwnerChange(this.db, fence, async (unitOfWork) => {
        const grants = unitOfWork.getRepository<RoleGrant>(ROLE_GRANTS_ENTITY);
        const current = await this.grants.findGrantIn(unitOfWork, tenantId, targetUserId);
        if (current === null || current.id !== grant.id) {
          throw new HttpError(
            409,
            'The member left the workspace while the operation was running.',
            {
              refusal: 'stale-state',
            },
          );
        }
        // The removal decision was made against the captured role: a
        // concurrent promotion (this member is an owner now) refuses instead
        // of removing.
        if (current.role !== grant.role) {
          throw new HttpError(
            409,
            'The member\u2019s role changed while the operation was running; try again.',
            { refusal: 'stale-state' },
          );
        }
        await this.escalation.assertRolePermissionsUnchanged(
          this.db,
          unitOfWork,
          tenantId,
          grant.role,
          currentPermissions,
        );
        // The DECISIVE authority check, from the rows: the `can()` checks above
        // answered from the guard's pre-request snapshot, so a demotion of the
        // ACTOR in the guard-to-fence window refuses here.
        await this.escalation.assertActorStillAuthorised(
          this.db,
          this.grants,
          unitOfWork,
          tenantId,
          userId,
          {
            permissions: ['members:manage', ...(currentPermissions ?? [])],
            ownerOnly: current.role === 'owner',
          },
        );
        if (
          current.role === 'owner' &&
          (await this.grants.countOwnersIn(unitOfWork, tenantId)) <= 1
        ) {
          throw new HttpError(409, 'The last owner of a workspace cannot be removed.', {
            refusal: 'last-owner',
            role: 'owner',
          });
        }
        await grants.delete(grant.id);
        // Their sent pending invitations stop being redeemable with them.
        await this.grants.revokePendingInvitationsSentBy(unitOfWork, tenantId, targetUserId);
      });
    } catch (error) {
      await recordIfRefusal(refuse, error, undefined, grant.role);
      throw error;
    }
  }

  /**
   * Lets the signed-in member leave. Any member may leave; the last owner
   * cannot. The leave and the revocation of their sent pending invitations
   * commit together inside the owner fence, where the member's own
   * grant and role are re-read: a concurrent promotion (the transfer's
   * promote half) refuses the stale leave instead of leaving no owner
   * behind.
   *
   * @param ctx - The request context (the leaving principal)
   * @param tenantId - The workspace
   * @returns A confirmation the route returns as `200`
   * @throws {HttpError} 404 when the caller is not a member of the workspace
   * @throws {HttpError} 409 when the caller is the last owner, or a
   *   concurrent change moved the rows the decision was made on
   */
  async leaveWorkspace(ctx: IRequestContext, tenantId: string): Promise<{ left: boolean }> {
    const userId = ctx.request.user?.id;
    if (userId === undefined) throw forbidden('You are not signed in.');
    const fence = await this.fence.beginOwnerChange(this.db, tenantId);
    const grant = await this.grants.findGrant(this.db, tenantId, userId);
    if (grant === null) throw notFound('You are not a member of this workspace.');
    const refuse = refusalRecorder(
      this.audit,
      this.logger,
      this.runtime,
      tenantId,
      userId,
      'leave',
    );

    try {
      await this.fence.commitOwnerChange(this.db, fence, async (unitOfWork) => {
        const current = await this.grants.findGrantIn(unitOfWork, tenantId, userId);
        if (current === null || current.id !== grant.id) {
          throw new HttpError(409, 'Your membership changed while the operation was running.', {
            refusal: 'stale-state',
          });
        }
        // The leave decision was made against the captured role: a concurrent
        // promotion refuses, so promote-then-leave cannot leave zero owners.
        if (current.role !== grant.role) {
          throw new HttpError(
            409,
            'Your role changed while the operation was running; try again.',
            {
              refusal: 'stale-state',
            },
          );
        }
        if (
          current.role === 'owner' &&
          (await this.grants.countOwnersIn(unitOfWork, tenantId)) <= 1
        ) {
          throw new HttpError(
            409,
            'The last owner of a workspace cannot leave; promote another owner first.',
            {
              refusal: 'last-owner',
              role: 'owner',
            },
          );
        }
        await unitOfWork.getRepository<RoleGrant>(ROLE_GRANTS_ENTITY).delete(grant.id);
        await this.grants.revokePendingInvitationsSentBy(unitOfWork, tenantId, userId);
      });
    } catch (error) {
      await recordIfRefusal(refuse, error, undefined, grant.role);
      throw error;
    }
    return { left: true };
  }
}
