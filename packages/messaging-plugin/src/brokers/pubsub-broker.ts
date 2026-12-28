/**
 * GCP Pub/Sub broker implementation over {@linkcode IPubSubTransport}.
 *
 * Publishes to topics, subscribes through consumer-group subscriptions, and
 * supports request-reply via a shared reply topic with per-instance
 * subscriptions. Topics must pre-exist; the consumer-group subscription
 * ({@linkcode SubscribeOptions.queue}, default `<defaultQueue>.<topic ID>`) is
 * created when absent, and an existing one bound to another topic is refused
 * with {@linkcode PubSubSubscriptionBoundElsewhereError}. A subscription runs
 * at most {@linkcode PubSubOptions.concurrency} handlers at once.
 *
 * The SDK is lazy-loaded through {@linkcode loadPubSubModule} and adapted to
 * the domain port via {@linkcode adaptPubSubModule}, or injected directly as
 * {@linkcode IPubSubTransport}.
 *
 * @module
 */

import type {
  BatchMessageHandler,
  BatchSubscribeOptions,
  ISubscription,
  MessageHandler,
  MessageMetadata,
  PublishOptions,
  RequestHandler,
  RequestOptions,
  SubscribeOptions,
} from '@setu-ts/common';
import type { IRuntimeServices } from '@setu-ts/common';
import {
  checkMessageHandler,
  checkMessageTopic,
  createCachedProbe,
  OptionalDependencyUnavailableError,
  parseBatchSubscribeOptions,
  refuseTopicWildcard,
  resolveProbeTiming,
  withDeadline,
} from '@setu-ts/common';
import { resolvePublishTimeoutMs } from './publish-timeout.ts';
import type { ISerializer } from '../serializers/serializer.ts';
import { checkPubSubOptions, checkTransport } from '../options.ts';
import type { MessageBrokerAdapter } from './message-broker.ts';
import { type GuardedLogger, guardLogger } from './broker-logger.ts';
import { describeError } from './describe-error.ts';
import type { ReplyInbox } from './inbox.ts';
import { REPLY_INBOX_OPEN_TIMEOUT_MS } from './inbox.ts';
import {
  buildTransportHeaders,
  refuseScheduledDelivery,
  validatePublishOptions,
} from './publish-options.ts';
import { resolveConcurrency } from './concurrency.ts';
import { type DrainPhase, HandlerDrain, SHUTDOWN_DRAIN_MS } from './handler-drain.ts';
import {
  type CancellableTiming,
  PubSubDeliveries,
  type PubSubDeliveriesOptions,
} from './pubsub-delivery.ts';
import { classifyPublishFailure } from './pubsub-faults.ts';
import { MAX_ORDERING_KEYS, PubSubOrdering } from './pubsub-ordering.ts';
import { PubSubStream } from './pubsub-stream.ts';
import { requestChannel, RequestReplyCore } from './request-reply-core.ts';
import { SubscriptionRegistry } from './subscription-registry.ts';
import { serializeMessage } from './serialized-message.ts';
import { assertNotCloudflareWorkers } from './cloud-gate.ts';
import {
  PubSubSubscriptionBoundElsewhereError,
  ReplyInboxUnavailableError,
  PublishTimeoutError,
  PubSubTopicMissingError,
} from '../errors.ts';
import { PubSubDeadLetterTopicMissingError } from '../errors.ts';
import { resolvePubSubRetry, type ResolvedConsumerRetry } from './consumer-retry.ts';
import type { ConsumerRetryOptions } from '../interfaces/index.ts';
import { fanOutName, markFanOut, wantsFanOut } from './fan-out.ts';
import { isReplyOutage } from './reply-outage.ts';

/** Optional Pub/Sub subscription creation policy. @since 0.14.1 */
export type PubSubCreateOptions = {
  /** Platform minimum and maximum retry backoff in milliseconds. @since 0.14.0 */
  readonly retryPolicy?: { readonly minimumBackoffMs: number; readonly maximumBackoffMs: number };
  /** Platform dead-letter topic and delivery budget. @since 0.14.0 */
  readonly deadLetterPolicy?: {
    readonly deadLetterTopic: string;
    readonly maxDeliveryAttempts: number;
  };
  /** Retention for an ephemeral consumer, in seconds. @since 0.14.0 */
  readonly messageRetentionSeconds?: number;
  /** Idle expiry for an ephemeral consumer, in seconds. @since 0.14.0 */
  readonly expirationTtlSeconds?: number;
};

/** Optional stream-close notification and create-only configuration. @since 0.14.1 */
export type PubSubOpenOptions = {
  /**
   * Reports an unexpected streaming-pull close.
   * @param error - Closure cause, used only for a fixed error-code diagnostic
   * @returns Nothing
   * @throws Never
   * @since 0.14.0
   */
  readonly onClosed?: (error: unknown) => void;
  /** Applied only when the subscription is created. @since 0.14.0 */
  readonly create?: PubSubCreateOptions;
  /**
   * How many unsettled messages the client may hold; absent leaves the
   * client's own limit. @since 0.15.0
   */
  readonly maxMessages?: number;
};

type PubSubLogger = {
  error: (message: string) => void;
  /**
   * Reports configuration and stream warnings; absent falls back to error.
   * @param message - Value-free warning, with resource names or numeric codes only
   * @returns Nothing
   * @throws Never; diagnostic sink failures are swallowed
   * @since 0.14.0
   */
  warn?: (message: string) => void;
  /**
   * Reports an unavailable least-privilege inspection; absence drops the line.
   * @param message - Resource and required role, without remote error text
   * @returns Nothing
   * @throws Never; diagnostic sink failures are swallowed
   * @since 0.14.0
   */
  info?: (message: string) => void;
};
const PUBSUB_ATTACH_FAILED = Symbol('pubsub-attach-failed');
const PUBSUB_ORDERED = Symbol('pubsub-ordered');
const PUBSUB_PROJECT = Symbol('pubsub-project');

function errorCode(error: unknown): string {
  try {
    const code = (error as { code?: unknown } | null)?.code;
    return typeof code === 'number' && Number.isInteger(code) ? String(code) : 'unknown';
  } catch {
    return 'unknown';
  }
}

/** Default reply topic for request-reply. */
const DEFAULT_REPLY_TOPIC = 'messaging.replies';

/** Default consumer-group subscription-name PREFIX (M101b: `<prefix>.<topic>`). */
const DEFAULT_QUEUE = 'messaging-consumers';

/** The service's subscription-ID length cap (Pub/Sub resource-naming rules). */
const MAX_SUBSCRIPTION_NAME_LENGTH = 255;

/** gRPC `ALREADY_EXISTS`. */
const GRPC_ALREADY_EXISTS = 6;
const PUBSUB_ADMIN_READ_TIMEOUT_MS = 1500;

/** How long `disconnect()` waits for a reply inbox that is retiring. */
const REPLY_INBOX_RETIRE_BOUND_MS = 5_000;

/** What the service removes by itself once this process is gone. */
const PRIVATE_SUBSCRIPTION: PubSubCreateOptions = {
  messageRetentionSeconds: 600,
  expirationTtlSeconds: 86_400,
};

/**
 * How long the client collects acknowledgements before it sends them. A
 * message counts against `maxMessages` until then, so the client's own 100 ms
 * would allow only ten rounds of `concurrency` messages a second.
 */
const ACK_BATCH_MS = 10;

