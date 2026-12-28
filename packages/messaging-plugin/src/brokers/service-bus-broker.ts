/**
 * Azure Service Bus broker implementation over {@linkcode IServiceBusTransport}.
 *
 * Publishes to topics, subscribes through named subscriptions, and supports
 * request-reply via a shared reply topic with per-instance subscriptions.
 * Topics and named competing subscriptions must pre-exist. Per-instance
 * fan-out and RPC reply subscriptions are created through the administration
 * client, which requires the `Manage` right.
 *
 * The SDK is lazy-loaded through {@linkcode loadServiceBusModule} and adapted
 * to the domain port via {@linkcode adaptServiceBusModule}, or injected
 * directly as {@linkcode IServiceBusTransport}.
 *
 * @module
 */

import {
  checkMessageHandler,
  checkMessageTopic,
  createCachedProbe,
  BackendOutcomeUnknownError,
  refuseTopicWildcard,
  resolveProbeTiming,
  withDeadline,
  type BatchMessage,
  type BatchMessageHandler,
  type BatchSubscribeOptions,
  type ISubscription,
  type MessageHandler,
  type MessageMetadata,
  type PublishOptions,
  type RequestHandler,
  type RequestOptions,
  type SubscribeOptions,
} from '@setu-ts/common';
import { parseBatchSubscribeOptions } from '@setu-ts/common';
import { chunkBatch } from '@setu-ts/common';
import type { IRuntimeServices, TimerHandle } from '@setu-ts/common';
import { OptionalDependencyUnavailableError } from '@setu-ts/common';
import type { ServiceBusRetryOptions } from '../interfaces/index.ts';
import type { ISerializer } from '../serializers/serializer.ts';
import { checkServiceBusOptions, checkTransport } from '../options.ts';
import type { MessageBrokerAdapter } from './message-broker.ts';
import { normalizeTransportHeaders, type TransportHeaderValue } from './header-normalize.ts';
import {
  buildTransportHeaders,
  scheduledInstant,
  validatePublishOptions,
} from './publish-options.ts';
import { type GuardedLogger, guardLogger } from './broker-logger.ts';
import { describeError } from './describe-error.ts';
import { retryDelay, sharedVerdict, UnreadableMessageError } from './failure-policy.ts';
import type { ReplyInbox } from './inbox.ts';
import {
  type DrainPhase,
  endAfterHandlers,
  HandlerDrain,
  SHUTDOWN_DRAIN_MS,
} from './handler-drain.ts';
import { requestChannel, RequestReplyCore } from './request-reply-core.ts';
import { checkQueueText, SubscriptionRegistry } from './subscription-registry.ts';
import { serializeMessage } from './serialized-message.ts';
import { assertNotCloudflareWorkers } from './cloud-gate.ts';
import { PublishTimeoutError, ReplyInboxUnavailableError } from '../errors.ts';
import { resolvePublishTimeoutMs } from './publish-timeout.ts';
import {
  isServiceBusOutage,
  isServiceBusEntityMissing,
  serviceBusPublishCause,
  resolveServiceBusConcurrency,
} from './service-bus-faults.ts';
import type { ConsumerRetryOptions } from '../interfaces/index.ts';
import { resolveServiceBusRetry, type ResolvedConsumerRetry } from './consumer-retry.ts';
import { fanOutName, markFanOut, SubscriptionNameExistsError, wantsFanOut } from './fan-out.ts';
import { isReplyOutage } from './reply-outage.ts';

/** Default reply topic for request-reply. */
const DEFAULT_REPLY_TOPIC = 'messaging.replies';

/** Default subscription name. */
const DEFAULT_QUEUE = 'messaging-consumers';

const SERVICE_BUS_MIN_AUTO_DELETE_ON_IDLE_MS = 300000;

/** Yield between failed fan-out recovery operations without sharing job retry policy. */
const SERVICE_BUS_RECOVERY_RETRY_MS = 1000;

/** How long a subscribe call waits for the subscription's `maxDeliveryCount`. */
const SERVICE_BUS_INSPECTION_MS = 5000;

/**
 * Bound on one recovery or cleanup call that could otherwise hang a caller, in
 * ms: a fan-out recovery create, the delete after a failed recovery open, the
 * old receiver's close before recovery, the closes of receivers retired by
 * recovery that `unsubscribe()` and `disconnect()` wait for, and the reply inbox
 * cleanup that `disconnect()` waits for.
 */
const SERVICE_BUS_RECOVERY_CALL_MS = 5000;

/** A fan-out recovery administration call that did not answer within its bound. */
class RecoveryCallTimeoutError extends Error {
  /** Read by `errorName`, so the recovery warning names the timeout. */
  readonly code = 'RecoveryCallTimeout';
  constructor(message: string) {
    super(message);
    this.name = 'RecoveryCallTimeoutError';
  }
}

/** Reachability outcome cache lifetime for the broker probe (M90b), in ms. */
const PROBE_TTL_MS = 5000;

/** Per-probe timeout (M90b), in milliseconds. A slower probe counts as unreachable. */
const PROBE_TIMEOUT_MS = 2000;

/**
 * Structural type matching the real SDK's ProcessErrorArgs callback argument
 * (@azure/service-bus).
 */
export interface IServiceBusProcessErrorArgs {
  /** The underlying error. */
  error: Error;
  /** The operation where the error originated. */
  errorSource: 'abandon' | 'complete' | 'processMessageCallback' | 'receive' | 'renewLock';
  /** The entity path for the current receiver. */
  entityPath: string;
  /** The fully qualified namespace for the Service Bus. */
  fullyQualifiedNamespace: string;
  /** The identifier of the client that raised this event. */
  identifier: string;
}

/**
 * Structural receive-options matching the real SDK's SubscribeOptions
 * (@azure/service-bus). The property is autoCompleteMessages, not autoComplete.
 */
export interface IServiceBusSubscribeOptions {
  autoCompleteMessages?: boolean;
  maxConcurrentCalls?: number;
}

/**
 * Structural receiver type carrying the real SDK settlement methods.
 * Settlement belongs to the receiver — NOT the received message.
 */
export interface IServiceBusReceiver {
  subscribe(
    handlers: {
      processMessage: (message: unknown) => Promise<void>;
      processError: (args: IServiceBusProcessErrorArgs) => Promise<void>;
    },
    options?: IServiceBusSubscribeOptions,
  ): { close(): Promise<void> };
  completeMessage(message: unknown): Promise<void>;
  abandonMessage(message: unknown, propertiesToModify?: Record<string, unknown>): Promise<void>;
  /**
   * Moves a terminal delivery into its subscription's dead-letter queue.
   * @param message - Received SDK message
   * @param options - Fixed reason, without exception or payload text
   * @returns Settlement completion
   * @throws On settlement failure
   * @since 0.14.0
   */
  deadLetterMessage?(message: unknown, options: { deadLetterReason: string }): Promise<void>;
  /**
   * Receives up to `maxMessageCount` deliveries in one call, waiting up to
   * `maxWaitTimeInMs` for them (M149 D8). Optional: a minimal receiver that
   * cannot page makes the batch path refuse with a named error rather than
   * guess at a delivery it never asked for.
   * @param maxMessageCount - The most deliveries to receive
   * @param options - The wait bound
   * @returns The received SDK messages, possibly fewer than requested
   * @throws On receive failure
   * @since 0.14.0
   */
  receiveMessages?(
    maxMessageCount: number,
    options?: { maxWaitTimeInMs?: number },
  ): Promise<unknown[]>;
  /**
   * Reads messages without locking or changing them. Optional: without it, an
   * outage a consumer saw is not checked through its receiver.
   * @param maxMessageCount - The most messages to read
   * @param options - Aborts the read
   * @returns The messages, possibly none
   * @throws On a failed read
   * @since 0.15.0
   */
  peekMessages?(
    maxMessageCount: number,
    options?: { abortSignal?: AbortSignal },
  ): Promise<unknown[]>;
  close(): Promise<void>;
}

/**
 * Declares the constructors used from the real Azure Service Bus SDK.
 */
export interface ServiceBusSdkModule {
  /**
   * The SDK's numeric `RetryMode` enum (re-exported by `@azure/service-bus`).
   * The public `ServiceBusRetryOptions.mode` string is translated through
   * this before reaching the SDK — `@azure/core-amqp` compares the value
   * with `===` against its enum, so an untranslated string silently
   * behaves as the SDK default (`Fixed`).
   */
  RetryMode: { readonly Exponential: number; readonly Fixed: number };
  ServiceBusClient: new (
    connectionString: string,
    options?: { retryOptions?: Omit<ServiceBusRetryOptions, 'mode'> & { mode?: number } },
  ) => {
    createSender(queueOrTopicName: string): {
      sendMessages(
        messages: {
          body: unknown;
          applicationProperties?: unknown;
          messageId?: string;
          /**
           * Schedules the message for delivery at this instant (M149 D7):
           * Service Bus holds it and enqueues it at the scheduled time. The
           * real SDK types this `Date | undefined` on `ServiceBusMessage`.
           * @since 0.14.0
           */
          scheduledEnqueueTimeUtc?: Date;
        },
        options?: { abortSignal?: AbortSignal },
      ): Promise<void>;
      close(): Promise<void>;
    };
    createReceiver(queueName: string, options?: unknown): IServiceBusReceiver;
    createReceiver(
      topicName: string,
      subscriptionName: string,
      options?: unknown,
    ): IServiceBusReceiver;
    close(): Promise<void>;
  };
  ServiceBusAdministrationClient: new (connectionString: string) => {
    /**
     * Creates a per-instance RPC or fan-out subscription.
     * @param topicName - Owning topic
     * @param subscriptionName - Unique subscription name
     * @param options - Optional ISO 8601 idle lifetime
     * @returns Creation completion
     * @throws On management failure
     * @since 0.14.0
     */
    createSubscription(
      topicName: string,
      subscriptionName: string,
      options?: { autoDeleteOnIdle?: string },
    ): Promise<unknown>;
    /**
     * Reads a subscription's delivery budget when management rights permit it.
     * @param topic - Topic name
     * @param subscription - Subscription name
     * @returns The configured delivery budget
     * @throws On management failure
     * @since 0.14.0
     */
    getSubscription?(topic: string, subscription: string): Promise<{ maxDeliveryCount?: number }>;
    deleteSubscription(topicName: string, subscriptionName: string): Promise<unknown>;
    /**
     * Reads the namespace's runtime description (M90b). One cheap
     * administration round trip is the only non-mutating call that proves
     * the namespace itself is reachable; optional so a minimal fake module
     * without it degrades to `unknown` reachability rather than a false
     * `down`.
     */
    getNamespaceProperties?(): Promise<unknown>;
  };
}

/**
 * Domain port for Azure Service Bus operations.
 */
