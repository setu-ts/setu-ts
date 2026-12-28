/**
 * Checks on the options and arguments messaging receives.
 *
 * @module
 */
import { describeValueKind, observeRefusedInput, optionChecks } from '@setu-ts/common';
import type { IIngressBehavior } from '@setu-ts/common';
import type { IPubSubTransport, PubSubOptions } from './brokers/pubsub-broker.ts';
import type { IServiceBusTransport, ServiceBusOptions } from './brokers/service-bus-broker.ts';
import type {
  ICustomMessageBroker,
  InMemoryBrokerOptions,
  KafkaOptions,
  MessagingBrokerType,
  NatsOptions,
  RabbitMqOptions,
  RedisStreamsOptions,
  SubscriptionDefinition,
} from './interfaces/index.ts';

/** The checks for this package's own options. */
export const checks: ReturnType<typeof optionChecks> = optionChecks('messaging-plugin');

/**
 * Runs a check. When it refuses, the later failures of the promises in the
 * values it was given are read, because nobody else holds them.
 *
 * @param given - The values as given
 * @param check - The check
 * @returns What the check answers
 * @throws What the check throws
 */
export function refusing<T>(given: unknown, check: () => T): T {
  try {
    return check();
  } catch (refusal) {
    observeRefusedInput(given);
    throw refusal;
  }
}

/** The `broker` words `MessagingPlugin` knows. */
export const BROKER_TYPES: readonly MessagingBrokerType[] = [
  'memory',
  'redis-streams',
  'rabbitmq',
  'nats',
  'kafka',
  'pubsub',
  'service-bus',
  'custom',
];

/** What every custom broker has to offer. */
const BROKER_METHODS = [
  'connect',
  'disconnect',
  'publish',
  'subscribe',
  'request',
  'respond',
] as const;

/**
 * What a custom broker may offer besides. `isReady` is no part of the contract: the adapter reads it
 * only when it is a function, so a broker may keep a field of that name.
 */
const OPTIONAL_BROKER_METHODS = [
  'subscribeBatch',
  'publishWithHeaders',
  'requestWithHeaders',
  'drain',
  'isHealthy',
] as const;

/** Reads a list of names that needs at least one entry. */
function names(name: string, value: unknown): readonly string[] | undefined {
  const list = checks.textList(name, value);
  if (list?.length === 0) {
    throw new RangeError(`messaging-plugin: '${name}' must name at least one; received none`);
  }
  return list;
}

/** Refuses a topic or queue name that is not text, or is blank. */
function checkName(name: string, value: unknown): void {
  if (typeof value === 'string' && value.trim() !== '') return;
  const kind =
    typeof value === 'string' && value !== '' ? 'only white space' : describeValueKind(value);
  throw new TypeError(`messaging-plugin: '${name}' must be a non-blank string; received ${kind}`);
}

/**
 * Refuses a queue name with half of a surrogate pair. Every such half is sent
 * as the same replacement character, so the server would know another name than
 * the application, and two names could become one group.
 *
 * @param name - What the caller calls it
 * @param queue - The name
 * @returns Nothing
 * @throws {TypeError} When it is not well-formed Unicode
 */
export function checkQueueText(name: string, queue: string): void {
  if (!queue.isWellFormed()) {
    throw new TypeError(`messaging-plugin: '${name}' must be well-formed Unicode text`);
  }
}

/** Checks the `defaultQueue` of an external broker. */
function checkDefaultQueue(value: unknown): void {
  const queue = checks.text('defaultQueue', value);
  if (queue !== undefined) checkQueueText('defaultQueue', queue);
}

/**
 * Refuses subscription options of the wrong kind. Every broker's subscriptions
 * and responders go through here, before anything is declared.
 *
 * @param options - The options as given
 * @param at - What the caller calls them, for the refusal text
 * @returns Nothing
 * @throws {TypeError} When the options are no object, `queue` is not a non-blank
 *   string of well-formed Unicode, or `fanOut` is given and not `true`
 */
