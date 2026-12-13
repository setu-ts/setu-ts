/**
 * The recipient rule shared by `MemoryNotificationStore`, `StoreChannel` and
 * `NotificationInboxService`.
 *
 * @module
 */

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
 * @since 0.14.0
 */
export function recipientRefusal(recipient: unknown, method: string): TypeError | undefined {
  if (typeof recipient === 'string' && recipient !== '') return undefined;
  return new TypeError(`${method}: recipient must be a non-empty string`);
}