/**
 * Derives the default subscription for a topic: `<defaultQueue>.<topic ID>`
 * (M101b, V8-2).
 *
 * Pub/Sub subscription names are project-global, so one shared default meant
 * a second topic attached to the first topic's subscription. `.` joins (the
 * package's own `rr.req.` convention; Kafka's `:` is illegal in a Pub/Sub ID).
 * Pub/Sub reserves no character, so the parts are NOT recoverable by splitting.
 *
 * The topic's ID is used, never the name as given: a caller may name the
 * topic fully qualified (`projects/p/topics/orders`), and `/` is illegal in a
 * subscription ID — the service answers `INVALID_ARGUMENT` (measured on the
 * emulator), where the pre-M101b fixed default was accepted.
 *
 * @param defaultQueue - The configured prefix
 * @param topic - The subscribed topic, short or fully qualified
 * @returns The per-topic subscription name
 */
function deriveDefaultSubscription(defaultQueue: string, topic: string): string {
  const marker = topic.lastIndexOf('/topics/');
  const topicId =
    topic.startsWith('projects/') && marker !== -1
      ? topic.slice(marker + '/topics/'.length)
      : topic;
  return `${defaultQueue}.${topicId}`;
}

/**
 * Reports whether the fully-qualified topic the service says a subscription is
 * bound to is the topic the caller asked for. The caller may name a topic
 * either short (`orders`, meaning THIS project's) or fully qualified
 * (`projects/p/topics/orders`). Compared exactly: Pub/Sub allows cross-project
 * subscriptions, so a `/topics/orders` suffix alone would accept a subscription
 * bound to another project's same-named topic.
 */
function isSameTopic(boundTopic: string, requestedTopic: string, projectId: string): boolean {
  const expected = requestedTopic.startsWith('projects/')
    ? requestedTopic
    : `projects/${projectId}/topics/${requestedTopic}`;
  return boundTopic === expected;
}

/** The client's receive options this adapter sets. @since 0.15.0 */
export interface PubSubReceiveOptions {
  /** Limits the messages held and not acknowledged. */
  flowControl?: { maxMessages: number };
  /** How long acknowledgements are collected. */
  batching?: { maxMilliseconds: number };
  /** What `close()` does with messages that are still being handled. */
  closeOptions?: { behavior: 'WAIT'; timeout: unknown };
}

/**
 * Declares the constructors used from the real GCP Pub/Sub SDK so the adapter
 * can build a domain port. This is NOT an SDK-shaped structural facade — it
 * names only what the adapter actually uses.
 */
export interface PubSubSdkModule {
  /** Builds the client's own duration type. @since 0.15.0 */
  Duration?: { from(value: { milliseconds: number }): unknown };
  PubSub: new (options: { projectId: string; credentials?: unknown }) => {
    /** Bounded metadata round trip, with retries disabled. */
    getTopics(options: {
      pageSize: number;
      autoPaginate: false;
      gaxOpts: { timeout: number; retry: null };
    }): Promise<unknown>;
    topic(
      topicName: string,
      options?: { messageOrdering?: boolean },
    ): {
      /** Fully qualified SDK resource name. @since 0.14.0 */
      readonly name?: string;
      /**
       * Reads topic metadata under a finite admin-call bound.
       * @param options - Timeout and disabled retry policy
       * @returns SDK metadata tuple
       * @throws On missing topic, authorization or transport failure
       * @since 0.14.0
       */
      getMetadata?(options: { timeout: number; retry: null }): Promise<unknown[]>;
      /**
       * Lists at most one topic subscription.
       * @param options - Pagination bound
       * @returns Subscription tuple
       * @throws On authorization or transport failure
       * @since 0.14.0
       */
      getSubscriptions?(options: {
        pageSize: number;
        autoPaginate: false;
      }): Promise<[unknown[], ...unknown[]]>;
      publishMessage(message: {
        data: Uint8Array;
        attributes?: Record<string, string>;
        orderingKey?: string;
      }): Promise<string>;
      createSubscription(
        subscriptionName: string,
        options?: {
          enableMessageOrdering?: boolean;
          retryPolicy?: {
            minimumBackoff: { seconds: number; nanos: number };
            maximumBackoff: { seconds: number; nanos: number };
          };
          deadLetterPolicy?: { deadLetterTopic: string; maxDeliveryAttempts: number };
          messageRetentionDuration?: { seconds: number };
          expirationPolicy?: { ttl: { seconds: number } };
        },
      ): Promise<unknown[]>;
      /**
       * Resumes a paused ordering key (M106 §3.5). The SDK pauses a key after a
       * failed ORDERED publish and refuses further publishes for it until this
       * is called. Optional so a hand-built module double that does not
       * model ordering still satisfies this type; the real SDK has it.
       */
      resumePublishing?(orderingKey: string): void;
    };
    subscription(
      subscriptionName: string,
      options?: PubSubReceiveOptions,
    ): {
      /** Replaces the receive options of an open subscription. @since 0.15.0 */
      setOptions?(options: PubSubReceiveOptions): void;
      on(
        event: 'message',
        handler: (msg: {
          ack: () => void;
          nack: () => void;
          data: Uint8Array;
          id: string;
          /**
           * The server-assigned publish time, as the SDK delivers it.
           *
           * Typed `Date` rather than `string` (M90d review, read off the
           * locked `@google-cloud/pubsub@6.0.0` `subscriber.d.ts`): the real
           * `Message.publishTime` is a `PreciseDate`, a `Date` subclass, so
           * `Date` is the correct structural supertype and the full SDK
           * `Message` type stays unimported. The previous `string` made the
           * fixture model a value production never sends.
           */
          publishTime?: Date;
          attributes?: Record<string, string>;
          /** Native ordering key. @since 0.14.0 */
          orderingKey?: string;
        }) => void,
      ): void;
      on(event: 'error', handler: (err: unknown) => void): void;
      /**
       * Observes an unexpectedly ended streaming pull.
       * @param event - The close event
       * @param handler - Closure notification
       * @returns Nothing
       * @throws Never
       * @since 0.14.0
       */
      on(event: 'close', handler: (err: unknown) => void): void;
      /**
       * Removes only this adapter's listeners when supported by an injected module.
       * @param event - Listener event
       * @param handler - Registered callback
       * @returns Nothing
       * @throws Never
       * @since 0.14.0
       */
      off?(event: string, handler: (...args: never[]) => void): unknown;
      close(): Promise<void>;
      delete(): Promise<void>;
      /**
       * Reads the subscription's metadata (M101b). The SDK resolves a tuple
       * whose first element is the `google.pubsub.v1.ISubscription`; only its
       * fully-qualified `topic` is read, to refuse attaching to a subscription
       * that is bound to another topic.
       */
      getMetadata(): Promise<
        [
          {
            topic?: string | null;
            retryPolicy?: {
              minimumBackoff?: { seconds?: number | string | null; nanos?: number | null } | null;
              maximumBackoff?: { seconds?: number | string | null; nanos?: number | null } | null;
            } | null;
            deadLetterPolicy?: {
              deadLetterTopic?: string | null;
              maxDeliveryAttempts?: number | null;
            } | null;
          },
          ...unknown[],
        ]
      >;
    };
    close(): Promise<void>;
  };
}

/**
 * Domain port for GCP Pub/Sub operations. The broker depends on this, not the
 * SDK directly.
 */
