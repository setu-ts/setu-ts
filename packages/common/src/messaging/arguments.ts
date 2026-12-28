/**
 * Argument checks every message broker runs before it sends, registers or
 * wraps anything.
 *
 * A broker method returns a promise, so its caller calls these inside an
 * `async` function: the refusal then arrives as a rejection.
 *
 * @module
 */

import { describeValueKind } from '../checks.ts';

/**
 * Refuses a topic that is not text, or is blank.
 *
 * @param topic - The value a caller passed as the topic
 * @returns Nothing; the value is narrowed to `string`
 * @throws {TypeError} When the topic is not a string, or is blank
 * @since 0.15.0
 */
export function checkMessageTopic(topic: unknown): asserts topic is string {
  if (typeof topic !== 'string' || topic.trim() === '') {
    throw new TypeError(
      `A message topic must be non-blank text; received ${describeValueKind(topic)}`,
    );
  }
}

/**
 * Refuses a message handler that is not a function.
 *
 * @param handler - The value a caller passed as the handler
 * @returns Nothing
 * @throws {TypeError} When the handler is not a function
 * @since 0.15.0
 */
export function checkMessageHandler(handler: unknown): void {
  if (typeof handler !== 'function') {
    throw new TypeError(
      `A message handler must be a function; received ${describeValueKind(handler)}`,
    );
  }
}

/**
 * Refuses a serializer result that is not text. `JSON.stringify` returns
 * `undefined` for `undefined`, a function and a symbol, which no transport can
 * carry; `null` serializes to the text `null` and is allowed.
 *
 * @param text - What the serializer returned
 * @returns The same text
 * @throws {TypeError} When the serializer returned no string
 * @example
 * ```typescript
 * import { checkSerializedMessage } from '@setu-ts/common';
 *
 * const text = checkSerializedMessage(JSON.stringify({ id: 1 }));
 * ```
 * @since 0.15.0
 */
export function checkSerializedMessage(text: unknown): string {
  if (typeof text !== 'string') {
    throw new TypeError(
      `A message must serialize to text; undefined, functions and symbols do not; received ${describeValueKind(text)}`,
    );
  }
  return text;
}

/**
 * Whether a topic holds a wildcard: `*`, `>` or `#` as a whole segment, where
 * segments are separated by dots. A broker that compares topics for equality
 * can never match such a subscription.
 *
 * @param topic - The topic to subscribe to
 * @returns `true` when a segment is exactly `*`, `>` or `#`
 * @throws Never
 * @example
 * ```typescript
 * import { hasTopicWildcard } from '@setu-ts/common';
 *
 * hasTopicWildcard('orders.*'); // true
 * hasTopicWildcard('orders.c#'); // false
 * ```
 * @since 0.15.0
 */
export function hasTopicWildcard(topic: string): boolean {
  return topic.split('.').some((segment) => segment === '*' || segment === '>' || segment === '#');
}

/**
 * Refuses a wildcard subscription on a broker that compares topics for
 * equality, where it would be accepted and never receive a message.
 *
 * @param broker - The broker's name, for the refusal text
 * @param topic - The topic to subscribe to
 * @returns Nothing
 * @throws {TypeError} When a segment of the topic is a wildcard
 * @since 0.15.0
 */
export function refuseTopicWildcard(broker: string, topic: string): void {
  if (hasTopicWildcard(topic)) {
    throw new TypeError(
      `${broker} does not support wildcard topics: a subscription receives only messages published to exactly its topic`,
    );
  }
}
