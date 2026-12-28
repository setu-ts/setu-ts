import { wantsFanOut, markFanOut, fanOutName } from './fan-out.ts';
import type {
  BatchMessage,
  BatchMessageHandler,
  BatchSubscribeOptions,
  ISubscription,
  MessageHandler,
  PublishOptions,
  RequestHandler,
  RequestOptions,
  SubscribeOptions,
} from '@setu-ts/common';
import { parseBatchSubscribeOptions } from '@setu-ts/common';
import type { IRuntimeServices, TimerHandle } from '@setu-ts/common';
import {
  checkMessageHandler,
  checkMessageTopic,
  createCachedProbe,
  OptionalDependencyUnavailableError,
  refuseTopicWildcard,
  resolveProbeTiming,
  withDeadline,
} from '@setu-ts/common';
import {
  minimumStartOffsets,
  partitionsToSeek,
  isKafkaStartModule,
  optionalKafkaStartModule,
  startAwareRoundRobin,
} from './kafka-start-offsets.ts';
import type { IKafkaStartModule, KafkaStartOffsets } from './kafka-start-offsets.ts';
import type { PartitionAssigner } from 'kafkajs';
import { resolvePublishTimeoutMs } from './publish-timeout.ts';
import type { ISerializer } from '../serializers/serializer.ts';
import { checkKafkaOptions } from '../options.ts';
import type { MessageBrokerAdapter } from './message-broker.ts';
import { normalizeTransportHeaders } from './header-normalize.ts';
import {
  buildTransportHeaders,
  refuseScheduledDelivery,
  validatePublishOptions,
} from './publish-options.ts';
import type { ReplyInbox } from './inbox.ts';
import { REPLY_INBOX_OPEN_TIMEOUT_MS } from './inbox.ts';
import { type DrainPhase, HandlerDrain } from './handler-drain.ts';
import { type ResolvedConsumerRetry, resolveKafkaRetry } from './consumer-retry.ts';
import { classifyPublishFailure } from './kafka-faults.ts';
import { deadTopicName, isMissingForGood, type KafkaDeadRecord } from './kafka-dead-topic.ts';
import { type KafkaBatchRecord, KafkaDelivery, type KafkaEachBatchPage } from './kafka-delivery.ts';
import { kafkaLogCreator } from './kafka-log.ts';
import { SubscriptionRegistry } from './subscription-registry.ts';
import { requestChannel, RequestReplyCore } from './request-reply-core.ts';
import { serializeMessage } from './serialized-message.ts';
import { ReconnectSupervisor } from '@setu-ts/common';
import type { IKafkaEventEmitter, IKafkaFactory, KafkaOptions } from '../interfaces/index.ts';
import { KafkaTopicUnavailableError, PublishTimeoutError } from '../errors.ts';
import { type GuardedLogger, guardLogger } from './broker-logger.ts';
import { describeError } from './describe-error.ts';
import { type KafkaMessage, KafkaOrderedSender } from './kafka-ordered-sender.ts';
import { isReplyOutage } from './reply-outage.ts';

/** A topic name Kafka accepts. */
const KAFKA_TOPIC = /^(?!\.{1,2}$)[\w.-]{1,249}$/;

/** kafkajs's `CompressionTypes.GZIP`, the one codec it brings along. */
const GZIP = 1;

/** Reply topic used when {@link KafkaOptions.replyTopic} is omitted. */
const DEFAULT_REPLY_TOPIC = 'messaging.replies';

/**
 * The wire value of kafkajs's `producer.events.DISCONNECT`. The `events` map's
 * KEYS (`CONNECT`, `DISCONNECT`, …) are not valid listener names — kafkajs
 * validates the string against the values and throws
 * `KafkaJSNonRetriableError: Event name should be one of producer.events.*`
 * for a key (X28-1). Declared as a literal, not read off `producer.events`
 * with a `??` fallback, so a fake that does not model `events` cannot satisfy
 * the assertion silently: `test/unit/kafka-real-import.test.ts` pins the
 * literal against the real module's own map.
 */
export const KAFKA_PRODUCER_DISCONNECT = 'producer.disconnect';

/**
 * The wire value of kafkajs's `producer.events.CONNECT`. See
 * {@linkcode KAFKA_PRODUCER_DISCONNECT} for why this is a literal.
 */
export const KAFKA_PRODUCER_CONNECT = 'producer.connect';

/**
 * The wire value of kafkajs's `consumer.events.GROUP_JOIN`. A literal for the
 * reason {@linkcode KAFKA_PRODUCER_DISCONNECT} is; pinned against the real
 * module's own map by `test/unit/kafka-real-import.test.ts`.
 */
export const KAFKA_CONSUMER_GROUP_JOIN = 'consumer.group_join';

/** The kafkajs consumer event of a consumer that ended with an error. */
export const KAFKA_CONSUMER_CRASH = 'consumer.crash';

/**
 * Consumer-group prefix for reply inboxes. Each broker instance derives a
 * unique group from it so replies are delivered to every instance rather than
 * load-balanced across the shared default group.
 */
const REPLY_GROUP_PREFIX = 'rr-inbox-';

/**
 * Lazily load kafkajs at runtime.
 *
 * @returns The kafkajs module
 * @throws {Error} If the kafkajs package cannot be resolved
 */
async function loadKafkajs(): Promise<typeof import('kafkajs')> {
  try {
    return await import('kafkajs');
  } catch (error) {
    throw new OptionalDependencyUnavailableError('kafkajs', {
      requiredBy: '@setu-ts/messaging-plugin',
      cause: error,
    });
  }
}

/**
 * Structural validation for Kafka factory.
 *
 * @param client - The object to validate
 * @returns `true` if structural checks pass
 */
export function validateClient(client: unknown): client is IKafkaFactory {
  if (client === null || typeof client !== 'object') {
    return false;
  }
  const required = ['producer', 'consumer'];
  for (const method of required) {
    if (typeof (client as Record<string, unknown>)[method] !== 'function') {
      return false;
    }
  }
  return true;
}

/**
 * The `retry` part of the kafkajs client options. A field given as `undefined`
 * is left out, because kafkajs would use it in place of its own default.
 *
 * @param retry - The configured policy
 * @returns The options to spread, empty without a policy
 */
export function kafkaClientRetry(retry: KafkaOptions['retry']): {
  retry?: NonNullable<KafkaOptions['retry']>;
} {
  if (retry === undefined) return {};
  // Read by name: a class instance may inherit them through a getter.
  const { maxRetryTime, initialRetryTime, factor, multiplier, retries } = retry;
  const fields = { maxRetryTime, initialRetryTime, factor, multiplier, retries } satisfies Record<
    keyof NonNullable<KafkaOptions['retry']>,
    unknown
  >;
  const set = Object.entries(fields).filter(([, value]) => value !== undefined);
  return { retry: Object.fromEntries(set) };
}

/**
 * Resolve the Kafka factory: prefer injected client, then lazy-load kafkajs.
 *
 * @param brokers - Kafka bootstrap brokers
 * @param clientId - Kafka client ID
 * @param injectedClient - Optionally injected Kafka factory
 * @param retry - kafkajs retry policy for a lazily built client
 * @param logger - Where a lazily built client writes its own log
 * @returns The resolved factory
 * @throws {Error} If no client injected and kafkajs cannot be loaded
 */
async function resolveClient(
  brokers: readonly string[],
  clientId: string,
  injectedClient: IKafkaFactory | undefined,
  retry: KafkaOptions['retry'],
  logger: GuardedLogger | undefined,
): Promise<{
  factory: IKafkaFactory;
  probeAdmin: IKafkaAdmin | null;
  startModule: IKafkaStartModule | null;
}> {
  if (injectedClient !== undefined) {
    if (!validateClient(injectedClient)) {
      throw new Error(
        'Injected Kafka client does not match the required structural shape ' +
          '(needs: producer, consumer)',
      );
    }
    return {
      factory: injectedClient,
      startModule: await optionalKafkaStartModule(loadKafkajs),
      probeAdmin:
        typeof injectedClient.admin === 'function'
          ? (injectedClient.admin({ retry: { retries: 0 } }) as IKafkaAdmin)
          : null,
    };
  }
  const kafkajs = await loadKafkajs();
  // M101b: `retry` is forwarded — kafkajs owns the metadata retry,
  // so the broker adds no loop of its own.
  const kafka = new kafkajs.Kafka({
    clientId,
    brokers: brokers as string[],
    ...kafkaClientRetry(retry),
    ...(logger !== undefined
      ? { logLevel: kafkajs.logLevel.WARN, logCreator: kafkaLogCreator(logger) }
      : {}),
  });
  const healthKafka = new kafkajs.Kafka({
    ...kafkaHealthClientConfig(brokers, clientId),
    // Its failures are the answer of the health probe, which reports them once.
    ...(logger !== undefined ? { logLevel: kafkajs.logLevel.NOTHING } : {}),
  });
  return {
    factory: kafka,
    probeAdmin: healthKafka.admin(),
    startModule: isKafkaStartModule(kafkajs) ? kafkajs : null,
  };
}

/**
 * Builds the dedicated short-timeout metadata client; never changes producer retries.
 * @param brokers - Bootstrap addresses
 * @param clientId - Main client ID, suffixed with -health
 * @returns The separate metadata client configuration
 */
export function kafkaHealthClientConfig(
  brokers: readonly string[],
  clientId: string,
): {
  brokers: string[];
  clientId: string;
  retry: { retries: number };
  requestTimeout: number;
  connectionTimeout: number;
} {
  return {
    brokers: [...brokers],
    clientId: `${clientId}-health`,
    retry: { retries: 0 },
    requestTimeout: 1500,
    connectionTimeout: 1000,
  };
}

