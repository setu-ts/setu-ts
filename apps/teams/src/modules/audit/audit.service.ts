/**
 * The audit view: the entries the audit plugin recorded for THIS workspace's
 * grants, invitations and custom roles, read back from the trail.
 *
 * The audit plugin records repository writes to the watched entities INSIDE
 * the write's own transaction (`record: { dataChanges: { …, before: true } }`
 * in `setu.config.ts`); this module only reads the rows back and keeps the
 * workspace's own.
 *
 * Owner-only by the route's `requireScopedRole('owner')` guard — a role
 * check, because reading the trail is what the owner role is for here, not a
 * permission a custom role could carry. Application code in `apps/teams/`;
 * the developer owns and changes it.
 *
 * @module
 */
import { CAPABILITIES } from '@setu-ts/common';
import type { IServiceRegistry } from '@setu-ts/common';
import type { IDatabaseService } from '@setu-ts/database-plugin';
import { AUDIT_TABLE } from '../entities.ts';

/** The entities whose changes the trail keeps and this view lists. */
const WATCHED_ENTITIES: readonly string[] = ['RoleGrant', 'TenantRole', 'Invitation'];

/** How many entries one listing may carry. */
const MAX_ENTRIES = 200;

/** One recorded change as the route returns it. */
export interface AuditEntryView {
  readonly timestamp: number;
  readonly action: string;
  readonly resource: string;
  readonly resourceId: string | null;
  readonly userId: string | null;
  readonly result: string;
  readonly before: Readonly<Record<string, unknown>> | null;
  readonly after: Readonly<Record<string, unknown>> | null;
}

/** What the audit route reads. */
export interface AuditDeps {
  readonly db: IDatabaseService;
}

/** Resolves the audit dependencies once, from the service registry. */
export function auditDeps(services: IServiceRegistry): AuditDeps {
  return { db: services.get(CAPABILITIES.DATABASE) };
}

/**
 * Parses one row's JSON column (`before`/`after`) into an object, or `null`.
 *
 * @param value - The stored column value
 * @returns The parsed object, or `null` when absent or not an object
 */
function parseState(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'string' || value === '') return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Reports whether a recorded change belongs to the workspace: its before or
 * after state names the workspace as `scopeId` (a grant or custom-role row)
 * or `tenantId` (an invitation row).
 *
 * @param before - The row's before state
 * @param after - The row's after state
 * @param tenantId - The workspace
 * @returns `true` when either state names the workspace
 */
function namesTenant(
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null,
  tenantId: string,
): boolean {
  return [before, after].some(
    (state) => state !== null && (state['scopeId'] === tenantId || state['tenantId'] === tenantId),
  );
}

/**
 * Lists the workspace's recorded changes, newest first, capped at
 * {@linkcode MAX_ENTRIES}.
 *
 * @param deps - The resolved audit dependencies
 * @param tenantId - The workspace
 * @returns The entries
 */
export async function listAuditEntries(
  deps: AuditDeps,
  tenantId: string,
): Promise<AuditEntryView[]> {
  const rows = await deps.db.getRepository<Record<string, unknown>>(AUDIT_TABLE).findAll();
  const entries: AuditEntryView[] = [];
  for (const row of rows) {
    const resource = row['resource'];
    if (typeof resource !== 'string' || !WATCHED_ENTITIES.includes(resource)) continue;
    const before = parseState(row['before']);
    const after = parseState(row['after']);
    if (!namesTenant(before, after, tenantId)) continue;
    entries.push({
      timestamp: typeof row['timestamp'] === 'number' ? row['timestamp'] : 0,
      action: typeof row['action'] === 'string' ? row['action'] : '',
      resource,
      resourceId: typeof row['resource_id'] === 'string' ? row['resource_id'] : null,
      userId: typeof row['user_id'] === 'string' ? row['user_id'] : null,
      result: typeof row['result'] === 'string' ? row['result'] : '',
      before,
      after,
    });
  }
  entries.sort((a, b) => b.timestamp - a.timestamp);
  return entries.slice(0, MAX_ENTRIES);
}