export function checkSubscribeOptions(options: unknown, at = 'options'): void {
  refusing(options, () => {
    const given = checks.object(at, options as { queue?: unknown; fanOut?: unknown } | undefined);
    if (given === undefined) return;
    if (given.queue !== undefined) {
      checkName(`${at}.queue`, given.queue);
      checkQueueText(`${at}.queue`, given.queue as string);
    }
    if (given.fanOut !== undefined && given.fanOut !== true) {
      throw new TypeError(
        `messaging-plugin: '${at}.fanOut' must be true or left out; ` +
          `received ${describeValueKind(given.fanOut)}`,
      );
    }
  });
}

/**
 * Reads the reply bound of a request, before the request is sent.
 *
 * @param options - The request options as given
 * @returns The bound in milliseconds, or `undefined` for the default
 * @throws {TypeError} When the options are no object or `timeoutMs` is no number
 * @throws {RangeError} When `timeoutMs` is not a whole number from 1 to 2147483647
 */
export function readRequestTimeout(options: unknown): number | undefined {
  const given = checks.object('options', options as { timeoutMs?: unknown } | undefined);
  return checks.timerMs('timeoutMs', given?.timeoutMs);
}

/**
 * Checks one entry of `subscriptions`: a declared one, or the one its factory returned.
 *
 * @param definition - The entry
 * @param index - Its declared index
 * @returns The same entry
 * @throws {TypeError} When the entry, its topic, handler or options have the wrong type
 */
export function checkSubscription(
  definition: SubscriptionDefinition,
  index: number,
): SubscriptionDefinition {
  const at = `subscriptions[${index}]`;
  return refusing(definition, () => {
    checks.required.object(at, definition);
    checkName(`${at}.topic`, definition.topic);
    checks.required.func(`${at}.handler`, definition.handler);
    checkSubscribeOptions(definition.options, `${at}.options`);
    return definition;
  });
}

/**
 * Checks one entry of `behaviors`: a declared one, or the one its factory returned.
 *
 * @param behavior - The entry
 * @param index - Its declared index
 * @returns The same entry
 * @throws {TypeError} When the entry is no object with a `handle` method
 */
export function checkBehavior(behavior: IIngressBehavior, index: number): IIngressBehavior {
  checks.required.object(`behaviors[${index}]`, behavior);
  checks.required.func(`behaviors[${index}].handle`, behavior.handle);
  return behavior;
}

/**
 * Reads an option that is a list; left out is an empty list.
 *
 * @param name - The option
 * @param value - The option as given
 * @returns The list
 * @throws {TypeError} When the value is not a list
 */
export function readList<T>(name: string, value: readonly T[] | undefined): readonly T[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new TypeError(
      `messaging-plugin: '${name}' must be a list; received ${describeValueKind(value)}`,
    );
  }
  return value;
}

/**
 * Refuses a custom broker that lacks a method of the broker contract.
 *
 * @param instance - The broker as given
 * @returns Nothing
 * @throws {TypeError} When it is no object, or a method is missing or not a function
 */
export function checkCustomBroker(instance: ICustomMessageBroker): void {
  checks.required.object('instance', instance);
  for (const method of BROKER_METHODS) checks.required.func(`instance.${method}`, instance[method]);
  for (const method of OPTIONAL_BROKER_METHODS) {
    checks.func(
      `instance.${method}`,
      (instance as object as Partial<Record<string, () => void>>)[method],
    );
  }
}

/**
 * Refuses a given Pub/Sub or Service Bus client that lacks a method.
 *
 * @param client - The client as given
 * @param send - What the transport calls its publish method
 * @returns Nothing
 * @throws {TypeError} When it is no object, or a method is missing or not a function
 */
export function checkTransport(
  client: IPubSubTransport | IServiceBusTransport,
  send: 'publish' | 'send',
): void {
  const given = checks.required.object(
    'client',
    client as object as Partial<Record<string, () => void>>,
  );
  for (const method of [send, 'open', 'createSubscription', 'deleteSubscription', 'close']) {
    checks.required.func(`client.${method}`, given[method]);
  }
}