/** Internal subset of the admin shared by real and injected factories. Offsets are strings. */
interface IKafkaAdmin {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  describeCluster(): Promise<unknown>;
  fetchOffsets(options: { groupId: string; topics: string[] }): Promise<
    Array<{
      topic: string;
      partitions: Array<{ partition: number; offset: string }>;
    }>
  >;
  fetchTopicOffsets(topic: string): Promise<Array<{ partition: number; offset: string }>>;
  describeGroups(
    groups: string[],
  ): Promise<{ groups: Array<{ members: Array<{ memberMetadata: Uint8Array }> }> }>;
}

/** A request timeout, including a retrier's bounded cause chain, cannot prove unreachability. */
function isRequestTimeout(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current !== null; depth++) {
    if (typeof current !== 'object') return false;
    if ((current as { name?: unknown }).name === 'KafkaJSRequestTimeoutError') return true;
    current = (current as { cause?: unknown }).cause ?? null;
  }
  return false;
}

/** kafkajs's protocol error type for a topic the broker does not know. */
const UNKNOWN_TOPIC_TYPE = 'UNKNOWN_TOPIC_OR_PARTITION';

/** How many `cause` links to follow when classifying a kafkajs error. */
const MAX_CAUSE_DEPTH = 5;

/**
 * How long releasing a consumer waits for an in-flight group join to settle
 * (M101b security audit F3, N1). A join is a few ms on a broker with
 * `group.initial.rebalance.delay.ms=0` and about 3 s with Kafka's default.
 * The bound applies to the WAIT only: a join still pending when it passes is
 * not disconnected then — disconnecting under a join neither stops a join that
 * later succeeds nor returns before kafkajs's pending JoinGroup is answered —
 * but the moment it settles, after the release has returned.
 */
const JOIN_SETTLE_TIMEOUT_MS = 10_000;

/** How often a page waiting on the first-join decision heartbeats. */
const FIRST_JOIN_HEARTBEAT_MS = 1_000;

/**
 * How long releasing a consumer waits for a handler that is still running.
 * kafkajs's `disconnect()` waits for it without a limit, so a handler that
 * never returns would keep the application from stopping. The consumer is
 * still disconnected when the handler returns later.
 */
const HANDLER_RELEASE_TIMEOUT_MS = 5_000;

/**
 * How long `disconnect()` waits for the producer to close. kafkajs's
 * `producer.disconnect()` first waits for every pending request — up to its
 * 30 s request timeout against a hung broker — so an unbounded wait held
 * `app.stop()` for ~26 s whenever sends were in flight. The close continues
 * after the bound; see {@link KafkaBroker.disconnect}.
 */
const PRODUCER_RELEASE_TIMEOUT_MS = 10_000;

/** How long `disconnect()` waits for a reply inbox that is retiring. */
const REPLY_INBOX_RETIRE_BOUND_MS = 10_000;

/** How long `disconnect()` waits for the group admins to connect and close. */
const GROUP_ADMIN_RELEASE_TIMEOUT_MS = 10_000;

/** The part of that time messages waiting behind their ordering key may take. */
const WAITING_SENDS_TIMEOUT_MS = PRODUCER_RELEASE_TIMEOUT_MS / 2;

/**
 * kafkajs's consumer `retry` default (`kafkajs/src/index.js:149`), which any
 * consumer-level `retry` REPLACES. Passed beside the restart hook so the
 * consumer keeps the retry count it had before the hook existed (M101b
 * security audit O5).
 */
const KAFKAJS_CONSUMER_RETRIES = 5;

/**
 * The delay before restarting a crashed consumer, read the way kafkajs's own
 * restart reads it (`kafkajs/src/consumer/index.js:293`,
 * `e.retryTime || retry.initialRetryTime || 300`): the crash's own positive
 * `retryTime`, else a positive `fallback`, else kafkajs's 300 ms default. A
 * configured `initialRetryTime: 0` therefore never means "restart at once" —
 * against a broker that is down that would spin (M101b security audit N3).
 *
 * @param error - The crash kafkajs reported
 * @param fallback - The configured initial retry time
 * @returns The delay in milliseconds
 */
function restartDelay(error: unknown, fallback: number): number {
  let retryTime: unknown;
  try {
    retryTime = (error as { retryTime?: unknown } | null)?.retryTime;
  } catch {
    // A throwing getter must not escape kafkajs's crash handler, where it
    // would become an unhandled rejection (plan §10 obligation 6).
    retryTime = undefined;
  }
  if (typeof retryTime === 'number' && Number.isFinite(retryTime) && retryTime > 0) {
    return retryTime;
  }
  return fallback > 0 ? fallback : DEFAULT_SUBSCRIBE_RETRY.initialRetryTime;
}

/**
 * The subscribe-retry budget when {@link KafkaOptions.retry} leaves a field
 * out — kafkajs's own defaults (`src/retry/defaults.js`), so one set of
 * numbers means the same thing to both.
 */
const DEFAULT_SUBSCRIBE_RETRY = {
  retries: 5,
  initialRetryTime: 300,
  multiplier: 2,
  maxRetryTime: 30_000,
} as const;

/** The resolved, validated subscribe-retry budget. */
interface SubscribeRetryBudget {
  readonly retries: number;
  readonly initialRetryTime: number;
  readonly multiplier: number;
  readonly maxRetryTime: number;
}

/**
 * Resolves and validates the subscribe-retry budget (M101b). Refused at
 * construction rather than at the first subscribe: a `NaN` — what
 * `Number(env.X)` yields for an unset variable — would make `attempt >= NaN`
 * false forever, an unbounded loop.
 *
 * @param retry - The configured policy
 * @returns The budget with kafkajs's defaults filled in
 * @throws {Error} When a field is out of range
 */
export function resolveSubscribeRetry(retry: KafkaOptions['retry']): SubscribeRetryBudget {
  const {
    retries = DEFAULT_SUBSCRIBE_RETRY.retries,
    initialRetryTime = DEFAULT_SUBSCRIBE_RETRY.initialRetryTime,
    multiplier = DEFAULT_SUBSCRIBE_RETRY.multiplier,
    maxRetryTime = DEFAULT_SUBSCRIBE_RETRY.maxRetryTime,
  } = retry ?? {};
  const budget: SubscribeRetryBudget = { retries, initialRetryTime, multiplier, maxRetryTime };
  const refuse = (field: string, rule: string): never => {
    throw new Error(`KafkaOptions.retry.${field} must be ${rule}.`);
  };
  if (!Number.isInteger(budget.retries) || budget.retries < 0) {
    refuse('retries', 'a non-negative integer');
  }
  if (!Number.isFinite(budget.initialRetryTime) || budget.initialRetryTime < 0) {
    refuse('initialRetryTime', 'a finite, non-negative number of ms');
  }
  if (!Number.isFinite(budget.multiplier) || budget.multiplier < 1) {
    refuse('multiplier', 'a finite number of at least 1');
  }
  if (!Number.isFinite(budget.maxRetryTime) || budget.maxRetryTime < 0) {
    refuse('maxRetryTime', 'a finite, non-negative number of ms');
  }
  // `factor` is not read by the subscribe loop; it is forwarded to kafkajs as
  // the jitter of ITS retries, which draw each delay from
  // `[t - factor·t, t + factor·t]`. A NaN, non-finite or negative factor — or
  // one above 1, which draws negative delays — made those retries run back to
  // back (security audit F2), so it is held to [0, 1].
  const factor = retry?.factor;
  if (factor !== undefined && (!Number.isFinite(factor) || factor < 0 || factor > 1)) {
    refuse('factor', 'a finite number between 0 and 1');
  }
  return budget;
}

/** The largest wait a single timer accepts. */
const MAX_OPEN_TIMEOUT_MS = 2_147_483_647;

/**
 * How long a reply inbox may take to open: every wait the subscribe-retry
 * budget allows, twice, plus {@link REPLY_INBOX_OPEN_TIMEOUT_MS}. The subscribe
 * and then, for a new group, the read of the topic's offsets each retry on that
 * budget. `retries` has no upper limit, so 1,000 waits are walked and the rest count as `maxRetryTime`.
 *
 * @param budget - The validated subscribe-retry budget
 * @returns The limit in whole milliseconds, at most what a timer accepts
 */
export function replyInboxOpenTimeoutMs(budget: SubscribeRetryBudget): number {
  const walked = Math.min(budget.retries, 1_000);
  let wait = budget.initialRetryTime;
  let total = 0;
  for (let at = 0; at < walked; at++) {
    total += wait;
    wait = Math.min(wait * budget.multiplier, budget.maxRetryTime);
  }
  total += (budget.retries - walked) * budget.maxRetryTime;
  return Math.min(Math.ceil(2 * total) + REPLY_INBOX_OPEN_TIMEOUT_MS, MAX_OPEN_TIMEOUT_MS);
}

/**
 * Reports whether a kafkajs error (or one of its causes) is an unknown-topic
 * protocol error. Measured against kafkajs 2.2.4, `subscribe` rejects with the
 * bare `KafkaJSProtocolError` (its metadata retrier `bail`s every error but
 * `LEADER_NOT_AVAILABLE`); kafkajs's retrier wraps an error it DID retry in
 * `KafkaJSNumberOfRetriesExceeded` with the original as `cause`, so the chain
 * is walked, bounded, in case a later kafkajs retries this one too.
 *
 * Measured against Kafka 4.0 (KRaft) with `auto.create.topics.enable=true`:
 * the metadata request that TRIGGERS auto-creation answers this error, and the
 * topic exists a moment later — so it is the broker's to retry, not to name
 * at once.
 *
 * @param err - The rejection from `consumer.subscribe`
 * @returns `true` when the topic is unknown to the broker
 */