export interface IServiceBusTransport {
  /**
   * Send a body to a topic.
   *
   * @param messageId - Native Service Bus message id (M106 §3.3): a repeated id
   *   is de-duplicated only on an entity configured with duplicate detection
   * @param options - `scheduledEnqueueTimeUtc` holds the message back until
   *   the scheduled instant (M149 D7); omitted means deliver now
   */
  send(
    topic: string,
    body: string,
    applicationProperties?: Readonly<Record<string, string>>,
    messageId?: string,
    options?: { abortSignal?: AbortSignal; scheduledEnqueueTimeUtc?: Date },
  ): Promise<void>;
  /**
   * Opens a batch receiver on a topic subscription (M149 D8). Optional: an
   * injected transport without it makes `subscribeBatch` refuse with a named
   * error rather than fall back silently to per-message settlement.
   * @param topic - Owning topic
   * @param subscription - Subscription name
   * @returns The batch receiver
   * @throws On receiver creation failure
   * @since 0.14.0
   */
  openBatch?(topic: string, subscription: string): Promise<IServiceBusBatchReceiver>;
  /**
   * Open a receiver on a topic subscription.
   * @param onMessage - Called per delivered message
   */
  open(
    topic: string,
    subscription: string,
    onMessage: (msg: {
      payload: string;
      ack: () => void;
      nack: () => void;
      applicationProperties?: Readonly<Record<string, string>>;
      /** The platform-assigned message id, when the transport carried one (X28-4). */
      messageId?: string;
      /** The platform-assigned enqueue time, when the transport carried one (X28-4). */
      timestamp?: Date;
      /** Prior deliveries, zero on the first AMQP delivery. @since 0.14.0 */
      deliveryCount?: number;
      /**
       * Dead-letters this delivery using a fixed reason.
       * @param reason - Framework terminal reason
       * @returns Settlement completion
       * @throws On settlement failure
       * @since 0.14.0
       */
      deadLetter?(reason: string): Promise<void>;
    }) => void | Promise<void>,
    options?: {
      maxConcurrentCalls?: number;
      onReceiveError?: (error: unknown, errorSource: string) => void;
    },
  ): Promise<IServiceBusSubscription>;
  /**
   * Creates a per-instance RPC or fan-out subscription; requires Manage rights.
   * @param topic - Owning topic
   * @param subscription - Unique subscription name
   * @param options - Optional idle deletion lifetime
   * @returns Creation completion
   * @throws On management failure, or RangeError for an invalid idle lifetime
   * @since 0.14.0
   */
  createSubscription(
    topic: string,
    subscription: string,
    options?: { readonly autoDeleteOnIdleMs?: number },
  ): Promise<void>;
  /**
   * Reads an existing subscription's delivery budget.
   * @param topic - Topic name
   * @param subscription - Subscription name
   * @returns Optional platform delivery budget
   * @throws On management failure
   * @since 0.14.0
   */
  getSubscription?(topic: string, subscription: string): Promise<{ maxDeliveryCount?: number }>;
  /** Delete a subscription (for RPC inbox teardown). */
  deleteSubscription(topic: string, subscription: string): Promise<void>;
  /** Close the client and all senders/receivers. */
  close(): Promise<void>;
  /**
   * Reports whether the Service Bus namespace is reachable (optional, M70c).
   *
   * The real adapter peeks the namespace via its existing client; a transport
   * without a liveness check omits it and the broker reports `unknown`
   * reachability. The SDK owns streaming-pull reconnection, so the broker
   * issues no reconnect loop of its own.
   *
   * Resolving `undefined` means **could not determine** — the probe itself
   * failed rather than the namespace answering (V5-2). Widened from
   * `Promise<boolean>` in 0.5.1; an implementation that still resolves a
   * plain `boolean` satisfies it unchanged.
   */
  isHealthy?(): Promise<boolean | undefined>;
}

/** Handle for an open Service Bus subscription receiver. */
export interface IServiceBusSubscription {
  /** Close the receiver. */
  close(): Promise<void>;
  /**
   * Takes no further message. The receiver stays open, so that running
   * handlers can still settle theirs; `close()` follows. Without this method,
   * messages that arrive meanwhile are given back, and Service Bus counts each
   * of those deliveries.
   * @returns Resolves when no further message arrives
   * @since 0.15.0
   */
  stop?(): Promise<void>;
  /**
   * Checks that the subscription can be read, without receiving or changing a
   * message.
   * @param options - Aborts the check
   * @returns Resolves when Service Bus answered, also with no message waiting
   * @throws When it did not answer
   * @since 0.15.0
   */
  peek?(options?: { abortSignal?: AbortSignal }): Promise<void>;
}

/**
 * One delivery from a Service Bus batch receiver (M149 D8): the payload,
 * the platform identity, and the settlement members the batch path uses.
 *
 * @since 0.14.1
 */
export interface IServiceBusBatchMessage {
  /** The serialized message body. */
  readonly payload: string;
  /** Normalized application properties, as transport headers. */
  readonly applicationProperties?: Readonly<Record<string, string>>;
  /** The platform-assigned message id, when the receiver carried one. */
  readonly messageId?: string;
  /** The platform-assigned enqueue time, when the receiver carried one. */
  readonly timestamp?: Date;
  /** Prior deliveries, zero on the first AMQP delivery. */
  readonly deliveryCount?: number;
  /**
   * Completes the delivery.
   * @returns Settlement completion
   * @throws On settlement failure
   */
  readonly complete: () => Promise<void>;
  /**
   * Abandons the delivery for redelivery.
   * @returns Settlement completion
   * @throws On settlement failure
   */
  readonly abandon: () => Promise<void>;
  /**
   * Dead-letters the delivery with a fixed reason, when the receiver
   * supports it.
   * @param reason - Framework terminal reason
   * @returns Settlement completion
   * @throws On settlement failure
   */
  readonly deadLetter?: (reason: string) => Promise<void>;
}

/**
 * A batch receiver opened on a topic subscription (M149 D8): pages of up to
 * `maxMessages` deliveries, each waited for up to `maxWaitMs`.
 *
 * @since 0.14.1
 */
export interface IServiceBusBatchReceiver {
  /**
   * Receives up to `maxMessages` deliveries, waiting up to `maxWaitMs` for
   * them; resolves with fewer when the wait expires first.
   * @param maxMessages - The batch ceiling
   * @param maxWaitMs - The wait bound
   * @returns The received deliveries, possibly empty
   * @throws On receive failure
   */
  receive(maxMessages: number, maxWaitMs: number): Promise<IServiceBusBatchMessage[]>;
  /** Close the receiver. */
  close(): Promise<void>;
  /** As {@linkcode IServiceBusSubscription.peek}. */
  peek?(options?: { abortSignal?: AbortSignal }): Promise<void>;
}

/**
 * Options for Azure Service Bus broker.
 */
export interface ServiceBusOptions {
  /** Whole publish bound in ms; 15000 by default, 0 disables it. @since 0.14.0 */
  publishTimeoutMs?: number;
  /** Application receive concurrency, integer 1–1000, default 1. RPC inbox stays at 1. @since 0.14.0 */
  maxConcurrentCalls?: number;
  /** Held consumer retries; false restores immediate abandon. @since 0.14.0 */
  consumerRetry?: false | ConsumerRetryOptions;
  /** Connection string for the Service Bus namespace. Required unless {@link client} is injected. */
  connectionString?: string;
  /**
   * Connection string for the administration client (reply-subscription creation and the
   * `consumerRetry` `maxDeliveryCount` read). Defaults to {@link connectionString}.
   */
  adminConnectionString?: string;
  /** Injected transport (bypasses lazy SDK load). */
  client?: IServiceBusTransport;
  /** Default subscription name. */
  defaultQueue?: string;
  /** Shared reply topic for request-reply (must pre-exist). */
  replyTopic?: string;
  /**
   * SDK retry budget for the data client (M90b / X28-6). Forwarded to
   * `ServiceBusClient` only — the administration client is never given it.
   *
   * @since 0.5.0
   */
  retryOptions?: ServiceBusRetryOptions;
  /**
   * How long a positive data-plane outcome stays authoritative, in ms.
   * Default `5000`. A negative data-plane outcome is retained until a
   * successful publish, a delivery, a positive management probe or a successful peek of an
   * open subscription contradicts it; elapsed time alone does not report a known outage as healthy.
   *
   * Must be a positive integer; a non-finite, fractional, zero or negative
   * value is REFUSED at construction rather than accepted (M95b review).
   * `NaN` — what `Number(env.X)` yields for an unset variable — would
   * otherwise freeze the window so recorded evidence never ages out, and
   * `0` would disable it entirely, reinstating the pre-M95b behaviour. The
   * option has no disable arm by design.
   *
   * @throws {Error} If the value is not a positive integer
   */
  dataPlaneEvidenceMs?: number;
  /** Optional logger. */
  logger?: {
    error: (msg: string) => void;
    warn?: (msg: string) => void;
    info?: (msg: string) => void;
  };
}

/**
 * Statuses that positively establish the namespace is not there.
 *
 * A 404 or a 410 is the management plane telling us the namespace does not
 * exist (or no longer does), which IS a fact about the data plane: there is
 * nothing to publish to. Every other status is a fact about the MANAGEMENT
 * request — see {@linkcode classifyProbeFailure}.
 */
const NAMESPACE_ABSENT_STATUSES: ReadonlySet<number> = new Set([404, 410]);

/**
 * Statuses that prove the namespace answered without proving anything else.
 *
 * A 401/403 is an auth verdict, which means the request reached the namespace
 * and got a considered reply — a send/listen-only credential is not an outage.
 */
const NAMESPACE_ANSWERED_STATUSES: ReadonlySet<number> = new Set([401, 403]);

/**
 * The delivery's dead-letter settlement as a call THROUGH the delivery, never
 * the detached method: an injected, class-based delivery whose `deadLetter`
 * reads `this` would otherwise throw a `TypeError` on the terminal path.
 *
 * @param msg - The delivery, per-message or batch
 * @returns The bound dead-letter call, or `undefined` when the transport has none
 */
function deadLetterOf(msg: {
  readonly deadLetter?: ((reason: string) => Promise<void>) | undefined;
}): ((reason: string) => Promise<void>) | undefined {
  const deadLetter = msg.deadLetter;
  if (deadLetter === undefined) return undefined;
  return (reason) => deadLetter.call(msg, reason);
}

/**
 * A log-safe label for an admin or SDK failure: its code or status, never its
 * message text (remote text stays out of logs).
 */
function errorName(error: unknown): string {
  try {
    const value = error as { code?: unknown; statusCode?: unknown } | null;
    if (typeof value?.code === 'string' && /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(value.code))
      return value.code;
    if (typeof value?.statusCode === 'number' && Number.isInteger(value.statusCode))
      return `status ${value.statusCode}`;
  } catch {
    /* fall through */
  }
  return 'unknown error';
}

/** Whether a delete failed only because the subscription was already gone. */
function alreadyGone(error: unknown): boolean {
  return (
    (error as { statusCode?: unknown } | null)?.statusCode === 404 ||
    isServiceBusEntityMissing(error)
  );
}

/** Whether an admin failure is an authorization refusal (401/403 or an Unauthorized code). */
function unauthorized(error: unknown): boolean {
  try {
    const value = error as { code?: unknown; statusCode?: unknown } | null;
    return (
      value?.statusCode === 401 ||
      value?.statusCode === 403 ||
      (typeof value?.code === 'string' && value.code.startsWith('Unauthorized'))
    );
  } catch {
    return false;
  }
}

/**
 * Retryable administration failures, without reclassifying data-plane send
 * failures: 408, 429 and most 5xx answers, a `RestError` with no numeric status
 * (the HTTP client's wrapper for a request that never got an answer, such as
 * `REQUEST_SEND_ERROR`, `ECONNABORTED`, `ENETDOWN` or a TLS failure), and a
 * recovery call that ran out of time.
 */
function isTransientManagementFailure(error: unknown): boolean {
  if (error instanceof RecoveryCallTimeoutError) return true;
  const failure = error as { name?: unknown; statusCode?: unknown } | null;
  if (failure?.name !== 'RestError') return false;
  const status = failure.statusCode;
  if (typeof status !== 'number') return true;
  return status === 408 || status === 429 || (status >= 500 && status !== 501 && status !== 505);
}

/**
 * Classifies a failed administration probe (M90b, corrected for V5-2).
 *
 * The probe reads the namespace's MANAGEMENT plane to report on its DATA
 * plane, and the two fail independently, so the caught error has to be sorted
 * into three outcomes rather than two. The question each arm answers is not
 * "was this response an error" — every input here is one — but **does this
 * response establish a fact about the DATA plane?**
 *
 * - **`true` — reachable.** {@linkcode NAMESPACE_ANSWERED_STATUSES}: the
 *   namespace answered with an auth verdict, which proves the transport path
 *   is live. A send/listen-only credential is not an outage.
 * - **`false` — down.** {@linkcode NAMESPACE_ABSENT_STATUSES}: the namespace
 *   is not there. This is the only class of answer that positively
 *   establishes the data plane is unavailable.
 * - **`undefined` — cannot determine.** Everything else. Two shapes reach
 *   here and they share one reason. A management-plane status that is neither
 *   of the above — 429 throttling, a 5xx, a 408 — reports on the MANAGEMENT
 *   request, not on the namespace: Azure documents 429 as temporary
 *   throttling or a conflicting management operation, and a data plane
 *   publishing fine throughout is the normal case. And no `statusCode` at all
 *   is a network-layer failure: ECONNRESET, DNS failure, a firewalled or
 *   separately-private-endpointed management plane, and the emulator, which
 *   ships no TLS listener for administration.
 *
 * Reporting `down` for either shape drains a replica whose data plane is
 * publishing 200s — that is V5-2, and the 429 arm is the same defect reached
 * through a status code instead of a socket error. A namespace that is
 * genuinely gone is NOT caught here, and `isReady()` does not catch it
 * either: that member is LIFECYCLE state — set when `connect()` succeeds,
 * cleared only by `disconnect()` — with no liveness input, so a namespace
 * dead for minutes still answers `isReady() === true` in 0 ms (the claimed
 * gate does not exist; corrected M95b). What catches a dead data plane is
 * the broker's data-plane evidence window: a recent publish failure resolves
 * `reachability()` `false`, which the indicator maps to `down`.
 *
 * @param error - The caught probe error
 * @returns `true` reachable, `false` positively absent, `undefined` unknown
 */
