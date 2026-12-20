/**
 * The audit view: the entries the audit plugin recorded for THIS workspace's
 * grants, invitations and custom roles, read back from the trail.
 *
 * The audit plugin records repository writes to the watched entities INSIDE
 * the write's own transaction (`record: { dataChanges: { …, before: true } }`
 * in `setu.config.ts`); this module only reads the rows back and keeps the
 * workspace's own.
 *
 * The scan is PER WORKSPACE, in the query: every watched row's id carries
 * its workspace prefix (`scopedRowId`), and the recorded `resource_id`
 * column sorts into the `[workspace:, workspace;)` window — no other
 * workspace's ids can land inside it. One listing scans changes and refusal
 * entries SEPARATELY, each the most recent {@linkcode AUDIT_SCAN_LIMIT} rows of
 * THIS workspace, and returns at most {@linkcode AUDIT_VIEW_LIMIT} of each,
 * newest first — so refused requests never push a change out of the view. An
 * entry older than its window no longer appears here — the trail itself keeps
 * everything.
 *
 * Owner-only by the route's `@ScopedRoles(['owner'])` guard — a role check,
 * because reading the trail is what the owner role is for here, not a
 * permission a custom role could carry. Application code in
 * `apps/teams-class-based/`; the developer owns and changes it.
 *
 * @module
 */
import { CAPABILITIES } from '@setu-ts/common';
import type { IDatabaseService } from '@setu-ts/database-plugin';
import { Inject, Injectable } from '@setu-ts/decorator-plugin';
import { AUDIT_TABLE, scopedRowIdLowerBound, scopedRowIdUpperBound } from '../entities.ts';

/** The entities whose changes the trail keeps and this view lists. */
const WATCHED_ENTITIES: readonly string[] = ['RoleGrant', 'TenantRole', 'Invitation'];

/** The resource the app's refusal entries are recorded under. */
const REFUSAL_RESOURCE = 'workspace';

/**
 * How many of the trail's most recent rows of ONE workspace a listing scans
 * PER KIND (changes, refusals), newest first. A workspace with more rows than
 * this still serves the route; only its entries older than the window are not
 * shown.
 */
export const AUDIT_SCAN_LIMIT = 1_000;

/** How many entries one listing returns PER KIND (changes, refusals), newest first. */
export const AUDIT_VIEW_LIMIT = 200;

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
  readonly metadata: Readonly<Record<string, unknown>> | null;
}

/** The DI token `AuditService` is registered under. */
export const AUDIT_SERVICE = 'audit-service';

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
 * The newest {@linkcode AUDIT_SCAN_LIMIT} rows of ONE workspace for the given
 * resources, newest first. `in`/`gte`/`lt` are portable comparisons in the
 * repository contracts (`FilterOperator`), so this is one bounded query
 * selected by the row ids' workspace prefix.
 *
 * @param db - The database service
 * @param tenantId - The workspace
 * @param resources - The recorded resources to scan
 * @returns The rows
 */
function scanWorkspaceRows(
  db: IDatabaseService,
  tenantId: string,
  resources: readonly string[],
): Promise<Record<string, unknown>[]> {
  return db.getRepository<Record<string, unknown>>(AUDIT_TABLE).findAll({
    filter: {
      type: 'and',
      filters: [
        { type: 'comparison', field: 'resource', operator: 'in', value: [...resources] },
        {
          type: 'comparison',
          field: 'resource_id',
          operator: 'gte',
          value: scopedRowIdLowerBound(tenantId),
        },
        {
          type: 'comparison',
          field: 'resource_id',
          operator: 'lt',
          value: scopedRowIdUpperBound(tenantId),
        },
      ],
    },
    orderBy: { timestamp: 'desc' },
    limit: AUDIT_SCAN_LIMIT,
  });
}

/**
 * A recorded row's timestamp as a number: the column is a `bigint` in the
 * documented schema, which some drivers return as a JS bigint or a string.
 *
 * @param value - The column's value
 * @returns Milliseconds since the epoch, or 0 when it is not a finite number
 */