function isUnknownTopicError(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current !== null; depth++) {
    if (typeof current !== 'object') return false;
    if ((current as { type?: unknown }).type === UNKNOWN_TOPIC_TYPE) return true;
    current = (current as { cause?: unknown }).cause ?? null;
  }
  return false;
}

/**
 * Internal consumer entry.
 */
interface ActiveConsumer {
  id: string;
  consumer: unknown;
  running: boolean;
  /**
   * Settles once the consumer's latest `run()` has — that is, once kafkajs
   * has finished its group join or run its crash handler. Never rejects.
   */
  started: Promise<void>;
  /** Starts consumption again after a crash; replaces {@link started}. */
  run: () => void;
  /** The restart scheduled after a crash, while it has not begun. */
  restartTimer: { handle: unknown } | null;
  /** Set once the consumer ended with an error that no restart helps. */
  failed: boolean;
  /**
   * The release in progress, once one has begun. `disconnect()` releases the
   * reply-inbox consumer through `unsubscribe()` AND through its own sweep at
   * the same time, so a second release returns the first rather than
   * disconnecting the consumer twice.
   */
  release: Promise<void> | null;
  /** Handles the consumer's pages. */
  readonly delivery: KafkaDelivery;
  /** When its handlers are awaited at stop; `null` for the reply inbox. */
  readonly phase: DrainPhase | null;
  /** Fetches no further message of the topic. */
  readonly pauseAll: () => void;
  /** Set once a stop has given up waiting for its handler. */
  abandoned: boolean;
}

/** The consumer members this broker calls, structurally kafkajs's. */
interface KafkaConsumer {
  connect(): Promise<void>;
  subscribe(options: { topic: string; fromBeginning?: boolean }): Promise<void>;
  run(options: {
    eachBatch: (page: KafkaEachBatchPage) => Promise<void>;
    eachBatchAutoResolve: false;
  }): Promise<void>;
  on?(
    event: string,
    listener: (event: {
      payload: {
        memberAssignment: Record<string, number[]>;
        error?: unknown;
        restart?: boolean;
      };
    }) => Promise<void>,
  ): unknown;
  seek(options: { topic: string; partition: number; offset: string }): void;
  pause(topics: { topic: string; partitions?: number[] }[]): void;
  resume(topics: { topic: string; partitions?: number[] }[]): void;
  disconnect(): Promise<void>;
}

/** What one consumer delivers to, and under which rules. */
interface ConsumeOptions {
  readonly kind: 'message' | 'batch';
  readonly maxSize: number;
  /** `null` for the reply inbox, which stops only with the connection. */
  readonly phase: DrainPhase | null;
  readonly handle: (items: readonly BatchMessage<unknown>[]) => void | Promise<void>;
}

/**
 * Derives the per-topic default consumer group for a subscription that names
 * no `queue`.
 *
 * **Why per topic (M90d / X28, measured against a real broker):** a consumer
 * group's members must subscribe the SAME topics. When they differ, kafkajs
 * logs "Consumer group received unsubscribed topics" and BOTH members end
 * with an EMPTY assignment — so the single shared default group silently
 * stopped ALL delivery for any application subscribed to two topics,
 * including RPC, whose responder subscribes the derived `rr.req.<topic>`
 * channel. The same topic across instances still load-balances, because the
 * derived name is identical.
 *
 * **Why a colon (M90d review):** `${prefix}-${topic}` is not injective —
 * `('orders-eu', 'created')` and `('orders', 'eu-created')` both yield
 * `orders-eu-created`, which puts two differently-subscribed consumers back
 * into one group and restores the very failure above. Probed against a real
 * broker: a topic name containing `:` is REFUSED at creation, while a group
 * id containing `:` is accepted and reaches `Stable`. So the pair is
 * recoverable by splitting at the last colon, no two distinct pairs with
 * legal topic names can collide, and the name stays readable in
 * `kafka-consumer-groups.sh` output.
 *
 * @param defaultQueue - The configured group prefix
 * @param topic - The topic being subscribed
 * @returns The derived group id
 */
function deriveDefaultGroupId(defaultQueue: string, topic: string): string {
  return `${defaultQueue}:${topic}`;
}

/** Waits for a publish and names an outage in its rejection. */
async function reportingOutage(publish: Promise<unknown>): Promise<void> {
  try {
    await publish;
  } catch (error) {
    throw classifyPublishFailure(error);
  }
}

/**
 * Kafka message broker implementation.
 *
 * @since 0.1.0
 */
export class KafkaBroker implements MessageBrokerAdapter {
  #runtime: IRuntimeServices;
  #serializer: ISerializer;
  #brokers: readonly string[];
  #clientId: string;
  #injectedClient: IKafkaFactory | undefined;
  #defaultQueue: string;
  #replyTopic: string;
  #retry: KafkaOptions['retry'];
  #subscribeRetry: SubscribeRetryBudget;
  /** Advanced by `disconnect()`, so a subscribe retry waiting across it stops (M101b). */
  #generation = 0;
  /** How many `disconnect()` calls are running. */
  #disconnecting = 0;
  /** Cancels each pending subscribe-retry wait, so `disconnect()` holds no timer open. */
  #retryWaits = new Set<() => void>();
  #logger: GuardedLogger | undefined;
  #publishTimeoutMs: number;
  readonly #consumerRetry: ResolvedConsumerRetry;
  readonly #registry = new SubscriptionRegistry();
  readonly #running: HandlerDrain;
  /** Whether the last answered probe found Kafka unreachable. */
  #lost = false;
  #startModule: IKafkaStartModule | null = null;
  #probeAdmin: IKafkaAdmin | null = null;
  #groupAdmin: IKafkaAdmin | null = null;
  #groupAdminConnect: Promise<void> | null = null;
  /** What is still being read through the group admin. */
  readonly #groupReads = new Set<Promise<unknown>>();
  #probe: (() => Promise<boolean | undefined>) | null = null;
  #factory: IKafkaFactory | null = null;
  #producer: unknown | null = null;
  /** The underlying `producer.send()` calls not yet settled, bound or not. */
  #inFlightSends = new Set<Promise<unknown>>();
  /** Keyed publishes; `null` while the broker takes no publish. */
  #orderedSender: KafkaOrderedSender | null = null;
  #ready = false;
  #activeConsumers: Map<string, ActiveConsumer>;
  #rr: RequestReplyCore;
  #supervisor: ReconnectSupervisor;

