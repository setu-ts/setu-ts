/**
 * The entities the example stores, and the entity names the repositories are
 * addressed by. One shared module, because the invitations module reads users
 * and grants, the members module revokes invitations, and the audit module
 * reads the audit table — no module owns an entity another one needs.
 *
 * The membership IS a `RoleGrant` row (one per member per workspace): the
 * scoped RBAC grant source reads the same rows the members routes list, so a
 * role change takes effect for authorization on the very next request.
 *
 * @module
 */

/** Repository name of the signed-in users. */
export const USERS_ENTITY = 'User';

/** Repository name of the workspaces. The id IS the tenant id. */
export const WORKSPACES_ENTITY = 'Workspace';

/** Repository name of the scoped role grants (one row per member). */
export const ROLE_GRANTS_ENTITY = 'RoleGrant';

/** Repository name of the per-workspace custom roles (one row per permission). */
export const TENANT_ROLES_ENTITY = 'TenantRole';

/** Repository name of the invitations. */
export const INVITATIONS_ENTITY = 'Invitation';

/** The table `AuditPlugin({ storage: 'database' })` writes its entries to. */
export const AUDIT_TABLE = 'audit_logs';

/**
 * The separator between the workspace id and the row id of every grant,
 * custom-role row and invitation: the workspace-id grammar
 * (`WORKSPACE_ID` in `workspaces.schemas.ts`) admits only `[a-z0-9-]`, so
 * `:` can never appear inside a workspace id, and a prefixed row id names
 * exactly one workspace.
 */
export const ROW_ID_SEPARATOR = ':';

/**
 * Builds a workspace-prefixed row id. The prefix is what makes the audit
 * view's scan per workspace: the recorded `resource_id` sorts into the
 * `[workspace:, workspace;)` window, and no other workspace's ids can land
 * in it (every id character is either below `:` or above `;`).
 *
 * @param tenantId - The workspace the row belongs to
 * @param uuid - The generated row id
 * @returns The prefixed id
 */
export function scopedRowId(tenantId: string, uuid: string): string {
  return `${tenantId}${ROW_ID_SEPARATOR}${uuid}`;
}

/**
 * The inclusive lower bound of one workspace's row ids in an ordered scan.
 *
 * @param tenantId - The workspace
 * @returns `<workspace>:` — the smallest prefixed id
 */
export function scopedRowIdLowerBound(tenantId: string): string {
  return `${tenantId}${ROW_ID_SEPARATOR}`;
}

/**
 * The EXCLUSIVE upper bound of one workspace's row ids in an ordered scan:
 * `;` sorts directly above the separator, and every character the
 * workspace-id grammar admits is either below `:` (so a longer workspace id
 * such as `acme-extra` sorts below `acme:`) or above `;` (so it sorts above
 * the window) — no other workspace's id lands inside. Both bounds rely on
 * CODE-POINT ordering: on a real database the column carrying these ids
 * MUST use a binary collation (`COLLATE "C"` in PostgreSQL, a `_bin`
 * collation in MySQL), because a locale collation would make the range
 * empty.
 *
 * @param tenantId - The workspace
 * @returns `<workspace>;`
 */
export function scopedRowIdUpperBound(tenantId: string): string {
  return `${tenantId};`;
}

/** The scope type every grant, custom role and invitation in this app lives in. */
export const SCOPE_TYPE = 'tenant';

/** A signed-in user. The example has no sign-up route; rows are seeded. */
export interface User {
  readonly id: string;
  /** Stored lower-cased, so every comparison is exact. */
  readonly email: string;
  readonly createdAt: number;
}

/**
 * A workspace. `id` is the tenant id the request header names, and `version`
 * is the optimistic-concurrency fence every owner-count-changing write uses.
 */
export interface Workspace {
  readonly id: string;
  readonly name: string;
  /** Bumped by every transaction that can change the owner count. */
  readonly version: number;
  readonly createdAt: number;
}

/**
 * One membership: the principal, the role it holds, and the workspace it
 * holds it in. The field names match what
 * `createDatabaseGrantSource({ entity: 'RoleGrant' })` reads by default
 * (`subject`, `role`, `scopeType`, `scopeId`).
 */
export interface RoleGrant {
  readonly id: string;
  readonly subject: string;
  readonly role: string;
  readonly scopeType: typeof SCOPE_TYPE;
  readonly scopeId: string;
  readonly createdAt: number;
}

/**
 * One permission of a custom role a workspace defines. One row per
 * permission, the shape `createDatabaseRoleSource({ entity: 'TenantRole' })`
 * reads by default (`scopeType`, `scopeId`, `role`, `permission`).
 */
export interface TenantRole {
  readonly id: string;
  readonly scopeType: typeof SCOPE_TYPE;
  readonly scopeId: string;
  readonly role: string;
  readonly permission: string;
  readonly createdAt: number;
}

/** Where an invitation stands. */
export type InvitationStatus = 'pending' | 'accepted' | 'revoked';

/** An invitation to join a workspace with a role. */
export interface Invitation {
  readonly id: string;
  readonly tenantId: string;
  /** Stored lower-cased, so the accept check compares exactly. */
  readonly email: string;
  readonly role: string;
  readonly status: InvitationStatus;
  /** The member who sent the invitation. */
  readonly invitedBy: string;
  /** Epoch ms after which the token's expiry refuses the link. */
  readonly expiresAt: number;
  readonly createdAt: number;
}