export interface IPubSubTransport {
  /**
   * Publish bytes to a topic.
   *
   * @param orderingKey - Native Pub/Sub ordering key (M106 §3.3); omitted means
   *   unordered
   */
  publish(
    topic: string,
    bytes: Uint8Array,
    attributes?: Readonly<Record<string, string>>,
    orderingKey?: string,
  ): Promise<void>;
  /**
   * Open a subscription on a topic. Creates the subscription when absent.
   * @param onMessage - Called per delivered message
   */
  open(
    topic: string,
    subscription: string,
    onMessage: (msg: {
      payload: string;
      /** Original wire bytes for a lossless terminal forward. @since 0.14.0 */
      bytes?: Uint8Array;
      ack: () => void;
      nack: () => void;
      attributes?: Readonly<Record<string, string>>;
      /** The platform-assigned message id, when the transport carried one (X28-4). */
      messageId?: string;
      /** The platform-assigned publish time, when the transport carried one (X28-4). */
      timestamp?: Date;
      /** Native ordering key. @since 0.14.0 */
      orderingKey?: string;
    }) => void,
    options?: PubSubOpenOptions,
  ): Promise<IPubSubSubscription>;
  /** Explicitly create a subscription (for RPC inbox). */
  createSubscription(
    topic: string,
    subscription: string,
    options?: PubSubCreateOptions,
  ): Promise<void>;
  /**
   * Inspects a policy target after subscription creation fails.
   * @param topic - Dead-letter topic
   * @returns Whether the topic exists
   * @throws On authorization or transport failure
   * @since 0.14.0
   */
  topicExists?(topic: string): Promise<boolean>;
  /**
   * Inspects retention of newly created dead-letter traffic.
   * @param topic - Dead-letter topic
   * @returns Whether at least one subscription exists
   * @throws On authorization or transport failure
   * @since 0.14.0
   */
  topicHasSubscriptions?(topic: string): Promise<boolean>;
  /** Delete a subscription (for RPC inbox teardown). */
  deleteSubscription(subscription: string): Promise<void>;
  /** Close the client and all subscriptions. */
  close(): Promise<void>;
  /**
   * Reports whether the Pub/Sub backend is reachable (optional, M70c).
   *
   * The real adapter calls getTopics (pageSize 1, no pagination, 1500 ms,
   * no retries): resolved → true, gRPC 14 → false, gRPC 4 → undefined,
   * other numeric codes (including permission/auth failures) → true,
   * no numeric code → false. A transport without a probe reports unknown.
   * Unexpected streaming-pull closure is separately recovered by the broker.
   */
  isHealthy?(): Promise<boolean | undefined>;
}

/** Handle for an open Pub/Sub subscription. */
export interface IPubSubSubscription {
  /** True for creation, false for attachment; unset is treated as attachment. @since 0.14.0 */
  readonly created?: boolean;
  /** Existing policies on attachment; not rewritten by the broker. @since 0.14.0 */
  readonly existing?: Pick<PubSubCreateOptions, 'retryPolicy' | 'deadLetterPolicy'>;
  /**
   * Stops taking messages at once, waits until the ones handed over are
   * settled, and closes the subscription.
   *
   * @param options - `timeoutMs`: gives back what is left when this has passed;
   *   absent gives it back at once
   * @returns Resolves when the subscription is closed
   */
  close(options?: { readonly timeoutMs: number }): Promise<void>;
}

/**
 * Options for GCP Pub/Sub broker.
 */
export interface PubSubOptions {
  /** Consumer retry defaults to platform backoff; false restores immediate nack. @since 0.14.0 */
  consumerRetry?: false | ConsumerRetryOptions;
  /** Pre-existing topic receiving exhausted or non-retryable messages. @since 0.14.0 */
  deadLetterTopic?: string;
  /**
   * How many handlers one subscription runs at once, default 32; a whole
   * number from 1 to 10,000. As many messages are held in this process, or
   * `maxSize` for a batch subscription when that is larger. @since 0.15.0
   */
  concurrency?: number;
  /** Publish bound in ms, default 15000; 0 disables it except terminal dead-letter forwards (always 15000). A timeout may still deliver. @since 0.10.0 */
  publishTimeoutMs?: number;
  /** GCP project ID. Required unless {@link client} is injected. */
  projectId?: string;
  /** Service-account credentials (object or key path). SDK ADC is used when omitted. */
  credentials?: unknown;
  /** Injected transport (bypasses lazy SDK load). */
  client?: IPubSubTransport;
  /**
   * Default consumer-group subscription-name PREFIX (default
   * `'messaging-consumers'`). A subscription with no
   * {@linkcode SubscribeOptions.queue} uses `<defaultQueue>.<topic ID>`, one
   * subscription per topic, because Pub/Sub subscription names are
   * project-global (M101b).
   */
  defaultQueue?: string;
  /** Shared reply topic for request-reply (must pre-exist). */
  replyTopic?: string;
  /**
   * Create the transport's own subscriptions with message ordering enabled
   * (default `false`), required before a native `orderingKey` is delivered in
   * order. Fixed at subscription creation and it costs throughput, so it is
   * opt-in (M106 §3.5). Refused together with {@link client}: an injected
   * transport creates its own subscriptions, so pass the flag to
   * `adaptPubSubModule` instead.
   */
  enableMessageOrdering?: boolean;
  /** Optional logger. */
  logger?: PubSubLogger;
}

/**
 * Lazily load the GCP Pub/Sub SDK.
 *
 * @returns The SDK module
 * @throws {Error} If the package cannot be resolved
 */
export async function loadPubSubModule(): Promise<PubSubSdkModule> {
  try {
    return (await import('@google-cloud/pubsub')) as unknown as PubSubSdkModule;
  } catch (error) {
    throw new OptionalDependencyUnavailableError('@google-cloud/pubsub', {
      requiredBy: '@setu-ts/messaging-plugin',
      cause: error,
    });
  }
}

/** Most `Topic` handles {@linkcode adaptPubSubModule} keeps while idle (M106 audit L3). */
const MAX_CACHED_TOPICS = 1024;

/**
 * Adapts the real GCP Pub/Sub SDK module to the domain port.
 *
 * @param mod - The loaded SDK module
 * @param options - SDK constructor options
 * @returns A domain-shaped transport
 */
