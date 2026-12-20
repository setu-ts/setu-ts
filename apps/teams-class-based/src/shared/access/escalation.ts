/**
 * The escalation check: nobody can hand out a role whose permissions they do
 * not hold themselves, and the `owner` role is granted or taken away only by
 * another owner.
 *
 * The paths that run it: invite, change role, remove, and custom-role
 * create/edit. The two grant writes OUTSIDE it are covered otherwise:
 * bootstrap makes the caller the first owner of a workspace that does not
 * exist yet (there is no standing to check), and accept honours the check
 * made at invite time — the invite's fence re-decides the INVITER's
 * authority from the rows, so an invitation cannot be minted by someone
 * whose standing vanished mid-flight. A route added later that writes a
 * grant must call `assertCanGrant` itself and the fence's
 * {@linkcode EscalationService.assertActorStillAuthorised}; nothing
 * enforces that.
 *
 * WHY the decisive check reads the rows: the route guard resolves the
 * caller's grants ONCE per request, before any handler runs, and the
 * evaluator serves that memo to every `can()` call the handler makes — so
 * the checks outside the fence answer from a SNAPSHOT taken earlier in the
 * request (or up to `ttlMs` old under a cache `timing`). A demotion that
 * commits in the guard-to-fence window is invisible to them.
 * `assertActorStillAuthorised`, inside the fence, re-reads the actor's grant
 * through the transaction's unit of work and decides from what the rows hold
 * at commit time. In this composition the grant table is the only grant
 * source, so the re-read sees every writer; a developer adding another grant
 * source must extend the in-fence check to cover it.
 *
 * The framework does not enforce any of this: scoped RBAC decides what a
 * principal HOLDS, and who may grant what is application policy. Every rule
 * here is application code in `apps/teams-class-based/` that the developer
 * owns and can change.
 *
 * @module
 */
import {
  CAPABILITIES,
  SCOPED_RBAC_POLICY,
  scopedPermissionAbility,
  scopedRoleAbility,
} from '@setu-ts/common';
import type { IAuthorizationPolicyService, IRequestContext } from '@setu-ts/common';
import type { IDatabaseService, IUnitOfWork } from '@setu-ts/database-plugin';
import { HttpError, forbidden } from '@setu-ts/exceptions';
import { Injectable } from '@setu-ts/decorator-plugin';
import { permissionsOfCatalogueRole } from '../../modules/catalogue.ts';
import { TENANT_ROLES_ENTITY } from '../../modules/entities.ts';
import type { TenantRole } from '../../modules/entities.ts';

/** The DI token `EscalationService` is registered under. */
export const ESCALATION_SERVICE = 'escalation-service';

/**
 * What a fenced operation requires of the actor. The pre-fence `can()` checks
 * compute the same requirement from the request snapshot; this is what the
 * fence re-decides from the rows.
 */
export interface ActorRequirement {
  /**
   * Every permission the operation grants or takes away, PLUS the route's
   * own permission (`members:invite`, `members:manage`, `roles:manage`) —
   * a role edit can strip exactly that one permission inside the
   * guard-to-fence window, so the fence re-checks it with the rest.
   */
  readonly permissions: readonly string[];
  /** Whether only an `owner` may do it. */
  readonly ownerOnly: boolean;
}

/**
 * The escalation and owner rules: the permission check
 * (`assertCanGrant`), the owner-role check (`assertOwner`), the permission
 * lookup (`rolePermissions`), and the fence's DECISIVE authority re-check
 * (`assertActorStillAuthorised`).
 */
