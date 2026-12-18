/**
 * The escalation check: nobody can hand out a role whose permissions they do
 * not hold themselves, and the `owner` role is granted or taken away only by
 * another owner.
 *
 * The paths that run it: invite, change role, remove, and custom-role
 * create/edit. The two grant writes OUTSIDE it are covered otherwise:
 * bootstrap makes the caller the first owner of a workspace that does not
 * exist yet (there is no standing to check), and accept honours the check
 * made at invite time — the invite's fence re-reads the inviter's own grant
 * before it commits, so an invitation cannot be minted by someone whose
 * standing vanished mid-flight. A route added later that writes a grant must
 * call `assertCanGrant` itself; nothing enforces that.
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
import { conflict, forbidden } from '@setu-ts/exceptions';
import { Injectable } from '@setu-ts/decorator-plugin';
import { permissionsOfCatalogueRole } from '../catalogue.ts';
import { TENANT_ROLES_ENTITY } from '../entities.ts';
import type { TenantRole } from '../entities.ts';

/** The DI token `EscalationService` is registered under. */
export const ESCALATION_SERVICE = 'escalation-service';

/**
 * The escalation and owner rules: the permission check
 * (`assertCanGrant`), the owner-role check (`assertOwner`), and the
 * permission lookup (`rolePermissions`) every writer of a grant runs first.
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
        throw conflict(
          `The role '${role}' came into existence while the operation ran; try again.`,
        );
      }
      return;
    }
    if (current === undefined || !this.samePermissions(current, captured)) {
      throw conflict(`The role '${role}' changed while the operation was running; try again.`);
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
}