export function adaptPubSubModule(
  mod: PubSubSdkModule,
  options: {
    projectId: string;
    credentials?: unknown;
    logger?: PubSubLogger | undefined;
    enableMessageOrdering?: boolean | undefined;
  },
): IPubSubTransport {
  const pubsub = new mod.PubSub({ projectId: options.projectId, credentials: options.credentials });
  const logger = guardLogger(options.logger);
  const duration = (ms: number): { seconds: number; nanos: number } => ({
    seconds: Math.floor(ms / 1000),
    nanos: (ms % 1000) * 1_000_000,
  });
  const createOptions = (create: PubSubCreateOptions = {}) => {
    resolvePubSubRetry({
      consumerRetry: {
        ...(create.retryPolicy === undefined
          ? {}
          : {
              delaysMs: [create.retryPolicy.minimumBackoffMs, create.retryPolicy.maximumBackoffMs],
            }),
        ...(create.deadLetterPolicy === undefined
          ? {}
          : { maxAttempts: create.deadLetterPolicy.maxDeliveryAttempts }),
      },
      ...(create.deadLetterPolicy === undefined
        ? {}
        : { deadLetterTopic: create.deadLetterPolicy.deadLetterTopic }),
    });
    for (const [name, value] of [
      ['messageRetentionSeconds', create.messageRetentionSeconds],
      ['expirationTtlSeconds', create.expirationTtlSeconds],
    ] as const) {
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 1))
        throw new RangeError(`Pub/Sub ${name} must be a positive integer`);
    }
    return {
      ...(options.enableMessageOrdering ? { enableMessageOrdering: true } : {}),
      ...(create.retryPolicy === undefined
        ? {}
        : {
            retryPolicy: {
              minimumBackoff: duration(create.retryPolicy.minimumBackoffMs),
              maximumBackoff: duration(create.retryPolicy.maximumBackoffMs),
            },
          }),
      ...(create.deadLetterPolicy === undefined
        ? {}
        : {
            deadLetterPolicy: {
              ...create.deadLetterPolicy,
              deadLetterTopic:
                pubsub.topic(create.deadLetterPolicy.deadLetterTopic).name ??
                (create.deadLetterPolicy.deadLetterTopic.startsWith('projects/')
                  ? create.deadLetterPolicy.deadLetterTopic
                  : `projects/${options.projectId}/topics/${create.deadLetterPolicy.deadLetterTopic}`),
            },
          }),
      ...(create.messageRetentionSeconds === undefined
        ? {}
        : { messageRetentionDuration: { seconds: create.messageRetentionSeconds } }),
      ...(create.expirationTtlSeconds === undefined
        ? {}
        : { expirationPolicy: { ttl: { seconds: create.expirationTtlSeconds } } }),
    };
  };
  const milliseconds = (
    value: { seconds?: number | string | null; nanos?: number | null } | null | undefined,
  ): number => {
    const seconds = Number(value?.seconds ?? 0);
    const nanos = value?.nanos ?? 0;
    return Number.isInteger(seconds) && Number.isInteger(nanos)
      ? seconds * 1000 + nanos / 1_000_000
      : NaN;
  };

  // M106 §3.5: the SDK keeps its ordered queue per `Topic` OBJECT, so one cached
  // Topic per name is required — building a fresh Topic per publish lets
  // concurrent publishes for one key race.
  //
  // The cache is bounded (M106 audit L3), least-recently-used first, and evicts
  // only a handle with NOTHING in flight: every earlier publish on it has
  // settled, so the next one on a fresh handle cannot overtake it. When every
  // handle is busy the cache runs over the bound until one settles, so it is
  // bounded by the topics in use at once rather than the topics ever named.
  //
  // `idle` holds exactly the cached names with nothing in flight, in recency
  // order (a Map iterates in insertion order), so eviction takes the oldest
  // idle name in O(1) and never walks the busy ones — the busy set is bounded
  // only by the application's concurrency (PR #427 review).
  const topics = new Map<string, { handle: ReturnType<typeof pubsub.topic>; inFlight: number }>();
  const idle = new Set<string>();
  const evictIdle = (): void => {
    for (const name of idle) {
      if (topics.size <= MAX_CACHED_TOPICS) return;
      idle.delete(name);
      topics.delete(name);
    }
  };

  const transport: IPubSubTransport & {
    readonly [PUBSUB_ORDERED]: boolean;
    readonly [PUBSUB_PROJECT]: string;
  } = {
    [PUBSUB_ORDERED]: options.enableMessageOrdering ?? false,
    [PUBSUB_PROJECT]: options.projectId,
    isHealthy: async (): Promise<boolean | undefined> => {
      try {
        await pubsub.getTopics({
          pageSize: 1,
          autoPaginate: false,
          gaxOpts: { timeout: PUBSUB_ADMIN_READ_TIMEOUT_MS, retry: null },
        });
        return true;
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        if (code === 14) return false;
        if (code === 4) return undefined;
        return typeof code === 'number';
      }
    },
    publish: async (
      topic: string,
      bytes: Uint8Array,
      attributes?: Readonly<Record<string, string>>,
      orderingKey?: string,
    ): Promise<void> => {
      let entry = topics.get(topic);
      if (entry === undefined) {
        entry = { handle: pubsub.topic(topic, { messageOrdering: true }), inFlight: 0 };
        topics.set(topic, entry);
      }
      idle.delete(topic); // busy now; re-enters `idle` as most recent once settled
      const { handle } = entry;
      const message = {
        data: bytes,
        ...(attributes ? { attributes: { ...attributes } } : {}),
        ...(orderingKey !== undefined ? { orderingKey } : {}),
      };
      entry.inFlight++;
      try {
        await handle.publishMessage(message);
      } catch (error) {
        // The SDK pauses an ordering key after a failed ORDERED publish and
        // refuses further publishes for it until `resumePublishing`; without
        // this one transient failure blocks that key for the process lifetime.
        if (orderingKey !== undefined) {
          handle.resumePublishing?.(orderingKey);
        }
        throw error;
      } finally {
        entry.inFlight--;
        if (entry.inFlight === 0) idle.add(topic);
        evictIdle();
      }
    },
    open: async (
      topic: string,
      subscription: string,
      onMessage: Parameters<IPubSubTransport['open']>[2],
      openOptions?: PubSubOpenOptions,
    ): Promise<IPubSubSubscription> => {
      const receiveOptions: PubSubReceiveOptions = {
        batching: { maxMilliseconds: ACK_BATCH_MS },
        ...(openOptions?.maxMessages !== undefined && {
          flowControl: { maxMessages: openOptions.maxMessages },
        }),
      };
      const sub = pubsub.subscription(subscription, receiveOptions);

      let created = true;
      let existing: IPubSubSubscription['existing'];
      try {
        const settings = createOptions(openOptions?.create);
        await pubsub
          .topic(topic)
          .createSubscription(
            subscription,
            Object.keys(settings).length === 0 ? undefined : settings,
          );
      } catch (error) {
        if (errorCode(error) !== String(GRPC_ALREADY_EXISTS)) throw error;
        created = false;
        try {
          const [metadata] = await sub.getMetadata();
          const boundTopic = metadata.topic ?? '';
          if (!isSameTopic(boundTopic, topic, options.projectId))
            throw new PubSubSubscriptionBoundElsewhereError(
              subscription,
              boundTopic === '' ? '(unknown)' : boundTopic,
              topic,
            );
          existing = {
            ...(metadata.retryPolicy == null
              ? {}
              : {
                  retryPolicy: {
                    minimumBackoffMs: milliseconds(metadata.retryPolicy.minimumBackoff),
                    maximumBackoffMs: milliseconds(metadata.retryPolicy.maximumBackoff),
                  },
                }),
            ...(metadata.deadLetterPolicy == null
              ? {}
              : {
                  deadLetterPolicy: {
                    deadLetterTopic: metadata.deadLetterPolicy.deadLetterTopic ?? '',
                    maxDeliveryAttempts: metadata.deadLetterPolicy.maxDeliveryAttempts ?? 0,
                  },
                }),
          };
        } catch (attachError) {
          (
            openOptions as
              (PubSubOpenOptions & { readonly [PUBSUB_ATTACH_FAILED]?: () => void }) | undefined
          )?.[PUBSUB_ATTACH_FAILED]?.();
          throw attachError;
        }
      }
      let ownClose = false;
      const onError = (error: unknown): void =>
        logger?.error(`Pub/Sub subscription error (code ${errorCode(error)})`);
      const onClosed = (error: unknown): void => {
        if (!ownClose) openOptions?.onClosed?.(error);
      };
      sub.on('error', onError);
      sub.on('close', onClosed);

      const onRaw = (raw: {
        data: Uint8Array;
        ack(): void;
        nack(): void;
        id: string;
        publishTime?: Date;
        attributes?: Record<string, string>;
        orderingKey?: string;
      }): void => {
        const text = new TextDecoder().decode(raw.data);
        // X28-4: the platform assigns both fields, so the adapter reads them
        // rather than dropping them. Omitted — never assigned `undefined` —
        // when the transport carries none, so `'messageId' in metadata`
        // separates "no id" from "did not look".
        onMessage({
          payload: text,
          bytes: raw.data,
          ack: () => raw.ack(),
          nack: () => raw.nack(),
          attributes: raw.attributes ?? {},
          ...(raw.orderingKey === undefined ? {} : { orderingKey: raw.orderingKey }),
          ...(raw.id !== undefined && raw.id !== '' ? { messageId: raw.id } : {}),
          ...(raw.publishTime !== undefined ? { timestamp: new Date(raw.publishTime) } : {}),
        });
      };
      sub.on('message', onRaw);

      return {
        created,
        ...(existing === undefined ? {} : { existing }),
        close: async (closeOptions) => {
          ownClose = true;
          try {
            // Set only now: the client applies it to a stream that broke, too,
            // and would then report the loss only after the wait.
            if (closeOptions !== undefined && mod.Duration !== undefined) {
              sub.setOptions?.({
                ...receiveOptions,
                closeOptions: {
                  behavior: 'WAIT',
                  timeout: mod.Duration.from({ milliseconds: closeOptions.timeoutMs }),
                },
              });
            }
            await sub.close();
          } finally {
            sub.off?.('message', onRaw);
            sub.off?.('error', onError);
            sub.off?.('close', onClosed);
          }
        },
      };
    },
    topicExists: async (topic) => {
      const handle = pubsub.topic(topic);
      if (handle.getMetadata === undefined)
        throw new TypeError('Pub/Sub topic.getMetadata is unavailable');
      try {
        await handle.getMetadata({ timeout: PUBSUB_ADMIN_READ_TIMEOUT_MS, retry: null });
        return true;
      } catch (error) {
        if (errorCode(error) === '5') return false;
        throw error;
      }
    },
    topicHasSubscriptions: async (topic) => {
      const handle = pubsub.topic(topic);
      if (handle.getSubscriptions === undefined)
        throw new TypeError('Pub/Sub topic.getSubscriptions is unavailable');
      const [subscriptions] = await handle.getSubscriptions({ pageSize: 1, autoPaginate: false });
      return subscriptions.length > 0;
    },
    createSubscription: async (
      topic: string,
      subscription: string,
      create?: PubSubCreateOptions,
    ): Promise<void> => {
      const settings = createOptions(create);
      await pubsub
        .topic(topic)
        .createSubscription(
          subscription,
          Object.keys(settings).length === 0 ? undefined : settings,
        );
    },
    deleteSubscription: async (subscription: string): Promise<void> => {
      const sub = pubsub.subscription(subscription);
      try {
        await sub.delete();
      } catch (error) {
        if (errorCode(error) !== '5') throw error;
      }
    },
    close: async () => {
      await pubsub.close();
    },
  };
  return transport;
}

