/**
 * Custom roles a workspace defines: bundle CATALOGUE permissions under a
 * workspace-local name, assign them to members, and revoke them.
 *
 * The rules this module enforces are APPLICATION code in
 * `apps/teams-class-based/` that the developer owns and can change — the
 * framework ships no team management. Three of them matter:
 *
 * - The name grammar (`^[a-z][a-z0-9-]{0,39}$`) and the refusal of catalogue
 *   role names. The scoped RBAC grant resolver SILENTLY DROPS a custom role
 *   whose name shadows a catalogue role, so a grant naming such a role would
 *   carry nothing — refusing the name at creation is what keeps that from
 *   ever being minted.
 * - The escalation check runs on EVERY permission of the definition —
 *   for an edit, the NEW definition AND the CURRENT one (the same rule as a
 *   member's role change: an editor who could not hold the role must not be
 *   able to strip it either) — not only the added permissions.
 * - The writes run inside the owner fence (`shared/access/workspace.ts`): the
 *   version is read on entry, and the fence re-reads the actor's grant and
 *   the role's rows through the unit of work, so a concurrent edit, delete
 *   or demotion refuses instead of committing past the checks.
 *
 * Every refusal — the escalation check, the in-fence authority check, a
 * stale-state conflict — writes ONE `result: 'failure'` audit entry as its
 * own write (`refusalRecorder`), then throws as before.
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
import {
  CATALOGUE_ROLE_NAMES,
  TEAMS_PERMISSIONS,
  isCatalogueRole,
  permissionsOfCatalogueRole,
} from '../catalogue.ts';
import {
  INVITATIONS_ENTITY,
  ROLE_GRANTS_ENTITY,
  TENANT_ROLES_ENTITY,
  scopedRowId,
} from '../entities.ts';
import type { Invitation, RoleGrant, TenantRole } from '../entities.ts';
import type { RoleResponse, UpsertRoleBody } from './roles.schemas.ts';

/** The grammar a custom role's name must match. */
export const CUSTOM_ROLE_NAME = /^[a-z][a-z0-9-]{0,39}$/;

/** The DI token `RolesService` is registered under. */
export const ROLES_SERVICE = 'roles-service';

/**
 * Validates a permissions list for a custom role definition: no duplicates,
 * each one in the catalogue. The 1-to-50 bound is the request schema's
 * (`UpsertRoleBody`): validation refuses at the boundary, before a service
 * runs.
 *
 * @param permissions - The candidate list
 * @returns Never; throws 400 when the list is not usable
 * @throws {HttpError} 400 naming the problem
 */
function assertValidPermissions(permissions: readonly string[]): void {
  const seen = new Set<string>();
  const unknown: string[] = [];
  for (const permission of permissions) {
    if (seen.has(permission)) {
      throw badRequest(`Permission '${permission}' appears more than once.`);
    }
    seen.add(permission);
    if (!(TEAMS_PERMISSIONS as readonly string[]).includes(permission)) {
      unknown.push(permission);
    }
  }
  if (unknown.length > 0) {
    throw badRequest(`Unknown permissions: ${unknown.join(', ')}.`);
  }
}

/**
 * Validates a custom role's name: the grammar, and never a catalogue role
 * name — the grant resolver would silently drop a shadowing custom role.
 *
 * @param name - The candidate name
 * @returns Never; throws 400 when the name is not usable
 * @throws {HttpError} 400 naming the problem
 */
function assertValidRoleName(name: string): void {
  if (!CUSTOM_ROLE_NAME.test(name)) {
    throw badRequest(
      'A role name is lowercase letters, digits and hyphens, starting with a letter, at most 40 characters.',
    );
  }
  if (isCatalogueRole(name)) {
    throw badRequest(
      `'${name}' is reserved by the built-in roles; a custom role cannot shadow one.`,
    );
  }
}

/** The catalogue roles, expanded, first; then this workspace's custom roles. */
function catalogueResponses(): RoleResponse[] {
  return CATALOGUE_ROLE_NAMES.map((name) => ({
    name,
    permissions: [...(permissionsOfCatalogueRole(name) ?? [])],
    catalogue: true,
  }));
}

/**
 * The custom-role definition, assignment and revocation checks, all under
 * the escalation rule, the owner fence and refusal recording.
 */
