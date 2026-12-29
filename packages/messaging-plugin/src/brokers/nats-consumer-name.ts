/**
 * Encodes a `SubscribeOptions.queue` into a JetStream consumer name.
 *
 * The JetStream client applies the same character rules to consumer names,
 * durable names, and stream names. It refuses `.`, `*`, `>`, `/`, `\`, space,
 * tab, LF and CR before it sends the request. Each refused character becomes
 * `_` plus two lowercase hex digits (`.` → `_2e`), so dotted queue names such
 * as `rr.inbox.<uuid>` can be used. Other names keep their existing consumer.
 *
 * The encoding is not injective on its own: a queue that literally spells an
 * escape (`orders_2eeu`) encodes like the dotted one (`orders.eu`). Escaping
 * `_` as well would rename every underscore queue already deployed, so the
 * broker refuses the collision instead (`NatsConsumerNameCollisionError`).
 *
 * @module
 * @internal
 */

/**
 * The characters the nats client refuses in a consumer name, held as data so
 * the test can iterate the same table.
 *
 * @internal
 */
export const JETSTREAM_FORBIDDEN_NAME_CHARACTERS: readonly string[] = [
  '.',
  '*',
  '>',
  '/',
  '\\',
  ' ',
  '\t',
  '\n',
  '\r',
];

const FORBIDDEN = new Set(JETSTREAM_FORBIDDEN_NAME_CHARACTERS);

/**
 * Encodes a queue name into a legal JetStream consumer name.
 *
 * @param queue - The raw `SubscribeOptions.queue`
 * @returns The queue unchanged when legal, else with each refused character
 *   escaped as `_` + two lowercase hex digits
 * @internal
 */
export function toJetStreamConsumerName(queue: string): string {
  let encoded = '';
  for (const character of queue) {
    encoded += FORBIDDEN.has(character)
      ? `_${character.charCodeAt(0).toString(16).padStart(2, '0')}`
      : character;
  }
  return encoded;
}
