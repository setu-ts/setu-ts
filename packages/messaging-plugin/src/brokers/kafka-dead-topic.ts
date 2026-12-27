/**
 * Where a Kafka message goes once its attempts are used up: the name of that
 * topic, the record written to it, and the check at subscribe time.
 *
 * @module
 */
import { DeadLetterTopicNameError } from '../errors.ts';
import type { KafkaBatchRecord } from './kafka-delivery.ts';
import { isFailureHeader } from './failure-policy.ts';

/** The longest topic name Kafka accepts. */
const MAX_TOPIC_LENGTH = 249;

/** Kafka topic characters, without the `_` that starts an escape. */
const PLAIN = /[A-Za-z0-9.-]/u;

/** The part of a group that would read as the separator before it. */
const SEPARATOR = /\.dead(?=\.)/gu;

/**
 * Writes a consumer group in Kafka's topic characters so that two pairs of topic
 * and group never give one name: every other character, `_` included, becomes `_`
 * and two hex digits per UTF-8 byte, and so does the `d` of a part `dead` that
 * another part follows.
 */
function encodeGroup(groupId: string): string {
  let encoded = '';
  for (const character of groupId) {
    if (PLAIN.test(character)) {
      encoded += character;
      continue;
    }
    for (const byte of new TextEncoder().encode(character)) {
      encoded += `_${byte.toString(16).toUpperCase().padStart(2, '0')}`;
    }
  }
  return `.${encoded}`.replace(SEPARATOR, '._64ead').slice(1);
}

/**
 * The dead-letter topic of one topic and consumer group.
 *
 * @param topic - The topic subscribed to
 * @param groupId - The consumer group
 * @returns `<topic>.dead.<group>`, the group in Kafka's topic characters
 * @throws {DeadLetterTopicNameError} When the name is longer than Kafka accepts
 */
export function deadTopicName(topic: string, groupId: string): string {
  const name = `${topic}.dead.${encodeGroup(groupId)}`;
  if (name.length > MAX_TOPIC_LENGTH) {
    throw new DeadLetterTopicNameError(topic, groupId, name.length, MAX_TOPIC_LENGTH);
  }
  return name;
}

/** One record as `producer.send()` takes it, in kafkajs's own value types. */
export interface KafkaDeadRecord {
  readonly key: Uint8Array | null;
  readonly value: Uint8Array | null;
  readonly headers: Readonly<
    Record<string, Uint8Array | string | readonly (Uint8Array | string)[]>
  >;
}

/** Tells a repeated header from a single one; `Array.isArray` does not narrow a readonly array. */
function isList<T>(value: T | readonly T[]): value is readonly T[] {
  return Array.isArray(value);
}

/**
 * Builds the copy of a message for its dead-letter topic: the same key, body
 * and headers, with the broker's own headers about the failure.
 *
 * @param record - The message as it was fetched
 * @param about - The headers about the failure
 * @returns The record to send
 */
export function deadRecord(
  record: KafkaBatchRecord,
  about: Readonly<Record<string, string>>,
): KafkaDeadRecord {
  // kafkajs reads a header without a value, but cannot write one.
  const written = (value: Uint8Array | string | null): Uint8Array | string => value ?? '';
  // A list can hold a value that is not the message's.
  const isValue = (value: unknown): boolean =>
    value === null || typeof value === 'string' || value instanceof Uint8Array;
  const kept = Object.entries(record.headers ?? {}).flatMap(([name, value]) =>
    value === undefined || isFailureHeader(name)
      ? []
      : [[name, isList(value) ? value.filter(isValue).map(written) : written(value)] as const],
  );
  return {
    key: record.key,
    value: record.value,
    // fromEntries keeps even "__proto__" as an own property.
    headers: Object.fromEntries([...kept, ...Object.entries(about)]),
  };
}

/** The admin calls the check uses; an injected client may lack them. */
interface TopicAdmin {
  listTopics?(): Promise<string[]>;
  describeCluster?(): Promise<unknown>;
  describeConfigs?(options: unknown): Promise<unknown>;
}

/** kafkajs's `ConfigResourceTypes.BROKER`. */
const BROKER_RESOURCE = 4;

/**
 * Finds out whether a topic is missing on a cluster that will not create it.
 *
 * @param admin - A connected admin client
 * @param topic - The dead-letter topic
 * @returns `true` only when both are certain
 * @throws What the admin client rejects with
 */
export async function isMissingForGood(admin: TopicAdmin, topic: string): Promise<boolean> {
  if (
    typeof admin.listTopics !== 'function' ||
    typeof admin.describeCluster !== 'function' ||
    typeof admin.describeConfigs !== 'function'
  )
    return false;
  if ((await admin.listTopics()).includes(topic)) return false;
  const cluster = (await admin.describeCluster()) as { brokers?: { nodeId: number }[] };
  const node = cluster.brokers?.[0]?.nodeId;
  if (node === undefined) return false;
  const configName = 'auto.create.topics.enable';
  const configs = (await admin.describeConfigs({
    includeSynonyms: false,
    resources: [{ type: BROKER_RESOURCE, name: String(node), configNames: [configName] }],
  })) as {
    resources?: { configEntries?: { configName: string; configValue: string }[] }[];
  };
  return (
    configs.resources?.[0]?.configEntries?.find((entry) => entry.configName === configName)
      ?.configValue === 'false'
  );
}
