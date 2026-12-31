import { AgentRunStateError } from '@setu-ts/common';
import type { AgentRunStatus } from '@setu-ts/common';

/** Default page size for `list` and `listApprovals`. @internal */
export const LIST_DEFAULT_LIMIT = 25;
/** Largest page size accepted for `list` and `listApprovals`. @internal */
export const LIST_MAX_LIMIT = 100;
/** Most store pages one list call reads. @internal */
export const LIST_MAX_PAGES = 4;
/** Longest id accepted in a list cursor: an approval's id holds the model's tool call id. @internal */
export const LIST_MAX_CURSOR_ID_LENGTH = 8192;

const STATUSES: readonly AgentRunStatus[] = [
  'running',
  'waiting',
  'ready',
  'completed',
  'failed',
  'cancelled',
];

/** Validated `list` options, with optional members present only when given. @internal */
export interface ParsedListOptions {
  /** When given, only runs in this status. */
  readonly status?: AgentRunStatus;
  /** When given, only runs with this principal; `null` finds runs without one. */
  readonly principalId?: string | null;
  /** Maximum runs to return. */
  readonly limit: number;
  /** Position to read after, by `createdAt` then `id`, both descending. */
  readonly after?: { readonly createdAt: number; readonly id: string };
}

/** Validated `listApprovals` options, with the cursor present only when given. @internal */
export interface ParsedApprovalListOptions {
  /** Maximum approvals to return. */
  readonly limit: number;
  /** Position to read after, by `deadline` then `id`, both ascending. */
  readonly after?: { readonly deadline: number; readonly id: string };
}

function refuse(): never {
  throw new AgentRunStateError(400, 'list');
}

function isOptions(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseLimit(value: unknown): number {
  if (value === undefined) return LIST_DEFAULT_LIMIT;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > LIST_MAX_LIMIT)
    refuse();
  return value;
}

/**
 * Split a `<number>.<id>` cursor at its first dot: digits only before it,
 * a safe integer, and an id of 1 to 8192 characters. The text holds no
 * permission; it only names a position.
 * @internal
 */
export function parseCursor(
  value: unknown,
): { readonly value: number; readonly id: string } | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') refuse();
  const dot = value.indexOf('.');
  if (dot <= 0) refuse();
  const digits = value.slice(0, dot);
  const id = value.slice(dot + 1);
  if (!/^\d+$/.test(digits)) refuse();
  if (id.length < 1 || id.length > LIST_MAX_CURSOR_ID_LENGTH) refuse();
  const numeric = Number(digits);
  if (!Number.isSafeInteger(numeric)) refuse();
  return { value: numeric, id };
}

/**
 * Read store pages until `limit` rows the caller may see are found, the rows
 * end, or `LIST_MAX_PAGES` pages were read. `cursor` is the position to read on
 * from: after the last row taken when the page held more, else after the page.
 * @internal
 */
export async function collectPages<Row, Position>(
  limit: number,
  start: Position | undefined,
  read: (after: Position | undefined) => Promise<{ rows: readonly Row[]; next?: Position }>,
  visible: (row: Row) => Promise<boolean>,
  positionOf: (row: Row) => Position,
): Promise<{ items: readonly Row[]; cursor?: Position }> {
  const items: Row[] = [];
  let after = start;
  for (let pages = 0; pages < LIST_MAX_PAGES; pages++) {
    const page = await read(after);
    for (const [index, row] of page.rows.entries()) {
      if (!(await visible(row))) continue;
      items.push(row);
      if (items.length === limit && index < page.rows.length - 1)
        return { items, cursor: positionOf(row) };
    }
    if (page.next === undefined) return { items };
    after = page.next;
    if (items.length === limit) break;
  }
  return { items, ...(after === undefined ? {} : { cursor: after }) };
}

/** Join a position into the opaque `<number>.<id>` cursor text. @internal */
export function formatCursor(value: number, id: string): string {
  return `${value}.${id}`;
}

/**
 * Validate `list` options without echoing any value: a null or array, an
 * unknown status, a non-string or empty `principalId`, a limit outside
 * 1 to 100, or a bad cursor is refused. Unknown keys are ignored.
 * @internal
 */
export function parseListOptions(options: unknown): ParsedListOptions {
  if (options === undefined) return { limit: LIST_DEFAULT_LIMIT };
  if (!isOptions(options)) refuse();
  const status = options['status'];
  if (
    status !== undefined &&
    (typeof status !== 'string' || !(STATUSES as readonly string[]).includes(status))
  )
    refuse();
  const principalId = options['principalId'];
  if (
    principalId !== undefined &&
    principalId !== null &&
    (typeof principalId !== 'string' || principalId.length === 0)
  )
    refuse();
  const limit = parseLimit(options['limit']);
  const cursor = parseCursor(options['cursor']);
  return {
    ...(status === undefined ? {} : { status: status as AgentRunStatus }),
    ...(principalId === undefined ? {} : { principalId: principalId as string | null }),
    limit,
    ...(cursor === undefined ? {} : { after: { createdAt: cursor.value, id: cursor.id } }),
  };
}

/**
 * Validate `listApprovals` options without echoing any value: a null or
 * array, a limit outside 1 to 100, or a bad cursor is refused. Unknown
 * keys are ignored.
 * @internal
 */
export function parseApprovalListOptions(options: unknown): ParsedApprovalListOptions {
  if (options === undefined) return { limit: LIST_DEFAULT_LIMIT };
  if (!isOptions(options)) refuse();
  const limit = parseLimit(options['limit']);
  const cursor = parseCursor(options['cursor']);
  return {
    limit,
    ...(cursor === undefined ? {} : { after: { deadline: cursor.value, id: cursor.id } }),
  };
}