/**
 * GCP Pub/Sub message broker.
 *
 * @since 0.1.0
 */
export class GcpPubSubBroker implements MessageBrokerAdapter {
  #runtime: IRuntimeServices;
  #serializer: ISerializer;
  #projectId: string;
  #credentials: unknown;
  #injectedClient: IPubSubTransport | undefined;
  #defaultQueue: string;
  #replyTopic: string;
  #enableMessageOrdering: boolean;
  #logger: GuardedLogger | undefined;
  readonly #retry: ResolvedConsumerRetry;
  readonly #deadLetterTopic: string | undefined;
  readonly #concurrency: number;
  readonly #warnings = new Set<string>();
  readonly #registry = new SubscriptionRegistry();
  readonly #streams = new Set<PubSubStream>();
  readonly #running: HandlerDrain;
  /** Phases a stop has already waited for in vain. */
  readonly #abandoned = new Set<DrainPhase>();
  /** How many `disconnect()` calls are running. */
  #disconnecting = 0;
  /** How often this broker was disconnected: a connection still opening then is not kept. */
  #generation = 0;
  #transport: IPubSubTransport | null = null;
  #ready = false;
  #rr: RequestReplyCore;
  #publishTimeoutMs: number;
  #probe: (() => Promise<boolean | undefined>) | null = null;

