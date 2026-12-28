/**
 * The recipient rule shared by `MemoryNotificationStore`, `StoreChannel` and
 * `NotificationInboxService`.
 *
 * @module
 */

import { describeValueKind, observeRefusedInput } from '@setu-ts/common';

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
 * Checks an `ids` value and answers either the checked copy or the
 * `TypeError` to reject with. Each entry is read once, stopping at the first
 * one that is not a string. An empty list is legal. The refusal does not
 * repeat the value.
 *
 * @param ids - The ids the caller passed
 * @param method - The refusing method, named in the message
 * @returns A fresh list of the entries read, or the `TypeError`
 * @since 0.15.0
 */
export function checkedIds(ids: unknown, method: string): readonly string[] | TypeError {
  if (!Array.isArray(ids)) {
    observeRefusedInput(ids);
    return new TypeError(
      `${method}: ids must be a list of strings; received ${describeValueKind(ids)}`,
    );
  }
  const checked: string[] = [];
  for (let index = 0; index < ids.length; index += 1) {
    const id: unknown = Object.hasOwn(ids, index) ? ids[index] : undefined;
    if (typeof id !== 'string') {
      // One entry is named; the promises among all of them are observed.
      observeRefusedInput(ids);
      return new TypeError(
        `${method}: ids must be a list of strings; received ${describeValueKind(id)}`,
      );
    }
    checked.push(id);
  }
  return checked;
}
