/**
 * The page-size rule shared by `MemoryNotificationStore.list` and
 * `NotificationInboxService.list`.
 *
 * @module
 */

import { describeValueKind } from '@setu-ts/common';

/** Page size when `NotificationListOptions.limit` is absent. */
export const DEFAULT_LIST_LIMIT = 20;

/** The largest page size `list` accepts. */
export const MAX_LIST_LIMIT = 100;

/**
 * Resolves `NotificationListOptions.limit`: absent means
 * {@linkcode DEFAULT_LIST_LIMIT}; otherwise it must be a whole number from 1
 * to {@linkcode MAX_LIST_LIMIT}.
 *
 * @param limit - The requested page size
 * @returns The page size to use
 * @throws {RangeError} When `limit` is not a whole number from 1 to 100; the
 *   message does not repeat the value
 * @since 0.14.1
 */
export function resolveListLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_LIST_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
    throw new RangeError(
      `Notification list limit must be a whole number from 1 to ${MAX_LIST_LIMIT}; received ${describeValueKind(limit)}`,
    );
  }
  return limit;
}