@Injectable({ token: ROLES_SERVICE })
@Inject(
  CAPABILITIES.DATABASE,
  CAPABILITIES.RUNTIME,
  CAPABILITIES.AUDIT,
  CAPABILITIES.LOGGER,
  ESCALATION_SERVICE,
  GRANTS_SERVICE,
  OWNER_FENCE_SERVICE,
)
export class RolesService {
  /**
   * @param db - The database service
   * @param runtime - The runtime facilities (clock and ids)
   * @param audit - The audit logger (refusal entries)
   * @param logger - The application logger (the failure-to-record warning)
   * @param escalation - The escalation check on every definition
   * @param grants - The grant row helpers (the fence's unit-of-work grant read)
   * @param fence - The owner fence every definition write commits inside
   */
  constructor(
    private readonly db: IDatabaseService,
    private readonly runtime: IRuntimeServices,
    private readonly audit: IAuditLogger,
    private readonly logger: ILogger,
    private readonly escalation: EscalationService,
    private readonly grants: GrantsService,
    private readonly fence: OwnerFenceService,
  ) {}

  /** Reads the custom role's one-row-per-permission definition. */
  async #readCustomRole(tenantId: string, name: string): Promise<TenantRole[]> {
    return await this.db.getRepository<TenantRole>(TENANT_ROLES_ENTITY).findAll({
      where: { scopeType: 'tenant', scopeId: tenantId, role: name },
      orderBy: { permission: 'asc' },
    });
  }

  /**
   * Lists the roles a workspace can grant: the catalogue roles and the
   * workspace's own custom ones.
   *
   * @param tenantId - The workspace
   * @returns The roles
   */
  async listRoles(tenantId: string): Promise<RoleResponse[]> {
    const rows = await this.db
      .getRepository<TenantRole>(TENANT_ROLES_ENTITY)
      .findAll({ where: { scopeType: 'tenant', scopeId: tenantId } });
    const byRole = new Map<string, string[]>();
    for (const row of rows) {
      const permissions = byRole.get(row.role) ?? [];
      permissions.push(row.permission);
      byRole.set(row.role, permissions);
    }
    const custom: RoleResponse[] = [...byRole.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([name, permissions]) => ({ name, permissions, catalogue: false }));
    return [...catalogueResponses(), ...custom];
  }

  /**
   * Defines a custom role in the workspace. The escalation check runs on
   * every permission of the definition; nothing is written when any is
   * missing. The write runs inside the owner fence, where the actor's grant
   * and the role's absence are re-read.
   *
   * @param ctx - The request context (the acting principal)
   * @param tenantId - The workspace defining the role
   * @param name - The role's name
   * @param body - The validated body
   * @returns The role as the route returns it
   * @throws {HttpError} 400 for a bad name, a reserved name, or an unusable
   *   permissions list
   * @throws {HttpError} 403 naming the permissions the actor does not hold
   * @throws {HttpError} 409 when the workspace already defines that name
   * @throws {HttpError} 403 when the actor's access changed concurrently
   */
  async createRole(
    ctx: IRequestContext,
    tenantId: string,
    name: string,
    body: UpsertRoleBody,
  ): Promise<RoleResponse> {
    const userId = ctx.request.user?.id;
    if (userId === undefined) throw forbidden('You are not signed in.');
    const fence = await this.fence.beginOwnerChange(this.db, tenantId);
    const refuse = refusalRecorder(
      this.audit,
      this.logger,
      this.runtime,
      tenantId,
      userId,
      'role-create',
    );

    assertValidRoleName(name);
    assertValidPermissions(body.permissions);
    try {
      await this.escalation.assertCanGrant(ctx, tenantId, body.permissions);
    } catch (error) {
      await recordIfRefusal(refuse, error, 'escalation', name);
      throw error;
    }

    const existing = await this.#readCustomRole(tenantId, name);
    if (existing.length > 0) {
      await refuse('role-exists', name);
      throw new HttpError(409, `This workspace already defines a role named '${name}'.`, {
        refusal: 'role-exists',
      });
    }
    try {
      await this.fence.commitOwnerChange(this.db, fence, async (unitOfWork) => {
        // The DECISIVE authority check, from the rows: the `can()` check above
        // answered from the guard's pre-request snapshot, so a demotion of the
        // ACTOR in the guard-to-fence window refuses here.
        await this.escalation.assertActorStillAuthorised(
          this.db,
          this.grants,
          unitOfWork,
          tenantId,
          userId,
          {
            permissions: ['roles:manage', ...body.permissions],
            ownerOnly: false,
          },
        );
        // Re-check inside the fence: a concurrent definition of the same name
        // commits first, and this one refuses instead of doubling rows.
        const current = await unitOfWork
          .getRepository<TenantRole>(TENANT_ROLES_ENTITY)
          .findAll({ where: { scopeType: 'tenant', scopeId: tenantId, role: name } });
        if (current.length > 0) {
          throw new HttpError(409, `This workspace already defines a role named '${name}'.`, {
            refusal: 'role-exists',
          });
        }
        const now = this.runtime.now();
        for (const permission of body.permissions) {
          await unitOfWork.getRepository<TenantRole>(TENANT_ROLES_ENTITY).create({
            id: scopedRowId(tenantId, this.runtime.uuid()),
            scopeType: 'tenant',
            scopeId: tenantId,
            role: name,
            permission,
            createdAt: now,
          });
        }
      });
    } catch (error) {
      await recordIfRefusal(refuse, error, undefined, name);
      throw error;
    }
    return {
      name,
      permissions: [...body.permissions].sort((a, b) => (a < b ? -1 : 1)),
      catalogue: false,
    };
  }

  /**
   * Replaces a custom role's permissions. The escalation check runs on every
   * permission of the NEW definition AND of the CURRENT one — the same rule
   * as a member's role change: an editor who could not hold the role must
   * not be able to strip it either. Nothing is written when any permission
   * is missing. Catalogue roles are not editable (400) and an unknown name
   * is a 404. The write runs inside the owner fence, where the actor's grant
   * and the current definition are re-read; an edit that REMOVES a permission
   * also revokes, in the same transaction, every pending invitation the
   * role's holders sent — the same rule a re-role applies.
   *
   * @param ctx - The request context (the acting principal)
   * @param tenantId - The workspace
   * @param name - The role to edit
   * @param body - The validated body
   * @returns The role as the route returns it
   * @throws {HttpError} 400 for a catalogue role or an unusable permissions list
   * @throws {HttpError} 403 naming the permissions the actor does not hold
   * @throws {HttpError} 404 when the workspace defines no such role
   * @throws {HttpError} 409 when the role changed concurrently
   * @throws {HttpError} 403 when the actor's access changed concurrently
   */
  async updateRole(
    ctx: IRequestContext,
    tenantId: string,
    name: string,
    body: UpsertRoleBody,
  ): Promise<RoleResponse> {
    const userId = ctx.request.user?.id;
    if (userId === undefined) throw forbidden('You are not signed in.');
    const fence = await this.fence.beginOwnerChange(this.db, tenantId);
    const refuse = refusalRecorder(
      this.audit,
      this.logger,
      this.runtime,
      tenantId,
      userId,
      'role-edit',
    );

    if (isCatalogueRole(name)) {
      throw badRequest('The built-in roles are fixed; define a custom role instead.');
    }
    assertValidPermissions(body.permissions);
    const existing = await this.#readCustomRole(tenantId, name);
    if (existing.length === 0)
      throw notFound(`No role named '${name}' is defined in this workspace.`);
    const currentDefinition = existing.map((row) => row.permission);
    // The current half: stripping a permission from a definition is the same
    // act as moving a member OFF it — the editor must hold what they take
    // away, exactly as `changeMemberRole` requires it of the member's current
    // role.
    try {
      await this.escalation.assertCanGrant(ctx, tenantId, body.permissions);
      await this.escalation.assertCanGrant(ctx, tenantId, currentDefinition);
    } catch (error) {
      await recordIfRefusal(refuse, error, 'escalation', name);
      throw error;
    }

    try {
      await this.fence.commitOwnerChange(this.db, fence, async (unitOfWork) => {
        // The current definition again, through the unit of work: the authority
        // check was answered against the set read outside.
        const current = await unitOfWork
          .getRepository<TenantRole>(TENANT_ROLES_ENTITY)
          .findAll({ where: { scopeType: 'tenant', scopeId: tenantId, role: name } });
        if (current.length === 0) {
          throw notFound(`No role named '${name}' is defined in this workspace.`);
        }
        if (
          !this.escalation.samePermissions(
            current.map((row) => row.permission),
            currentDefinition,
          )
        ) {
          throw new HttpError(
            409,
            `The role '${name}' changed while the operation was running; try again.`,
            { refusal: 'stale-state' },
          );
        }
        // The DECISIVE authority check, from the rows: the `can()` checks above
        // answered from the guard's pre-request snapshot, so a demotion of the
        // ACTOR in the guard-to-fence window refuses here. The requirement is
        // the OLD and the NEW definition — stripping is granting in reverse.
        await this.escalation.assertActorStillAuthorised(
          this.db,
          this.grants,
          unitOfWork,
          tenantId,
          userId,
          {
            permissions: ['roles:manage', ...body.permissions, ...currentDefinition],
            ownerOnly: false,
          },
        );
        const roles = unitOfWork.getRepository<TenantRole>(TENANT_ROLES_ENTITY);
        for (const row of current) {
          await roles.delete(row.id);
        }
        const now = this.runtime.now();
        for (const permission of body.permissions) {
          await roles.create({
            id: scopedRowId(tenantId, this.runtime.uuid()),
            scopeType: 'tenant',
            scopeId: tenantId,
            role: name,
            permission,
            createdAt: now,
          });
        }
        // An edit that REMOVES a permission shrinks what the role's holders
        // can stand behind — the same act as moving them to a smaller role,
        // so their sent pending invitations stop being redeemable with them,
        // in the same transaction (the re-role rule revokes unconditionally;
        // so does this one whenever anything is taken away).
        const removed = currentDefinition.filter(
          (permission) => !body.permissions.includes(permission),
        );
        if (removed.length > 0) {
          const holders = await unitOfWork
            .getRepository<RoleGrant>(ROLE_GRANTS_ENTITY)
            .findAll({ where: { scopeType: 'tenant', scopeId: tenantId, role: name } });
          for (const holder of holders) {
            await this.grants.revokePendingInvitationsSentBy(unitOfWork, tenantId, holder.subject);
          }
        }
      });
    } catch (error) {
      await recordIfRefusal(refuse, error, undefined, name);
      throw error;
    }
    return {
      name,
      permissions: [...body.permissions].sort((a, b) => (a < b ? -1 : 1)),
      catalogue: false,
    };
  }

  /**
   * Deletes a custom role. Refused while any grant or UNEXPIRED pending invitation in
   * the workspace names it — deleting an assigned role would strand its
   * members with a name that resolves to nothing. The delete runs inside
   * the owner fence, where the actor's grant, the role's rows, the grants
   * naming it and the pending invitations are re-read.
   *
   * @param ctx - The request context (the acting principal)
   * @param tenantId - The workspace
   * @param name - The role to delete
   * @throws {HttpError} 400 for a catalogue role
   * @throws {HttpError} 404 when the workspace defines no such role
   * @throws {HttpError} 409 while the role is assigned, or named by an
   *   UNEXPIRED pending invitation (an expired one never blocks); the
   *   actor's access changing concurrently refuses with 403
   */
  async deleteRole(ctx: IRequestContext, tenantId: string, name: string): Promise<void> {
    const userId = ctx.request.user?.id;
    if (userId === undefined) throw forbidden('You are not signed in.');
    const fence = await this.fence.beginOwnerChange(this.db, tenantId);
    const refuse = refusalRecorder(
      this.audit,
      this.logger,
      this.runtime,
      tenantId,
      userId,
      'role-delete',
    );

    if (isCatalogueRole(name)) {
      throw badRequest('The built-in roles are fixed and cannot be deleted.');
    }
    const existing = await this.#readCustomRole(tenantId, name);
    if (existing.length === 0)
      throw notFound(`No role named '${name}' is defined in this workspace.`);

    try {
      await this.fence.commitOwnerChange(this.db, fence, async (unitOfWork) => {
        // The DECISIVE authority check, from the rows: the guard's
        // `roles:manage` answer is a pre-request snapshot.
        await this.escalation.assertActorStillAuthorised(
          this.db,
          this.grants,
          unitOfWork,
          tenantId,
          userId,
          {
            permissions: ['roles:manage'],
            ownerOnly: false,
          },
        );
        // Re-check inside the fence: a concurrent assign (an accept), a
        // concurrent invite, or a concurrent edit changes what the outside
        // checks saw.
        const current = await unitOfWork
          .getRepository<TenantRole>(TENANT_ROLES_ENTITY)
          .findAll({ where: { scopeType: 'tenant', scopeId: tenantId, role: name } });
        if (current.length === 0) {
          throw notFound(`No role named '${name}' is defined in this workspace.`);
        }
        const assigned = await unitOfWork
          .getRepository<RoleGrant>(ROLE_GRANTS_ENTITY)
          .findAll({ where: { scopeType: 'tenant', scopeId: tenantId, role: name } });
        if (assigned.length > 0) {
          throw new HttpError(
            409,
            `'${name}' is still assigned to ${assigned.length} member(s); unassign it first.`,
            { refusal: 'role-in-use' },
          );
        }
        const pending = await unitOfWork
          .getRepository<Invitation>(INVITATIONS_ENTITY)
          .findAll({ where: { tenantId, role: name, status: 'pending' } });
        // Only an UNEXPIRED pending invitation keeps the role in use: an
        // expired one can never be accepted, and the invite fence revokes it
        // when that address is invited again.
        const nowForExpiry = this.runtime.now();
        const live = pending.filter((row) => row.expiresAt > nowForExpiry);
        if (live.length > 0) {
          throw new HttpError(
            409,
            `'${name}' is named by ${live.length} pending invitation(s); revoke them first.`,
            { refusal: 'role-in-use' },
          );
        }
        const roles = unitOfWork.getRepository<TenantRole>(TENANT_ROLES_ENTITY);
        for (const row of current) {
          await roles.delete(row.id);
        }
      });
    } catch (error) {
      await recordIfRefusal(refuse, error, undefined, name);
      throw error;
    }
  }
}
