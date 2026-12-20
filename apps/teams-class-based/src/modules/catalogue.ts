/**
 * The ONE role catalogue of the example. `AuthPlugin({ rbac })` compiles it
 * into the scoped RBAC policy's abilities, and the escalation check expands
 * it — both read this module, so a guard may never name a role or permission
 * the escalation check does not know about.
 *
 * Every rule that consults this file is APPLICATION code in
 * `apps/teams-class-based/` —
 * the framework ships no team management: the developer owns and changes
 * this file.
 *
 * @module
 */
import type { RoleDefinition } from '@setu-ts/common';

/** Every permission the example checks. No wildcard: `*` is never checkable. */
export const TEAMS_PERMISSIONS = [
  'members:read',
  'members:invite',
  'members:manage',
  'roles:manage',
  'projects:read',
  'projects:write',
  'billing:manage',
] as const;

/** A permission name of the catalogue. */
export type TeamsPermission = (typeof TEAMS_PERMISSIONS)[number];

/**
 * The catalogue roles. `inherits` is expanded transitively:
 *
 * - `viewer` — `projects:read`, `members:read`
 * - `member` — viewer plus `projects:write`
 * - `admin`  — member plus `members:invite`, `members:manage`, `roles:manage`
 *   (everything except `billing:manage`)
 * - `owner`  — admin plus `billing:manage` (everything)
 */
export const CATALOGUE_ROLES = {
  viewer: { permissions: ['projects:read', 'members:read'] },
  member: { permissions: ['projects:write'], inherits: ['viewer'] },
  admin: {
    permissions: ['members:invite', 'members:manage', 'roles:manage'],
    inherits: ['member'],
  },
  owner: { permissions: ['billing:manage'], inherits: ['admin'] },
} as const satisfies Readonly<Record<string, RoleDefinition>>;

/** The catalogue role names, in definition order. */
export const CATALOGUE_ROLE_NAMES: readonly string[] = Object.keys(CATALOGUE_ROLES);

/**
 * Reports whether a role name is one of the catalogue roles. A custom role
 * must NOT use one of these names: the scoped RBAC grant resolver silently
 * DROPS a custom role that shadows a catalogue role, so such a grant would
 * carry nothing.
 *
 * @param role - The candidate role name
 * @returns `true` when the name is a catalogue role
 */
export function isCatalogueRole(role: string): boolean {
  return Object.hasOwn(CATALOGUE_ROLES, role);
}

/**
 * Expands one catalogue role's transitive closure of `inherits` into the
 * permissions it grants — the same walk the scoped RBAC compiler does when it
 * builds the policy's abilities.
 *
 * @param role - The catalogue role name
 * @returns Every permission the role grants, or `undefined` for an unknown name
 */
export function permissionsOfCatalogueRole(role: string): readonly string[] | undefined {
  const definitions = CATALOGUE_ROLES as Readonly<Record<string, RoleDefinition>>;
  if (!Object.hasOwn(definitions, role)) return undefined;
  const permissions = new Set<string>();
  const seen = new Set<string>([role]);
  const stack = [role];
  while (stack.length > 0) {
    const current = stack.pop()!;
    const definition = definitions[current];
    if (definition === undefined) continue;
    for (const permission of definition.permissions ?? []) permissions.add(permission);
    for (const parent of definition.inherits ?? []) {
      if (!seen.has(parent)) {
        seen.add(parent);
        stack.push(parent);
      }
    }
  }
  return [...permissions];
}
