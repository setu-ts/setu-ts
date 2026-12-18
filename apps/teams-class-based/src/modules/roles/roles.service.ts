/**
 * Custom roles a workspace defines: bundle CATALOGUE permissions under a
 * workspace-local name, assign them to members, and revoke them.
 *
 * The rules this module enforces are APPLICATION code in
 * `apps/teams-class-based/` that the developer owns and can change — the
 * framework ships no team management. Two of them matter:
 *
 * - The name grammar (`^[a-z][a-z0-9-]{0,39}$`) and the refusal of catalogue
 *   role names. The scoped RBAC grant resolver SILENTLY DROPS a custom role
 *   whose name shadows a catalogue role, so a grant naming such a role would
 *   carry nothing — refusing the name at creation is what keeps that from
 *   ever being minted.
 * - The escalation check (R3) runs on EVERY permission of the new or edited
 *   definition — not only the added ones — so an editor cannot smuggle in a
 *   permission they lack by keeping it in the definition.
 *
 * @module
 */
import { CAPABILITIES } from '@setu-ts/common';
import type { IRequestContext, IRuntimeServices } from '@setu-ts/common';
import type { IDatabaseService } from '@setu-ts/database-plugin';
import { badRequest, conflict, notFound } from '@setu-ts/exceptions';
import { Inject, Injectable } from '@setu-ts/decorator-plugin';
import type { EscalationService } from '../access/escalation.ts';
import { ESCALATION_SERVICE } from '../access/escalation.ts';
import {
  CATALOGUE_ROLE_NAMES,
  TEAMS_PERMISSIONS,
  isCatalogueRole,
  permissionsOfCatalogueRole,
} from '../catalogue.ts';
import { INVITATIONS_ENTITY, ROLE_GRANTS_ENTITY, TENANT_ROLES_ENTITY } from '../entities.ts';
import type { Invitation, RoleGrant, TenantRole } from '../entities.ts';
import type { RoleResponse, UpsertRoleBody } from './roles.schemas.ts';

/** The grammar a custom role's name must match. */
export const CUSTOM_ROLE_NAME = /^[a-z][a-z0-9-]{0,39}$/;

/** The DI token `RolesService` is registered under. */
export const ROLES_SERVICE = 'roles-service';

/**
 * Validates a permissions list for a custom role definition: no duplicates,
 * each one in the catalogue (a custom role bundles catalogue permissions
 * only — a permission outside the catalogue would be dropped by the scoped
 * RBAC evaluator and grant nothing). The 1-to-50 bound is the request
 * schema's (`UpsertRoleBody`): validation refuses at the boundary, before a
 * service runs.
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
 * the escalation rule.
 */