function classifyProbeFailure(error: unknown): boolean | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  const statusCode = (error as { statusCode?: unknown }).statusCode;
  if (typeof statusCode !== 'number') {
    return undefined;
  }
  if (NAMESPACE_ANSWERED_STATUSES.has(statusCode)) {
    return true;
  }
  if (NAMESPACE_ABSENT_STATUSES.has(statusCode)) {
    return false;
  }
  return undefined;
}

/**
 * Validates {@linkcode ServiceBusOptions.dataPlaneEvidenceMs} at construction
 * (M95b review), refusing a value outside its domain rather than reading as
 * configured while the window silently misbehaves.
 *
 * The two out-of-domain cases each reinstate a defect this broker exists to
 * close, and both arrive from ordinary configuration. **`NaN`** — what
 * `Number(env.X)` yields for an unset or misspelled variable — makes every
 * `elapsed >= window` comparison `false`, so positive evidence NEVER ages
 * out and one publish at boot pins `reachability()` at its outcome
 * indefinitely. **`0` or negative** discard positive evidence instantly,
 * making an idle recovery depend only on the management probe. The option
 * deliberately has no disable arm.
 *
 * @param value - The configured window, or `undefined` for the default
 * @returns The validated window in ms
 * @throws {Error} If the value is not a finite integer of at least 1 ms
 */
function resolveEvidenceMs(value: number | undefined): number {
  if (value === undefined) {
    return PROBE_TTL_MS;
  }
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(
      `ServiceBusBroker: dataPlaneEvidenceMs must be a positive integer of ` +
        `milliseconds, received ${String(value)}. Omit the option for the ` +
        `default ${PROBE_TTL_MS}ms; there is no value that disables the ` +
        `data-plane evidence window.`,
    );
  }
  return value;
}

/**
 * One open receiver: the subscriber handle that stops delivery, plus the
 * receiver whose AMQP link has to be released. Both need closing — closing only
 * the subscriber leaves the link open until the whole client shuts down.
 */
interface OpenReceiver {
  subHandle: { close(): Promise<void> };
  receiver: IServiceBusReceiver;
}

/**
 * Stops delivery, then releases the receiver's link.
 *
 * The link is released even when stopping delivery rejects: skipping it there
 * would leak exactly the resource this function exists to reclaim.
 *
 * @param entry - The open receiver to close
 */
async function closeReceiver(entry: OpenReceiver): Promise<void> {
  try {
    await entry.subHandle.close();
  } finally {
    await entry.receiver.close();
  }
}

/** The `peek` of a receiver whose SDK has one; the peeked message goes no further. */
function peekOf(receiver: IServiceBusReceiver): Pick<IServiceBusSubscription, 'peek'> {
  if (receiver.peekMessages === undefined) return {};
  return {
    peek: async (options) => {
      await receiver.peekMessages!(1, options);
    },
  };
}

/** One subscription the broker holds, and its receiver while it has one. */
interface HeldSubscription {
  readonly phase: DrainPhase;
  /** Takes no further message and gives back what waits for a retry. */
  readonly stop: () => void;
  readonly close: () => Promise<void>;
  readonly receiver: () => Pick<IServiceBusSubscription, 'peek'> | undefined;
}

/**
 * Lazily load the Azure Service Bus SDK.
 *
 * @returns The SDK module
 * @throws {Error} If the package cannot be resolved
 */
export async function loadServiceBusModule(): Promise<ServiceBusSdkModule> {
  try {
    return (await import('@azure/service-bus')) as unknown as ServiceBusSdkModule;
  } catch (error) {
    throw new OptionalDependencyUnavailableError('@azure/service-bus', {
      requiredBy: '@setu-ts/messaging-plugin',
      cause: error,
    });
  }
}

/**
 * Translates the public `ServiceBusRetryOptions` shape into the SDK's
 * constructor shape: `mode` becomes the numeric `RetryMode` value. Without
 * the translation, `'exponential'` reaches `@azure/core-amqp`'s
 * `calculateDelay`, fails its `=== RetryMode.Exponential` comparison, and
 * silently behaves as fixed delay.
 *
 * @param mod - The loaded SDK module (supplies the enum values)
 * @param retryOptions - The public retry budget
 * @returns The SDK-shaped retry budget
 */
function toSdkRetryOptions(
  mod: ServiceBusSdkModule,
  retryOptions: ServiceBusRetryOptions,
): Omit<ServiceBusRetryOptions, 'mode'> & { mode?: number } {
  return {
    ...retryOptions,
    mode: retryOptions.mode === 'exponential' ? mod.RetryMode.Exponential : mod.RetryMode.Fixed,
  };
}

/**
 * Adapts the real Azure Service Bus SDK module to the domain port.
 *
 * @param mod - The loaded SDK module
 * @param options - SDK constructor options
 * @returns A domain-shaped transport
 */
export function adaptServiceBusModule(
  mod: ServiceBusSdkModule,
  options: {
    connectionString: string;
    adminConnectionString: string;
    logger?: { error: (msg: string) => void } | undefined;
    retryOptions?: ServiceBusRetryOptions | undefined;
  },
): IServiceBusTransport {
  // The retry budget rides the DATA client only: the administration
  // client's pipeline options are a different contract and never receive it.
  const client =
    options.retryOptions !== undefined
      ? new mod.ServiceBusClient(options.connectionString, {
          retryOptions: toSdkRetryOptions(mod, options.retryOptions),
        })
      : new mod.ServiceBusClient(options.connectionString);
  const admin = new mod.ServiceBusAdministrationClient(options.adminConnectionString);
  const logger = guardLogger(options.logger);

  const senders = new Map<string, ReturnType<(typeof client)['createSender']>>();
  // Track multiple receiver handles per key to support duplicate opens
  const receivers = new Map<string, OpenReceiver[]>();
  // Captured once so the probe below needs no assertion and keeps calling
  // through the owner.
  const readNamespace = admin.getNamespaceProperties;

  return {
    send: async (
      topic: string,
      body: string,
      applicationProperties?: Readonly<Record<string, string>>,
      messageId?: string,
      sendOptions?: { abortSignal?: AbortSignal; scheduledEnqueueTimeUtc?: Date },
    ): Promise<void> => {
      let sender = senders.get(topic);
      if (!sender) {
        sender = client.createSender(topic);
        senders.set(topic, sender);
      }
      const message = {
        body,
        ...(applicationProperties !== undefined ? { applicationProperties } : {}),
        ...(messageId !== undefined ? { messageId } : {}),
        // M149 D7: the schedule rides the message itself — Service Bus holds
        // it and enqueues it at the scheduled instant.
        ...(sendOptions?.scheduledEnqueueTimeUtc !== undefined
          ? { scheduledEnqueueTimeUtc: sendOptions.scheduledEnqueueTimeUtc }
          : {}),
      };
      await sender.sendMessages(message, sendOptions);
    },
    open: async (
      topic: string,
      subscription: string,
      onMessage: (msg: {
        payload: string;
        ack: () => void;
        nack: () => void;
        applicationProperties?: Readonly<Record<string, string>>;
        messageId?: string;
        timestamp?: Date;
      }) => void | Promise<void>,
      receiveOptions?: {
        maxConcurrentCalls?: number;
        onReceiveError?: (error: unknown, errorSource: string) => void;
      },
    ): Promise<IServiceBusSubscription> => {
      // Explicit renewal budget protects held consumer retries.
      const receiver = client.createReceiver(topic, subscription, {
        maxAutoLockRenewalDurationInMs: 300000,
      });

      const subHandle = receiver.subscribe(
        {
          processMessage: async (rawMessage) => {
            const msg = rawMessage as {
              body?: unknown;
              // The SDK types this `number | boolean | string | Date | null`.
              applicationProperties?: Readonly<Record<string, TransportHeaderValue>>;
              // The SDK's own field names (X28-4). The real
              // `ServiceBusReceivedMessage` carries both as core properties.
              messageId?: string;
              enqueuedTimeUtc?: Date;
              deliveryCount?: number;
            };
            const body = typeof msg.body === 'string' ? msg.body : String(msg.body ?? '');

            // Create settlement functions that return promises
            // Settlement must await the handler to ensure the callback doesn't resolve before settlement
            const ack = async (): Promise<void> => {
              await receiver.completeMessage(rawMessage);
            };
            const nack = async (): Promise<void> => {
              await receiver.abandonMessage(rawMessage);
            };

            // Await onMessage to ensure handler completes before settlement
            await onMessage({
              payload: body,
              ...(msg.deliveryCount === undefined ? {} : { deliveryCount: msg.deliveryCount }),
              ...(receiver.deadLetterMessage === undefined
                ? {}
                : {
                    deadLetter: (reason: string) =>
                      receiver.deadLetterMessage!(rawMessage, { deadLetterReason: reason }),
                  }),
              ack,
              nack,
              applicationProperties: normalizeTransportHeaders(msg.applicationProperties),
              // X28-4: read the platform identity rather than dropping it;
              // omitted — never `undefined` — when the transport carries none.
              ...(msg.messageId !== undefined ? { messageId: msg.messageId } : {}),
              ...(msg.enqueuedTimeUtc !== undefined ? { timestamp: msg.enqueuedTimeUtc } : {}),
            });
          },
          processError: (args: IServiceBusProcessErrorArgs) =>
            Promise.resolve().then(() => {
              receiveOptions?.onReceiveError?.(args.error, args.errorSource);
              logger?.error(`Service Bus receiver error: ${describeError(args.error)}`);
            }),
        },
        {
          autoCompleteMessages: false,
          ...(receiveOptions?.maxConcurrentCalls === undefined
            ? {}
            : { maxConcurrentCalls: receiveOptions.maxConcurrentCalls }),
        },
      );

      const key = `${topic}/${subscription}`;
      // Track this call's OWN pair. Both halves matter: `subHandle.close()`
      // stops delivery, while `receiver.close()` releases the AMQP link — the
      // receiver used to be dropped on the floor, so every unsubscribe leaked a
      // link until the whole client closed. Identity matters too: popping the
      // last handle closed a SIBLING open's receiver rather than this one's.
      let stopping: Promise<void> | undefined;
      const stop = (): Promise<void> => (stopping ??= subHandle.close());
      const entry: OpenReceiver = { subHandle: { close: stop }, receiver };
      const existing = receivers.get(key) ?? [];
      existing.push(entry);
      receivers.set(key, existing);

      // Await required — the SDK requires async `open` for its type contract.
      await Promise.resolve();

      let closed = false;
      return {
        ...peekOf(receiver),
        stop,
        close: async () => {
          if (closed) return;
          closed = true;
          const handles = receivers.get(key);
          if (handles) {
            const index = handles.indexOf(entry);
            if (index >= 0) handles.splice(index, 1);
            if (handles.length === 0) receivers.delete(key);
          }
          await closeReceiver(entry);
        },
      };
    },
    // Intentionally async: the port returns a promise, and a receiver-creation
    // failure must surface as a rejection, never a synchronous throw (M52b).
    // eslint-disable-next-line require-await
    openBatch: async (topic: string, subscription: string): Promise<IServiceBusBatchReceiver> => {
      // The same explicit renewal budget as the per-message receiver: a held
      // batch retry must survive its lock renewal.
      const receiver = client.createReceiver(topic, subscription, {
        maxAutoLockRenewalDurationInMs: 300000,
      });
      let closed = false;
      return {
        ...peekOf(receiver),
        receive: async (maxMessages: number, maxWaitMs: number) => {
          if (receiver.receiveMessages === undefined) {
            throw new Error(
              'Service Bus receiver does not support receiveMessages; batch consumption is unavailable',
            );
          }
          const received = await receiver.receiveMessages(maxMessages, {
            maxWaitTimeInMs: maxWaitMs,
          });
          return received.map((raw) => {
            const msg = raw as {
              body?: unknown;
              applicationProperties?: Readonly<Record<string, TransportHeaderValue>>;
              messageId?: string;
              enqueuedTimeUtc?: Date;
              deliveryCount?: number;
            };
            const body = typeof msg.body === 'string' ? msg.body : String(msg.body ?? '');
            return {
              payload: body,
              ...(receiver.deadLetterMessage === undefined
                ? {}
                : {
                    deadLetter: (reason: string) =>
                      receiver.deadLetterMessage!(raw, { deadLetterReason: reason }),
                  }),
              complete: () => receiver.completeMessage(raw),
              abandon: () => receiver.abandonMessage(raw),
              applicationProperties: normalizeTransportHeaders(msg.applicationProperties),
              ...(msg.messageId !== undefined ? { messageId: msg.messageId } : {}),
              ...(msg.enqueuedTimeUtc !== undefined ? { timestamp: msg.enqueuedTimeUtc } : {}),
              ...(msg.deliveryCount !== undefined ? { deliveryCount: msg.deliveryCount } : {}),
            };
          });
        },
        close: async () => {
          if (closed) return;
          closed = true;
          await receiver.close();
        },
      };
    },
    createSubscription: async (
      topic: string,
      subscription: string,
      settings?: { readonly autoDeleteOnIdleMs?: number },
    ): Promise<void> => {
      const idle = settings?.autoDeleteOnIdleMs;
      if (idle !== undefined && (!Number.isSafeInteger(idle) || idle < 1))
        throw new RangeError('Service Bus autoDeleteOnIdleMs must be a positive integer');
      try {
        await admin.createSubscription(
          topic,
          subscription,
          settings?.autoDeleteOnIdleMs === undefined
            ? undefined
            : { autoDeleteOnIdle: `PT${settings.autoDeleteOnIdleMs / 1000}S` },
        );
      } catch (error) {
        const failure = error as { name?: unknown; statusCode?: unknown; code?: unknown } | null;
        if (
          failure?.name === 'RestError' &&
          failure.statusCode === 409 &&
          failure.code === 'MessageEntityAlreadyExistsError'
        )
          throw new SubscriptionNameExistsError(error);
        throw error;
      }
    },
    ...(admin.getSubscription === undefined
      ? {}
      : {
          getSubscription: (topic: string, subscription: string) =>
            admin.getSubscription!(topic, subscription),
        }),
    deleteSubscription: async (topic: string, subscription: string): Promise<void> => {
      await admin.deleteSubscription(topic, subscription);
    },
    close: async () => {
      for (const sender of senders.values()) {
        await sender.close();
      }
      senders.clear();
      // Close every open receiver — subscriber handle AND the AMQP link.
      for (const handles of receivers.values()) {
        for (const entry of handles) {
          await closeReceiver(entry);
        }
      }
      receivers.clear();
      await client.close();
    },

    // M90b: the documented production reachability probe, implemented.
    // One cheap administration round trip proves the namespace is
    // reachable; a positively identified 401/403 also counts (the
    // namespace ANSWERED with an auth verdict — a send/listen-only
    // credential is not a network outage), and any other failure is
    // unreachability. Omitted when the module's administration client has
    // no namespace read, so a minimal fake degrades to `unknown` rather
    // than lying `down`. The broker caches and bounds this probe.
    ...(typeof readNamespace === 'function'
      ? {
          isHealthy: async (): Promise<boolean | undefined> => {
            try {
              await readNamespace.call(admin);
              return true;
            } catch (error) {
              return classifyProbeFailure(error);
            }
          },
        }
      : {}),
  };
}