/**
 * Checks the options of `InMemoryBroker`.
 *
 * @param options - The options as given
 * @returns Nothing
 * @throws {TypeError} When an option has the wrong type
 */
export function checkInMemoryOptions(options: InMemoryBrokerOptions | undefined): void {
  const given = checks.object('options', options);
  checks.func('warn', given?.warn);
  checks.func('onDispatchError', given?.onDispatchError);
}

/** The `RedisStreamsBroker` options that are whole numbers from 1, with their highest value. */
const REDIS_COUNTS = {
  deadLetterMaxLen: Number.MAX_SAFE_INTEGER,
  reclaimIntervalMs: 2_147_483_647,
  consumerIdleSweepMs: 2_147_483_647,
  maxStreamLength: Number.MAX_SAFE_INTEGER,
} as const;

/**
 * Checks the options of `RedisStreamsBroker`, but for its retry policy and publish bound.
 *
 * @param options - The options as given
 * @returns Nothing
 * @throws {TypeError} When an option has the wrong type
 * @throws {RangeError} When a time or a length is out of its range
 */
export function checkRedisStreamsOptions(options: RedisStreamsOptions | undefined): void {
  const given = checks.object('options', options);
  checks.text('url', given?.url);
  checkDefaultQueue(given?.defaultQueue);
  checks.timerMs('pollIntervalMs', given?.pollIntervalMs);
  checks.timerMs('blockSizeMs', given?.blockSizeMs, { zero: true });
  for (const [name, most] of Object.entries(REDIS_COUNTS)) {
    const value = given?.[name as keyof typeof REDIS_COUNTS];
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value < 1 || value > most) {
      throw new RangeError(
        `RedisStreamsBroker ${name} must be a positive integer within its bound`,
      );
    }
  }
  checks.object('connectionErrorReporter', given?.connectionErrorReporter);
  if (given?.trimHandled !== undefined && typeof given.trimHandled !== 'boolean') {
    throw new TypeError('RedisStreamsBroker trimHandled must be a boolean');
  }
}

/**
 * Checks the options of `RabbitMqBroker` the broker has no own check for.
 *
 * @param options - The options as given
 * @returns Nothing
 * @throws {TypeError} When an option has the wrong type
 */
export function checkRabbitMqOptions(options: RabbitMqOptions | undefined): void {
  const given = checks.object('options', options);
  checks.text('url', given?.url);
  checks.text('exchangeName', given?.exchangeName);
  checkDefaultQueue(given?.defaultQueue);
  checks.boolean('persistentMessages', given?.persistentMessages);
}

/**
 * Checks the options of `NatsBroker` the broker has no own check for.
 *
 * @param options - The options as given
 * @returns Nothing
 * @throws {TypeError} When an option has the wrong type
 * @throws {RangeError} When `streamSubjects` is an empty list
 */
export function checkNatsOptions(options: NatsOptions | undefined): void {
  const given = checks.object('options', options);
  checks.text('url', given?.url);
  checkDefaultQueue(given?.defaultQueue);
  checks.text('streamName', given?.streamName);
  names('streamSubjects', given?.streamSubjects);
  checks.func('headersFactory', given?.headersFactory);
  checks.object('reconnect', given?.reconnect);
}

/**
 * Checks the options of `KafkaBroker` the broker has no own check for.
 *
 * @param options - The options as given
 * @returns Nothing
 * @throws {TypeError} When an option has the wrong type
 * @throws {RangeError} When `brokers` is an empty list
 */
export function checkKafkaOptions(options: KafkaOptions | undefined): void {
  const given = checks.object('options', options);
  names('brokers', given?.brokers);
  checks.text('clientId', given?.clientId);
  checkDefaultQueue(given?.defaultQueue);
  checks.text('replyTopic', given?.replyTopic);
  checks.object('retry', given?.retry);
}

