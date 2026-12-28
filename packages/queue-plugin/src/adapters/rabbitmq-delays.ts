import { RabbitMqQueueRefusedError } from '../errors.ts';
import type { IAmqpQueueChannel } from '../interfaces/index.ts';

const UNIT_MS = 100;
const LEVELS = 28;
const WILDCARD = '*.';
const SLOT_PATTERN = WILDCARD.repeat(LEVELS);

/** Longest wait the delay exchanges can represent. @since 0.15.0 */
export const MAX_RABBITMQ_DELAY_MS: number = (2 ** LEVELS - 1) * UNIT_MS;

/** Most UTF-8 bytes an encoded name can occupy in a delay routing key. @since 0.15.0 */
export const MAX_ENCODED_JOB_NAME_BYTES: number = 255 - SLOT_PATTERN.length;

const ESCAPES: Readonly<Record<string, string>> = {
  '%': '%25',
  '.': '%2e',
  '*': '%2a',
  '#': '%23',
};

/**
 * Encodes one job name as a literal topic word.
 * @param name - The job name
 * @returns The encoded name
 * @since 0.15.0
 */
export function encodeRabbitMqJobName(name: string): string {
  return name.replace(/[%.*#]/g, (character) => ESCAPES[character]!);
}

/**
 * Names the exchange that delivers due jobs.
 * @param prefix - The queue prefix
 * @returns The exchange name
 * @since 0.15.0
 */
export function deliveryExchange(prefix: string): string {
  return `${prefix}.delay.deliver`;
}

/**
 * Names the queue that holds delayed jobs without a ready queue.
 * @param prefix - The queue prefix
 * @returns The queue name
 * @since 0.15.0
 */
export function undeliverableQueue(prefix: string): string {
  return `${prefix}.delay.undeliverable`;
}

/**
 * Matches the delivery key for exactly one ready queue.
 * @param name - The job name
 * @returns The binding pattern
 * @since 0.15.0
 */
export function readyBinding(name: string): string {
  return SLOT_PATTERN + encodeRabbitMqJobName(name);
}

/**
 * Finds the first exchange and full routing key for a delayed publish.
 * @param prefix - The queue prefix
 * @param name - The job name
 * @param waitMs - A positive wait within the supported range
 * @returns The exchange and routing key
 * @since 0.15.0
 */
export function delayedRoute(
  prefix: string,
  name: string,
  waitMs: number,
): { exchange: string; key: string } {
  const bits = Math.ceil(waitMs / UNIT_MS).toString(2);
  return {
    exchange: `${prefix}.delay.${bits.length - 1}`,
    key: bits.padStart(LEVELS, '0').split('').join('.') + '.' + encodeRabbitMqJobName(name),
  };
}

/** Finds a RabbitMQ refusal for an exchange or queue method. */
function refusalCode(error: unknown): number | null {
  const { code, classId } = (error ?? {}) as { code?: unknown; classId?: unknown };
  return (classId === 40 || classId === 50) && (code === 403 || code === 406) ? code : null;
}

/**
 * Gives a topology refusal the name of the resource RabbitMQ refused.
 * @param kind - The resource type
 * @param name - The queue or exchange involved
 * @param settings - What the declaration requires
 * @param declare - The broker call
 * @since 0.15.0
 */
export async function declareRabbitMqResource(
  kind: 'queue' | 'exchange' | 'binding' | 'delay queue',
  name: string,
  settings: string,
  declare: () => Promise<unknown>,
): Promise<void> {
  try {
    await declare();
  } catch (error) {
    const code = refusalCode(error);
    if (code === null) throw error;
    throw new RabbitMqQueueRefusedError(name, code, settings, error, kind);
  }
}

/**
 * Declares the delivery exchange and its alternate route.
 * @param channel - A channel dedicated to the declaration
 * @param prefix - The queue prefix
 * @since 0.15.0
 */
export async function declareDelivery(channel: IAmqpQueueChannel, prefix: string): Promise<void> {
  const alternate = `${prefix}.delay.alternate`;
  const deliver = deliveryExchange(prefix);
  const queue = undeliverableQueue(prefix);
  await declareRabbitMqResource('exchange', alternate, 'a durable fanout exchange', () =>
    channel.assertExchange(alternate, 'fanout', { durable: true }),
  );
  await declareRabbitMqResource(
    'exchange',
    deliver,
    'a durable topic exchange with an alternate',
    () => channel.assertExchange(deliver, 'topic', { durable: true, alternateExchange: alternate }),
  );
  await declareRabbitMqResource('delay queue', queue, 'durable', () =>
    channel.assertQueue(queue, { durable: true }),
  );
  await declareRabbitMqResource('binding', queue, 'the alternate exchange binding', () =>
    channel.bindQueue(queue, alternate, ''),
  );
}

/**
 * Declares the delay levels shared by all job names of a prefix.
 * @param channel - A channel dedicated to the declaration
 * @param prefix - The queue prefix
 * @param from - The first level to declare
 * @param declared - Told how many levels exist after each one
 * @since 0.15.0
 */
export async function declareDelayLevels(
  channel: IAmqpQueueChannel,
  prefix: string,
  from = 0,
  declared?: (levels: number) => void,
): Promise<void> {
  let next = from === 0 ? deliveryExchange(prefix) : `${prefix}.delay.${from - 1}`;
  for (let level = from; level < LEVELS; level++) {
    const exchange = `${prefix}.delay.${level}`;
    const lower = next;
    const head = WILDCARD.repeat(LEVELS - 1 - level);
    await declareRabbitMqResource('exchange', exchange, 'a durable topic exchange', () =>
      channel.assertExchange(exchange, 'topic', { durable: true }),
    );
    await declareRabbitMqResource('delay queue', exchange, 'a durable quorum delay queue', () =>
      channel.assertQueue(exchange, {
        durable: true,
        arguments: {
          'x-queue-type': 'quorum',
          'x-message-ttl': 2 ** level * UNIT_MS,
          'x-dead-letter-exchange': lower,
          'x-dead-letter-strategy': 'at-least-once',
          'x-overflow': 'reject-publish',
        },
      }),
    );
    await declareRabbitMqResource('binding', exchange, 'the delay queue binding', () =>
      channel.bindQueue(exchange, exchange, head + '1.#'),
    );
    await declareRabbitMqResource('binding', exchange, 'the next delay exchange binding', () =>
      channel.bindExchange(lower, exchange, head + '0.#'),
    );
    next = exchange;
    declared?.(level + 1);
  }
}
