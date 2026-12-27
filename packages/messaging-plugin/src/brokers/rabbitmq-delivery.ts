/**
 * What a RabbitMQ message carries about itself: when it was published, the
 * routing key it was published with, and whether a queue should have got it.
 *
 * Internal: nothing here is exported from the package barrel.
 *
 * @module
 */
import type { MessageMetadata } from '@setu-ts/common';
import { fitsAmqpShortString } from './amqp-encoding.ts';
import { normalizeTransportHeaders, type TransportHeaderValue } from './header-normalize.ts';

/** When the message was published, in milliseconds; AMQP's own field has seconds. */
const PUBLISHED_AT = 'x-setu-published-at';
/** The routing key of the original, on a copy that came back from a retry queue. */
export const ROUTING_KEY = 'x-setu-routing-key';
/** Framework-owned identifier for correlating concurrent mandatory publish returns. */
export const DISPOSITION_ID = 'x-setu-disposition-id';

const TRANSPORT_HEADERS: ReadonlySet<string> = new Set([PUBLISHED_AT, ROUTING_KEY, DISPOSITION_ID]);

/** One raw AMQP delivery, as amqplib hands it over. */
export interface DeliveredMessage {
  readonly content: Uint8Array;
  readonly properties?: Record<string, unknown>;
  readonly fields?: { readonly exchange?: string; readonly routingKey?: string };
}

/**
 * Adds the publish time to a message's headers and properties.
 *
 * @param properties - The publish properties, changed in place
 * @param headers - The transport headers
 * @param now - The time, in milliseconds since the epoch
 */
export function stampPublishTime(
  properties: Record<string, unknown>,
  headers: Readonly<Record<string, string>>,
  now: number,
): void {
  properties.timestamp = Math.floor(now / 1000);
  properties.headers = { ...headers, [PUBLISHED_AT]: String(now) };
}

/** The publish time, or `undefined` when the publisher set none that is a date. */
function publishTime(properties: Record<string, unknown>): Date | undefined {
  const headers = properties.headers as Record<string, unknown> | undefined;
  const stamped = headers?.[PUBLISHED_AT];
  const candidates = [
    typeof stamped === 'string' && /^\d+$/.test(stamped) ? Number(stamped) : undefined,
    typeof properties.timestamp === 'number' ? properties.timestamp * 1000 : undefined,
  ];
  for (const candidate of candidates) {
    if (candidate === undefined) continue;
    const time = new Date(candidate);
    if (!Number.isNaN(time.getTime())) return time;
  }
  return undefined;
}

/**
 * The topic a delivery was published to. A copy from a retry queue arrives
 * through the default exchange with the queue's name as its routing key, and
 * carries the original key in a header, which counts only when it can be one.
 *
 * @param message - The delivery
 * @param subscribed - The subscription's topic, for a delivery that does not say
 * @returns The topic
 */
export function topicOf(message: DeliveredMessage, subscribed: string): string {
  const { exchange, routingKey } = message.fields ?? {};
  if (exchange !== '' && exchange !== undefined) return routingKey ?? subscribed;
  const original = (message.properties?.headers as Record<string, unknown> | undefined)?.[
    ROUTING_KEY
  ];
  return typeof original === 'string' && fitsAmqpShortString(original) ? original : subscribed;
}

/**
 * The metadata a handler receives. A message whose publisher set no id or no
 * time has none, so every delivery of one message shows the same values.
 *
 * @param topic - The topic from {@linkcode topicOf}
 * @param properties - The delivery's AMQP properties
 * @returns The metadata
 */
export function deliveryMetadata(
  topic: string,
  properties: Record<string, unknown>,
): MessageMetadata {
  const { messageId } = properties;
  const timestamp = publishTime(properties);
  const headers = normalizeTransportHeaders(
    properties.headers as Readonly<Record<string, TransportHeaderValue>> | undefined,
  );
  return {
    topic,
    ...(typeof messageId === 'string' && { messageId }),
    ...(timestamp !== undefined && { timestamp }),
    headers: Object.fromEntries(
      Object.entries(headers).filter(([name]) => !TRANSPORT_HEADERS.has(name)),
    ),
  };
}

/** The words of a topic; the empty topic has none. */
function wordsOf(topic: string): readonly string[] {
  return topic === '' ? [] : topic.split('.');
}

/**
 * Builds the test RabbitMQ's topic exchange applies to a binding: `*` stands
 * for exactly one word and `#` for any number of them, none included.
 *
 * @param pattern - The subscription's topic
 * @returns Whether a routing key matches it
 */
export function topicMatcher(pattern: string): (routingKey: string) => boolean {
  const wanted = wordsOf(pattern);
  return (routingKey) => {
    if (routingKey === pattern) return true;
    const words = wordsOf(routingKey);
    let at = 0;
    let word = 0;
    // The last `#` seen, and how many words it has taken so far.
    let hash = -1;
    let taken = 0;
    // Terminates: a pass either moves `word` forward or gives `#` one more
    // word, and it can take at most all of them.
    while (word < words.length) {
      if (wanted[at] === '#') {
        hash = at++;
        taken = word;
      } else if (at < wanted.length && (wanted[at] === '*' || wanted[at] === words[word])) {
        at++;
        word++;
      } else if (hash >= 0) {
        at = hash + 1;
        word = ++taken;
      } else {
        return false;
      }
    }
    while (wanted[at] === '#') at++;
    return at === wanted.length;
  };
}
