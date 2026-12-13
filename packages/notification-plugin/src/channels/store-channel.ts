/**
 * StoreChannel — keeps a notification in an `INotificationStore` for `to.user`.
 *
 * @module
 */

import type { INotificationStore, JsonValue, NotificationMessage } from '@setu-ts/common';
import type { NotificationChannel } from '../interfaces/index.ts';
import { recipientRefusal } from '../stores/recipient.ts';

/**
 * `StoreChannel` inserts each notification into an {@linkcode INotificationStore}
 * as `{ recipient: to.user, subject?, body, data? }`, where the stored `data`
 * is a copy of the message's `metadata`.
 *
 * `metadata` must be JSON all the way down: strings, finite numbers, booleans,
 * `null`, arrays, and plain objects (a property whose value is `undefined` is
 * dropped, as `JSON.stringify` drops it). Anything else — a `Date`, a `bigint`,
 * a function, a class instance, a non-finite number, a cycle — fails the send
 * on this channel with a `TypeError` naming the path, and nothing is stored.
 *
 * @since 0.14.0
 */
export class StoreChannel implements NotificationChannel {
  readonly name: string;
  readonly #store: INotificationStore;

  /**
   * Creates the channel.
   *
   * @param name - The channel dispatch name
   * @param store - The store each notification is inserted into
   * @since 0.14.0
   */
  constructor(name: string, store: INotificationStore) {
    this.name = name;
    this.#store = store;
  }

  /**
   * Extracts `to.user` and inserts the notification into the store.
   *
   * @param notification - The notification to keep
   * @throws {Error} If `to.user` is absent or empty, or the store rejects
   * @throws {TypeError} If `to.user` is not a string (an object parsed from
   *   request input never reaches the store), or `metadata` holds a value
   *   that is not JSON
   * @since 0.14.0
   */
  async send(notification: NotificationMessage): Promise<void> {
    const user = notification.to.user;
    if (!user) {
      throw new Error('Store channel requires "to.user"');
    }
    const refusal = recipientRefusal(user, 'StoreChannel.send');
    if (refusal !== undefined) throw refusal;
    const data =
      notification.metadata === undefined
        ? undefined
        : toJsonRecord(notification.metadata, this.name);
    await this.#store.insert({
      recipient: user,
      body: notification.body,
      ...(notification.subject === undefined ? {} : { subject: notification.subject }),
      ...(data === undefined ? {} : { data }),
    });
  }
}

/**
 * Copies `metadata` as a JSON record, refusing any value that is not JSON.
 *
 * @param metadata - The message's metadata
 * @param channel - The channel name, for the error message
 * @returns The JSON copy
 * @throws {TypeError} Naming the first non-JSON value's path
 */
function toJsonRecord(
  metadata: Readonly<Record<string, unknown>>,
  channel: string,
): Record<string, JsonValue> {
  if (Array.isArray(metadata)) throw notJson('metadata', channel, 'an array, not an object');
  // Not an array, so `toJson` returns a record or throws.
  return toJson(metadata, 'metadata', channel, new Set()) as Record<string, JsonValue>;
}

/**
 * Copies one value as JSON, depth first.
 *
 * @param value - The value
 * @param path - Its path from `metadata`, for the error message
 * @param channel - The channel name, for the error message
 * @param ancestors - The objects and arrays being copied above this one
 * @returns The JSON copy
 * @throws {TypeError} When the value, or one inside it, is not JSON
 */
function toJson(value: unknown, path: string, channel: string, ancestors: Set<object>): JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'object') {
    if (!Array.isArray(value) && !isPlainObject(value)) {
      throw notJson(path, channel, `an instance of ${describeObject(value)}`);
    }
    if (ancestors.has(value)) throw notJson(path, channel, 'a circular reference');
    ancestors.add(value);
    const copy = Array.isArray(value)
      ? value.map((item: unknown, index) => toJson(item, `${path}[${index}]`, channel, ancestors))
      : copyObject(value, path, channel, ancestors);
    ancestors.delete(value);
    return copy;
  }
  return notJsonValue(value, path, channel);
}

/**
 * Copies a plain object's own enumerable properties as JSON, dropping those
 * whose value is `undefined`. A `__proto__` key is kept as an own data
 * property: the copy's prototype is never touched.
 *
 * @param value - The plain object
 * @param path - Its path, for the error message
 * @param channel - The channel name, for the error message
 * @param ancestors - The objects and arrays being copied above this one
 * @returns The JSON copy
 */
function copyObject(
  value: object,
  path: string,
  channel: string,
  ancestors: Set<object>,
): Record<string, JsonValue> {
  const entries: [string, JsonValue][] = [];
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined) continue;
    entries.push([key, toJson(item, `${path}.${key}`, channel, ancestors)]);
  }
  // `Object.fromEntries` DEFINES each entry as an own property, so a
  // `__proto__` key from caller data (JSON.parse of a request body, for
  // example) stays data in the copy instead of becoming the copy's prototype —
  // the assignment `copy[key] = …` would do the latter, and a store reading
  // `data.role` would then see an injected inherited value.
  return Object.fromEntries(entries);
}

/**
 * Whether `value` is an object literal or a null-prototype object.
 *
 * @param value - The object
 * @returns `true` for a plain object
 */
function isPlainObject(value: object): boolean {
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Throws the refusal for a value that is not JSON.
 *
 * @param value - The value
 * @param path - Its path
 * @param channel - The channel name
 * @returns Never
 * @throws {TypeError} Always
 */
function notJsonValue(value: unknown, path: string, channel: string): never {
  const kind =
    typeof value === 'number'
      ? `the non-finite number ${String(value)}`
      : value === undefined
        ? 'undefined'
        : `a ${typeof value}`;
  throw notJson(path, channel, kind);
}

/**
 * Names an object's constructor for the error message.
 *
 * @param value - A non-plain, non-array object
 * @returns The constructor name, or `'an unnamed class'`
 */
function describeObject(value: object): string {
  const ctor: unknown = (Object.getPrototypeOf(value) as { constructor?: unknown }).constructor;
  return typeof ctor === 'function' && ctor.name !== '' ? ctor.name : 'an unnamed class';
}

/**
 * Builds the refusal error.
 *
 * @param path - The offending value's path
 * @param channel - The channel name
 * @param kind - What the value is
 * @returns The error
 */
function notJson(path: string, channel: string, kind: string): TypeError {
  return new TypeError(`Store channel "${channel}" keeps metadata as JSON, but ${path} is ${kind}`);
}