  constructor(runtime: IRuntimeServices, serializer: ISerializer, options?: PubSubOptions) {
    checkPubSubOptions(options);
    this.#retry = resolvePubSubRetry(options);
    this.#deadLetterTopic = options?.deadLetterTopic;
    this.#publishTimeoutMs = resolvePublishTimeoutMs(options?.publishTimeoutMs);
    this.#concurrency = resolveConcurrency(options?.concurrency, 'GcpPubSubBroker');
    this.#running = new HandlerDrain(runtime);
    this.#runtime = runtime;
    this.#serializer = serializer;
    // Empty is a sentinel for "not supplied", checked in connect(). The plugin's
    // option union already makes a credential-less `'pubsub'` arm a compile
    // error, but this class is exported for standalone construction, where the
    // type system is not in the way — and `new PubSub({ projectId: '' })` fails
    // later with an SDK message that names neither the option nor this broker.
    this.#projectId =
      options?.projectId ??
      (
        options?.client as (IPubSubTransport & { readonly [PUBSUB_PROJECT]?: string }) | undefined
      )?.[PUBSUB_PROJECT] ??
      '';
    this.#credentials = options?.credentials;
    this.#injectedClient = options?.client;
    if (this.#injectedClient !== undefined && options?.enableMessageOrdering !== undefined) {
      // Ordering is fixed when a subscription is created, and an injected
      // transport creates its own — accepting the flag would do nothing.
      throw new RangeError(
        'GcpPubSubBroker: `enableMessageOrdering` has no effect with an injected `client`. ' +
          'Pass it to `adaptPubSubModule` when building the transport instead.',
      );
    }
    this.#defaultQueue = options?.defaultQueue ?? DEFAULT_QUEUE;
    this.#replyTopic = options?.replyTopic ?? DEFAULT_REPLY_TOPIC;
    this.#enableMessageOrdering =
      options?.enableMessageOrdering ??
      (
        options?.client as (IPubSubTransport & { readonly [PUBSUB_ORDERED]?: boolean }) | undefined
      )?.[PUBSUB_ORDERED] ??
      false;
    this.#logger = guardLogger(options?.logger);
    this.#rr = new RequestReplyCore({
      warn: (message) => this.#write(message),
      publish: (topic, message, headers) => this.publishWithHeaders(topic, message, headers ?? {}),
      subscribe: (topic, handler, opts) =>
        this.#consume(topic, opts, {
          phase: 'rest',
          handle: ([item]) => handler(item!.message, item!.metadata),
        }),
      serialize: (message) => serializeMessage(this.#serializer, message),
      now: () => this.#runtime.now(),
      uuid: () => this.#runtime.uuid(),
      setTimeout: (fn, ms) => this.#runtime.setTimeout(fn, ms),
      clearTimeout: (handle) => this.#runtime.clearTimeout(handle),
      isOutage: (error) => isReplyOutage(error, () => this.reachability(), this.#runtime),
      openInbox: (onReply) => this.#openReplyInbox(onReply),
      openTimeoutMs: REPLY_INBOX_OPEN_TIMEOUT_MS,
      inboxName: this.#replyTopic,
    });
  }

  /**
   * Opens the reply inbox on the shared reply topic with a per-instance
   * subscription.
   *
   * On failure after admin creation, compensates by deleting the subscription
   * so a later retry can succeed (B6).
   */
  async #openReplyInbox(onReply: (message: unknown) => void): Promise<ReplyInbox> {
    const transport = this.#transport;
    if (transport === null) {
      throw new Error('GcpPubSubBroker is not connected');
    }

    const inboxSub = `rr-inbox-${this.#runtime.uuid()}`;

    try {
      await transport.createSubscription(this.#replyTopic, inboxSub, PRIVATE_SUBSCRIPTION);
    } catch {
      throw new ReplyInboxUnavailableError(this.#replyTopic);
    }

    const stream = this.#createStream({
      topic: this.#replyTopic,
      queue: inboxSub,
      phase: null,
      label: 'reply inbox',
      owned: true,
      policy: null,
      describeFailure: (error) => `Pub/Sub reply deserialization error: ${describeError(error)}`,
      handle: ([item]) => onReply(item!.message),
      open: (onMessage, onClosed) =>
        transport.open(this.#replyTopic, inboxSub, onMessage, {
          create: PRIVATE_SUBSCRIPTION,
          onClosed,
        }),
    });
    try {
      await stream.start();
    } catch (err) {
      // Compensate: open failed after admin create, delete the subscription
      try {
        await transport.deleteSubscription(inboxSub);
      } catch {
        // Best-effort cleanup; original error is more important.
      }
      throw err;
    }
    return { address: this.#replyTopic, close: () => stream.finish() };
  }

  async connect(): Promise<void> {
    if (this.#ready) return;
    this.#registry.reopen();
    const generation = this.#generation;

    assertNotCloudflareWorkers(this.#runtime, 'GCP Pub/Sub', '@google-cloud/pubsub');

    if (this.#injectedClient !== undefined) {
      checkTransport(this.#injectedClient, 'publish');
      this.#transport = this.#injectedClient;
    } else {
      if (this.#projectId === '') {
        throw new Error(
          'GcpPubSubBroker requires a projectId when no client is injected. ' +
            'Pass `projectId` (or an `IPubSubTransport` as `client`).',
        );
      }
      const mod = await loadPubSubModule();
      if (generation !== this.#generation) {
        throw new Error('GcpPubSubBroker was disconnected while it was connecting');
      }
      this.#transport = adaptPubSubModule(mod, {
        projectId: this.#projectId,
        credentials: this.#credentials,
        logger: this.#logger,
        enableMessageOrdering: this.#enableMessageOrdering,
      });
    }

    const transport = this.#transport;
    if (typeof transport.isHealthy === 'function') {
      this.#probe = createCachedProbe<boolean | undefined>({
        probe: () => transport.isHealthy!(),
        fallback: undefined,
        ttlMs: 5000,
        timeoutMs: 2000,
        ...resolveProbeTiming(this.#runtime),
      });
    }
    this.#ready = true;
    if (this.#retry.retry && this.#deadLetterTopic === undefined)
      this.#warnOnce(
        'unlimited',
        'Pub/Sub failing messages are redelivered without limit until deadLetterTopic is set',
      );
    if (!this.#retry.retry && this.#deadLetterTopic !== undefined)
      this.#warnOnce(
        'dead-letter-unused',
        'Pub/Sub deadLetterTopic is ignored because consumerRetry is false',
      );
    if (this.#enableMessageOrdering && this.#deadLetterTopic !== undefined)
      this.#warnOnce(
        'ordered-dead-letter',
        'Pub/Sub later messages of a failing ordering key also spend delivery attempts and may be dead-lettered; they are held back until any held-back message of that key is redelivered; a later message can run while the failed one still awaits redelivery; order is best effort, including before dead-lettering',
      );
  }

  async disconnect(): Promise<void> {
    this.#generation++;
    this.#disconnecting++;
    try {
      await this.#disconnect();
    } finally {
      this.#disconnecting--;
    }
  }

  async #disconnect(): Promise<void> {
    this.#probe = null;
    const own = [...this.#streams].filter(({ phase }) => phase !== null);
    for (const stream of own) stream.stop(SHUTDOWN_DRAIN_MS);
    const left = await Promise.all(
      (['shared', 'rest'] as const)
        .filter((phase) => !this.#abandoned.has(phase))
        .map((phase) => this.#running.wait(phase, SHUTDOWN_DRAIN_MS)),
    );
    if (left.some((count) => count > 0)) {
      this.#write(
        'Pub/Sub stopped waiting for a message handler that is still running; its message is delivered again',
      );
    }

    // Every subscription is closed even when one close fails; the first
    // failure is rethrown once the transport is closed too.
    const closes = await Promise.allSettled([
      this.#rr.close({ retireBoundMs: REPLY_INBOX_RETIRE_BOUND_MS }),
      ...own.map((stream) => stream.finish()),
    ]);
    this.#streams.clear();
    this.#registry.clear();
    this.#abandoned.clear();

    if (this.#transport) {
      await this.#transport.close();
      this.#transport = null;
    }
    this.#ready = false;
    const failed = closes.find((result) => result.status === 'rejected');
    if (failed !== undefined) throw failed.reason;
  }

  isReady(): boolean {
    return this.#ready;
  }

  /** Waits for running deliveries when the application stops. @internal */
  async drainHandlers(phase: DrainPhase, timeoutMs: number): Promise<number> {
    this.#registry.stop();
    for (const stream of this.#streams) {
      if (stream.phase === phase) stream.stop(timeoutMs);
    }
    const left = await this.#running.wait(phase, timeoutMs);
    if (left > 0) this.#abandoned.add(phase);
    return left;
  }

  /**
   * Tri-state backend reachability (M70c).
   *
   * An unexpectedly closed stream reports unreachable until re-opened.
   * The transport's isHealthy round trip is cached
   * for 5 s and bounded at 2 s. The real adapter uses getTopics: gRPC 14 →
   * false, 4 → undefined, other numeric codes → true, no code → false.
   * An expired bound or an absent transport probe means unknown reachability.
   *
   * @returns `true`/`false`/`undefined` as described
   * @since 0.1.0
   */
  reachability(): Promise<boolean | undefined> {
    if ([...this.#streams].some((stream) => stream.isClosed)) return Promise.resolve(false);
    return this.#probe?.() ?? Promise.resolve(undefined);
  }

  /**
   * Boolean port member (M70c): `false` only when positively unreachable.
   *
   * @returns `true` when reachable or unprobeable, `false` when the
   *   transport reports unreachable
   * @since 0.1.0
   */
  async isHealthy(): Promise<boolean> {
    const reachable = await this.reachability();
    return reachable !== false;
  }

  /**
   * Publishes a payload under the configured acknowledgement bound.
   * @param topic - Destination topic
   * @param message - Payload to serialize
   * @param options - Caller headers, ordering key and de-duplication id
   * @returns Resolves when Pub/Sub acknowledges the publish
   * @throws {PublishTimeoutError} When publishTimeoutMs expires; delivery remains possible
   * @throws {BackendUnavailableError} When Pub/Sub could not be reached and nothing was sent
   * @throws {BackendOutcomeUnknownError} When Pub/Sub was unavailable or did not answer; the
   *   message may be stored
   * @throws {TypeError} When the topic is not non-blank text or the message cannot be serialized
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
   * @internal
   */
  async publishWithHeaders<T>(
    topic: string,
    message: T,
    headers: Readonly<Record<string, string>>,
    options?: PublishOptions,
  ): Promise<void> {
    checkMessageTopic(topic);
    if (!this.#transport) {
      throw new Error('GcpPubSubBroker is not connected');
    }
    const validated = await validatePublishOptions(options);
    // M149 D7: Pub/Sub has no native delayed delivery; refused before the
    // publish, never carried as an attribute.
    refuseScheduledDelivery('pubsub', validated);
    const wireHeaders = buildTransportHeaders(validated, headers);
    const serialized = serializeMessage(this.#serializer, message);
    const bytes = new TextEncoder().encode(serialized);
    const transport = this.#transport;
    try {
      await withDeadline(
        () => transport.publish(topic, bytes, wireHeaders, validated.orderingKey),
        {
          timeoutMs: this.#publishTimeoutMs,
          onTimeout: () =>
            new PublishTimeoutError(
              `Pub/Sub did not acknowledge the message published to ${JSON.stringify(topic)} within ${this.#publishTimeoutMs} ms (publishTimeoutMs); it may still be delivered`,
              { topic, timeoutMs: this.#publishTimeoutMs },
            ),
          timing: resolveProbeTiming(this.#runtime),
        },
      );
    } catch (error) {
      throw classifyPublishFailure(error);
    }
  }

  /**
   * Subscribes to a topic.
   *
   * @throws {Error} When the application is stopping
   */
  async subscribe<T>(
    topic: string,
    handler: MessageHandler<T>,
    options?: SubscribeOptions,
  ): Promise<ISubscription> {
    this.#checkSubscribe(topic, handler);
    return await this.#registry.open({ topic, kind: 'subscribe', options }, () =>
      this.#consume(topic, options, {
        phase: wantsFanOut(options) ? 'rest' : 'shared',
        handle: ([item]) => handler(item!.message as T, item!.metadata),
      }),
    );
  }

  #checkSubscribe(topic: unknown, handler: unknown): void {
    checkMessageTopic(topic);
    checkMessageHandler(handler);
    refuseTopicWildcard('GcpPubSubBroker', topic);
    if (this.#transport === null) throw new Error('GcpPubSubBroker is not connected');
    // Nothing would close a subscription opened while the others are closing.
    if (this.#disconnecting > 0) throw new Error('GcpPubSubBroker disconnected while subscribing');
  }

  /** Opens the subscription of a topic; the caller has checked the arguments. */
  async #consume(
    topic: string,
    options: SubscribeOptions | undefined,
    work: {
      readonly phase: DrainPhase;
      readonly handle: PubSubDeliveriesOptions['handle'];
      readonly batch?: { readonly maxSize: number; readonly maxWaitMs: number };
    },
  ): Promise<ISubscription> {
    const independent = wantsFanOut(options);
    const transport = this.#transport;
    if (transport === null) throw new Error('GcpPubSubBroker is not connected');
    const queue = independent
      ? fanOutName(this.#defaultQueue, this.#runtime.uuid())
      : (options?.queue ?? deriveDefaultSubscription(this.#defaultQueue, topic));
    if (queue.length > MAX_SUBSCRIPTION_NAME_LENGTH)
      throw new Error(
        `Pub/Sub subscription name for topic ${JSON.stringify(topic)} is ${queue.length} characters; the service allows at most ${MAX_SUBSCRIPTION_NAME_LENGTH}. Pass a shorter SubscribeOptions.queue.`,
      );
    const deadLetterTopic = independent || !this.#retry.retry ? undefined : this.#deadLetterTopic;
    const create: PubSubCreateOptions = {
      ...(this.#retry.retry && {
        retryPolicy: {
          minimumBackoffMs: this.#retry.delaysMs[0]!,
          maximumBackoffMs: this.#retry.delaysMs[this.#retry.delaysMs.length - 1]!,
        },
      }),
      ...(independent && PRIVATE_SUBSCRIPTION),
      ...(deadLetterTopic !== undefined && {
        deadLetterPolicy: { deadLetterTopic, maxDeliveryAttempts: this.#retry.maxAttempts },
      }),
    };
    const batched = work.batch !== undefined;
    const stream = this.#createStream({
      topic,
      queue,
      phase: work.phase,
      label: batched ? 'batch subscription' : 'subscription',
      owned: independent,
      policy: this.#retry,
      deadLetterTopic,
      batch: work.batch,
      // A batch spans ordering keys, so it cannot keep an order per key.
      ordering: this.#enableMessageOrdering && !batched ? this.#createOrdering(queue) : undefined,
      describeFailure: () => `Pub/Sub ${batched ? 'batch ' : ''}handler failed`,
      handle: work.handle,
      open: (onMessage, onClosed, timing) =>
        this.#openConsumer(
          transport,
          topic,
          queue,
          onMessage,
          {
            create,
            onClosed,
            maxMessages: Math.max(this.#concurrency, work.batch?.maxSize ?? 0),
          },
          timing,
        ),
    });
    await stream.start();
    return markFanOut({ unsubscribe: () => stream.unsubscribe() }, independent);
  }

  #createOrdering(queue: string): PubSubOrdering {
    return new PubSubOrdering(
      () => this.#runtime.hrtime(),
      () =>
        this.#warnOnce(
          'ordering-evicted:' + queue,
          `Pub/Sub subscription ${JSON.stringify(queue)} holds ${MAX_ORDERING_KEYS} ordering keys; the least recently used was forgotten while its failed message may still be redelivered, so later messages of that key can run out of order`,
        ),
    );
  }

  /** Builds and registers the stream of one subscription; `start()` opens it. */
  #createStream(
    options: Pick<
      PubSubDeliveriesOptions,
      'topic' | 'policy' | 'deadLetterTopic' | 'batch' | 'ordering' | 'describeFailure' | 'handle'
    > & {
      readonly queue: string;
      readonly phase: DrainPhase | null;
      readonly label: string;
      readonly owned: boolean;
      readonly open: (
        onMessage: Parameters<IPubSubTransport['open']>[2],
        onClosed: (error: unknown) => void,
        timing: CancellableTiming['timing'],
      ) => Promise<IPubSubSubscription>;
    },
  ): PubSubStream {
    const transport = this.#transport!;
    const { queue, phase, label, owned, open, ...rules } = options;
    const deliveries = new PubSubDeliveries({
      ...rules,
      clock: this.#runtime,
      concurrency: this.#concurrency,
      deserialize: (payload) => this.#serializer.deserialize(payload),
      forward: (topic, bytes, attributes) => transport.publish(topic, bytes, attributes),
      write: (message) => this.#write(message, 'error'),
      track: (work) => (phase === null ? work : this.#running.track(phase, work)),
    });
    const stream = new PubSubStream({
      phase,
      label,
      owned,
      clock: this.#runtime,
      deliveries,
      open,
      remove: async () => {
        // Best effort: the service removes it by itself after one idle day, so
        // a failed delete never stops the close.
        try {
          await transport.deleteSubscription(queue);
        } catch (error) {
          this.#write(
            `Pub/Sub fan-out subscription ${JSON.stringify(queue)} was not deleted (code ${errorCode(error)}); it expires after one idle day`,
          );
        }
      },
      onEnded: () => this.#streams.delete(stream),
      write: (message) => this.#write(message),
    });
    this.#streams.add(stream);
    return stream;
  }

  /**
   * Subscribes to a topic in batches. Pub/Sub delivers one message per
   * callback, so the broker collects them and calls the handler with `maxSize`
   * messages, or with fewer once `maxWaitMs` has passed. One batch is handled
   * at a time. A resolved handler acknowledges every message of the batch; a
   * failed one fails every message as `subscribe` does. A payload that cannot
   * be read fails alone, while the rest of the batch still runs.
   *
   * A batch spans ordering keys, so it keeps no order per key. When the stream
   * closes, messages still waiting for a batch are delivered again.
   *
   * @typeParam T - The message payload type
   * @param topic - The topic to subscribe to
   * @param handler - The handler to invoke per batch
   * @param options - Batch bounds and consumer-group options
   * @returns The subscription handle
   * @throws {RangeError} When the batch bounds are out of range
   * @throws {TypeError} When the topic or the handler is not valid
   * @throws {Error} When the application is stopping
   * @since 0.14.0
   */
  async subscribeBatch<T>(
    topic: string,
    handler: BatchMessageHandler<T>,
    options?: BatchSubscribeOptions,
  ): Promise<ISubscription> {
    const { maxSize, maxWaitMs } = parseBatchSubscribeOptions(options);
    this.#checkSubscribe(topic, handler);
    return await this.#registry.open({ topic, kind: 'subscribe', options }, () =>
      this.#consume(topic, options, {
        phase: wantsFanOut(options) ? 'rest' : 'shared',
        batch: { maxSize, maxWaitMs },
        handle: (items) => handler(items as Parameters<typeof handler>[0]),
      }),
    );
  }

  #write(message: string, level: 'warn' | 'info' | 'error' = 'warn'): void {
    this.#logger?.[level](message);
  }

  #warnOnce(key: string, message: string, info = false): void {
    if (this.#warnings.has(key)) return;
    this.#warnings.add(key);
    this.#write(message, info ? 'info' : 'warn');
  }

  async #openConsumer(
    transport: IPubSubTransport,
    topic: string,
    queue: string,
    onMessage: Parameters<IPubSubTransport['open']>[2],
    options: PubSubOpenOptions,
    timing: ReturnType<typeof resolveProbeTiming>,
  ): Promise<IPubSubSubscription> {
    const target = options.create?.deadLetterPolicy?.deadLetterTopic;
    let subscription: IPubSubSubscription;
    let attachedFailure = false;
    const context = {
      ...options,
      [PUBSUB_ATTACH_FAILED]: () => {
        attachedFailure = true;
      },
    };
    try {
      subscription = await transport.open(topic, queue, onMessage, context);
    } catch (error) {
      let exists: boolean | undefined;
      if (
        target !== undefined &&
        !attachedFailure &&
        errorCode(error) !== '6' &&
        transport.topicExists !== undefined
      ) {
        try {
          exists = await withDeadline(() => transport.topicExists!(target), {
            timeoutMs: PUBSUB_ADMIN_READ_TIMEOUT_MS,
            onTimeout: () => new Error('Pub/Sub dead-letter topic check timed out'),
            timing,
          });
        } catch {
          /* Preserve the create failure, never the inspection error. */
        }
        if (exists === false) throw new PubSubDeadLetterTopicMissingError(target, error);
      }
      if (!attachedFailure && errorCode(error) === '5')
        throw new PubSubTopicMissingError(
          topic,
          queue,
          error,
          exists === true ? undefined : target,
        );
      throw error;
    }
    if (this.#retry.retry && subscription.created !== true) {
      const expected = options.create;
      const existing = subscription.existing;
      const canonical = (name: string): string =>
        name.startsWith('projects/') ? name : `projects/${this.#projectId}/topics/${name}`;
      if (
        existing === undefined ||
        existing.retryPolicy?.minimumBackoffMs !== expected?.retryPolicy?.minimumBackoffMs ||
        existing.retryPolicy?.maximumBackoffMs !== expected?.retryPolicy?.maximumBackoffMs ||
        existing.deadLetterPolicy?.maxDeliveryAttempts !==
          expected?.deadLetterPolicy?.maxDeliveryAttempts ||
        (existing.deadLetterPolicy?.deadLetterTopic === undefined
          ? undefined
          : canonical(existing.deadLetterPolicy.deadLetterTopic)) !==
          (target === undefined ? undefined : canonical(target))
      ) {
        this.#warnOnce(
          'policy:' + queue,
          `Pub/Sub subscription ${JSON.stringify(queue)} retry policy could not be applied or differs from configuration; existing policies are unchanged`,
        );
      }
    }
    if (
      subscription.created === true &&
      target !== undefined &&
      !this.#warnings.has('target:' + target)
    ) {
      if (transport.topicHasSubscriptions === undefined) {
        this.#warnOnce(
          'target:' + target,
          `Pub/Sub cannot check subscriptions on dead-letter topic ${JSON.stringify(target)}; dead letters are lost unless the topic has a subscription or message retention enabled`,
        );
      } else {
        try {
          const subscribed = await withDeadline(() => transport.topicHasSubscriptions!(target), {
            timeoutMs: PUBSUB_ADMIN_READ_TIMEOUT_MS,
            onTimeout: () => new Error('Pub/Sub dead-letter subscription check timed out'),
            timing,
          });
          if (!subscribed)
            this.#warnOnce(
              'target:' + target,
              `Pub/Sub dead-letter topic ${JSON.stringify(target)} has no subscription; dead letters are lost unless the topic has a subscription or message retention enabled`,
            );
        } catch (error) {
          const permission = errorCode(error) === '7';
          this.#warnOnce(
            'target:' + target,
            permission
              ? `Pub/Sub cannot check dead-letter topic ${JSON.stringify(target)} subscriptions (code 7); grant roles/pubsub.viewer on the topic to run the check; roles/pubsub.subscriber lacks pubsub.topics.get`
              : `Pub/Sub cannot check dead-letter topic ${JSON.stringify(target)} subscriptions (code ${errorCode(error)})`,
            permission,
          );
        }
      }
    }
    return subscription;
  }

  /** Subscribes through the header-aware internal path. @internal */
  subscribeWithHeaders<T>(
    topic: string,
    handler: MessageHandler<T>,
    options?: SubscribeOptions,
  ): Promise<ISubscription> {
    return this.subscribe(topic, handler, options);
  }

  request<TReq, TRes>(topic: string, message: TReq, options?: RequestOptions): Promise<TRes> {
    return this.requestWithHeaders(topic, message, {}, options);
  }

  /** Sends request-reply traffic with framework-owned headers. @internal */
  requestWithHeaders<TReq, TRes>(
    topic: string,
    message: TReq,
    headers: Readonly<Record<string, string>>,
    options?: RequestOptions,
  ): Promise<TRes> {
    return this.#rr.request<TRes>(topic, message, options, headers);
  }

  /**
   * Registers a responder whose result is returned to the requesting caller.
   *
   * @throws {Error} When the application is stopping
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
        this.#rr.respond(
          topic,
          handler as (message: unknown, metadata: MessageMetadata) => unknown | Promise<unknown>,
          options,
        ),
    );
  }
}