@Injectable({ token: ROLES_SERVICE })
@Inject(CAPABILITIES.DATABASE, CAPABILITIES.RUNTIME, ESCALATION_SERVICE)
export class RolesService {
  /**
   * @param db - The database service
   * @param runtime - The runtime facilities (clock and ids)
   * @param escalation - The escalation check on every definition
   */
  constructor(
    private readonly db: IDatabaseService,
    private readonly runtime: IRuntimeServices,
    private readonly escalation: EscalationService,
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
   * Defines a custom role in the workspace. The escalation check runs on every
   * permission of the definition; nothing is written when any is missing.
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
   */
  async createRole(
    ctx: IRequestContext,
    tenantId: string,
    name: string,
    body: UpsertRoleBody,
  ): Promise<RoleResponse> {
    assertValidRoleName(name);
    assertValidPermissions(body.permissions);
    await this.escalation.assertCanGrant(ctx, tenantId, body.permissions);

    const existing = await this.#readCustomRole(tenantId, name);
    if (existing.length > 0) {
      throw conflict(`This workspace already defines a role named '${name}'.`);
    }
    await this.db.transaction(
      async (unitOfWork) => {
        const roles = unitOfWork.getRepository<TenantRole>(TENANT_ROLES_ENTITY);
        // Re-check inside the transaction: a concurrent definition of the same
        // name commits first, and this one refuses instead of doubling rows.
        const current = await unitOfWork
          .getRepository<TenantRole>(TENANT_ROLES_ENTITY)
          .findAll({ where: { scopeType: 'tenant', scopeId: tenantId, role: name } });
        if (current.length > 0) {
          throw conflict(`This workspace already defines a role named '${name}'.`);
        }
        const now = this.runtime.now();
        for (const permission of body.permissions) {
          await roles.create({
            id: this.runtime.uuid(),
            scopeType: 'tenant',
            scopeId: tenantId,
            role: name,
            permission,
            createdAt: now,
          });
        }
      },
      { isolation: 'serializable' },
    );
    return {
      name,
      permissions: [...body.permissions].sort((a, b) => (a < b ? -1 : 1)),
      catalogue: false,
    };
  }

  /**
   * Replaces a custom role's permissions. The escalation check runs on every
   * permission of the NEW definition; nothing is written when any is missing.
   * Catalogue roles are not editable (400) and an unknown name is a 404.
   *
   * @param ctx - The request context (the acting principal)
   * @param tenantId - The workspace
   * @param name - The role to edit
   * @param body - The validated body
   * @returns The role as the route returns it
   * @throws {HttpError} 400 for a catalogue role or an unusable permissions list
   * @throws {HttpError} 403 naming the permissions the actor does not hold
   * @throws {HttpError} 404 when the workspace defines no such role
   */
  async updateRole(
    ctx: IRequestContext,
    tenantId: string,
    name: string,
    body: UpsertRoleBody,
  ): Promise<RoleResponse> {
    if (isCatalogueRole(name)) {
      throw badRequest('The built-in roles are fixed; define a custom role instead.');
    }
    assertValidPermissions(body.permissions);
    const existing = await this.#readCustomRole(tenantId, name);
    if (existing.length === 0)
      throw notFound(`No role named '${name}' is defined in this workspace.`);
    await this.escalation.assertCanGrant(ctx, tenantId, body.permissions);

    await this.db.transaction(
      async (unitOfWork) => {
        const roles = unitOfWork.getRepository<TenantRole>(TENANT_ROLES_ENTITY);
        // Re-read inside the transaction: a concurrent edit or delete of the
        // same role changes the rows this replacement is based on.
        const current = await unitOfWork
          .getRepository<TenantRole>(TENANT_ROLES_ENTITY)
          .findAll({ where: { scopeType: 'tenant', scopeId: tenantId, role: name } });
        if (current.length === 0) {
          throw notFound(`No role named '${name}' is defined in this workspace.`);
        }
        for (const row of current) {
          await roles.delete(row.id);
        }
        const now = this.runtime.now();
        for (const permission of body.permissions) {
          await roles.create({
            id: this.runtime.uuid(),
            scopeType: 'tenant',
            scopeId: tenantId,
            role: name,
            permission,
            createdAt: now,
          });
        }
      },
      { isolation: 'serializable' },
    );
    return {
      name,
      permissions: [...body.permissions].sort((a, b) => (a < b ? -1 : 1)),
      catalogue: false,
    };
  }

  /**
   * Deletes a custom role. Refused while any grant or PENDING invitation in
   * the workspace names it — deleting an assigned role would strand its
   * members with a name that resolves to nothing.
   *
   * @param tenantId - The workspace
   * @param name - The role to delete
   * @throws {HttpError} 400 for a catalogue role
   * @throws {HttpError} 404 when the workspace defines no such role
   * @throws {HttpError} 409 while the role is assigned or named by a pending
   *   invitation
   */
  async deleteRole(tenantId: string, name: string): Promise<void> {
    if (isCatalogueRole(name)) {
      throw badRequest('The built-in roles are fixed and cannot be deleted.');
    }
    const existing = await this.#readCustomRole(tenantId, name);
    if (existing.length === 0)
      throw notFound(`No role named '${name}' is defined in this workspace.`);

    const grants = await this.db
      .getRepository<RoleGrant>(ROLE_GRANTS_ENTITY)
      .findAll({ where: { scopeType: 'tenant', scopeId: tenantId, role: name } });
    if (grants.length > 0) {
      throw conflict(
        `'${name}' is still assigned to ${grants.length} member(s); unassign it first.`,
      );
    }
    const invitations = await this.db
      .getRepository<Invitation>(INVITATIONS_ENTITY)
      .findAll({ where: { tenantId, role: name, status: 'pending' } });
    if (invitations.length > 0) {
      throw conflict(
        `'${name}' is named by ${invitations.length} pending invitation(s); revoke them first.`,
      );
    }

    await this.db.transaction(
      async (unitOfWork) => {
        const roles = unitOfWork.getRepository<TenantRole>(TENANT_ROLES_ENTITY);
        // Re-check inside the transaction: a concurrent assign (an accept) or
        // a concurrent edit changes what the outside checks saw.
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
          throw conflict(
            `'${name}' is still assigned to ${assigned.length} member(s); unassign it first.`,
          );
        }
        const pending = await unitOfWork
          .getRepository<Invitation>(INVITATIONS_ENTITY)
          .findAll({ where: { tenantId, role: name, status: 'pending' } });
        if (pending.length > 0) {
          throw conflict(
            `'${name}' is named by ${pending.length} pending invitation(s); revoke them first.`,
          );
        }
        for (const row of current) {
          await roles.delete(row.id);
        }
      },
      { isolation: 'serializable' },
    );
  }
}