@Injectable({ token: ESCALATION_SERVICE })
export class EscalationService {
  /**
   * The permissions a role carries, for the escalation check. A catalogue role
   * expands through `inherits`; anything else resolves against THIS tenant's
   * `TenantRole` rows.
   *
   * @param db - The database service
   * @param tenantId - The workspace whose custom roles apply
   * @param role - The role name
   * @param unitOfWork - An open transaction to read through, so a check inside
   *   a fence sees the transaction's own view of the role rows
   * @returns Every permission the role grants, or `undefined` for an unknown role
   */
  async rolePermissions(
    db: IDatabaseService,
    tenantId: string,
    role: string,
    unitOfWork?: IUnitOfWork,
  ): Promise<readonly string[] | undefined> {
    const catalogue = permissionsOfCatalogueRole(role);
    if (catalogue !== undefined) return catalogue;
    const roles =
      unitOfWork === undefined
        ? db.getRepository<TenantRole>(TENANT_ROLES_ENTITY)
        : unitOfWork.getRepository<TenantRole>(TENANT_ROLES_ENTITY);
    const rows = await roles.findAll({
      where: { scopeType: 'tenant', scopeId: tenantId, role },
    });
    if (rows.length === 0) return undefined;
    return rows.map((row) => row.permission);
  }

  /**
   * Reports whether two permission sets carry the same members, order-free.
   *
   * @param a - One set
   * @param b - The other set
   * @returns `true` when they hold exactly the same permissions
   */
  samePermissions(a: readonly string[], b: readonly string[]): boolean {
    if (a.length !== b.length) return false;
    const left = [...a].sort();
    const right = [...b].sort();
    return left.every((permission, at) => permission === right[at]);
  }

  /**
   * Refuses (409) inside the fence when a role's definition drifted since
   * the outside read: gone (a concurrent delete), come into existence, or
   * carrying a different permission set (a concurrent edit). The `can()`
   * escalation checks were answered against the captured set — the fence
   * makes that answer still true at commit.
   *
   * @param db - The database service
   * @param unitOfWork - The open fence transaction
   * @param tenantId - The workspace whose custom roles apply
   * @param role - The role name
   * @param captured - The permission set the outside checks saw, or
   *   `undefined` when the role did not exist then
   */
  async assertRolePermissionsUnchanged(
    db: IDatabaseService,
    unitOfWork: IUnitOfWork,
    tenantId: string,
    role: string,
    captured: readonly string[] | undefined,
  ): Promise<void> {
    const current = await this.rolePermissions(db, tenantId, role, unitOfWork);
    if (captured === undefined) {
      if (current !== undefined) {
        throw new HttpError(
          409,
          `The role '${role}' came into existence while the operation ran; try again.`,
          { refusal: 'stale-state' },
        );
      }
      return;
    }
    if (current === undefined || !this.samePermissions(current, captured)) {
      throw new HttpError(
        409,
        `The role '${role}' changed while the operation was running; try again.`,
        { refusal: 'stale-state' },
      );
    }
  }

  /**
   * Refuses unless the signed-in principal holds EVERY permission, in the
   * workspace — the rule that keeps an `admin` (no `billing:manage`) from
   * inviting someone as a role that carries `billing:manage`. The check runs
   * through the SAME policy evaluator the route guards use
   * (`SCOPED_RBAC_POLICY`), with the request as `context` so the scope is
   * compared against the resolved request tenant.
   *
   * @param ctx - The request context (the acting principal and the tenant)
   * @param tenantId - The workspace the grant would be made in
   * @param permissions - Every permission the granted role carries
   * @throws {HttpError} 403 naming the permissions the actor does not hold
   */
  async assertCanGrant(
    ctx: IRequestContext,
    tenantId: string,
    permissions: readonly string[],
  ): Promise<void> {
    const policies = ctx.services.get<IAuthorizationPolicyService>(
      CAPABILITIES.AUTHORIZATION_POLICIES,
    );
    const missing: string[] = [];
    for (const permission of permissions) {
      const held = await policies.can(
        ctx.request.user ?? null,
        SCOPED_RBAC_POLICY,
        scopedPermissionAbility(permission),
        {
          scope: { type: 'tenant', id: tenantId },
          context: ctx,
        },
      );
      if (!held) missing.push(permission);
    }
    if (missing.length > 0) {
      throw forbidden(
        `You cannot grant a role carrying permissions you do not hold: ${missing.join(', ')}.`,
      );
    }
  }