/** Refuses a credential that is not a string, without a word about its text. */
function checkCredential(name: string, value: unknown): void {
  if (value === undefined || typeof value === 'string') return;
  throw new TypeError(
    `messaging-plugin: '${name}' must be a string; received ${describeValueKind(value)}`,
  );
}

/**
 * Checks the options of `GcpPubSubBroker` the broker has no own check for. An
 * empty `projectId` is refused by `connect()`, as a missing one is.
 *
 * @param options - The options as given
 * @returns Nothing
 * @throws {TypeError} When an option has the wrong type
 */
export function checkPubSubOptions(options: PubSubOptions | undefined): void {
  const given = checks.object('options', options);
  checkCredential('projectId', given?.projectId);
  checks.text('deadLetterTopic', given?.deadLetterTopic);
  checkDefaultQueue(given?.defaultQueue);
  checks.text('replyTopic', given?.replyTopic);
  checks.boolean('enableMessageOrdering', given?.enableMessageOrdering);
}

/**
 * Checks the options of `ServiceBusBroker` the broker has no own check for. An
 * empty connection string is refused by `connect()`, as a missing one is.
 *
 * @param options - The options as given
 * @returns Nothing
 * @throws {TypeError} When an option has the wrong type
 * @throws {RangeError} When a number of `retryOptions` is out of its range
 */
export function checkServiceBusOptions(options: ServiceBusOptions | undefined): void {
  const given = checks.object('options', options);
  checkCredential('connectionString', given?.connectionString);
  checkCredential('adminConnectionString', given?.adminConnectionString);
  checkDefaultQueue(given?.defaultQueue);
  checks.text('replyTopic', given?.replyTopic);
  const retry = checks.object('retryOptions', given?.retryOptions);
  checks.oneOf('retryOptions.mode', retry?.mode, ['fixed', 'exponential']);
  checks.number('retryOptions.maxRetries', retry?.maxRetries, {
    min: 0,
    integer: true,
    infinity: true,
  });
  checks.number('retryOptions.retryDelayInMs', retry?.retryDelayInMs, { min: 0 });
  checks.number('retryOptions.maxRetryDelayInMs', retry?.maxRetryDelayInMs, {
    min: 0,
    infinity: true,
  });
  checks.number('retryOptions.timeoutInMs', retry?.timeoutInMs, { min: 0 });
}

/**
 * Checks the options of whichever broker they select, for `MessagingPlugin`.
 *
 * @param broker - The selected broker
 * @param options - The plugin options as given
 * @returns Nothing
 * @throws {TypeError} When an option has the wrong type
 * @throws {RangeError} When a number or a list is out of its range
 */
export function checkBrokerOptions(broker: MessagingBrokerType, options: object): void {
  if (broker === 'redis-streams') checkRedisStreamsOptions(options);
  else if (broker === 'rabbitmq') checkRabbitMqOptions(options);
  else if (broker === 'nats') checkNatsOptions(options);
  else if (broker === 'kafka') checkKafkaOptions(options);
  else if (broker === 'pubsub') checkPubSubOptions(options);
  else if (broker === 'service-bus') checkServiceBusOptions(options);
}

/**
 * Checks the options of `EventsMessagingBridge`.
 *
 * @param options - The options as given
 * @returns The event types to forward
 * @throws {TypeError} When an option has the wrong type
 * @throws {RangeError} When `eventTypes` is empty
 */
export function readBridgeOptions(options: {
  readonly eventTypes: readonly string[];
  readonly token?: string;
  readonly topicMapping?: (eventType: string) => string;
  readonly errorHandler?: (error: unknown, eventType: string) => void;
}): readonly string[] {
  checks.required.object('options', options);
  checks.required.textList('eventTypes', options.eventTypes);
  checks.text('token', options.token);
  checks.func('topicMapping', options.topicMapping);
  checks.func('errorHandler', options.errorHandler);
  return names('eventTypes', options.eventTypes)!;
}