/**
 * Azure Service Bus message broker.
 *
 * @since 0.1.0
 */
export class ServiceBusBroker implements MessageBrokerAdapter {
  #runtime: IRuntimeServices;
  #serializer: ISerializer;
  #connectionString: string;
  #adminConnectionString: string;
  #injectedClient: IServiceBusTransport | undefined;
  #defaultQueue: string;
  #replyTopic: string;
  #logger: GuardedLogger | undefined;
  readonly #retry: ResolvedConsumerRetry;
  readonly #warnings = new Set<string>();
  /** Ends each pending `maxDeliveryCount` read at once; `disconnect` calls them. */
  readonly #inspections = new Map<TimerHandle, () => void>();
  #generation = 0;
  /** How often `disconnect()` ran: a connection still opening then is not kept. */
  #connectStops = 0;
  /** How many `disconnect()` calls are running; a subscribe is refused above 0. */
  #disconnecting = 0;
  #transport: IServiceBusTransport | null = null;
  #ready = false;
  #subscriptions: Map<string, HeldSubscription>;
  readonly #registry = new SubscriptionRegistry();
  readonly #running: HandlerDrain;
  /** Phases a stop has already waited for in vain. */
  readonly #abandoned = new Set<DrainPhase>();
  /** Subscriptions whose receiver reported an error and got no message since. */
  readonly #failing = new Set<string>();
  #rr: RequestReplyCore;
  #replyInbox: { invalidate(): void } | null = null;
  #retryOptions: ServiceBusRetryOptions | undefined;
  readonly #publishTimeoutMs: number;
  readonly #maxConcurrentCalls: number;
  /**
   * Cached, bounded reachability probe (M90b), built once at `connect()`
   * over the resolved transport's `isHealthy`. The broker — not the health
   * endpoint — owns the 5-second cache and the 2-second bound, so polling
   * `/health` cannot turn into broker load, and a hung transport cannot
   * hold a health response past the bound.
   *
   * Tri-state since V5-2: the bound resolves `undefined`, not `false`. A
   * management endpoint too slow to answer within 2 s has told us nothing
   * about the data plane, and reporting `down` there drained replicas that
   * were publishing fine.
   */
  #probe: (() => Promise<boolean | undefined>) | null = null;
  /** The uncached management-probe operation, used to invalidate stale probe results after an outage. */
  #probeSource: (() => Promise<boolean | undefined>) | null = null;
  /**
   * Checks an outage through a subscription, for a service that publishes
   * nothing and whose management endpoint cannot answer. One per outage.
   */
  #peekProbe: (() => Promise<boolean | undefined>) | null = null;
  /**
   * How long a positive data-plane outcome stays authoritative (M99a).
   * A negative outcome stays authoritative until a successful publish, a delivery, a
   * positive management probe or a successful peek contradicts it.
   */
  #evidenceMs: number;
  /**
   * The most recent data-plane outcome (M95b): `at` is a monotonic
   * `runtime.hrtime()` reading. Publishes (including deadlines), receive outages
   * and delivered messages supply evidence. `null` means no authoritative evidence, so
   * `reachability()` falls through to the management probe; a negative record
   * stays authoritative until contradicted. Private state, read only by this
   * broker's own `reachability()`.
   */
  #evidence: { at: number; reachable: boolean } | null = null;

