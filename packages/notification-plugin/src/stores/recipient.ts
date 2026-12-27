/**
 * The recipient rule shared by `MemoryNotificationStore`, `StoreChannel` and
 * `NotificationInboxService`.
 *
 * @module
 */

import { describeValueKind } from '@setu-ts/common';

/**
 * The refusal for a `recipient` that is not a non-empty string, checked
 * before the recipient reaches a store query: an object parsed from request input (`{ "$ne": null }`) would
 * otherwise reach a document store's filter as an operator and match every
 * recipient. The refusal does not repeat the value.
 *
 * @param recipient - The recipient the caller passed
 * @param method - The refusing method, named in the message
 * @returns The `TypeError` to reject with, or `undefined` when `recipient` is
 *   a non-empty string
 * @since 0.14.1
 */
export function recipientRefusal(recipient: unknown, method: string): TypeError | undefined {
  if (typeof recipient === 'string' && recipient !== '') return undefined;
  return new TypeError(
    `${method}: recipient must be a non-empty string; received ${describeValueKind(recipient)}`,
  );
}

/**
 * The refusal for an `ids` value that is not a list of strings, checked
 * after the recipient and before the ids reach a store. An empty list is
 * legal. The refusal does not repeat the value.
 *
 * @param ids - The ids the caller passed
 * @param method - The refusing method, named in the message
 * @returns The `TypeError` to reject with, or `undefined` when `ids` is a
 *   list of strings
 * @since 0.15.0
 */
export function idsRefusal(ids: unknown, method: string): TypeError | undefined {
  if (Array.isArray(ids) && Array.from<unknown>(ids).every((id) => typeof id === 'string')) {
    return undefined;
  }
  // One entry is named; the promises among all of them are observed.
  if (Array.isArray(ids)) ids.forEach(describeValueKind);
  const atFault = Array.isArray(ids)
    ? Array.from<unknown>(ids).find((id) => typeof id !== 'string')
    : ids;
  return new TypeError(
    `${method}: ids must be a list of strings; received ${describeValueKind(atFault)}`,
  );
}