  /**
   * Creates a new Kafka broker.
   *
   * @param runtime - Runtime services for uuid, timestamps, and timers
   * @param serializer - Serializer for message payloads
   * @param options - Kafka connection and configuration options
   * @throws {TypeError} If an option has the wrong type, or `defaultQueue` is not
   *   well-formed Unicode
   */
  constructor(runtime: IRuntimeServices, serializer: ISerializer, options?: KafkaOptions) {
    checkKafkaOptions(options);
    this.#runtime = runtime;
    this.#serializer = serializer;
    this.#brokers = options?.brokers ?? ['localhost:9092'];
    this.#clientId = options?.clientId ?? 'messaging-client';
    this.#injectedClient = options?.client;
    this.#defaultQueue = options?.defaultQueue ?? 'messaging-consumers';
    this.#replyTopic = options?.replyTopic ?? DEFAULT_REPLY_TOPIC;
    this.#retry = options?.retry;
    this.#subscribeRetry = resolveSubscribeRetry(options?.retry);
    this.#logger = guardLogger(options?.logger);
    this.#publishTimeoutMs = resolvePublishTimeoutMs(options?.publishTimeoutMs);
    this.#consumerRetry = resolveKafkaRetry(options?.consumerRetry);
    this.#running = new HandlerDrain({
      setTimeout: (fn, ms) => this.#runtime.setTimeout(fn, ms),
      clearTimeout: (handle) => this.#runtime.clearTimeout(handle),
    });
    this.#activeConsumers = new Map();
    this.#rr = new RequestReplyCore({
      warn: (message) => this.#logger?.warn(message),
      publish: (topic, message, headers) => this.publishWithHeaders(topic, message, headers ?? {}),
      subscribe: (topic, handler, options) =>
        this.#consumeMessages(topic, handler, options, 'rest'),
      serialize: (message) => serializeMessage(this.#serializer, message),
      now: () => this.#runtime.now(),
      uuid: () => this.#runtime.uuid(),
      setTimeout: (fn, ms) => this.#runtime.setTimeout(fn, ms),
      clearTimeout: (handle) => this.#runtime.clearTimeout(handle),
      isReplyAddress: (address) => KAFKA_TOPIC.test(address),
      isOutage: (error) => isReplyOutage(error, () => this.reachability(), this.#runtime),
      openInbox: (onReply) => this.#openReplyInbox(onReply),
      openTimeoutMs: replyInboxOpenTimeoutMs(this.#subscribeRetry),
      inboxName: this.#replyTopic,
    });
    this.#supervisor = new ReconnectSupervisor({
      runtime,
      mode: 'observe',
      attachFaultListener: (onFault) =>
        this.#attachProducerEvent(KAFKA_PRODUCER_DISCONNECT, onFault),
      attachRecoveryListener: (onRecovered) =>
        this.#attachProducerEvent(KAFKA_PRODUCER_CONNECT, onRecovered),
      onLost: () => this.#reportConnection(false),
      onRestored: () => this.#reportConnection(true),
    });
  }

  /**
   * Opens this broker's reply inbox on the shared reply topic.
   *
   * Kafka cannot use the per-instance topic {@link createTopicInbox} mints: a
   * topic here is a durable, partitioned cluster resource; the broker's admin
   * is used only for metadata and group offsets. Instead every instance
   * reads ONE reply topic under a consumer group unique to itself, so delivery
   * is exclusive rather than load-balanced across the shared default group.
   * Replies addressed to other instances arrive here too and are dropped by
   * correlation-id lookup, which costs O(instances) fan-out but needs no admin
   * API and leaves no topic behind — only a consumer group, which Kafka expires
   * on `offsets.retention.minutes`.
   *
   * @param onReply - Invoked per message delivered to the reply topic
   * @returns The open inbox, addressed at the shared reply topic
   */
  async #openReplyInbox(onReply: (message: unknown) => void): Promise<ReplyInbox> {
    const subscription = await this.#consumeMessages(
      this.#replyTopic,
      (message) => {
        onReply(message);
      },
      { queue: `${REPLY_GROUP_PREFIX}${this.#runtime.uuid()}` },
      null,
    );

    return {
      address: this.#replyTopic,
      close: (): Promise<void> => subscription.unsubscribe(),
    };
  }

  /**
   * Connects to Kafka and creates producer.
   *
   * @returns Resolves when connected
   * @since 0.1.0
   */
  async connect(): Promise<void> {
    if (this.#ready) {
      return;
    }
    this.#registry.reopen();
    // `disconnect()` closes what it finds; what opens after it is closed here.
    const generation = this.#generation;
    const refuseStopped = async (...opened: Array<{ disconnect(): Promise<void> }>) => {
      if (generation === this.#generation) return;
      await Promise.allSettled(opened.map((client) => client.disconnect()));
      throw new Error('KafkaBroker was disconnected while it was connecting');
    };
    const resolved = await resolveClient(
      this.#brokers,
      this.#clientId,
      this.#injectedClient,
      this.#retry,
      this.#logger,
    );
    await refuseStopped();
    this.#factory = resolved.factory;
    this.#startModule = resolved.startModule;
    this.#probeAdmin = resolved.probeAdmin;

    // Build producer unconditionally from the resolved factory
    const realFactory = this.#factory as unknown as { producer(): unknown };
    this.#producer = realFactory.producer();
    const producer = this.#producer as unknown as {
      connect(): Promise<void>;
      disconnect(): Promise<void>;
    };
    try {
      await producer.connect();
    } catch (error) {
      // kafkajs keeps the connection of a client whose connect() failed until
      // disconnect() is called, and that connection keeps the process running.
      await this.#releaseFailedConnect(generation, producer);
      throw error;
    }
    await refuseStopped(producer);
    const admin = resolved.probeAdmin;
    if (admin !== null) {
      try {
        await admin.connect();
      } catch (error) {
        // The producer is already connected, and the admin keeps its connection.
        await this.#releaseFailedConnect(generation, producer, admin);
        throw error;
      }
      await refuseStopped(producer, admin);
      this.#probe = createCachedProbe<boolean | undefined>({
        probe: async () => {
          try {
            await admin.describeCluster();
            this.#reportConnection(true);
            return true;
          } catch (error) {
            if (isRequestTimeout(error)) return undefined;
            this.#reportConnection(false);
            return false;
          }
        },
        fallback: undefined,
        ttlMs: 5000,
        timeoutMs: 2000,
        ...resolveProbeTiming(this.#runtime),
      });
    }

    this.#orderedSender = new KafkaOrderedSender({
      send: (topic, messages) => this.#sendMessages(topic, messages),
      timeoutMs: this.#publishTimeoutMs,
      sentTimeout: (topic) => this.#publishTimeout(topic),
      timing: resolveProbeTiming(this.#runtime),
    });
    this.#ready = true;
    this.#supervisor.start();
  }

  /**
   * Releases the clients of a `connect()` that failed and gives the broker's
   * fields back. The releases run side by side and their failures are ignored:
   * the original error is what the caller needs.
   *
   * @param generation - The connection generation this `connect()` began in
   * @param clients - The created clients to release, the producer first
   */
  async #releaseFailedConnect(
    generation: number,
    ...clients: Array<{ disconnect(): Promise<void> }>
  ): Promise<void> {
    await Promise.allSettled(clients.map((client) => client.disconnect()));
    // The fields may belong to another connect() already, or to a disconnect().
    if (generation === this.#generation && this.#producer === (clients[0] as unknown)) {
      this.#producer = null;
      this.#factory = null;
      this.#probeAdmin = null;
    }
  }

  /**
   * Disconnects from Kafka.
   *
   * @returns Resolves when disconnected
   * @since 0.1.0
   */
  async disconnect(): Promise<void> {
    this.#disconnecting++;
    try {
      await this.#disconnect();
    } finally {
      this.#disconnecting--;
    }
  }

  async #disconnect(): Promise<void> {
    this.#supervisor.stop();
    this.#probe = null;
    // M101b: end every subscribe retry waiting out its backoff now, rather
    // than leaving its timer to hold the process for up to `maxRetryTime`.
    this.#generation++;
    for (const cancel of this.#retryWaits) cancel();
    this.#retryWaits.clear();
    // Reject in-flight requests and close the reply inbox before the transport
    // goes away, so no timer or subscription outlives the connection.
    //
    // Disconnect every active consumer. kafkajs's `stop()` only halts fetching
    // and leaves the consumer's cluster connection open, which kept the process
    // alive after `app.stop()` (measured on a real broker); `disconnect()` stops
    // AND closes it (M101b review). Released CONCURRENTLY — with each other AND
    // with the reply inbox's close, which releases the inbox consumer through
    // `unsubscribe()`: each release may wait for an in-flight join, and waiting
    // in turn would let N stalled joins hold shutdown for N times the bound
    // (PR #404 review). The inbox consumer is in both sets; `#releaseConsumer`
    // is memoized, so it is still disconnected once. Neither `rr.close()` nor
    // a release rejects into here: both swallow their own failures.
    await Promise.allSettled([
      this.#rr.close({ retireBoundMs: REPLY_INBOX_RETIRE_BOUND_MS }),
      ...[...this.#activeConsumers.values()].map((consumer) => this.#releaseConsumer(consumer)),
    ]);
    this.#activeConsumers.clear();
    this.#registry.clear();

    // A group admin may still be connecting for a subscribe racing shutdown.
    await this.#releaseGroupAdmins();
    this.#probeAdmin = null;
    this.#groupAdmin = null;
    this.#groupAdminConnect = null;

    // Only now: a handler finishing above may still publish. From here a new
    // publish is refused, and the ones already waiting get a share of the bound.
    const orderedSender = this.#orderedSender;
    this.#orderedSender = null;
    if (this.#producer) {
      const started = this.#runtime.hrtime();
      await orderedSender?.close(WAITING_SENDS_TIMEOUT_MS);
      await this.#releaseProducer(
        this.#producer as unknown as { disconnect(): Promise<void> },
        // Read after the wait, which started sends of its own.
        [...this.#inFlightSends],
        Math.max(0, PRODUCER_RELEASE_TIMEOUT_MS - (this.#runtime.hrtime() - started)),
      );
    }
    this.#producer = null;
    this.#factory = null;
    this.#ready = false;
    this.#lost = false;
  }

  /**
   * Closes both admins, the group admin once its connect has settled. kafkajs
   * can take minutes for either, so past the bound the stop goes on and they
   * finish in the background. A later `connect()` has admins of its own by
   * then, so only the ones found here are closed.
   *
   * @returns Resolves once the admins are closed, or the bound has passed
   */
  async #releaseGroupAdmins(): Promise<void> {
    const groupAdmin = this.#groupAdmin;
    const connecting = this.#groupAdminConnect;
    const closeGroupAdmin = async (): Promise<void> => {
      // An admin whose connect fails is disconnected by the subscribe that made it.
      await connecting;
      const reads = [...this.#groupReads];
      await groupAdmin?.disconnect().catch(() => {});
      // A read still running makes kafkajs open a connection again. The stop does not wait for it.
      if (reads.length > 0) {
        void Promise.allSettled(reads)
          .then(() => groupAdmin?.disconnect())
          .catch(() => {});
      }
    };
    let timer: unknown;
    const expired = new Promise<void>((resolve) => {
      timer = this.#runtime.setTimeout(resolve, GROUP_ADMIN_RELEASE_TIMEOUT_MS);
    });
    const closed = Promise.allSettled([this.#probeAdmin?.disconnect(), closeGroupAdmin()]);
    await Promise.race([closed, expired]);
    this.#runtime.clearTimeout(timer);
  }

  /**
   * Records an underlying `send()` until it settles. A publish rejected at
   * `publishTimeoutMs` leaves its send running inside kafkajs; shutdown needs
   * to know it is still there.
   */
  #trackSend<T>(send: Promise<T>): Promise<T> {
    this.#inFlightSends.add(send);
    const settle = (): void => {
      this.#inFlightSends.delete(send);
    };
    send.then(settle, settle);
    return send;
  }

  /**
   * Closes the producer within `timeoutMs`, and closes it
   * AGAIN once every send in flight at shutdown has settled.
   *
   * Two kafkajs behaviours, both measured against a paused Kafka 4.0: its
   * `disconnect()` waits for pending requests (up to the 30 s request timeout),
   * and a send abandoned at its bound keeps retrying after the disconnect and
   * reopens connections nothing closes again — the process then never exits.
   * The second `disconnect()` after the sends settle is what closes those; on a
   * healthy broker it finds nothing to close.
   */
  async #releaseProducer(
    producer: { disconnect(): Promise<void> },
    inFlight: readonly Promise<unknown>[],
    timeoutMs: number,
  ): Promise<void> {
    const release = producer.disconnect().catch(() => {});
    let timer: unknown;
    const released = await Promise.race([
      release.then(() => true),
      new Promise<false>((resolve) => {
        timer = this.#runtime.setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
    this.#runtime.clearTimeout(timer);
    if (inFlight.length > 0 || !released) {
      void Promise.allSettled([release, ...inFlight])
        .then(() => producer.disconnect())
        .catch(() => {});
    }
  }

  /**
   * Checks if the broker is connected.
   *
   * @returns `true` if connected, `false` otherwise
   * @since 0.1.0
   */
  isReady(): boolean {
    return this.#ready;
  }

  /**
   * Stops fetching for the subscriptions of one phase and waits for the
   * handlers that are running. A partition waiting for a retry is not running;
   * its message stays uncommitted for the group. @internal
   *
   * @param phase - Which subscriptions stop
   * @param timeoutMs - The longest wait; `0` does not wait
   * @returns How many deliveries still run
   */
  async drainHandlers(phase: DrainPhase, timeoutMs: number): Promise<number> {
    this.#registry.stop();
    this.#running.stopOpening(phase);
    const consumers = [...this.#activeConsumers.values()].filter((entry) => entry.phase === phase);
    for (const entry of consumers) {
      // Before its first join a consumer has nothing to pause; its pages are
      // then turned away one by one.
      entry.delivery.stop();
      entry.pauseAll();
    }
    const left = await this.#running.wait(phase, timeoutMs);
    for (const entry of consumers) {
      if (entry.delivery.current === null) continue;
      entry.abandoned = true;
      entry.delivery.abandon();
    }
    return left;
  }

  /**
   * Tri-state backend reachability (M70c).
   *
   * Faulted supervisor → false immediately. Otherwise a dedicated admin's
   * describeCluster round trip is cached for 5 s and bounded at 2 s. A
   * KafkaJSRequestTimeoutError (including a nested cause) or an expired bound
   * yields undefined; other errors yield false. Without admin on an injected
   * factory reachability is unknown. Injected admin timeouts are the application's.
   *
   * Also `false` while a failed message holds its partition because its
   * dead-letter topic does not take the copy, and while a consumer is ended
   * by an error it cannot recover from; the error log names the topic.
   *
   * @returns `true`/`false`/`undefined` as described
   * @since 0.1.0
   */
  reachability(): Promise<boolean | undefined> {
    if (
      this.#supervisor.faulted ||
      [...this.#activeConsumers.values()].some((entry) => entry.failed || entry.delivery.blocked)
    ) {
      return Promise.resolve(false);
    }
    return this.#probe?.() ?? Promise.resolve(undefined);
  }

  /**
   * Logs one line when Kafka becomes unreachable and one when it is back.
   * kafkajs announces only connections closed on purpose, so an outage shows in
   * the health probe.
   */
  #reportConnection(reachable: boolean): void {
    if (this.#lost !== reachable) return;
    this.#lost = !reachable;
    if (reachable) this.#logger?.info('Kafka connection restored');
    else this.#logger?.warn('Kafka connection lost; the client reconnects by itself');
  }

  /**
   * Boolean port member (M70c): `false` only when positively unreachable.
   *
   * @returns `true` when reachable or unprobeable, `false` when the fault
   *   window is active
   * @since 0.1.0
   */
  async isHealthy(): Promise<boolean> {
    const reachable = await this.reachability();
    return reachable !== false;
  }

  /**
   * Attaches a producer event listener and returns a disposer that removes
   * it. A producer without an event surface (a minimal injected fake) returns
   * a no-op disposer.
   */
  #attachProducerEvent(event: string, onEvent: () => void): () => void {
    const producer = this.#producer;
    if (producer === null || typeof (producer as IKafkaEventEmitter).on !== 'function') {
      return () => {};
    }
    const listener = (...args: unknown[]): void => {
      void args;
      onEvent();
    };
    (producer as IKafkaEventEmitter).on(event, listener);
    return (): void => {
      const p = this.#producer as
        | (IKafkaEventEmitter & {
            off?: (event: string, listener: (...args: unknown[]) => void) => void;
          })
        | null;
      if (p !== null && typeof p.off === 'function') {
        p.off(event, listener);
      }
    };
  }

  /**
   * Publishes a message to a topic.
   *
   * @typeParam T - The message payload type
   * @param topic - The topic to publish to
   * @param message - The message payload
   * @param options - Caller headers, ordering key and de-duplication id
   * @returns Resolves when published
   * @throws {PublishTimeoutError} When publishTimeoutMs expires; delivery remains possible
   * @throws {BackendOutcomeUnknownError} When Kafka cannot be reached or stopped
   *   answering, so the message may be stored (504)
   * @since 0.1.0
   */
  publish<T>(topic: string, message: T, options?: PublishOptions): Promise<void> {
    return this.publishWithHeaders(topic, message, {}, options);
  }

  /**
   * Publishes with framework-owned headers under the configured acknowledgement bound.
   * @param topic - Destination topic
   * @param message - Payload to serialize
   * @param headers - Framework-owned transport headers
   * @param options - Caller headers, ordering key and de-duplication id
   * @returns Resolves when the transport acknowledges the publish
   * @throws {PublishTimeoutError} When publishTimeoutMs expires; delivery remains possible
   * @throws {BackendOutcomeUnknownError} When Kafka cannot be reached or stopped
   *   answering, so the message may be stored (504)
   * @internal
   */
  async publishWithHeaders<T>(
    topic: string,
    message: T,
    headers: Readonly<Record<string, string>>,
    options?: PublishOptions,
  ): Promise<void> {
    checkMessageTopic(topic);
    if (!this.#orderedSender) throw new Error('KafkaBroker is not connected');
    const validated = await validatePublishOptions(options);
    // M149 D7: Kafka has no native delayed delivery; a delay above 0 is
    // refused BEFORE anything is sent, never carried as a header (a header
    // cannot hold a message back).
    refuseScheduledDelivery('kafka', validated);
    const wireHeaders = buildTransportHeaders(validated, headers);
    const serialized = serializeMessage(this.#serializer, message);

    // Read again: `disconnect()` may have run while the options were checked.
    const orderedSender = this.#orderedSender;
    if (!orderedSender) throw new Error('KafkaBroker is not connected');
    const { orderingKey } = validated;
    if (orderingKey !== undefined) {
      // Kafka's native mapping: the message key decides the partition, so one
      // ordering key reaches one partition, where the sender keeps publish order.
      const message = { value: serialized, key: orderingKey, headers: wireHeaders };
      await reportingOutage(orderedSender.publish(topic, orderingKey, message));
      return;
    }
    await reportingOutage(
      withDeadline(() => this.#sendMessages(topic, [{ value: serialized, headers: wireHeaders }]), {
        timeoutMs: this.#publishTimeoutMs,
        onTimeout: () => this.#publishTimeout(topic),
        timing: resolveProbeTiming(this.#runtime),
      }),
    );
  }

  /** Hands messages to the producer, and records the send until it settles. */
  #sendMessages(
    topic: string,
    messages: readonly (KafkaMessage | KafkaDeadRecord)[],
    isCompressed = false,
  ): Promise<unknown> {
    const producer = this.#producer as unknown as {
      send(options: { topic: string; messages: unknown; compression?: number }): Promise<unknown>;
    };
    return this.#trackSend(
      producer.send({ topic, messages, ...(isCompressed ? { compression: GZIP } : {}) }),
    );
  }

  #publishTimeout(topic: string): PublishTimeoutError {
    return new PublishTimeoutError(
      `Kafka did not acknowledge the message published to ${JSON.stringify(topic)} within ${this.#publishTimeoutMs} ms (publishTimeoutMs); it may still be delivered`,
      { topic, timeoutMs: this.#publishTimeoutMs },
    );
  }

  /**
   * Subscribes to a topic using a consumer group.
   *
   * A message whose handler fails is retried on its own partition under
   * {@linkcode KafkaOptions.consumerRetry}, and then kept in the topic
   * `<topic>.dead.<group>`. With `fanOut` it is logged and skipped.
   *
   * @typeParam T - The message payload type
   * @param topic - The topic to subscribe to
   * @param handler - The handler to invoke for each message
   * @param options - Optional subscription options (queue for consumer group ID)
   * @returns The subscription handle
   * @throws {TypeError} As a rejection, when the topic is not a non-empty
   *   string or holds a wildcard, or the handler is not a function
   * @throws {QueueTopicConflictError} When `queue` already serves another topic
   * @throws {SharedDefaultQueueError} When the topic already has a subscriber
   *   without `queue` and `fanOut`
   * @throws {DeadLetterTopicNameError} When the dead-letter topic's name is too long
   * @throws {KafkaTopicUnavailableError} When the topic is unknown after the
   *   retry budget
   * @throws {Error} When the application is stopping
   * @since 0.1.0
   */
  async subscribe<T>(
    topic: string,
    handler: MessageHandler<T>,
    options?: SubscribeOptions,
  ): Promise<ISubscription> {
    this.#checkSubscribe(topic, handler);
    const phase = wantsFanOut(options) ? 'rest' : 'shared';
    return await this.#registry.open({ topic, kind: 'subscribe', options }, () =>
      this.#consumeMessages(topic, handler as MessageHandler<unknown>, options, phase),
    );
  }

  /**
   * Subscribes to a topic in batches (M149 D8).
   *
   * Kafka hands over one partition's records per page, of which each handler
   * call receives at most `maxSize`. Settlement is per call: when the handler
   * resolves, its messages are committed; when it throws, exactly the same
   * messages are retried under {@linkcode KafkaOptions.consumerRetry} and then
   * dead-lettered together. A message that cannot be read is dead-lettered
   * alone, and the handler receives the others.
   *
   * Like `subscribe`, a batch consumer delivers what was published between
   * subscribing and the group's first assignment.
   *
   * @typeParam T - The message payload type
   * @param topic - The topic to subscribe to
   * @param handler - The handler to invoke per batch
   * @param options - Batch bounds and consumer group behavior
   * @returns The subscription handle
   * @throws {RangeError} As a rejected promise when the batch bounds are out
   *   of range, before anything subscribes
   * @throws {TypeError} As {@linkcode subscribe}
   * @throws {QueueTopicConflictError} As {@linkcode subscribe}
   * @throws {SharedDefaultQueueError} As {@linkcode subscribe}
   * @throws {DeadLetterTopicNameError} As {@linkcode subscribe}
   * @throws {KafkaTopicUnavailableError} As {@linkcode subscribe}
   * @throws {Error} When the application is stopping
   * @since 0.14.0
   */
  async subscribeBatch<T>(
    topic: string,
    handler: BatchMessageHandler<T>,
    options?: BatchSubscribeOptions,
  ): Promise<ISubscription> {
    const bounds = parseBatchSubscribeOptions(options);
    this.#checkSubscribe(topic, handler);
    const phase = wantsFanOut(options) ? 'rest' : 'shared';
    return await this.#registry.open({ topic, kind: 'subscribe', options }, () =>
      this.#consume(topic, options, {
        kind: 'batch',
        maxSize: bounds.maxSize,
        phase,
        handle: (items) => handler(items as readonly BatchMessage<T>[]),
      }),
    );
  }

  /** The argument checks `subscribe`, `subscribeBatch` and `respond` share. */
  #checkSubscribe(topic: unknown, handler: unknown): void {
    checkMessageTopic(topic);
    checkMessageHandler(handler);
    refuseTopicWildcard('KafkaBroker', topic);
    if (!this.#factory) throw new Error('KafkaBroker is not connected');
    // Nothing would stop a consumer opened from here on. The reply inbox takes another way in.
    if (this.#disconnecting > 0) {
      throw new Error('KafkaBroker was disconnected while subscribing');
    }
  }

  /** One handler call per message; responders and the reply inbox use it too. */
  #consumeMessages(
    topic: string,
    handler: MessageHandler<unknown>,
    options: SubscribeOptions | undefined,
    phase: DrainPhase | null,
  ): Promise<ISubscription> {
    return this.#consume(topic, options, {
      kind: 'message',
      maxSize: 1,
      phase,
      handle: ([item]) => handler(item!.message, item!.metadata),
    });
  }

  /** Opens one consumer and delivers its pages. */
  async #consume(
    topic: string,
    options: SubscribeOptions | undefined,
    { kind, maxSize, phase, handle }: ConsumeOptions,
  ): Promise<ISubscription> {
    const independent = wantsFanOut(options);
    if (!this.#factory) {
      throw new Error('KafkaBroker is not connected');
    }

    const subscriptionId = this.#runtime.uuid();
    // Captured before the first await, so a `disconnect()` racing this call is
    // seen by the retry loop however early it lands (M101b).
    const generation = this.#generation;
    const isStopped = this.#running.opening(phase);
    const groupId = independent
      ? fanOutName(this.#defaultQueue, this.#runtime.uuid())
      : (options?.queue ?? deriveDefaultGroupId(this.#defaultQueue, topic));
    // Private consumers keep nothing: their group ends with them.
    const policy = independent || phase === null ? null : this.#consumerRetry;
    const deadTopic = policy?.retry === true ? deadTopicName(topic, groupId) : null;

    let start: KafkaStartOffsets | null = null;
    const warn = this.#startOffsetReporter(topic, groupId);
    const startModule = this.#startModule;
    // Create consumer unconditionally from the resolved factory
    const realFactory = this.#factory as unknown as {
      consumer(options: {
        groupId: string;
        partitionAssigners?: PartitionAssigner[];
        retry: { retries: number; restartOnFailure(error: Error): Promise<boolean> };
      }): KafkaConsumer;
    };
    // The broker owns crash restarts
    // (M101b security audit N2): kafkajs consults `restartOnFailure` only for
    // a retriable crash, after its crash handler has already stopped and
    // disconnected the consumer, and runs its own restart behind a timer and
    // a group join the broker cannot see — so a release during that join
    // could neither stop it (kafkajs's `stop()` drops a runner that is not yet
    // running) nor cancel it. The hook therefore always declines, and
    // schedules the broker's own restart while the consumer is still wanted.
    // An injected factory may ignore the field.
    const consumer = realFactory.consumer({
      groupId,
      ...(startModule
        ? { partitionAssigners: [startAwareRoundRobin(startModule, topic, () => start)] }
        : {}),
      retry: {
        retries: KAFKAJS_CONSUMER_RETRIES,
        restartOnFailure: (error: Error) => {
          // kafkajs consults this only from a running consumer's crash
          // handler, so `activeConsumer` (declared below) is always set.
          this.#scheduleRestart(activeConsumer, error);
          return Promise.resolve(false);
        },
      },
    });

    try {
      await consumer.connect();
      await this.#withSubscribeRetry(
        () => consumer.subscribe({ topic, fromBeginning: false }),
        isUnknownTopicError,
        generation,
      );
      start = await this.#trackGroupRead(this.#captureGroupStart(topic, groupId, warn, generation));
      // A stop that landed while the consumer was connecting, or during a first
      // attempt that then succeeded, must not leave a consumer running after
      // shutdown. The catch below releases it.
      if (generation !== this.#generation || isStopped()) {
        throw new Error('KafkaBroker was disconnected while subscribing');
      }
    } catch (err) {
      // M101b (V8-26): a consumer that failed to join is released rather than
      // leaked, and an unknown topic is named instead of escaping as a raw
      // protocol error that names no topic.
      try {
        await consumer.disconnect();
      } catch {
        // Best-effort; the original failure is what the caller needs.
      }
      if (isUnknownTopicError(err)) {
        throw new KafkaTopicUnavailableError(topic, groupId, err);
      }
      throw err;
    }

    const fetching = (change: 'pause' | 'resume', partitions?: number[]): void => {
      try {
        consumer[change]([{ topic, ...(partitions !== undefined ? { partitions } : {}) }]);
      } catch {
        // kafkajs refuses before the consumer has joined, and after it stopped:
        // nothing is fetched then either.
      }
    };
    const delivery = new KafkaDelivery({
      topic,
      groupId,
      maxSize,
      kind,
      policy,
      deadTopic,
      clock: {
        setTimeout: (fn, ms) => this.#runtime.setTimeout(fn, ms),
        clearTimeout: (handle) => this.#runtime.clearTimeout(handle),
      },
      logger: this.#logger,
      read: (record, partition) => this.#read(topic, record, partition),
      handle,
      publishCopy: (...copy) => this.#publishCopy(...copy),
      pause: (partition) => fetching('pause', [partition]),
      resume: (partition) => fetching('resume', [partition]),
      isWanted: () => activeConsumer.running,
      track: (work) => (phase === null ? work : this.#running.track(phase, work)),
    });

    // `eachBatch` with auto-resolve off: `eachMessage` resolves a record as
    // soon as its callback returns, so a record fetched before the first-join
    // decision would commit past the rewind's start before the queued seek is
    // applied, and a failed one could not be kept back.
    const eachBatch = async (page: KafkaEachBatchPage): Promise<void> => {
      await this.#awaitHeartbeating(
        firstJoinDecided(),
        () => page.heartbeat(),
        () => activeConsumer.running,
      );
      await delivery.page(page);
    };

    const stopped = (error: unknown): void => {
      if (!activeConsumer.running) return;
      activeConsumer.running = false;
      activeConsumer.failed = true;
      this.#logger?.error(
        `Kafka consumer for topic ${JSON.stringify(topic)} (group ${JSON.stringify(
          groupId,
        )}) stopped, and handles no message until the application unsubscribes and subscribes again: ${describeError(error)}`,
      );
    };
    const activeConsumer: ActiveConsumer = {
      id: subscriptionId,
      consumer,
      running: true,
      started: Promise.resolve(),
      restartTimer: null,
      failed: false,
      release: null,
      delivery,
      phase,
      pauseAll: () => fetching('pause'),
      abandoned: false,
      // `run()` can REJECT — kafkajs's crash handler rethrows a disconnect
      // that fails — and nothing else holds that promise, so an unread
      // rejection would be an unhandled rejection that terminates the
      // process. It is reported and the consumer marked stopped instead.
      run: () => {
        const runPromise = consumer.run({ eachBatch, eachBatchAutoResolve: false });
        activeConsumer.started = runPromise.then(
          () => {},
          () => {},
        );
        runPromise.catch(stopped);
      },
    };
    const firstJoinDecided = this.#installFirstJoinSeek(
      consumer,
      topic,
      groupId,
      () => start,
      () => activeConsumer.running,
      generation,
      warn,
    );
    consumer.on?.(KAFKA_CONSUMER_GROUP_JOIN, ({ payload }) => {
      delivery.assigned(payload.memberAssignment[topic] ?? []);
      return Promise.resolve();
    });
    // For an error it does not retry, such as a message in a codec it lacks,
    // kafkajs ends the consumer without asking `restartOnFailure`.
    consumer.on?.(KAFKA_CONSUMER_CRASH, ({ payload }) => {
      if (payload.restart !== true && activeConsumer.restartTimer === null) stopped(payload.error);
      return Promise.resolve();
    });
    this.#activeConsumers.set(subscriptionId, activeConsumer);
    activeConsumer.run();
    if (deadTopic !== null) {
      void this.#trackGroupRead(this.#warnMissingDeadTopic(topic, deadTopic));
    }

    return markFanOut(
      {
        unsubscribe: async (): Promise<void> => {
          const active = this.#activeConsumers.get(subscriptionId);
          if (active) {
            try {
              // Each subscription owns its consumer, so unsubscribing must
              // release its connection too — this is also the path the RPC
              // reply inbox closes through (M101b review).
              await this.#releaseConsumer(active);
            } catch {
              // Ignore errors
            }
            this.#activeConsumers.delete(subscriptionId);
          }
        },
      },
      independent,
    );
  }

  /** Decodes one record. The partition comes from its page: a record has none. */
  #read(topic: string, record: KafkaBatchRecord, partition: number): BatchMessage<unknown> {
    const content = new TextDecoder().decode(record.value ?? new Uint8Array(0));
    return {
      message: this.#serializer.deserialize<unknown>(content),
      metadata: {
        topic,
        messageId: `${partition}:${record.offset}`,
        timestamp: new Date(parseInt(record.timestamp, 10)),
        // Drops a value it cannot decode instead of throwing: one malformed
        // header from a foreign producer must not make its message unreadable.
        headers: normalizeTransportHeaders(record.headers),
      },
    };
  }

  /** Stores a spent message and waits for Kafka's acknowledgement. */
  #publishCopy(topic: string, record: KafkaDeadRecord, isCompressed: boolean): Promise<unknown> {
    if (!this.#producer) return Promise.reject(new Error('KafkaBroker is not connected'));
    return withDeadline(() => this.#sendMessages(topic, [record], isCompressed), {
      timeoutMs: this.#publishTimeoutMs,
      onTimeout: () => this.#publishTimeout(topic),
      timing: resolveProbeTiming(this.#runtime),
    });
  }

  /** Remembers a read of the group admin until it ends; see `#disconnect()`. None of them rejects. */
  async #trackGroupRead<T>(read: Promise<T>): Promise<T> {
    this.#groupReads.add(read);
    try {
      return await read;
    } finally {
      this.#groupReads.delete(read);
    }
  }

  /** Warns at subscribe when failed messages would have nowhere to go. */
  async #warnMissingDeadTopic(topic: string, deadTopic: string): Promise<void> {
    const admin = this.#groupAdmin;
    if (admin === null) return;
    try {
      if (!(await isMissingForGood(admin, deadTopic))) return;
    } catch {
      return; // The admin client cannot tell; a failed copy still reports it.
    }
    this.#logger?.warn(
      `Kafka topic ${JSON.stringify(deadTopic)} does not exist and the cluster does not create topics. ` +
        `A message of ${JSON.stringify(topic)} that keeps failing would hold its partition: create the topic, or set consumerRetry: false`,
    );
  }

  /**
   * Builds the log-once reporter for start-offset setup failures, shared by
   * `subscribe` and `subscribeBatch` so a broken admin read is reported without
   * failing the subscription and without spamming one line per partition.
   *
   * @param topic - The topic whose start offsets are being captured
   * @param groupId - The consumer group being joined
   * @returns A reporter that logs the first failure only
   * @since 0.14.0
   */
  #startOffsetReporter(topic: string, groupId: string): (error: unknown) => void {
    let warned = false;
    return (error: unknown): void => {
      if (warned) return;
      warned = true;
      this.#logger?.warn(
        `Kafka start-offset setup for topic ${JSON.stringify(topic)} (group ${JSON.stringify(
          groupId,
        )}): ${describeError(error)}`,
      );
    };
  }

  /**
   * Waits for a page's first-join decision while heartbeating the group on
   * the page's own `heartbeat()` every {@link FIRST_JOIN_HEARTBEAT_MS}, so a
   * slow decision (a coordinator move, an admin call that hangs to its
   * timeout) does not outlast the session timeout and evict the member. The
   * ticks stop once the decision settles or the consumer is released; a
   * heartbeat that fails (a rebalance) rejects the page, as it does between
   * records.
   *
   * @param decision - The first-join decision; it never rejects
   * @param heartbeat - The page's heartbeat
   * @param isRunning - Reports whether the consumer is still wanted
   * @returns Resolves once the decision has settled
   */
  async #awaitHeartbeating(
    decision: Promise<void>,
    heartbeat: () => Promise<void>,
    isRunning: () => boolean,
  ): Promise<void> {
    let settled = false;
    const done = decision.then(() => {
      settled = true;
    });
    while (!settled && isRunning()) {
      let handle: TimerHandle = undefined;
      const tick = new Promise<void>((resolve) => {
        handle = this.#runtime.setTimeout(resolve, FIRST_JOIN_HEARTBEAT_MS);
      });
      await Promise.race([done, tick]);
      this.#runtime.clearTimeout(handle);
      if (!settled && isRunning()) await heartbeat();
    }
    await done;
  }

  /**
   * Installs the first-join rewind shared by `subscribe` and `subscribeBatch`
   * (V10-5). A fresh group's first assignment starts at the topic's latest
   * offset, so records published between the captured start watermark and the
   * join would never be delivered. On the group's FIRST join only, partitions
   * that are still uncommitted are sought back to the group's minimum start
   * offsets.
   *
   * kafkajs only QUEUES a seek: it takes effect, and is committed, at the
   * next fetch. A page fetched before the decision settles would otherwise
   * be handled and committed past the start offset first, and a consumer
   * that stopped before that next fetch would lose the queued seek and every
   * record between the start offset and the page. So each page awaits the
   * returned decision before it handles or resolves anything, and a page
   * the decision made stale (`isStale()`) returns without resolving: the
   * seek replays it.
   *
   * @param consumer - The consumer to wire, structurally kafkajs's
   * @param topic - The topic this consumer subscribes
   * @param groupId - The consumer group
   * @param readStart - Reads this consumer's captured start watermark
   * @param isRunning - Reports whether this consumer is still wanted
   * @param generation - The broker generation captured at subscribe time
   * @param warn - Receives each setup failure, logging the first only
   * @returns Reads the first-join decision: a promise that settles once the
   *   decision and its seeks are done, already settled before the first join
   *   and when no rewind applies. It never rejects.
   * @since 0.14.0
   */
  #installFirstJoinSeek(
    consumer: {
      on?(
        event: string,
        listener: (event: {
          payload: { memberAssignment: Record<string, number[]> };
        }) => Promise<void>,
      ): unknown;
      seek(options: { topic: string; partition: number; offset: string }): void;
    },
    topic: string,
    groupId: string,
    readStart: () => KafkaStartOffsets | null,
    isRunning: () => boolean,
    generation: number,
    warn: (error: unknown) => void,
  ): () => Promise<void> {
    const startModule = this.#startModule;
    let firstJoin = true;
    let decision: Promise<void> = Promise.resolve();
    const decide = async (memberAssignment: Record<string, number[]>): Promise<void> => {
      const start = readStart();
      if (start === null || !isRunning()) return;
      try {
        // `#captureGroupStart` created it before `run()`, so the first join
        // always finds it; a missing admin fails into the warn below.
        const admin = this.#groupAdmin!;
        const current = await admin.fetchOffsets({ groupId, topics: [topic] });
        let minimum = start;
        if (startModule !== null) {
          const { groups } = await admin.describeGroups([groupId]);
          minimum = minimumStartOffsets(
            start,
            topic,
            groups.flatMap((group) => group.members),
            startModule,
            warn,
          );
        }
        if (!isRunning() || generation !== this.#generation) return;
        const uncommitted = new Set(
          current
            .filter((entry) => entry.topic === topic)
            .flatMap((entry) =>
              entry.partitions.filter((p) => p.offset === '-1').map((p) => p.partition),
            ),
        );
        for (const { partition, offset } of partitionsToSeek(
          memberAssignment[topic] ?? [],
          uncommitted,
          minimum,
        )) {
          consumer.seek({ topic, partition, offset });
        }
      } catch (error) {
        warn(error);
      }
    };
    consumer.on?.(KAFKA_CONSUMER_GROUP_JOIN, async ({ payload }) => {
      if (!firstJoin) return;
      firstJoin = false;
      // Assigned before the first await: kafkajs emits the join before its
      // first fetch, so every page of this consumer sees the pending decision.
      decision = this.#trackGroupRead(decide(payload.memberAssignment));
      await decision;
    });
    return () => decision;
  }

  /** Captures a fresh group’s watermarks before run; never writes committed offsets. */
  async #captureGroupStart(
    topic: string,
    groupId: string,
    warn: (error: unknown) => void,
    generation: number,
  ): Promise<KafkaStartOffsets | null> {
    const factory = this.#factory;
    if (typeof factory?.admin !== 'function' || generation !== this.#generation) return null;
    try {
      if (this.#groupAdmin === null) {
        const created = factory.admin() as IKafkaAdmin;
        this.#groupAdmin = created;
        // A failed connect is forgotten, so the next subscribe tries again
        // instead of every later subscription inheriting one transient failure.
        this.#groupAdminConnect = created.connect().catch((error: unknown) => {
          if (this.#groupAdmin === created) {
            this.#groupAdmin = null;
            this.#groupAdminConnect = null;
          }
          // kafkajs keeps the connection of a client whose connect() failed
          // until disconnect() is called; the read error is what the caller
          // needs, and the release is not waited for.
          void created.disconnect().catch(() => {});
          throw error;
        });
      }
      const admin = this.#groupAdmin;
      await this.#groupAdminConnect;
      if (generation !== this.#generation) return null;
      // On a broker whose group coordinator is not ready yet — the first group
      // on a fresh broker, measured on Kafka 4.0 — this read fails with
      // NOT_COORDINATOR. Returning null then skipped every message published
      // before the join. The watermarks are captured anyway: the first-join
      // step re-reads committed offsets and seeks only partitions still
      // uncommitted, so a group that turns out to be committed seeks nothing.
      let isNew = true;
      try {
        const offsets = await admin.fetchOffsets({ groupId, topics: [topic] });
        isNew = offsets.every((entry) => entry.partitions.every((p) => p.offset === '-1'));
      } catch (error) {
        warn(error);
      }
      if (isNew) {
        if (generation !== this.#generation) return null;
        // A fresh KRaft topic can exist before its leaders are ready for ListOffsets.
        const offsets = await this.#withSubscribeRetry(
          () => admin.fetchTopicOffsets(topic),
          (error) =>
            typeof error === 'object' &&
            error !== null &&
            'retriable' in error &&
            error.retriable === true,
          generation,
        );
        return Object.fromEntries(offsets.map(({ partition, offset }) => [partition, offset]));
      }
    } catch (error) {
      warn(error);
    }
    return null;
  }

  /**
   * Schedules the broker's own restart of a crashed consumer (M101b security
   * audit N2), after the delay kafkajs's restart would use.
   *
   * Called from kafkajs's `restartOnFailure`, which runs only for a retriable
   * crash and only once kafkajs has stopped and disconnected the consumer. A
   * released consumer is not restarted; a release before the timer fires
   * clears it, and one after it fires waits for the restart's
   * {@link ActiveConsumer.started}.
   *
   * @param entry - The crashed consumer's entry
   * @param error - The crash kafkajs reported
   */
  #scheduleRestart(entry: ActiveConsumer, error: Error): void {
    if (!entry.running) return;
    const delay = restartDelay(error, this.#subscribeRetry.initialRetryTime);
    // At most one restart is pending, and it is the one a release clears: a
    // replaced timer left running would start a consumer nothing tracks.
    if (entry.restartTimer !== null) this.#runtime.clearTimeout(entry.restartTimer.handle);
    entry.restartTimer = {
      handle: this.#runtime.setTimeout(() => {
        entry.restartTimer = null;
        entry.run();
      }, delay),
    };
  }

  /**
   * Releases a consumer: cancels a scheduled restart, waits for an in-flight
   * group join to settle — bounded by {@link JOIN_SETTLE_TIMEOUT_MS} — and
   * disconnects it (M101b security audit F3, N1, N2).
   *
   * kafkajs's `stop()` only stops a runner whose join has completed; for one
   * still joining it is a no-op that also DROPS kafkajs's only reference to
   * the runner. Disconnecting then closes the connections, but a join waiting
   * out a backoff holds none and later succeeds — leaving a consumer that runs
   * after shutdown and that nothing can stop. So the consumer is disconnected
   * only once its latest `run()` has settled; when the bound passes first, the
   * disconnect is deferred to that moment and this returns. `disconnect()`,
   * not `stop()`: it also closes the connection.
   *
   * Memoized per consumer: a second call returns the first release, so the
   * consumer is disconnected once however many paths release it.
   *
   * @param consumer - The consumer entry to release
   * @returns Resolves when the consumer is disconnected or the bound passes
   */
  #releaseConsumer(consumer: ActiveConsumer): Promise<void> {
    consumer.release ??= this.#release(consumer);
    return consumer.release;
  }

  /**
   * The single release of a consumer; see {@link KafkaBroker.#releaseConsumer}.
   *
   * @param consumer - The consumer entry to release
   */
  async #release(consumer: ActiveConsumer): Promise<void> {
    consumer.running = false;
    consumer.delivery.stop();
    if (consumer.restartTimer !== null) {
      this.#runtime.clearTimeout(consumer.restartTimer.handle);
      consumer.restartTimer = null;
    }
    const started = consumer.started;
    const disconnect = (): Promise<void> =>
      (consumer.consumer as { disconnect(): Promise<void> }).disconnect();
    let handle: unknown;
    const settled = await Promise.race([
      started.then(() => true),
      new Promise<boolean>((resolve) => {
        handle = this.#runtime.setTimeout(() => resolve(false), JOIN_SETTLE_TIMEOUT_MS);
      }),
    ]);
    this.#runtime.clearTimeout(handle);
    if (!settled) {
      started.then(disconnect).catch(() => {});
      return;
    }
    const disconnected = disconnect();
    // It may reject while the handler is still waited for.
    disconnected.catch(() => {});
    if (await this.#handlerEnded(consumer)) {
      await disconnected;
      return;
    }
    this.#logger?.warn(
      'Kafka stopped waiting for a message handler that is still running; its message stays uncommitted unless the handler ends before the process does',
    );
  }

  /**
   * Waits for the handler a consumer is running, at most
   * {@link HANDLER_RELEASE_TIMEOUT_MS}, or not at all when a stop has already
   * waited for it.
   *
   * @param consumer - The consumer being released
   * @returns Whether no handler is running any more
   */
  async #handlerEnded(consumer: ActiveConsumer): Promise<boolean> {
    const { current } = consumer.delivery;
    if (current === null) return true;
    if (consumer.abandoned) return false;
    let handle: TimerHandle;
    const ended = await Promise.race([
      current.then(
        () => true,
        () => true,
      ),
      new Promise<boolean>((resolve) => {
        handle = this.#runtime.setTimeout(() => resolve(false), HANDLER_RELEASE_TIMEOUT_MS);
      }),
    ]);
    this.#runtime.clearTimeout(handle);
    if (!ended) consumer.delivery.abandon();
    return ended;
  }

  /**
   * Retries subscribe-time operations within the validated {@link KafkaOptions.retry} budget.
   *
   * kafkajs does not retry `UNKNOWN_TOPIC_OR_PARTITION`, and a KRaft broker
   * that auto-creates answers exactly that to the request that creates the
   * topic — so without this a subscription to a topic that did not exist yet
   * died at boot on a broker that would have created it. kafkajs restores the
   * consumer's target topics when that error escapes, so subscribing the same
   * consumer again is safe. Any other error, or the budget running out, is
   * rethrown for the caller to classify.
   *
   * Watermark reads use the same backoff and cancellable wait, retrying only
   * errors with kafkajs's `retriable: true` property.
   *
   * @param operation - The subscribe or watermark read
   * @param shouldRetry - Classifies errors eligible for another attempt
   * @param generation - The connection generation `subscribe()` started in;
   *   a `disconnect()` since then ends the retry
   */
  async #withSubscribeRetry<T>(
    operation: () => Promise<T>,
    shouldRetry: (error: unknown) => boolean,
    generation: number,
  ): Promise<T> {
    const budget = this.#subscribeRetry;
    let delay = budget.initialRetryTime;
    for (let attempt = 0; ; attempt++) {
      try {
        return await operation();
      } catch (err) {
        if (!shouldRetry(err) || attempt >= budget.retries) {
          throw err;
        }
      }
      if (generation !== this.#generation) {
        throw new Error('KafkaBroker was disconnected while subscribing');
      }
      await new Promise<void>((resolve) => {
        const cancel = (): void => {
          this.#runtime.clearTimeout(handle);
          this.#retryWaits.delete(cancel);
          resolve();
        };
        const handle = this.#runtime.setTimeout(cancel, delay);
        this.#retryWaits.add(cancel);
      });
      if (generation !== this.#generation) {
        throw new Error('KafkaBroker was disconnected while subscribing');
      }
      delay = Math.min(delay * budget.multiplier, budget.maxRetryTime);
    }
  }

  /** Subscribes through the header-aware internal path. @internal */
  subscribeWithHeaders<T>(
    topic: string,
    handler: MessageHandler<T>,
    options?: SubscribeOptions,
  ): Promise<ISubscription> {
    return this.subscribe(topic, handler, options);
  }

  /**
   * Sends a request and awaits its single correlated reply.
   *
   * Replies arrive on the shared reply topic ({@link KafkaOptions.replyTopic},
   * default `'messaging.replies'`), which **must exist** — this broker creates
   * no topics; its admin is used only for metadata and group offsets. Either
   * pre-create it or enable `auto.create.topics.enable`; otherwise the
   * underlying producer error surfaces from this call rather than hanging until
   * the timeout.
   *
   * @typeParam TReq - The request payload type
   * @typeParam TRes - The reply payload type
   * @param topic - Destination topic a responder is listening on
   * @param message - The request payload
   * @param options - Reply timeout behavior
   * @returns The reply payload
   * @throws {RequestTimeoutError} When no reply arrives within `timeoutMs`
   * @throws {ReplyInboxUnavailableError} When the reply inbox does not open in time
   * @throws {RemoteHandlerError} When the responder throws
   * @since 0.1.0
   */
  request<TReq, TRes>(topic: string, message: TReq, options?: RequestOptions): Promise<TRes> {
    return this.requestWithHeaders(topic, message, {}, options);
  }

  /** Sends request-reply traffic with framework-owned headers. @internal */
  async requestWithHeaders<TReq, TRes>(
    topic: string,
    message: TReq,
    headers: Readonly<Record<string, string>>,
    options?: RequestOptions,
  ): Promise<TRes> {
    checkMessageTopic(topic);
    return await this.#rr.request<TRes>(topic, message, options, headers);
  }

  /**
   * Registers a responder for a request topic. The handler's resolved value is
   * sent back to the caller, correlated to the originating request.
   *
   * @typeParam TReq - The request payload type
   * @typeParam TRes - The reply payload type
   * @param topic - The request topic to respond on
   * @param handler - Invoked per request; its result is returned to the caller
   * @param options - Consumer group behavior (load-balance competing responders)
   * @returns The active subscription
   * @throws {TypeError} As {@linkcode subscribe}
   * @throws {QueueTopicConflictError} When `queue` already serves another topic
   * @throws {Error} When the application is stopping
   * @since 0.1.0
   */
  async respond<TReq, TRes>(
    topic: string,
    handler: RequestHandler<TReq, TRes>,
    options?: SubscribeOptions,
  ): Promise<ISubscription> {
    this.#checkSubscribe(topic, handler);
    return await this.#registry.open(
      { topic: requestChannel(topic), kind: 'respond', options },
      () =>
        this.#rr.respond(topic, (message, metadata) => handler(message as TReq, metadata), options),
    );
  }
}