  constructor(runtime: IRuntimeServices, serializer: ISerializer, options?: ServiceBusOptions) {
    checkServiceBusOptions(options);
    this.#retry = resolveServiceBusRetry(options?.consumerRetry);
    this.#publishTimeoutMs = resolvePublishTimeoutMs(options?.publishTimeoutMs);
    this.#maxConcurrentCalls = resolveServiceBusConcurrency(options?.maxConcurrentCalls);
    this.#runtime = runtime;
    this.#running = new HandlerDrain(runtime);
    this.#serializer = serializer;
    this.#connectionString = options?.connectionString ?? '';
    this.#adminConnectionString = options?.adminConnectionString ?? options?.connectionString ?? '';
    this.#injectedClient = options?.client;
    this.#defaultQueue = options?.defaultQueue ?? DEFAULT_QUEUE;
    checkQueueText(this.#defaultQueue, 'defaultQueue');
    this.#replyTopic = options?.replyTopic ?? DEFAULT_REPLY_TOPIC;
    this.#logger = guardLogger(options?.logger);
    this.#retryOptions = options?.retryOptions;
    this.#evidenceMs = resolveEvidenceMs(options?.dataPlaneEvidenceMs);
    this.#subscriptions = new Map();
    this.#rr = new RequestReplyCore({
      warn: (message) => this.#write(message),
      publish: (topic, message, headers) => this.publishWithHeaders(topic, message, headers ?? {}),
      subscribe: (topic, handler, opts) => this.#consume(topic, handler, opts, 'rest'),
      serialize: (message) => serializeMessage(this.#serializer, message),
      now: () => this.#runtime.now(),
      uuid: () => this.#runtime.uuid(),
      setTimeout: (fn, ms) => this.#runtime.setTimeout(fn, ms),
      clearTimeout: (handle) => this.#runtime.clearTimeout(handle),
      isOutage: (error) => isReplyOutage(error, () => this.reachability(), this.#runtime),
      openInbox: (onReply) => this.#openReplyInbox(onReply),
    });
  }

  /**
   * Opens the reply inbox on the shared reply topic with a per-instance
   * subscription created through the administration client.
   *
   * On failure after admin creation, compensates by deleting the subscription
   * so a later retry can succeed (B6). A confirmed missing-entity receive
   * retires this inbox's cache entry. Cleanup always uses its original transport.
   */
  async #openReplyInbox(onReply: (message: unknown) => void): Promise<ReplyInbox> {
    const transport = this.#transport;
    if (transport === null) throw new Error('ServiceBusBroker is not connected');
    const generation = this.#generation;
    const inboxSub = `rr-inbox-${this.#runtime.uuid()}`;
    let retired = false;
    let created = false;
    let subscription: IServiceBusSubscription | undefined;
    let closing: Promise<void> | undefined;
    const current = (): boolean =>
      !retired && generation === this.#generation && transport === this.#transport;
    const owner = {
      invalidate: (): void => {
        if (!current() || this.#replyInbox !== owner) return;
        retired = true;
        this.#replyInbox = null;
        this.#rr.invalidateInbox(onReply);
      },
    };
    this.#replyInbox = owner;
    const close = (): Promise<void> => {
      if (closing !== undefined) return closing;
      retired = true;
      if (this.#replyInbox === owner) this.#replyInbox = null;
      closing = (async () => {
        let failed = false;
        let failure: unknown;
        try {
          await subscription?.close();
        } catch (error) {
          failed = true;
          failure = error;
        }
        if (created) {
          created = false;
          try {
            await transport.deleteSubscription(this.#replyTopic, inboxSub);
          } catch (error) {
            if (!failed) {
              failed = true;
              failure = error;
            }
          }
        }
        if (failed) throw failure;
      })();
      return closing;
    };
    try {
      try {
        await transport.createSubscription(this.#replyTopic, inboxSub, {
          autoDeleteOnIdleMs: SERVICE_BUS_MIN_AUTO_DELETE_ON_IDLE_MS,
        });
        created = true;
      } catch {
        throw new ReplyInboxUnavailableError(this.#replyTopic);
      }
      if (!current()) throw new Error('ServiceBusBroker disconnected while opening reply inbox');
      subscription = await transport.open(
        this.#replyTopic,
        inboxSub,
        async (msg) => {
          if (!current()) return;
          this.#recordDataPlaneOutcome(true);
          try {
            onReply(this.#read(msg.payload));
            await msg.ack();
          } catch (err) {
            this.#write(`Service Bus reply deserialization error: ${describeError(err)}`, 'error');
            await msg.nack();
          }
        },
        {
          onReceiveError: (error, source) => {
            if (!current()) return;
            if (source === 'receive' && isServiceBusEntityMissing(error)) owner.invalidate();
            else this.#onReceiveError(error, source);
          },
        },
      );
      if (generation !== this.#generation || transport !== this.#transport)
        throw new Error('ServiceBusBroker disconnected while opening reply inbox');
      return { address: this.#replyTopic, close };
    } catch (error) {
      await close().catch(() => {});
      throw error;
    }
  }

  async connect(): Promise<void> {
    if (this.#ready) return;
    this.#registry.reopen();
    const connectStops = this.#connectStops;

    assertNotCloudflareWorkers(this.#runtime, 'Azure Service Bus', '@azure/service-bus');

    if (this.#injectedClient !== undefined) {
      checkTransport(this.#injectedClient, 'send');
      this.#generation++;
      this.#transport = this.#injectedClient;
    } else {
      if (this.#connectionString === '') {
        throw new Error(
          'ServiceBusBroker requires a connectionString when no client is injected. ' +
            'Pass `connectionString` (or an `IServiceBusTransport` as `client`).',
        );
      }
      const mod = await loadServiceBusModule();
      if (connectStops !== this.#connectStops) {
        throw new Error('ServiceBusBroker was disconnected while it was connecting');
      }
      this.#transport = adaptServiceBusModule(mod, {
        connectionString: this.#connectionString,
        adminConnectionString: this.#adminConnectionString,
        logger: this.#logger,
        retryOptions: this.#retryOptions,
      });
    }

    const transport = this.#transport;
    if (transport !== null && typeof transport.isHealthy === 'function') {
      const isHealthy = transport.isHealthy;
      // Bound call: a transport's `isHealthy` may read instance state.
      this.#probeSource = () => isHealthy.call(transport);
      this.#probe = this.#createManagementProbe();
    }

    this.#ready = true;
  }

  async disconnect(): Promise<void> {
    this.#connectStops++;
    this.#disconnecting++;
    try {
      await this.#closeAll();
    } finally {
      this.#disconnecting--;
    }
  }

  async #closeAll(): Promise<void> {
    for (const subscription of this.#subscriptions.values()) subscription.stop();
    const left = await Promise.all(
      (['shared', 'rest'] as const)
        .filter((phase) => !this.#abandoned.has(phase))
        .map((phase) => this.#running.wait(phase, SHUTDOWN_DRAIN_MS)),
    );
    if (left.some((count) => count > 0)) {
      this.#write(
        'Service Bus stopped waiting for a message handler that is still running; its message is delivered again once its lock expires',
      );
    }
    this.#generation++;
    await this.#rr.close({ retireBoundMs: SERVICE_BUS_RECOVERY_CALL_MS });

    // A subscribe call still reading `maxDeliveryCount` stops waiting now.
    for (const cancel of [...this.#inspections.values()]) cancel();

    // Every subscription is closed even when one close fails; the first
    // failure is rethrown once the transport is closed too.
    const closes = await Promise.allSettled(
      [...this.#subscriptions.values()].map((sub) => sub.close()),
    );
    this.#subscriptions.clear();
    this.#registry.clear();
    this.#abandoned.clear();
    this.#failing.clear();

    if (this.#transport) {
      await this.#transport.close();
      this.#transport = null;
      // A request made while disconnect drained may have opened and cached an
      // inbox on the transport just closed; drop it so reconnect opens anew.
      this.#rr.discardInbox();
      // Drop the cached probe WITH the transport (M90b): a surviving probe
      // would serve the stale cached outcome within its TTL and then fire
      // real I/O against the closed client. Post-close `reachability()`
      // answers `undefined` — not known down (M70c), never stale `true`.
      this.#probe = null;
      this.#probeSource = null;
      this.#peekProbe = null;
      // The evidence window shares the probe's fate (M95b): a surviving
      // outcome would serve stale `true` for a client that no longer exists.
      this.#evidence = null;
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
    this.#running.stopOpening(phase);
    for (const subscription of this.#subscriptions.values()) {
      if (subscription.phase === phase) subscription.stop();
    }
    const left = await this.#running.wait(phase, timeoutMs);
    if (left > 0) this.#abandoned.add(phase);
    return left;
  }

  /**
   * Tri-state backend reachability (M70c, bounded in M90b; evidence-first
   * in M95b; a negative outcome answers at once in M101a).
   *
   * The evidence is consulted FIRST: a data-plane outcome —
   * a successful publish or delivery, a publish outage or deadline, or a receive
   * outage, recorded at zero extra round trips — answers directly, because the thing reported on should be the
   * plane the application actually uses. Positive evidence expires after
   * {@linkcode ServiceBusOptions.dataPlaneEvidenceMs}; negative evidence is
   * retained until contradicted.
   *
   * A retained negative outcome returns `false` WITHOUT waiting for the
   * management probe (V8-1): the probe is started in the background, and only
   * when it settles `true` — or, failing that, when one of the broker's open
   * subscriptions can be peeked — is the outcome cleared, so the NEXT read, not
   * this one, answers through the probe again. Awaiting it here was a race the
   * caller lost: the `messaging` indicator bounds this call with the same 2 s
   * the probe is bounded with, so a probe that could not reach the namespace
   * timed the indicator out first and the indicator reported `up`.
   *
   * With no authoritative evidence the management probe answers exactly as it
   * did before M95b: the probe delegates to the transport's `isHealthy?()` —
   * the real adapter reads the namespace through the administration client —
   * through the broker's own cached probe (5 s TTL, 2 s bound), so repeated
   * health polls cost at most one round trip per TTL and a hung transport
   * cannot hold a caller past the bound. `true`/`false` from the evidence or
   * the probe, `undefined` when neither has an answer (a minimal fake, an idle
   * broker) — the indicator then reports `reachable: 'unknown'`.
   *
   * @returns `true`/`false`/`undefined` as described
   * @since 0.1.0
   */
  async reachability(): Promise<boolean | undefined> {
    const evidence = this.#dataPlaneEvidence();
    if (evidence === true) {
      return evidence;
    }
    const probe = this.#probe;
    if (evidence === false) {
      this.#clearNegativeOutcomeInBackground(probe);
      return false;
    }
    return probe === null ? undefined : await probe();
  }

  /**
   * Starts the management probe without awaiting it, then the peek if that did
   * not answer `true`, clearing the retained negative outcome only if one did.
   *
   * Each probe is the cached, coalesced one, so repeated reads during an
   * outage share one in-flight probe rather than stacking them, and it never
   * rejects. The clear is skipped when the probe is no longer current: a
   * `disconnect()` drops it, and every newly recorded failure rebuilds it —
   * so a late `true` can never erase a failure recorded after it started.
   * The evidence record must also still be current, preserving newer publish
   * or delivery evidence even when the probe itself has not changed.
   */
  #clearNegativeOutcomeInBackground(probe: (() => Promise<boolean | undefined>) | null): void {
    const negative = this.#evidence;
    const peek = this.#peekProbe;
    void (async () => {
      const reachable = (await probe?.()) === true || (await peek?.()) === true;
      if (reachable && this.#probe === probe && this.#evidence === negative) {
        this.#evidence = null;
      }
    })();
  }

  /** Creates one bounded, cached management-plane probe from the current transport. */
  #createManagementProbe(): (() => Promise<boolean | undefined>) | null {
    return this.#probeSource === null ? null : this.#createProbe(this.#probeSource);
  }

  /**
   * Creates one bounded, cached probe that peeks the subscription that saw the
   * outage, or any open one when that is gone. Without one it cannot answer.
   */
  #createPeekProbe(subscriptionId: string | undefined): () => Promise<boolean | undefined> {
    return this.#createProbe(async () => {
      const held = [...this.#subscriptions.values()];
      const own =
        subscriptionId === undefined ? undefined : this.#subscriptions.get(subscriptionId);
      const receiver = [own, ...held]
        .map((subscription) => subscription?.receiver())
        .find((candidate) => candidate?.peek !== undefined);
      if (receiver === undefined) return undefined;
      await withDeadline((abortSignal) => receiver.peek!({ abortSignal }), {
        timeoutMs: PROBE_TIMEOUT_MS,
        onTimeout: () => new Error('Service Bus did not answer a peek'),
        timing: resolveProbeTiming(this.#runtime),
      });
      return true;
    });
  }

  #createProbe(source: () => Promise<boolean | undefined>): () => Promise<boolean | undefined> {
    return createCachedProbe<boolean | undefined>({
      probe: source,
      // A probe that times out or rejects has not reached the namespace, so
      // it cannot report on it. `false` — the helper's default, and correct
      // for a probe that reads the backend directly — is wrong here (V5-2).
      fallback: undefined,
      ttlMs: PROBE_TTL_MS,
      timeoutMs: PROBE_TIMEOUT_MS,
      hrtime: this.#runtime.hrtime.bind(this.#runtime),
      setTimer: (fn, ms) => this.#runtime.setTimeout(fn, ms),
      clearTimer: (handle) => this.#runtime.clearTimeout(handle),
    });
  }

  /**
   * Reads authoritative data-plane evidence. A negative result is retained
   * until a successful publish, a delivery, a positive management probe or a
   * successful peek contradicts it; elapsed time does not heal an outage. A positive result expires after
   * {@linkcode ServiceBusOptions.dataPlaneEvidenceMs}, then falls through to
   * the management probe.
   */
  #dataPlaneEvidence(): boolean | undefined {
    const recorded = this.#evidence;
    if (recorded === null) {
      return undefined;
    }
    if (!recorded.reachable) {
      return false;
    }
    // Strictly-within-the-window is authoritative — the same half-open
    // interval the management probe's TTL uses, so the two signals age on
    // one convention rather than disagreeing at the exact boundary.
    if (this.#runtime.hrtime() - recorded.at >= this.#evidenceMs) {
      this.#evidence = null;
      return undefined;
    }
    return true;
  }

  /**
   * Records a send outcome, a receive outage or a delivered message. Publish
   * failures before entering the transport carry no data-plane evidence.
   */
  #recordDataPlaneOutcome(reachable: boolean, subscriptionId?: string): void {
    this.#evidence = { at: this.#runtime.hrtime(), reachable };
    if (!reachable) {
      // A positive cached management answer from before the data-plane outage
      // cannot contradict the outage. Rebuild the cache so the next check
      // asks the management plane anew.
      this.#probe = this.#createManagementProbe();
      this.#peekProbe = this.#createPeekProbe(subscriptionId);
    }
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

  publish<T>(topic: string, message: T, options?: PublishOptions): Promise<void> {
    return this.publishWithHeaders(topic, message, {}, options);
  }

  /** Publishes a message with framework-owned transport headers. @internal */
  async publishWithHeaders<T>(
    topic: string,
    message: T,
    headers: Readonly<Record<string, string>>,
    options?: PublishOptions,
  ): Promise<void> {
    checkMessageTopic(topic);
    if (!this.#transport) {
      throw new Error('ServiceBusBroker is not connected');
    }
    const transport = this.#transport;
    const generation = this.#generation;
    const replyInbox = this.#replyInbox;
    const validated = await validatePublishOptions(options);
    if (generation !== this.#generation || transport !== this.#transport)
      throw new Error('ServiceBusBroker is not connected');
    const wireHeaders = buildTransportHeaders(validated, headers);
    const serialized = serializeMessage(this.#serializer, message);
    // M149 D7: Service Bus holds the message and enqueues it at the scheduled
    // instant. The instant comes from the RUNTIME clock — never `Date.now()` —
    // so an injected clock decides it, and one past the latest `Date` instant
    // is refused by name before the transport is touched.
    const scheduledEnqueueTimeUtc =
      validated.delayMs === undefined
        ? undefined
        : scheduledInstant('ServiceBusBroker', this.#runtime.now(), validated.delayMs);
    try {
      await withDeadline(
        (signal) =>
          transport.send(topic, serialized, wireHeaders, validated.deduplicationId, {
            abortSignal: signal,
            ...(scheduledEnqueueTimeUtc === undefined ? {} : { scheduledEnqueueTimeUtc }),
          }),
        {
          timeoutMs: this.#publishTimeoutMs,
          onTimeout: () =>
            new PublishTimeoutError(
              `Service Bus publish to ${JSON.stringify(topic)} exceeded ${this.#publishTimeoutMs}ms`,
              { topic, timeoutMs: this.#publishTimeoutMs },
            ),
          timing: resolveProbeTiming(this.#runtime),
        },
      );
    } catch (error) {
      if (
        generation === this.#generation &&
        transport === this.#transport &&
        topic === this.#replyTopic &&
        isServiceBusEntityMissing(error)
      )
        replyInbox?.invalidate();
      // M95b: narrowed by ORIGIN — the guard and the serializer above threw
      // before the transport was reached and say nothing about the network;
      // only a send rejection is offered to the evidence predicate.
      if (error instanceof PublishTimeoutError || isServiceBusOutage(error)) {
        if (generation === this.#generation && transport === this.#transport)
          this.#recordDataPlaneOutcome(false);
        if (!(error instanceof PublishTimeoutError))
          throw new BackendOutcomeUnknownError('messaging-plugin: service-bus publish', {
            cause: serviceBusPublishCause(error),
          });
      }
      throw error;
    }
    if (generation === this.#generation && transport === this.#transport)
      this.#recordDataPlaneOutcome(true);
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
      this.#consume(topic, handler, options, wantsFanOut(options) ? 'rest' : 'shared'),
    );
  }

  /** Refuses invalid arguments, and a subscription nothing would close. */
  #checkSubscribe(topic: unknown, handler: unknown): void {
    checkMessageTopic(topic);
    checkMessageHandler(handler);
    refuseTopicWildcard('ServiceBusBroker', topic);
    this.#connectedTransport();
  }

  #connectedTransport(): IServiceBusTransport {
    if (this.#transport === null) throw new Error('ServiceBusBroker is not connected');
    // The transport is still set while `disconnect()` closes what it has seen;
    // nothing would close a subscription opened now.
    if (this.#disconnecting > 0) throw new Error('ServiceBusBroker disconnected while subscribing');
    return this.#transport;
  }

  /** Opens the subscription of a topic; the caller has checked the arguments. */
  async #consume<T>(
    topic: string,
    handler: MessageHandler<T>,
    options: SubscribeOptions | undefined,
    phase: DrainPhase,
  ): Promise<ISubscription> {
    const independent = wantsFanOut(options);
    const transport = this.#connectedTransport();
    const generation = this.#generation;
    const subscriptionId = this.#runtime.uuid();
    let queue = independent
      ? fanOutName(this.#defaultQueue, this.#runtime.uuid(), true)
      : (options?.queue ?? this.#defaultQueue);
    let ended = false;
    let stopped = false;
    let created = false;
    let current: IServiceBusSubscription | undefined;
    let receiverGeneration = 0;
    let cancelRecovery: (() => void) | undefined;
    const retirements = new Set<Promise<void>>();
    const active = (): boolean =>
      !ended && generation === this.#generation && transport === this.#transport;
    const running = new HandlerDrain(this.#runtime);
    const track = (work: Promise<unknown>): Promise<unknown> =>
      this.#running.track(phase, running.track(phase, work));
    const stop = (): void => {
      if (stopped) return;
      stopped = true;
      cancelRecovery?.();
      // Closing reports what this ran into, once the handlers have finished.
      current?.stop?.().catch(() => {});
      for (const cancel of [...holds]) void track(cancel());
    };
    const retire = (sub: IServiceBusSubscription | undefined): Promise<void> => {
      const work = Promise.resolve().then(() => sub?.close());
      retirements.add(work);
      void work.then(
        () => retirements.delete(work),
        // A close that fails during a stop stays, so that the stop reports it.
        () => !stopped && retirements.delete(work),
      );
      return work;
    };
    const holds = new Set<() => Promise<void>>();
    const warnings = independent ? new Set<string>() : this.#warnings;
    const deleteCreated = async (): Promise<void> => {
      if (!created) return;
      created = false;
      // Best effort: the subscription also deletes itself after 5 idle minutes,
      // so a failed delete never stops the close.
      await transport.deleteSubscription(topic, queue).catch((error: unknown) => {
        // Already gone (expired, or removed by a delete that answered late) is
        // the outcome the delete wanted.
        if (alreadyGone(error)) return;
        warnOnce(
          'delete',
          `Service Bus fan-out subscription ${JSON.stringify(queue)} was not deleted (${errorName(error)}); it is removed after 5 idle minutes`,
        );
      });
    };
    let closing: Promise<void> | undefined;
    const close = (): Promise<void> => {
      if (closing !== undefined) return closing;
      ended = true;
      receiverGeneration++;
      cancelRecovery?.();
      if (independent) warnings.clear();
      closing = (async () => {
        await Promise.all([...holds].map((cancel) => cancel()));
        try {
          const sub = current;
          current = undefined;
          // Receivers retired by recovery are already fenced; wait for their
          // closes only up to the recovery call bound, as recovery itself does,
          // so one hung close cannot hold unsubscribe or disconnect. The live
          // receiver's close is still awaited in full.
          const detached = Promise.allSettled([...retirements]);
          let timer: TimerHandle | undefined;
          const expired = new Promise<'expired'>((resolve) => {
            timer = this.#runtime.setTimeout(
              () => resolve('expired'),
              SERVICE_BUS_RECOVERY_CALL_MS,
            );
          });
          const [live, retired] = await Promise.all([
            Promise.allSettled([retire(sub)]),
            Promise.race([detached, expired]).finally(() => this.#runtime.clearTimeout(timer!)),
          ]);
          if (retired === 'expired')
            this.#write(
              `Service Bus retired fan-out receiver did not close within ${SERVICE_BUS_RECOVERY_CALL_MS}ms; the subscription closes without it`,
            );
          const failed = [...live, ...(retired === 'expired' ? [] : retired)].find(
            (result) => result.status === 'rejected',
          );
          if (failed !== undefined) throw failed.reason;
        } finally {
          await deleteCreated();
        }
      })().finally(() => {
        this.#subscriptions.delete(subscriptionId);
        this.#failing.delete(subscriptionId);
      });
      return closing;
    };
    this.#subscriptions.set(subscriptionId, { phase, stop, close, receiver: () => current });
    let budget = this.#retry.maxAttempts;
    const warnOnce = (kind: string, message: string): void => {
      const key = kind + ':' + topic + '/' + queue;
      if (warnings.has(key)) return;
      warnings.add(key);
      this.#write(message);
    };
    const deliver = async (
      msg: Parameters<Parameters<IServiceBusTransport['open']>[2]>[0],
      receiver: number,
    ): Promise<void> => {
      // Only a closed subscription or a replaced receiver drops a delivery
      // (unsettled). While a stop waits for the handlers, their deliveries still settle.
      const live = (): boolean => !ended && receiver === receiverGeneration;
      if (!live()) return;
      if (active()) this.#recordReceived(subscriptionId, queue);
      if (stopped) return msg.nack();
      const receivedAt = this.#runtime.hrtime();
      let failed = false;
      let failure: unknown;
      try {
        await handler(this.#read<T>(msg.payload), {
          topic,
          headers: msg.applicationProperties ?? {},
          ...(msg.messageId === undefined ? {} : { messageId: msg.messageId }),
          ...(msg.timestamp === undefined ? {} : { timestamp: msg.timestamp }),
        });
      } catch (error) {
        failed = true;
        failure = error;
      }
      if (!live()) return;
      if (!failed) return msg.ack();
      this.#write('Service Bus handler failed', 'error');
      await this.#settleFailedDelivery({
        abandon: () => msg.nack(),
        // Called through the delivery, never detached: an injected
        // class-based delivery's `deadLetter` may read `this`.
        deadLetter: deadLetterOf(msg),
        deliveryCount: msg.deliveryCount,
        verdict: this.#verdictOn(failure),
        receivedAt,
        isLive: live,
        isStopping: () => stopped,
        holds,
        budget,
        warnOnce,
      });
    };
    const openReceiver = async (receiver: number): Promise<void> => {
      const receiverCurrent = (): boolean => active() && receiver === receiverGeneration;
      const sub = await transport.open(
        topic,
        queue,
        (msg) => track(deliver(msg, receiver)) as Promise<void>,
        {
          maxConcurrentCalls: this.#maxConcurrentCalls,
          onReceiveError: (error, source) => {
            if (!receiverCurrent()) return;
            if (independent && source === 'receive' && isServiceBusEntityMissing(error))
              recoverReceiver(receiver);
            else this.#onReceiveError(error, source, subscriptionId);
          },
        },
      );
      if (!receiverCurrent()) {
        try {
          await retire(sub);
        } finally {
          if (!active()) await deleteCreated();
        }
        if (!active()) {
          throw new Error('ServiceBusBroker disconnected while subscribing');
        }
        return;
      }
      current = sub;
      if (stopped) sub.stop?.().catch(() => {});
    };
    const recoverReceiver = (receiver: number): void => {
      if (!active() || stopped || receiver !== receiverGeneration) return;
      cancelRecovery?.();
      receiverGeneration++;
      const previous = current;
      current = undefined;
      // Missing means the old entity is gone. A later successful creation
      // reacquires cleanup ownership, including when close happened meanwhile.
      created = false;
      let retryTimer: TimerHandle | undefined;
      let releaseCreate: (() => void) | undefined;
      let releaseWait: (() => void) | undefined;
      let releaseGrace: (() => void) | undefined;
      let warned = false;
      /**
       * Waits for cleanup that recovery depends on, up to the recovery call
       * bound. A cancelled recovery releases the wait at once. The work keeps
       * running either way, so whatever it was closing is still closed.
       */
      const waitBounded = (work: Promise<unknown>): Promise<'settled' | 'failed' | 'expired'> =>
        new Promise((resolve) => {
          const finish = (outcome: 'settled' | 'failed' | 'expired'): void => {
            this.#runtime.clearTimeout(timer);
            if (releaseWait === release) releaseWait = undefined;
            resolve(outcome);
          };
          const release = (): void => finish('expired');
          const timer = this.#runtime.setTimeout(release, SERVICE_BUS_RECOVERY_CALL_MS);
          releaseWait = release;
          work.then(
            () => finish('settled'),
            () => finish('failed'),
          );
        });
      const cancel = (): void => {
        if (retryTimer !== undefined) {
          this.#runtime.clearTimeout(retryTimer);
          retryTimer = undefined;
        }
        if (cancelRecovery === cancel) cancelRecovery = undefined;
        // Settles a pending bounded create or wait now; the attempt then sees
        // itself retired.
        releaseCreate?.();
        releaseWait?.();
        releaseGrace?.();
      };
      cancelRecovery = cancel;
      const taskCurrent = (): boolean => active() && cancelRecovery === cancel;
      const report = (error: unknown): void => {
        if (warned) return;
        warned = true;
        this.#write(`Service Bus fan-out receiver recovery failed (${errorName(error)})`);
      };
      const stop = (error: unknown): void => {
        if (!taskCurrent()) return;
        report(error);
        cancel();
      };
      const attempt = async (): Promise<void> => {
        if (!taskCurrent()) return;
        const successor = receiverGeneration;
        let creating = true;
        try {
          try {
            let abandoned = false;
            const creation = transport.createSubscription(topic, queue, {
              autoDeleteOnIdleMs: SERVICE_BUS_MIN_AUTO_DELETE_ON_IDLE_MS,
            });
            // A create answered after its bound or after close still leaves an
            // entity: the SDK keeps retrying it, so it can land even after close
            // deleted a later create's copy. Once the handle has closed, delete
            // it here; the name is this handle's alone, and not found is success.
            void creation.then(
              async () => {
                if (!abandoned || active()) return;
                await transport.deleteSubscription(topic, queue).catch((error: unknown) => {
                  if (alreadyGone(error)) return;
                  warnOnce(
                    'delete',
                    `Service Bus fan-out subscription ${JSON.stringify(queue)} was not deleted (${errorName(error)}); it is removed after 5 idle minutes`,
                  );
                });
              },
              () => undefined,
            );
            await withDeadline(() => creation, {
              timeoutMs: SERVICE_BUS_RECOVERY_CALL_MS,
              onTimeout: () => {
                abandoned = true;
                return new RecoveryCallTimeoutError(
                  `Service Bus fan-out subscription create exceeded ${SERVICE_BUS_RECOVERY_CALL_MS}ms`,
                );
              },
              timing: {
                setTimer: (fn, ms) => {
                  releaseCreate = fn;
                  return this.#runtime.setTimeout(fn, ms);
                },
                clearTimer: (handle) => {
                  this.#runtime.clearTimeout(handle);
                  releaseCreate = undefined;
                },
              },
            });
          } catch (error) {
            // Recovery owns this final name already; an existing entity is the
            // same subscription, never a reason to mint another fan-out name.
            if (!(error instanceof SubscriptionNameExistsError)) throw error;
          }
          creating = false;
          created = true;
          if (!active()) {
            await deleteCreated();
            return;
          }
          if (!taskCurrent() || successor !== receiverGeneration) return;
          await openReceiver(successor);
          if (taskCurrent() && successor === receiverGeneration) cancel();
        } catch (error) {
          if (!taskCurrent() || successor !== receiverGeneration) return;
          // An open may install callbacks before rejecting. Fence them before
          // cleanup or the retry wait, rather than letting them revive this task.
          receiverGeneration++;
          // A delete that answers after the bound may remove the subscription a
          // later attempt recreates; that receiver then reports it missing and
          // recovery runs again, so the late answer cannot strand delivery.
          if ((await waitBounded(deleteCreated())) === 'expired' && taskCurrent())
            warnOnce(
              'delete-timeout',
              `Service Bus fan-out subscription delete did not finish within ${SERVICE_BUS_RECOVERY_CALL_MS}ms; recovery continues`,
            );
          if (!taskCurrent()) return;
          report(error);
          // An administration answer (a RestError) is judged only by the
          // administration policy, so a 403 marked retryable still stops here.
          const administration =
            creating && (error as { name?: unknown } | null)?.name === 'RestError';
          const retry = administration
            ? isTransientManagementFailure(error)
            : isServiceBusOutage(error) ||
              // A receiver open that finds the entity missing (a late delete
              // removed it after the create) recreates the same subscription.
              (creating ? isTransientManagementFailure(error) : isServiceBusEntityMissing(error));
          if (!retry) {
            stop(error);
            return;
          }
          retryTimer = this.#runtime.setTimeout(() => {
            retryTimer = undefined;
            runAttempt();
          }, SERVICE_BUS_RECOVERY_RETRY_MS);
        }
      };
      const runAttempt = (): void => {
        void attempt().catch(stop);
      };
      // Held deliveries are abandoned first, but a settlement that never
      // answers must not keep the old receiver open: after the recovery call
      // bound (or on cancel) its close starts regardless.
      const settling = Promise.all([...holds].map((cancelHold) => cancelHold()));
      const grace = new Promise<boolean>((resolve) => {
        const timer = this.#runtime.setTimeout(() => {
          releaseGrace = undefined;
          resolve(true);
        }, SERVICE_BUS_RECOVERY_CALL_MS);
        releaseGrace = (): void => {
          this.#runtime.clearTimeout(timer);
          releaseGrace = undefined;
          resolve(false);
        };
        const settled = (): void => releaseGrace?.();
        void settling.then(settled, settled);
      });
      const retiring = grace.then(() => retire(previous));
      retirements.add(retiring);
      void retiring.then(
        () => retirements.delete(retiring),
        () => retirements.delete(retiring),
      );
      void (async () => {
        // Each step gets its own bound and its own warning: first abandoning
        // held deliveries, then the close that starts after it. The old
        // receiver's callbacks are already fenced by its generation, so
        // recovery need not wait past either bound.
        if ((await grace) && taskCurrent())
          warnOnce(
            'settle-timeout',
            `Service Bus held fan-out deliveries were not abandoned within ${SERVICE_BUS_RECOVERY_CALL_MS}ms; the retired receiver closes anyway`,
          );
        // Cancelled during the grace: close() now owns the retirement, its
        // bound and its errors.
        if (!taskCurrent()) return;
        const outcome = await waitBounded(retiring);
        if (outcome === 'failed')
          this.#write('Service Bus retired fan-out receiver could not be closed');
        else if (outcome === 'expired' && taskCurrent())
          warnOnce(
            'retire-timeout',
            `Service Bus retired fan-out receiver did not close within ${SERVICE_BUS_RECOVERY_CALL_MS}ms; recovery continues and the close finishes in the background`,
          );
        if (taskCurrent()) runAttempt();
      })().catch(stop);
    };

    try {
      if (independent) {
        try {
          await transport.createSubscription(topic, queue, {
            autoDeleteOnIdleMs: SERVICE_BUS_MIN_AUTO_DELETE_ON_IDLE_MS,
          });
        } catch (error) {
          if (!(error instanceof SubscriptionNameExistsError)) throw error;
          if (ended || generation !== this.#generation)
            throw new Error('ServiceBusBroker disconnected while subscribing', { cause: error });
          queue = fanOutName(this.#defaultQueue, this.#runtime.uuid(), true);
          await transport.createSubscription(topic, queue, {
            autoDeleteOnIdleMs: SERVICE_BUS_MIN_AUTO_DELETE_ON_IDLE_MS,
          });
        }
        created = true;
      }
      if (ended || generation !== this.#generation) {
        await deleteCreated();
        throw new Error('ServiceBusBroker disconnected while subscribing');
      }
      if (this.#retry.retry && transport.getSubscription !== undefined) {
        budget = await this.#inspectedBudget(transport, topic, queue, warnOnce);
      }
      if (ended || generation !== this.#generation)
        throw new Error('ServiceBusBroker disconnected while subscribing');
      await openReceiver(receiverGeneration);
      // The stop came while the receiver opened: it takes no message any more.
      if (stopped) throw new Error('ServiceBusBroker disconnected while subscribing');
    } catch (error) {
      // `created` is also false once a disconnect has deleted the subscription.
      if (independent && !created && active() && !(error instanceof SubscriptionNameExistsError))
        this.#write(
          unauthorized(error)
            ? 'Service Bus fanOut subscription creation was refused; the identity needs Manage rights'
            : `Service Bus fanOut subscription creation failed (${errorName(error)})`,
        );
      await close().catch(() => {});
      throw error;
    }
    return markFanOut({ unsubscribe: this.#ending({ stop, close, running, phase }) }, independent);
  }

  /** The `unsubscribe()` of one subscription: it ends once, after its running handlers. */
  #ending(held: {
    readonly stop: () => void;
    readonly close: () => Promise<void>;
    readonly running: HandlerDrain;
    readonly phase: DrainPhase;
  }): () => Promise<void> {
    let ending: Promise<void> | undefined;
    return () =>
      (ending ??= endAfterHandlers({
        stop: held.stop,
        idle: (timeoutMs) => held.running.wait(held.phase, timeoutMs),
        finish: held.close,
      }));
  }

  #onReceiveError(error: unknown, source: string, subscriptionId?: string): void {
    if (source !== 'receive') return;
    if (subscriptionId !== undefined) this.#failing.add(subscriptionId);
    if (isServiceBusOutage(error)) this.#recordDataPlaneOutcome(false, subscriptionId);
  }

  /** Records that a subscription receives, with one line when it did not before. */
  #recordReceived(subscriptionId: string, queue: string): void {
    this.#recordDataPlaneOutcome(true);
    if (this.#failing.delete(subscriptionId))
      this.#write(`Service Bus subscription ${JSON.stringify(queue)} receives again`, 'info');
  }

  /** Decodes a payload. @throws {UnreadableMessageError} When the serializer cannot */
  #read<T>(payload: string): T {
    try {
      return this.#serializer.deserialize<T>(payload);
    } catch (error) {
      throw new UnreadableMessageError(error);
    }
  }

  #write(message: string, level: 'info' | 'warn' | 'error' = 'warn'): void {
    this.#logger?.[level](message);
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
   * Reads the subscription's `maxDeliveryCount` before a receiver opens, for
   * `subscribe` and `subscribeBatch` alike, and lowers the retry budget to it
   * when it is smaller. The read is bounded at 5 s and `disconnect` ends it at
   * once; a read that fails or is cut short keeps the configured budget, with
   * one warning.
   *
   * @param transport - The transport, which implements `getSubscription`
   * @param topic - The subscribed topic
   * @param queue - The subscription name
   * @param warnOnce - The caller's warning reporter
   * @returns The attempt budget to apply
   */
  async #inspectedBudget(
    transport: IServiceBusTransport,
    topic: string,
    queue: string,
    warnOnce: (kind: string, message: string) => void,
  ): Promise<number> {
    const budget = this.#retry.maxAttempts;
    try {
      const { maxDeliveryCount } = await withDeadline(
        () => transport.getSubscription!(topic, queue),
        {
          timeoutMs: SERVICE_BUS_INSPECTION_MS,
          onTimeout: () => new Error('Service Bus subscription inspection timed out'),
          timing: {
            setTimer: (fn, ms) => {
              const handle = this.#runtime.setTimeout(fn, ms);
              this.#inspections.set(handle, fn);
              return handle;
            },
            clearTimer: (handle) => {
              this.#runtime.clearTimeout(handle);
              this.#inspections.delete(handle);
            },
          },
        },
      );
      if (
        maxDeliveryCount !== undefined &&
        Number.isSafeInteger(maxDeliveryCount) &&
        maxDeliveryCount >= 1 &&
        maxDeliveryCount < budget
      ) {
        warnOnce(
          'clamp',
          'Service Bus consumerRetry.maxAttempts clamped to subscription maxDeliveryCount',
        );
        return maxDeliveryCount;
      }
    } catch {
      warnOnce(
        'budget',
        'Service Bus could not inspect subscription maxDeliveryCount; configured retry budget retained',
      );
    }
    return budget;
  }

  /** Whether a failure is final; `isRetryable` is asked once. */
  #verdictOn(failure: unknown): () => Promise<boolean> {
    return sharedVerdict(failure, this.#retry, () =>
      this.#write('Service Bus retry classifier failed', 'error'),
    );
  }

  /**
   * Settles one FAILED delivery with the single decision the per-message path
   * makes, shared by `subscribe` and `subscribeBatch` (M149 D8 defect 3):
   * abandon at once when consumer retry is off or the delivery's settlement
   * members are unusable, dead-letter when the failure is terminal or the
   * attempt budget is spent, otherwise hold for the retry backoff — within the
   * remaining lock-renewal budget — and abandon for redelivery when the hold
   * expires. Teardown cancels a pending hold through the shared `holds`
   * registry, abandoning best effort so the delivery redelivers.
   *
   * @param options - The delivery's settlement members, failure, receipt time,
   *   liveness, hold registry, attempt budget and warning reporter
   * @returns A promise resolving once the delivery is settled (or dropped)
   * @since 0.14.0
   */
  async #settleFailedDelivery(options: {
    /** Settles the delivery for redelivery (the per-message path's `nack`). */
    readonly abandon: () => void | Promise<void>;
    /** Dead-letters the delivery, when the transport supports it. */
    readonly deadLetter: ((reason: string) => Promise<void>) | undefined;
    /** Prior deliveries, when the transport reported one. */
    readonly deliveryCount: number | undefined;
    /** Whether the failure is final, as {@linkcode ServiceBusBroker.#verdictOn} gives it. */
    readonly verdict: () => Promise<boolean>;
    /** Monotonic receipt time the lock-renewal budget is measured from. */
    readonly receivedAt: number;
    /** Whether the delivery's subscription is still live. */
    readonly isLive: () => boolean;
    /** Whether the subscription stops: a message is given back, not held. */
    readonly isStopping: () => boolean;
    /** The subscription's pending holds, cancelled on teardown. */
    readonly holds: Set<() => Promise<void>>;
    /** The attempt budget (`maxAttempts`, clamped to the subscription). */
    readonly budget: number;
    /** Logs one warning per kind per topic/queue. */
    readonly warnOnce: (kind: string, message: string) => void;
  }): Promise<void> {
    const {
      abandon,
      deadLetter,
      deliveryCount: count,
      verdict,
      receivedAt,
      isLive,
      isStopping,
      holds,
      budget,
      warnOnce,
    } = options;
    if (!this.#retry.retry) return abandon();
    if (
      count === undefined ||
      !Number.isSafeInteger(count) ||
      count < 0 ||
      deadLetter === undefined
    ) {
      warnOnce(
        'legacy',
        'Service Bus deliveryCount or deadLetter unavailable; abandoning without consumer retry policy',
      );
      return abandon();
    }
    const final = await verdict();
    if (!isLive()) return;
    const attempt = count + 1;
    if (final || attempt >= budget)
      return deadLetter(final ? 'setu-not-retryable' : 'setu-attempts-exhausted');
    if (isStopping()) return abandon();
    const delay = retryDelay(this.#retry, attempt);
    if (300000 - (this.#runtime.hrtime() - receivedAt) - 60000 < delay) {
      warnOnce(
        'lock',
        'Service Bus retry delay exceeds remaining lock renewal budget; abandoning immediately',
      );
      return abandon();
    }
    const wait = new Promise<boolean>((resolve) => {
      const cancel = async (): Promise<void> => {
        this.#runtime.clearTimeout(timer);
        holds.delete(cancel);
        resolve(false);
        try {
          await abandon();
        } catch {
          /* Teardown abandons best effort before closing. */
        }
      };
      const timer: TimerHandle = this.#runtime.setTimeout(() => {
        holds.delete(cancel);
        resolve(true);
      }, delay);
      holds.add(cancel);
    });
    if ((await wait) && isLive()) return abandon();
  }

  /**
   * Subscribes to a topic in batches through the receiver's
   * `receiveMessages` (M149 D8): each pass receives up to `maxSize`
   * deliveries with a server-bounded wait of `maxWaitMs`, and settles per
   * batch — a resolved handler completes every delivery, and a throw fails
   * every delivery through the SAME shared failure decision a single message
   * uses (detailed below). An undecodable payload fails that one delivery,
   * without a further attempt, while the rest still run.
   *
   * A refused `receive` is reported and retried on the same receiver after
   * one second, as the per-message receiver keeps receiving; a refused
   * settlement (a lost lock) is reported for that delivery alone, which is
   * redelivered once its lock expires. Neither ends the subscription. The
   * failure decision — classify, held retry with backoff within the
   * lock-renewal budget, abandon, dead-letter when terminal or the budget is
   * spent — is the SAME shared code the single-message path uses (M149 D8
   * defect 3), and every delivery of a failed page is held concurrently.
   *
   * @typeParam T - The message payload type
   * @param topic - The topic to subscribe to
   * @param handler - The handler to invoke per batch
   * @param options - Batch bounds and consumer-group options
   * @returns The subscription handle
   * @throws {RangeError} As a rejected promise when the batch bounds are out
   *   of range, before anything subscribes
   * @throws {Error} As a rejected promise when the injected transport has no
   *   batch receiver, or the broker is not connected or disconnects before
   *   the receiver is open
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
    return await this.#registry.open({ topic, kind: 'subscribe', options }, () =>
      this.#consumeBatch(topic, handler, options, bounds),
    );
  }

  /** Opens the batch subscription of a topic; the caller has checked the arguments. */
  async #consumeBatch<T>(
    topic: string,
    handler: BatchMessageHandler<T>,
    options: BatchSubscribeOptions | undefined,
    bounds: ReturnType<typeof parseBatchSubscribeOptions>,
  ): Promise<ISubscription> {
    const independent = wantsFanOut(options);
    const phase: DrainPhase = independent ? 'rest' : 'shared';
    const transport = this.#connectedTransport();
    const openBatch = transport.openBatch?.bind(transport);
    if (openBatch === undefined) {
      throw new Error(
        'ServiceBusBroker batch consumption requires a transport implementing openBatch; the injected transport does not provide one',
      );
    }
    const generation = this.#generation;
    const subscriptionId = this.#runtime.uuid();
    let queue = independent
      ? fanOutName(this.#defaultQueue, this.#runtime.uuid(), true)
      : (options?.queue ?? this.#defaultQueue);
    let ended = false;
    let stopped = false;
    let created = false;
    const running = new HandlerDrain(this.#runtime);
    const track = (work: Promise<unknown>): Promise<unknown> =>
      this.#running.track(phase, running.track(phase, work));
    const active = (): boolean =>
      !ended && generation === this.#generation && transport === this.#transport;
    const isStopped = this.#running.opening(phase);
    const warnings = independent ? new Set<string>() : this.#warnings;
    const warnOnce = (kind: string, message: string): void => {
      const key = kind + ':' + topic + '/' + queue;
      if (warnings.has(key)) return;
      warnings.add(key);
      this.#write(message);
    };
    // Held per-message retries (the shared failure decision), cancelled on
    // teardown exactly as `subscribe` cancels its holds.
    const batchHolds = new Set<() => Promise<void>>();
    let budget = this.#retry.maxAttempts;
    const deleteCreated = async (): Promise<void> => {
      if (!created) return;
      created = false;
      // Best effort: the subscription also deletes itself after 5 idle
      // minutes, so a failed delete never stops the close.
      await transport.deleteSubscription(topic, queue).catch((error: unknown) => {
        if (alreadyGone(error)) return;
        warnOnce(
          'delete',
          `Service Bus fan-out subscription ${JSON.stringify(queue)} was not deleted (${errorName(error)}); it is removed after 5 idle minutes`,
        );
      });
    };
    const open = async (): Promise<IServiceBusBatchReceiver> => {
      if (independent) {
        try {
          await transport.createSubscription(topic, queue, {
            autoDeleteOnIdleMs: SERVICE_BUS_MIN_AUTO_DELETE_ON_IDLE_MS,
          });
        } catch (error) {
          if (!(error instanceof SubscriptionNameExistsError)) throw error;
          if (!active())
            throw new Error('ServiceBusBroker disconnected while subscribing', { cause: error });
          queue = fanOutName(this.#defaultQueue, this.#runtime.uuid(), true);
          await transport.createSubscription(topic, queue, {
            autoDeleteOnIdleMs: SERVICE_BUS_MIN_AUTO_DELETE_ON_IDLE_MS,
          });
        }
        created = true;
      }
      if (!active()) throw new Error('ServiceBusBroker disconnected while subscribing');
      if (this.#retry.retry && transport.getSubscription !== undefined) {
        budget = await this.#inspectedBudget(transport, topic, queue, warnOnce);
      }
      if (!active()) throw new Error('ServiceBusBroker disconnected while subscribing');
      const opened = await openBatch(topic, queue);
      if (!active() || this.#disconnecting > 0 || isStopped()) {
        await opened.close().catch(() => {});
        throw new Error('ServiceBusBroker disconnected while subscribing');
      }
      return opened;
    };
    // Nothing else owns a subscription this call created until it returns, so
    // a call that ends early, for whatever reason, deletes it.
    const receiver = await open().catch(async (error: unknown) => {
      await deleteCreated();
      throw error;
    });
    let closing: Promise<void> | undefined;
    // Releases the consume loop's recovery wait, when one is pending.
    let cancelPause: (() => void) | undefined;
    const stop = (): void => {
      if (stopped) return;
      stopped = true;
      cancelPause?.();
      for (const cancel of [...batchHolds]) void track(cancel());
    };
    const close = (): Promise<void> => {
      if (closing !== undefined) return closing;
      ended = true;
      cancelPause?.();
      if (independent) warnings.clear();
      closing = (async () => {
        // Cancel every pending held retry — abandoning best effort — BEFORE
        // closing the receiver, so each abandon lands while it is still open.
        await Promise.all([...batchHolds].map((cancel) => cancel()));
        try {
          await receiver.close();
        } finally {
          await deleteCreated();
        }
      })().finally(() => {
        this.#subscriptions.delete(subscriptionId);
        this.#failing.delete(subscriptionId);
      });
      return closing;
    };
    this.#subscriptions.set(subscriptionId, {
      phase,
      stop,
      close,
      receiver: () => (ended ? undefined : receiver),
    });

    /**
     * The ONE per-delivery failure path of this subscription: log (once per
     * batch, by the caller), then take the SAME shared decision the
     * per-message path takes — classify, held retry with backoff within the
     * lock-renewal budget, abandon, dead-letter when terminal or the budget is
     * spent (M149 D8 defect 3).
     */
    const failMessage = (
      msg: IServiceBusBatchMessage,
      verdict: () => Promise<boolean>,
      receivedAt: number,
    ): void | Promise<void> => {
      if (ended) return;
      return this.#settleFailedDelivery({
        abandon: () => msg.abandon(),
        deadLetter: deadLetterOf(msg),
        deliveryCount: msg.deliveryCount,
        verdict,
        receivedAt,
        isLive: () => !ended,
        isStopping: () => stopped,
        holds: batchHolds,
        budget,
        warnOnce,
      });
    };

    /**
     * Runs one settlement call and keeps its failure to itself: a settlement
     * the platform refuses (a lock lost when a handler ran past the renewal
     * budget, a link detached mid-batch) is reported, and the delivery is
     * redelivered once its lock expires. It never ends the consume loop, as
     * it never ends the per-message receiver.
     */
    const guarded = async (work: () => void | Promise<void>): Promise<void> => {
      try {
        await work();
      } catch (error) {
        if (ended) return;
        this.#write(
          `Service Bus batch settlement failed (${errorName(error)}); the delivery is redelivered once its lock expires`,
          'error',
        );
      }
    };

    /**
     * Settles one received page: parses every delivery (an undecodable one
     * fails alone through {@linkcode failMessage} while the rest still run),
     * invokes the handler ONCE, and settles per batch — a resolve completes
     * every delivery, a throw fails every delivery through
     * {@linkcode failMessage}. `receivedAt` is the page's receipt time, the
     * lock-renewal budget every delivery's held retry is measured from.
     *
     * Every delivery settles CONCURRENTLY, as per-message deliveries do: a
     * held retry waits its own backoff, never the sum of the holds before it,
     * so the retry policy and the lock-renewal budget hold for every
     * delivery of the page.
     */
    const settle = async (
      messages: readonly IServiceBusBatchMessage[],
      receivedAt: number,
    ): Promise<void> => {
      const batch: BatchMessage<unknown>[] = [];
      const decodable: IServiceBusBatchMessage[] = [];
      const undecodable: Array<Promise<void>> = [];
      for (const msg of messages) {
        try {
          batch.push({
            message: this.#read<unknown>(msg.payload),
            metadata: {
              topic,
              headers: msg.applicationProperties ?? {},
              ...(msg.messageId === undefined ? {} : { messageId: msg.messageId }),
              ...(msg.timestamp === undefined ? {} : { timestamp: msg.timestamp }),
            },
          });
          decodable.push(msg);
        } catch (error) {
          undecodable.push(guarded(() => failMessage(msg, this.#verdictOn(error), receivedAt)));
        }
      }
      if (batch.length === 0) {
        await Promise.all(undecodable);
        return;
      }
      let failure: unknown;
      let ok = true;
      try {
        await handler(batch as readonly BatchMessage<T>[]);
      } catch (error) {
        ok = false;
        failure = error;
      }
      if (ok) {
        await Promise.all([
          ...undecodable,
          ...decodable.map((msg) =>
            guarded(async () => {
              if (!ended) await msg.complete();
            }),
          ),
        ]);
        return;
      }
      this.#write('Service Bus batch handler failed', 'error');
      const verdict = this.#verdictOn(failure);
      await Promise.all([
        ...undecodable,
        ...decodable.map((msg) => guarded(() => failMessage(msg, verdict, receivedAt))),
      ]);
    };

    const loop = async (): Promise<void> => {
      // Termination argument: every pass awaits a `receive` the SDK bounds by
      // `maxWaitMs` (its own server-side wait), so the loop either delivers a
      // page or re-enters after a bounded wait; `unsubscribe`/`disconnect`
      // set `ended` and the checks end the loop. No pass spins in microtasks.
      while (active() && !stopped) {
        const messages = await receiver.receive(bounds.maxSize, bounds.maxWaitMs);
        if (!active()) return;
        // An empty page proves nothing: the client ends the wait with its own
        // timer, also when Service Bus never answered.
        if (messages.length === 0) continue;
        this.#recordReceived(subscriptionId, queue);
        // The page's receipt time: every delivery's held retry measures its
        // lock-renewal budget from it, exactly as `subscribe` does per message.
        const receivedAt = this.#runtime.hrtime();
        // R6: the shared splitter enforces `maxSize` on the page — the real
        // SDK never returns more than `maxMessages`, but an injected transport
        // answering a larger page is split here rather than over the bound,
        // and each chunk settles on its own.
        for (const chunk of chunkBatch(messages, bounds.maxSize)) {
          if (ended) return;
          // A page that arrives after the stop, and the rest of a larger one,
          // go back: another process can take them at once.
          await track(
            stopped
              ? Promise.all(chunk.map((msg) => guarded(() => msg.abandon())))
              : settle(chunk, receivedAt),
          );
        }
      }
    };

    /** Waits the recovery interval before the next receive; `close` ends it at once. */
    const pause = (): Promise<void> =>
      new Promise<void>((resolve) => {
        const timer = this.#runtime.setTimeout(() => {
          cancelPause = undefined;
          resolve();
        }, SERVICE_BUS_RECOVERY_RETRY_MS);
        cancelPause = (): void => {
          this.#runtime.clearTimeout(timer);
          cancelPause = undefined;
          resolve();
        };
      });

    /**
     * Runs the receive loop and RECOVERS it, as the per-message receiver keeps
     * receiving through a transient failure: a refused `receive` is reported
     * and retried on the same receiver after the recovery interval (the SDK
     * re-establishes its link on the next call). Only `unsubscribe` and
     * `disconnect` end it.
     */
    const consume = async (): Promise<void> => {
      // Termination argument: every failed pass waits the recovery interval
      // (a real timer) before the next, and `close` sets `ended` and
      // releases the wait, which ends the loop.
      while (active() && !stopped) {
        try {
          await loop();
          return;
        } catch (error) {
          if (!active() || stopped) return;
          this.#onReceiveError(error, 'receive', subscriptionId);
          this.#write(
            `Service Bus batch receive failed (${errorName(error)}); retrying in ${SERVICE_BUS_RECOVERY_RETRY_MS}ms`,
            'error',
          );
          await pause();
        }
      }
    };
    // `consume` never rejects: every failure inside it is reported and
    // retried, so nothing escapes as an unhandled rejection.
    void consume();

    return markFanOut({ unsubscribe: this.#ending({ stop, close, running, phase }) }, independent);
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