function timestampOf(value: unknown): number {
  const stamp =
    typeof value === 'number' || typeof value === 'bigint' || typeof value === 'string'
      ? Number(value)
      : Number.NaN;
  return Number.isFinite(stamp) ? stamp : 0;
}

/**
 * The scanned rows that belong to this workspace, as the route returns them,
 * at most {@linkcode AUDIT_VIEW_LIMIT}. Automatic rows name the workspace in
 * before/after; the app's refusal entries carry it in metadata and are held
 * to it. The query's id prefix already scoped the scan — these checks are
 * defence in depth.
 *
 * @param rows - Rows from {@linkcode scanWorkspaceRows}, newest first
 * @param tenantId - The workspace
 * @returns The entries
 */
function toEntries(rows: readonly Record<string, unknown>[], tenantId: string): AuditEntryView[] {
  const entries: AuditEntryView[] = [];
  for (const row of rows) {
    if (entries.length === AUDIT_VIEW_LIMIT) break;
    const resource = row['resource'];
    if (
      typeof resource !== 'string' ||
      (!WATCHED_ENTITIES.includes(resource) && resource !== REFUSAL_RESOURCE)
    ) {
      continue;
    }
    const before = parseState(row['before']);
    const after = parseState(row['after']);
    const metadata = parseState(row['metadata']);
    if (resource === REFUSAL_RESOURCE) {
      // A refusal row carries no before/after to scan: it belongs to the
      // workspace its metadata names.
      if (metadata?.['workspace'] !== tenantId) continue;
    } else if (!namesTenant(before, after, tenantId)) {
      continue;
    }
    entries.push({
      // A `bigint` column reads back as a JS bigint on some drivers: Number()
      // keeps the merged sort newest first either way.
      timestamp: timestampOf(row['timestamp']),
      action: typeof row['action'] === 'string' ? row['action'] : '',
      resource,
      resourceId: typeof row['resource_id'] === 'string' ? row['resource_id'] : null,
      userId: typeof row['user_id'] === 'string' ? row['user_id'] : null,
      result: typeof row['result'] === 'string' ? row['result'] : '',
      before,
      after,
      metadata,
    });
  }
  return entries;
}

/** The audit trail read: the workspace's own recorded changes, newest first. */
@Injectable({ token: AUDIT_SERVICE })
@Inject(CAPABILITIES.DATABASE)
export class AuditService {
  /**
   * @param db - The database service (the audit table lives in the same one)
   */
  constructor(private readonly db: IDatabaseService) {}

  /**
   * Lists the workspace's recorded changes and refusals, newest first. They are
   * scanned SEPARATELY — the most recent {@linkcode AUDIT_SCAN_LIMIT} watched-entity
   * rows and, apart, the most recent {@linkcode AUDIT_SCAN_LIMIT} refusal rows of
   * THIS workspace — and the view carries at most {@linkcode AUDIT_VIEW_LIMIT} of
   * each, so refused requests — which an admin, a custom role holding a manage or
   * invite permission, or a pending invitation's holder can cause in any number —
   * never push a recorded change out of the view. Anything older than its
   * window is kept by the trail but not shown here, and another workspace's
   * rows never enter either scan.
   *
   * The `[workspace:, workspace;)` window relies on CODE-POINT ordering of
   * `resource_id` (every id character is either below `:` or above `;`). On a
   * real database the column MUST use a binary collation — `COLLATE "C"` in
   * PostgreSQL, a `_bin` collation in MySQL — because a locale collation
   * orders text differently and would make the range empty (the view answers
   * `[]` for every workspace). Nothing leaks either way: the rows are also
   * filtered to this workspace's tenant after the scan.
   *
   * @param tenantId - The workspace
   * @returns The entries
   */
  async listAuditEntries(tenantId: string): Promise<AuditEntryView[]> {
    const [changes, refusals] = await Promise.all([
      scanWorkspaceRows(this.db, tenantId, WATCHED_ENTITIES),
      scanWorkspaceRows(this.db, tenantId, [REFUSAL_RESOURCE]),
    ]);
    return [...toEntries(changes, tenantId), ...toEntries(refusals, tenantId)].sort(
      (left, right) => right.timestamp - left.timestamp,
    );
  }
}