  /**
   * Refuses unless the signed-in principal holds the `owner` ROLE in the
   * workspace. A role check, not a permission check: the owner rules
   * (invite as owner, grant owner, demote or remove an owner) belong to the
   * role, and a non-owner may hold every permission an owner holds through a
   * custom role without being one.
   *
   * @param ctx - The request context
   * @param tenantId - The workspace
   * @throws {HttpError} 403 when the actor does not hold the `owner` role
   */
  async assertOwner(ctx: IRequestContext, tenantId: string): Promise<void> {
    const policies = ctx.services.get<IAuthorizationPolicyService>(
      CAPABILITIES.AUTHORIZATION_POLICIES,
    );
    const isOwner = await policies.can(
      ctx.request.user ?? null,
      SCOPED_RBAC_POLICY,
      scopedRoleAbility('owner'),
      {
        scope: { type: 'tenant', id: tenantId },
        context: ctx,
      },
    );
    if (!isOwner) {
      throw forbidden('Only an owner of this workspace can do that.');
    }
  }

  /**
   * The DECISIVE authority check, inside the fence. The route guard resolves
   * the caller's grants once per request, before any handler runs, and the
   * evaluator serves that memo to every `can()` call the handler makes — so
   * `assertCanGrant` and `assertOwner` answer from a snapshot taken earlier
   * in the request (or up to `ttlMs` old under a cache `timing`). A demotion
   * that commits in the guard-to-fence window is invisible to them.
   *
   * This check re-reads the actor's grant through the transaction's unit of
   * work and decides from the rows: the grant must still exist, its role
   * must still exist, its permissions must still cover every permission the
   * operation requires — the route's own permission as well as the role
   * permissions it grants or takes away (the role being granted, the
   * target's current role, a custom role's old and new definition) — and an
   * owner-only operation requires the re-read role to be `owner`. Refuses
   * `403` naming what was lost — the membership, the role or the missing
   * permissions (an owner-only operation answers as the pre-fence check
   * does).
   *
   * @param db - The database service
   * @param grants - The grant row helpers (the unit-of-work grant read)
   * @param unitOfWork - The open fence transaction
   * @param tenantId - The workspace
   * @param userId - The actor's principal id
   * @param required - What the operation requires of the actor
   */
  async assertActorStillAuthorised(
    db: IDatabaseService,
    grants: {
      findGrantIn(
        unitOfWork: IUnitOfWork,
        tenantId: string,
        userId: string,
      ): Promise<{ role: string } | null>;
    },
    unitOfWork: IUnitOfWork,
    tenantId: string,
    userId: string,
    required: ActorRequirement,
  ): Promise<void> {
    const grant = await grants.findGrantIn(unitOfWork, tenantId, userId);
    if (grant === null) {
      throw new HttpError(403, 'You are not a member of this workspace.', {
        refusal: 'authority',
      });
    }
    const held = await this.rolePermissions(db, tenantId, grant.role, unitOfWork);
    if (held === undefined) {
      throw new HttpError(403, `Your role '${grant.role}' no longer exists.`, {
        refusal: 'authority',
        actorRole: grant.role,
      });
    }
    const missing = required.permissions.filter((permission) => !held.includes(permission));
    if (missing.length > 0) {
      throw new HttpError(403, `Your role no longer grants: ${missing.join(', ')}.`, {
        refusal: 'authority',
        actorRole: grant.role,
      });
    }
    if (required.ownerOnly && grant.role !== 'owner') {
      throw new HttpError(403, 'Only an owner of this workspace can do that.', {
        refusal: 'owner-rule',
        role: 'owner',
      });
    }
  }
}
