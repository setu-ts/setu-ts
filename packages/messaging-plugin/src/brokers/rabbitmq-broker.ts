import { UnroutableMessageError } from '../errors.ts';
import {
  amqpPropertiesSize,
  amqpTableSize,
  fitsAmqpShortString,
  isWritableHeader,
  isWritableProperty,
} from './amqp-encoding.ts';
import { PUBLISH_REQUIRE_ROUTE, registerRoutedPublish } from './publish-options.ts';
import { resolveConsumerRetry } from './consumer-retry.ts';
import { markFanOut, wantsFanOut } from './fan-out.ts';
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
import type { IRuntimeServices } from '@setu-ts/common';
import {
  BackendOutcomeUnknownError,
  BackendUnavailableError,
  checkMessageHandler,
  checkMessageTopic,
  createCachedProbe,
  OptionalDependencyUnavailableError,
  parseBatchSubscribeOptions,
  resolveProbeTiming,
  withDeadline,
} from '@setu-ts/common';
import type { ISerializer } from '../serializers/serializer.ts';
import { checkRabbitMqOptions } from '../options.ts';
import type { MessageBrokerAdapter } from './message-broker.ts';
import { type GuardedLogger, guardLogger } from './broker-logger.ts';
import { describeError, describeLogText } from './describe-error.ts';
import {
  deadLetterReason,
  isFailureHeader,
  isTooLarge,
  storeDeadLetter,
  UnreadableMessageError,
  sharedVerdict,
} from './failure-policy.ts';
import { PublishTimeoutError } from '../errors.ts';
import {
  type DeliveredMessage,
  deliveryMetadata,
  DISPOSITION_ID,
  ROUTING_KEY,
  stampPublishTime,
  topicMatcher,
  topicOf,
} from './rabbitmq-delivery.ts';
import {
  buildTransportHeaders,
  refuseScheduledDelivery,
  validatePublishOptions,
} from './publish-options.ts';
import {
  createTopicInbox,
  type InternalSubscribeOptions,
  isTopicInboxAddress,
  REPLY_INBOX_TRANSIENT,
} from './inbox.ts';
import {
  type DrainPhase,
  endAfterHandlers,
  HandlerDrain,
  SHUTDOWN_DRAIN_MS,
} from './handler-drain.ts';
import { requestChannel, RequestReplyCore } from './request-reply-core.ts';
import { checkQueueText, SubscriptionRegistry } from './subscription-registry.ts';
import { serializeMessage } from './serialized-message.ts';
import { resolvePublishTimeoutMs } from './publish-timeout.ts';
import { ReconnectSupervisor } from '@setu-ts/common';
import type { IAmqpConnection, RabbitMqOptions } from '../interfaces/index.ts';
import { createBatchAccumulator, type BatchAccumulator } from './batch-accumulator.ts';
// amqplib's frame codec requires a Node Buffer for message content (it throws
// `TypeError('content is not a buffer')` for a string or a Uint8Array). This is
// the sanctioned cross-runtime static `node:` import (Deno/Node/Bun all support
// it); there is no web-standard value amqplib's wire protocol accepts.
import { Buffer } from 'node:buffer';
import { isReplyOutage } from './reply-outage.ts';
import { ClosedChannels } from './amqp-closed-channels.ts';
import { RefusedNeighbourError } from '../outbox/publish-failure.ts';

/**
 * Lazily load amqplib at runtime.
 *
 * @returns The amqplib module
 * @throws {Error} If the amqplib package cannot be resolved
 */
async function loadAmqplib(): Promise<typeof import('amqplib')> {
  try {
    return await import('amqplib');
  } catch (error) {
    throw new OptionalDependencyUnavailableError('amqplib', {
      requiredBy: '@setu-ts/messaging-plugin',
      cause: error,
    });
  }
}

/**
 * Structural validation for AMQP connection.
 *
 * @param client - The object to validate
 * @returns `true` if structural checks pass
 */
export function validateClient(client: unknown): client is IAmqpConnection {
  if (client === null || typeof client !== 'object') {
    return false;
  }
  const required = ['createChannel', 'close'];
  for (const method of required) {
    if (typeof (client as Record<string, unknown>)[method] !== 'function') {
      return false;
    }
  }
  return true;
}

/** Resolved immutable consumer configuration shared by plugin and broker construction. */
interface ConsumerOptions {
  readonly retry: boolean;
  readonly maxAttempts: number;
  readonly delaysMs: readonly number[];
  readonly isRetryable: ((error: unknown) => boolean | Promise<boolean>) | undefined;
  readonly deadLetterMaxLength: number;
  readonly prefetch: number;
}

/**
 * Validates all consumer options before any connection is opened.
 * @param options - RabbitMQ consumer configuration
 * @returns A snapshot of the validated configuration
 * @throws {RangeError} For invalid budgets, delays, retention, or prefetch
 */
export function resolveConsumerOptions(options: RabbitMqOptions = {}): ConsumerOptions {
  const { retry, maxAttempts, delaysMs, isRetryable } = resolveConsumerRetry(
    options.consumerRetry,
    'RabbitMqBroker',
    { defaults: [5000, 30000, 120000, 600000] },
  );
  const { deadLetterMaxLength = 10000, prefetch = 32 } = options;
  const positive = (name: string, value: number, max = Number.MAX_SAFE_INTEGER): void => {
    if (!Number.isSafeInteger(value) || value < 1 || value > max) {
      throw new RangeError(`RabbitMqBroker ${name} must be a positive integer within its bound`);
    }
  };
  positive('deadLetterMaxLength', deadLetterMaxLength);
  // AMQP basic.qos encodes prefetch-count as an unsigned short.
  positive('prefetch', prefetch, 65535);
  return {
    retry,
    maxAttempts,
    delaysMs,
    isRetryable,
    deadLetterMaxLength,
    prefetch,
  };
}

/** Refuses group names that occupy the retry topology's reserved namespace. */
export function validateConsumerQueue(
  queue: string | undefined,
  policy: Pick<ConsumerOptions, 'retry' | 'delaysMs'>,
  transient = false,
): void {
  if (queue === undefined || !policy.retry || transient) return;
  if (/(?:\.dead|\.retry\.\d+ms)$/u.test(queue)) {
    throw new RangeError(
      'RabbitMQ consumer group names ending in .dead or .retry.<digits>ms are reserved; ' +
        'rename the group or set consumerRetry: false',
    );
  }
  const longest = `${queue}.retry.${policy.delaysMs[policy.delaysMs.length - 1]}ms`;
  if (new TextEncoder().encode(longest).length > 255) {
    throw new RangeError('RabbitMQ consumer group and helper queue names must fit 255 UTF-8 bytes');
  }
}

/**
 * Names the first publish field AMQP cannot encode, or `null` when all fit.
 *
 * AMQP writes the routing key and every header-table key as a short string of
 * at most 255 UTF-8 bytes. So is the message id, which `deduplicationId` bounds
 * lower. `ConfirmChannel.publish`
 * of amqplib 0.10, whose connection an application can pass in, queues its
 * confirm callback BEFORE encoding, so an encoder throw leaves an orphan in the
 * confirm window and every later confirm on the channel resolves the wrong
 * publish (M106 audit F1). Checking first means `publish` is never called with
 * a frame it cannot write.
 *
 * @param routingKey - Routing key (the topic)
 * @param properties - Publish properties
 * @returns A field description, or `null`
 */
function amqpShortStringProblem(
  routingKey: string,
  properties: Record<string, unknown>,
): string | null {
  // The exchange is not checked here: the constructor refuses an oversized
  // `exchangeName`, and a disposition publishes to the default exchange `''`.
  const fits = fitsAmqpShortString;
  if (!fits(routingKey)) return 'routing key (the topic)';
  const headers = properties.headers;
  if (typeof headers === 'object' && headers !== null) {
    for (const name of Object.keys(headers)) {
      if (!fits(name)) return 'header name';
    }
  }
  const property = Object.entries(properties).find((entry) => !isWritableProperty(entry));
  return property === undefined ? null : `property ${property[0]}`;
}

/** The buffer amqplib writes a header table into. */
const MAX_HEADER_TABLE = 65_536;

/** Whether the server closed a channel because the exchange a call named is gone. */
function isExchangeGone(error: unknown): boolean {
  const { code, message } = error as { readonly code?: unknown; readonly message?: unknown };
  return code === 404 && String(message).includes('no exchange');
}

/**
 * Whether opening a subscription failed for what it asks for. The server's
 * refusal has a numeric code; amqplib's errors for a channel or a connection
 * that was lost have none.
 */
function isRefusal(error: unknown): boolean {
  const { code } = error as { readonly code?: unknown };
  return typeof code === 'number' || error instanceof TypeError || error instanceof RangeError;
}

/** What the server closes a channel with after a message over its `max_message_size`. */
const OVER_MAX_MESSAGE_SIZE = /larger than configured max size (\d+)/;

/**
 * The refusal of a message the server would close the channel for.
 *
 * @param what - What is too large, with its limit
 */
function tooLargeForAmqp(what: string): Error {
  return Object.assign(new RangeError(`RabbitMQ cannot publish: ${what}`), {
    code: 'MESSAGE_TOO_LARGE',
  });
}

/** Source label of the backend fault an application publish is classified into. */
const PUBLISH_SOURCE = 'messaging-plugin: rabbitmq publish';
const SUBSCRIBE_SOURCE = 'messaging-plugin: rabbitmq subscribe';

/**
 * A confirm-channel publish that was written but not confirmed: the channel
 * closed first, or the broker nacked it. Neither proves that nothing was stored —
 * RabbitMQ nacks a message one bound queue refused although the others kept it.
 * @internal
 */
class UnconfirmedPublishError extends Error {
  override readonly name = 'UnconfirmedPublishError';
}

/**
 * Reads an error's `name` without letting a hostile accessor throw: the
 * channel is an injected object, and a revoked `Proxy` throws on every read.
 */
function errorNameOf(error: unknown): string | undefined {
  try {
    return error instanceof Error ? error.name : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether amqplib refused the operation because the channel (or the
 * connection) was already closed or closing. `IllegalOperationError` is the
 * class amqplib throws for every call on a dead channel. It is recognised by its
 * stable `name`: an application can pass in the connection of another amqplib.
 */
function isIllegalOperation(error: unknown): boolean {
  return errorNameOf(error) === 'IllegalOperationError';
}

/**
 * Classifies the failure of an APPLICATION publish into the status its caller
 * receives, or passes it through unchanged. One place for every publish that
 * reaches `publishWithHeaders`, so a `publish`, a request and a reply all
 * answer alike; the retry and dead-letter dispositions publish through
 * {@linkcode RabbitMqBroker.#publishOn} directly and keep their own errors.
 *
 * - Nothing was written — the publish hit a channel that was gone — so repeating
 *   the message is safe: {@linkcode BackendUnavailableError}, `503`.
 * - The message was written and not confirmed, so it may be stored:
 *   {@linkcode BackendOutcomeUnknownError}, `504`. A nack counts: with several
 *   queues bound, one can refuse the message while the others store it.
 *
 * A timeout, an unroutable mandatory publish, an unencodable name and an
 * already-classified fault keep their own error. A close of the channel does not
 * say which message the server refused.
 *
 * @param error - What the publish rejected with
 * @param channelClosed - Whether the channel has emitted `close`
 * @returns The error the caller receives
 */
function classifyPublishFailure(error: unknown, channelClosed: boolean): unknown {
  if (
    error instanceof PublishTimeoutError ||
    error instanceof UnroutableMessageError ||
    error instanceof RangeError ||
    error instanceof BackendUnavailableError ||
    error instanceof BackendOutcomeUnknownError
  ) {
    return error;
  }
  if (error instanceof UnconfirmedPublishError) {
    return new BackendOutcomeUnknownError(PUBLISH_SOURCE, { cause: error });
  }
  if (channelClosed || isIllegalOperation(error)) {
    return new BackendUnavailableError(PUBLISH_SOURCE, { cause: error });
  }
  return error;
}

/**
 * The publish signature of an amqplib channel. On a confirm channel the fifth
 * argument is called once the broker has accepted (`null`) or refused (an
 * error) the message; a channel that closes first calls it with an error.
 */
interface PublishingChannel {
  publish(
    exchange: string,
    routingKey: string,
    content: Uint8Array,
    properties?: unknown,
    confirm?: (err: unknown) => void,
  ): boolean;
}

/**
 * The close-listener members of an amqplib channel (an `EventEmitter`). Read
 * structurally, so an injected facade without them still publishes; it then
 * relies on `publishTimeoutMs` alone to settle a confirm that never arrives.
 */
interface CloseObservable {
  on(event: 'close' | 'return', listener: (message?: unknown) => void): unknown;
  off(event: 'close' | 'return', listener: (message?: unknown) => void): unknown;
}

/**
 * Whether a channel exposes the `on`/`off` pair a per-publish close listener
 * needs.
 *
 * @param channel - The channel to inspect
 * @returns `true` when both members are functions
 */
function isCloseObservable(channel: unknown): channel is CloseObservable {
  return (
    typeof channel === 'object' &&
    channel !== null &&
    typeof (channel as { on?: unknown }).on === 'function' &&
    typeof (channel as { off?: unknown }).off === 'function'
  );
}

/**
 * Publishes on a confirm channel and settles on the broker's answer.
 *
 * amqplib throws SYNCHRONOUSLY when the channel is already closed (probed);
 * the executor turns that into a rejection, so the returned promise is the
 * only failure channel.
 *
 * The promise ALSO rejects when the channel closes before the confirm
 * arrives. amqplib 0.10.x, which an application can inject, drains its unconfirmed callbacks on close, but the
 * drain stops at the first slot an out-of-order confirm already settled, so
 * a later callback can never run — and with `publishTimeoutMs: 0` nothing
 * else would settle the publish. The listener is removed once the publish
 * settles either way, so a long-lived channel accumulates none.
 *
 * @param channel - The confirm channel
 * @param exchange - Target exchange
 * @param routingKey - Routing key
 * @param content - Message body
 * @param properties - Publish properties
 * @param dispositionId - Framework ID of a mandatory retry/dead copy, when routing is required
 * @param signal - Deadline cancellation for a disposition
 * @param onRefused - Called when amqplib threw instead of sending
 * @returns Resolves once RabbitMQ accepts the message
 * @throws {UnconfirmedPublishError} When the channel closed first or the broker nacked the message
 */
function publishConfirmed(
  channel: PublishingChannel,
  exchange: string,
  routingKey: string,
  content: Uint8Array,
  properties: Record<string, unknown>,
  dispositionId: string | undefined,
  signal: AbortSignal | undefined,
  onRefused: () => void,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const observable = isCloseObservable(channel) ? channel : null;
    let settled = false;
    const release = (): void => {
      observable?.off('close', onClose);
      if (dispositionId !== undefined) observable?.off('return', onReturn);
      signal?.removeEventListener('abort', onAbort);
    };
    const accept = (): void => {
      if (settled) return;
      settled = true;
      release();
      resolve();
    };
    const fail = (error: unknown): void => {
      if (settled) return;
      settled = true;
      release();
      reject(error);
    };
    const settle = (err: unknown): void => {
      if (err === null || err === undefined) {
        accept();
        return;
      }
      if (err instanceof UnroutableMessageError) {
        fail(err);
        return;
      }
      fail(
        new UnconfirmedPublishError(
          `RabbitMQ did not confirm the message published to exchange "${exchange}" ` +
            `with routing key "${routingKey}": ${describeError(err)}`,
          { cause: err },
        ),
      );
    };
    const onClose = (): void =>
      fail(new UnconfirmedPublishError('channel closed before the confirm arrived'));
    const onAbort = (): void => fail(signal?.reason);
    const onReturn = (message: unknown): void => {
      // amqplib decodes basic.return into the same message shape as a delivery.
      // Only our own publish ID can reject this operation; routing keys and
      // message IDs can be identical for several in-flight copies.
      try {
        const returned = message as { properties?: { headers?: Record<string, unknown> } } | null;
        const headers = returned?.properties?.headers;
        if (
          headers &&
          Object.hasOwn(headers, DISPOSITION_ID) &&
          headers[DISPOSITION_ID] === dispositionId
        ) {
          fail(new UnroutableMessageError(exchange, routingKey));
        }
      } catch {
        fail(new Error('RabbitMQ supplied an invalid publish return'));
      }
    };
    observable?.on('close', onClose);
    if (dispositionId !== undefined) observable?.on('return', onReturn);
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      channel.publish(exchange, routingKey, content, properties, settle);
    } catch (error) {
      fail(error);
      onRefused();
    }
  });
}

/** Reachability-probe cache lifetime (M95b review), in ms. */
const PROBE_TTL_MS = 5000;

/** Per-probe timeout (M95b review), in ms. */
const PROBE_TIMEOUT_MS = 2000;

/**
 * Structural check for the one member the reachability probe needs off a
 * fresh channel (M95b §3.6): `close(): Promise<void>`. The probe closes its
 * throwaway channel through this check rather than a cast, and a channel
 * without it is skipped rather than forced.
 */
function isCloseableChannel(value: unknown): value is { close(): Promise<void> } {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { close?: unknown }).close === 'function'
  );
}

/** Bound on one whole RabbitMQ connection attempt, TCP and AMQP handshake together, in ms. */
const CONNECT_TIMEOUT_MS = 10_000;

/**
 * Resolve the AMQP connection: prefer injected client, then lazy-load amqplib.
 *
 * @param url - RabbitMQ connection URL
 * @param injectedClient - Optionally injected AMQP connection
 * @param runtime - Timer source for the connection bound and a late connection's close
 * @returns The resolved connection
 * @throws {Error} If no client injected and amqplib cannot be loaded
 */
async function resolveClient(
  url: string,
  injectedClient: IAmqpConnection | undefined,
  runtime: IRuntimeServices,
): Promise<IAmqpConnection> {
  if (injectedClient !== undefined) {
    if (!validateClient(injectedClient)) {
      throw new Error(
        'Injected AMQP client does not match the required structural shape ' +
          '(needs: createChannel, close)',
      );
    }
    return injectedClient;
  }
  const amqplib = await loadAmqplib();
  // amqplib's socket `timeout` is an IDLE timeout, armed until the AMQP open
  // handshake ends: it fails a silent peer but not one that keeps sending. The
  // deadline bounds the whole attempt and ends its socket; where the runtime
  // ignores `signal`, a connection that still opens is closed at once. Without `noDelay` the socket
  // holds a small frame back until the previous one is acknowledged, up to
  // 40 ms, and a publish is several small frames.
  const ending = new AbortController();
  const socketOptions = {
    timeout: CONNECT_TIMEOUT_MS,
    noDelay: true,
    signal: ending.signal,
  };
  const attempt = amqplib.connect(url, socketOptions) as unknown as Promise<IAmqpConnection>;
  let expired = false;
  try {
    return await withDeadline(() => attempt, {
      timeoutMs: CONNECT_TIMEOUT_MS,
      onTimeout: () => {
        expired = true;
        ending.abort();
        return new Error(
          `RabbitMQ did not complete the connection within ${CONNECT_TIMEOUT_MS} ms`,
        );
      },
      timing: {
        setTimer: (fn, ms) => runtime.setTimeout(fn, ms),
        clearTimer: (handle) => runtime.clearTimeout(handle),
      },
    });
  } catch (error) {
    if (expired) {
      attempt.then(
        (late) => closeLateConnection(runtime, late),
        () => undefined,
      );
    }
    throw error;
  }
}

/** How long a stop waits for the server to answer a cancel or a close. */
const CLOSE_TIMEOUT_MS = 1000;

/** Ignores a connection's `'error'` event until the returned function is called. */
function ignoreErrors(connection: IAmqpConnection | null): () => void {
  const ignore = (): void => {};
  connection?.on?.('error', ignore);
  return () => connection?.off?.('error', ignore);
}

/**
 * Fails the socket under an amqplib connection, where the driver exposes one. It has to be an
 * error: amqplib does not listen for a plain close, and would keep its heartbeat timers.
 */
function endSocket(connection: object): void {
  const { connection: driver } = connection as {
    connection?: { stream?: { destroy?: (error: Error) => void } };
  };
  try {
    driver?.stream?.destroy?.(new Error('RabbitMQ did not answer the close of the connection'));
  } catch {
    // Best effort; the heartbeat ends it later.
  }
}

/**
 * Closes a connection that completed after its attempt had already failed.
 * Never rejects: no caller is left to handle the outcome.
 */
async function closeLateConnection(
  runtime: IRuntimeServices,
  connection: IAmqpConnection,
): Promise<void> {
  const listenAgain = ignoreErrors(connection);
  let expired = false;
  try {
    await withDeadline(() => connection.close(), {
      timeoutMs: CLOSE_TIMEOUT_MS,
      onTimeout: () => {
        expired = true;
        return new Error(`RabbitMQ did not answer the close within ${CLOSE_TIMEOUT_MS} ms`);
      },
      timing: resolveProbeTiming(runtime),
    });
  } catch {
    // Closed already, or not answered: there is nothing else to wait for.
  }
  // An unanswered connection keeps its listener: its error can still come.
  if (expired) endSocket(connection);
  else listenAgain();
}

/** What an open consumer holds on the server. */
interface OpenedConsumer {
  readonly consumerTag: string;
  readonly channel: ConsumeChannel;
  /** A batch subscription's buffer. */
  readonly accumulator?: BatchAccumulator<DeliveredMessage>;
  /** Whether a stop has cancelled it. */
  cancelled?: true;
}

/**
 * One active subscription: what it asks for, which outlives its channel, and
 * what it holds on the current one. After a broker restart the old channel is
 * dead, so the replay opens the consumer again from the former (M70c).
 */
interface ActiveConsumer {
  readonly id: string;
  readonly topic: string;
  readonly matches: (routingKey: string) => boolean;
  readonly queue: string;
  /** Whether the queue exists for this subscription alone. */
  readonly isPrivate: boolean;
  /**
   * The `assertQueue` declaration this subscription's shape demands —
   * durable for a caller-supplied consumer-group queue, transient for a
   * private per-subscriber one. The replay re-asserts the SAME shape
   * (RabbitMQ 4 refuses a re-declaration that disagrees with the queue).
   */
  readonly declareOptions: QueueDeclareOptions;
  /** Whether failures go through the retry and dead-letter queues. */
  readonly retry: boolean;
  /** When its handlers are awaited at stop; `null` for the reply inbox. */
  readonly phase: DrainPhase | null;
  readonly work: ConsumerWork;
  /** Its own running deliveries. */
  readonly running: HandlerDrain;
  /** Takes no further message: what still arrives goes back to the queue. */
  stopped: boolean;
  /** Whether a delivery from another topic's binding has been reported. */
  reportedBinding: boolean;
  opened?: OpenedConsumer;
}

/** The handler of a subscription, with the batch bounds when it takes batches. */
type ConsumerWork = { readonly handler: MessageHandler<unknown> } | BatchConsumerSpec;

/**
 * The channel members the consume paths and their dispositions use — the
 * shared channel and every dedicated batch channel present them.
 *
 * @internal
 */
interface ConsumeChannel extends PublishingChannel {
  cancel(tag: string): Promise<unknown>;
  deleteQueue(queue: string): Promise<unknown>;
  assertExchange(exchange: string, type: string, options?: unknown): Promise<void>;
  assertQueue(queue: string, options?: unknown): Promise<{ queue: string }>;
  bindQueue(queue: string, source: string, pattern: string): Promise<void>;
  consume(
    queue: string,
    onMessage: (msg: unknown) => void,
    options?: unknown,
  ): Promise<{ consumerTag: string }>;
  ack(msg: unknown): void;
  nack(msg: unknown, allUpTo: boolean, requeue: boolean): void;
}

/** The outcome of running the handler for one delivery or one batch. @internal */
interface DeliveryDisposition {
  readonly failed: boolean;
  readonly failure?: unknown;
  /** Whether no further attempt may follow, whatever the failure is. */
  readonly final?: boolean;
  /** The answer the messages of one failed batch share. */
  readonly verdict?: () => Promise<boolean>;
  /** Whether the failure has been logged already, for a whole batch or binding. */
  readonly reported?: boolean;
}

/** A batch subscription's spec (M149 D8). @internal */
interface BatchConsumerSpec {
  readonly batchHandler: BatchMessageHandler<unknown>;
  readonly maxSize: number;
  readonly maxWaitMs: number;
}

/**
 * The two queue shapes this broker declares. RabbitMQ 4 refuses the previous
 * unconditional `{ durable: false }` for a DURABLE-adjacent named queue and
 * equally refuses `{ durable: true }` re-applied with different properties,
 * so the shape is computed once at subscribe time and reused verbatim.
 */
type QueueDeclareOptions =
  { readonly durable: true } | { readonly exclusive: true; readonly autoDelete: true };

/**
 * RabbitMQ message broker implementation using AMQP 0-9-1 topic exchange.
 *
 * M70c: amqplib reconnects only when asked to, which this broker does not. It runs the
 * {@linkcode ReconnectSupervisor} in **drive** mode — on a connection
 * `'error'`/`'close'` event it reconnects, re-asserts the exchange, and
 * replays every active subscription. `isReady()` keeps its lifecycle meaning
 * (a reconnecting broker is still ready); `reachability()` reports the
 * fault window, which the health indicator maps to `down`.
 *
 * @since 0.1.0
 */
export class RabbitMqBroker implements MessageBrokerAdapter {
  #runtime: IRuntimeServices;
  #serializer: ISerializer;
  #url: string;
  #injectedClient: IAmqpConnection | undefined;
  #exchangeName: string;
  #defaultQueue: string;
  #persistentMessages: boolean;
  #publishTimeoutMs: number;
  #consumerOptions: ConsumerOptions;
  #logger: GuardedLogger | undefined;
  #connection: IAmqpConnection | null = null;
  /** The channel subscriptions share. A message is settled on the channel it arrived on. */
  #channel: unknown | null = null;
  /**
   * The channel publishes go through, opened by the first one. RabbitMQ answers
   * a message it refuses by closing the channel, so the subscriptions have
   * another.
   */
  #publisher: Promise<PublishingChannel> | null = null;
  /** The channel of `#publisher`, once it is open. */
  #publishChannel: object | null = null;
  /**
   * Whether a call found that RabbitMQ no longer has the exchange. Its bindings
   * are gone too, so a publish would reach nobody until the subscriptions are open
   * again.
   */
  #exchangeLost = false;
  /** The channels RabbitMQ closed for a message over its size limit. */
  readonly #oversized = new WeakSet<object>();
  readonly #closedByServer = new ClosedChannels();
  /** The channels this broker opened that have emitted `close`. */
  readonly #closedChannels = new WeakSet<object>();
  /**
   * Whether the channels are confirm channels. Set by the ONE channel factory,
   * {@linkcode RabbitMqBroker.#openChannel}, so the drive-mode reconnect
   * cannot silently fall back to unconfirmed publishing.
   */
  #confirmed = false;
  /** The server's `max_message_size`, once it has refused a message for it. */
  #maxMessageSize = Number.POSITIVE_INFINITY;
  /** Whether the no-confirm-channel warning has been logged (once per broker). */
  #warnedUnconfirmed = false;
  #ready = false;
  /** How often this broker was disconnected: a connection still opening then is not kept. */
  #stops = 0;
  /** How many `disconnect()` calls are running. */
  #disconnecting = 0;
  readonly #activeConsumers = new Map<string, ActiveConsumer>();
  /**
   * Subscriptions still being opened. `disconnect()` marks them, except the reply inbox, so
   * none of them handles a message afterwards.
   */
  readonly #opening = new Set<ActiveConsumer>();
  readonly #registry = new SubscriptionRegistry();
  readonly #running: HandlerDrain;
  /** Phases a stop has already given up waiting for. */
  readonly #abandoned = new Set<DrainPhase>();
  /** What the log says about the outage the supervisor is told of next. */
  #faultText = '';
  /** Whether the server ended a subscription, or its channel, since the last recovery began. */
  #subscriptionLost = false;
  #rr: RequestReplyCore;
  #supervisor: ReconnectSupervisor;
  /** Channels a failed disposition is already closing (one close each). */
  #closingChannels = new WeakSet<object>();
  /**
   * The dedicated channels batch subscriptions own (M149 D8). Tracked so a
   * failed disposition on one closes it and starts recovery exactly as on
   * the shared channel — the originals it leaves unacked return to the
   * queue with the channel.
   */
  #batchChannels = new WeakSet<object>();
  /**
   * The cached, bounded reachability probe (M95b review), built at
   * `connect()` and dropped at `disconnect()`.
   *
   * The bound lives HERE rather than only at the health indicator, because
   * the indicator is not the only caller: `realtime-backplane-plugin`'s
   * `'messaging'` transport delegates straight to `broker.isHealthy()`
   * (`transports/messaging-backplane.ts`) and documents that it deliberately
   * adds no cache of its own, "retaining the resolved broker's own probe
   * cache". That held while this probe was a flag read; once §3.6 made it a
   * real AMQP round trip it meant one channel open per health poll, and a
   * HUNG broker — the `docker pause` condition X51-2 exists for — left that
   * indicator to hit `HealthPlugin`'s `indicatorTimeoutMs` and report `down`,
   * taking `/ready` to 503 for a fan-out failure its own contract kept at
   * `degraded` at worst (and, since M113b, reports `up` with
   * `data.reachable: false`). Caching in the broker is what makes the backplane's
   * documented assumption true again, for every caller at once.
   */
  #probe: (() => Promise<boolean | undefined>) | null = null;

  /**
   * Creates a new RabbitMQ broker.
   *
   * @param runtime - Runtime services for uuid, timestamps, and timers
   * @param serializer - Serializer for message payloads
   * @param options - RabbitMQ connection and configuration options
   * @throws {TypeError} If `defaultQueue` is not well-formed Unicode
   */
  constructor(runtime: IRuntimeServices, serializer: ISerializer, options?: RabbitMqOptions) {
    checkRabbitMqOptions(options);
    this.#runtime = runtime;
    this.#serializer = serializer;
    this.#url = options?.url ?? 'amqp://localhost:5672';
    this.#injectedClient = options?.client;
    // A required route needs confirms and on/off return listeners (the outbox).
    registerRoutedPublish(this, () => this.#confirmed && isCloseObservable(this.#channel));
    this.#exchangeName = options?.exchangeName ?? 'messaging';
    this.#defaultQueue = options?.defaultQueue ?? 'messaging-consumers';
    checkQueueText(this.#defaultQueue, 'defaultQueue');
    // Refused here rather than at the first channel operation, which would
    // leave the channel waiting for a reply forever (see fitsAmqpShortString).
    if (!fitsAmqpShortString(this.#exchangeName)) {
      throw new RangeError("RabbitMqBroker: exchangeName exceeds AMQP's 255 UTF-8 byte limit");
    }
    // A private queue is named `<defaultQueue>-<uuid>`: 37 more bytes.
    if (!fitsAmqpShortString(`${this.#defaultQueue}-${'0'.repeat(36)}`)) {
      throw new RangeError(
        "RabbitMqBroker: defaultQueue must leave room for a 37-byte suffix within AMQP's 255 UTF-8 bytes",
      );
    }
    this.#persistentMessages = options?.persistentMessages ?? true;
    this.#publishTimeoutMs = resolvePublishTimeoutMs(options?.publishTimeoutMs);
    this.#consumerOptions = resolveConsumerOptions(options);
    this.#logger = guardLogger(options?.logger);
    this.#running = this.#newDrain();
    this.#rr = new RequestReplyCore({
      warn: (message) => this.#logger?.warn(message),
      publish: (topic, message, headers) => this.publishWithHeaders(topic, message, headers ?? {}),
      subscribe: (topic, handler, options) => this.#consume(topic, { handler }, options, 'rest'),
      serialize: (message) => serializeMessage(this.#serializer, message),
      now: () => this.#runtime.now(),
      uuid: () => this.#runtime.uuid(),
      setTimeout: (fn, ms) => this.#runtime.setTimeout(fn, ms),
      clearTimeout: (handle) => this.#runtime.clearTimeout(handle),
      isReplyAddress: isTopicInboxAddress,
      isOutage: (error) => isReplyOutage(error, () => this.reachability(), this.#runtime),
      openInbox: createTopicInbox({
        subscribe: (topic, handler, options) => this.#consume(topic, { handler }, options, null),
        uuid: () => this.#runtime.uuid(),
      }),
    });
    this.#supervisor = this.#newSupervisor();
  }

  /** One per `connect()`: a stopped one watches nothing any more. */
  #newSupervisor(): ReconnectSupervisor {
    return new ReconnectSupervisor({
      runtime: this.#runtime,
      mode: 'drive',
      reconnect: () => this.#reconnect(),
      reassert: () => this.#reassertExchange(this.#channel),
      replay: () => this.#replayConsumers(),
      attachFaultListener: (onFault) => this.#attachFaultListeners(onFault),
      onLost: () => this.#logger?.warn(this.#faultText),
      onRestored: () => this.#logger?.info('RabbitMQ works again; every subscription is open'),
    });
  }

  /**
   * Connects to RabbitMQ.
   *
   * @returns Resolves when connected
   * @since 0.1.0
   */
  async connect(): Promise<void> {
    if (this.#ready) {
      return;
    }
    this.#registry.reopen();
    const stops = this.#stops;
    // Another server may have another limit.
    this.#maxMessageSize = Number.POSITIVE_INFINITY;
    this.#exchangeLost = false;
    await this.#openConnection(stops);
    let channel: unknown;
    try {
      channel = await this.#createChannel();
      this.#refuseStopped(stops);
      await this.#reassertExchange(channel);
      this.#refuseStopped(stops);
      this.#channel = channel;
    } catch (error) {
      // Or the connection would keep the process of a failed start alive, and an
      // injected one would keep a channel nobody uses.
      if (channel) await this.#closeChannel(channel);
      // After a disconnect both fields may belong to a later connect already.
      if (stops === this.#stops) {
        const connection = this.#connection;
        this.#connection = null;
        this.#channel = null;
        await this.#closeOwnConnection(connection);
      }
      throw error;
    }
    this.#probe = createCachedProbe<boolean | undefined>({
      probe: () => this.#openThrowawayChannel(),
      // A probe that could not answer inside the bound has told us nothing,
      // not that the broker is gone — the V5-2 rule. `false` (the helper's
      // default) would report a hung broker as positively unreachable.
      fallback: undefined,
      ttlMs: PROBE_TTL_MS,
      timeoutMs: PROBE_TIMEOUT_MS,
      hrtime: this.#runtime.hrtime.bind(this.#runtime),
      setTimer: (fn, ms) => this.#runtime.setTimeout(fn, ms),
      clearTimer: (handle) => this.#runtime.clearTimeout(handle),
    });
    this.#abandoned.clear();
    this.#ready = true;
    // Another `connect()` may have ended meanwhile.
    this.#supervisor.stop();
    this.#supervisor = this.#newSupervisor();
    this.#supervisor.start();
  }

  #newDrain(): HandlerDrain {
    return new HandlerDrain({
      setTimeout: (fn, ms) => this.#runtime.setTimeout(fn, ms),
      clearTimeout: (handle) => this.#runtime.clearTimeout(handle),
    });
  }

  /**
   * Disconnects from RabbitMQ. Handlers that are running get up to five
   * seconds to end and settle their messages, unless the application's stop
   * already waited for them.
   *
   * @returns Resolves when disconnected
   * @since 0.1.0
   */
  async disconnect(): Promise<void> {
    // Without a listener, a connection that breaks while this waits would end the
    // process: stopping the supervisor removes its own.
    const listenAgain = ignoreErrors(this.#connection);
    this.#disconnecting++;
    try {
      await this.#disconnect();
    } finally {
      this.#disconnecting--;
      listenAgain();
    }
  }

  async #disconnect(): Promise<void> {
    this.#stops++;
    this.#supervisor.stop();
    // A running handler may still open the reply inbox, the one without a phase.
    for (const consumer of this.#opening) {
      if (consumer.phase !== null) consumer.stopped = true;
    }
    // Marked as stopped before the first await: a replay still opening a
    // replacement checks that once it is open, and retires it.
    await Promise.all(
      [...this.#activeConsumers.values()]
        .filter(({ phase }) => phase !== null)
        .map((consumer) => this.#stopReceiving(consumer)),
    );
    const left = await Promise.all(
      (['shared', 'rest'] as const)
        .filter((phase) => !this.#abandoned.has(phase))
        .map((phase) => this.#running.wait(phase, SHUTDOWN_DRAIN_MS)),
    );
    if (left.some((count) => count > 0)) {
      this.#logger?.warn(
        'RabbitMQ stopped waiting for a message handler that is still running; its message is delivered again',
      );
    }
    // An inbox may still be opening, and the server may no longer answer it.
    await this.#rr.close({ retireBoundMs: CLOSE_TIMEOUT_MS });
    const consumers = [...this.#activeConsumers.values()];
    this.#activeConsumers.clear();
    // A batch subscription's DEDICATED channel is closed: with an injected
    // connection, which outlives the broker, an open one would keep its
    // unsettled deliveries for ever. Closing it returns them to the queue.
    await Promise.all(consumers.map(({ opened }) => this.#retireConsumer(opened)));
    this.#registry.clear();
    // Before the connection: closing that drops the acknowledgements sent last, and their messages
    // would be delivered again. The server answers a channel's close after it has handled them.
    const [shared, publisher] = [this.#channel, this.#publisher];
    // Handlers have ended or were given up on: none opens another channel now.
    this.#channel = null;
    this.#publisher = null;
    if (publisher !== null) await this.#closePublisher(publisher);
    if (shared) await this.#closeChannel(shared);
    await this.#closeOwnConnection();
    this.#connection = null;
    // Drop the cached probe WITH the connection (the M90b Service Bus rule):
    // a surviving cache would serve a stale `true` inside its TTL for a
    // broker that no longer exists, and then fire real I/O at a closed one.
    this.#probe = null;
    this.#ready = false;
  }

  /**
   * Waits for a cancel or a close, but not for a server that does not answer.
   *
   * @returns Whether it ended in time; one that failed had nothing left to end
   */
  async #answered(work: () => Promise<unknown>): Promise<boolean> {
    let expired = false;
    try {
      await withDeadline(work, {
        timeoutMs: CLOSE_TIMEOUT_MS,
        onTimeout: () => {
          expired = true;
          return new Error('RabbitMQ did not answer');
        },
        timing: resolveProbeTiming(this.#runtime),
      });
    } catch {
      // The channel or the connection is gone already, and the consumer with it.
    }
    return !expired;
  }

  /**
   * Opens a connection, or takes the one of the application. One opened here ignores errors for as
   * long as it lives: an `error` event nobody listens to ends the process, and the supervisor
   * listens only between a connect and a stop.
   *
   * @param stops - `#stops` as the caller read it before its first await
   * @throws {Error} When the broker was disconnected since; the connection is closed again
   */
  async #openConnection(stops: number): Promise<void> {
    const connection = await resolveClient(this.#url, this.#injectedClient, this.#runtime);
    if (this.#injectedClient === undefined) ignoreErrors(connection);
    if (stops !== this.#stops) await this.#closeOwnConnection(connection);
    this.#refuseStopped(stops);
    this.#connection = connection;
  }

  /** @throws {Error} When the broker was disconnected since `stops` was read */
  #refuseStopped(stops: number): void {
    if (stops !== this.#stops) throw new Error('RabbitMQ was disconnected while it was connecting');
  }

  /**
   * Closes a connection when this broker opened it. One that does not answer
   * has its socket ended, or it would keep the process alive.
   */
  async #closeOwnConnection(connection = this.#connection): Promise<void> {
    if (connection === null || this.#injectedClient !== undefined) return;
    if (!(await this.#answered(() => connection.close()))) endSocket(connection);
  }

  /**
   * Stops taking messages for one subscription; what is running goes on. The
   * server may still send some until it has confirmed: those, and the ones a
   * batch was collecting, go back to the queue.
   */
  async #stopReceiving(consumer: ActiveConsumer): Promise<void> {
    if (consumer.stopped) return;
    consumer.stopped = true;
    const { opened } = consumer;
    if (opened === undefined) return;
    for (const message of opened.accumulator?.take() ?? []) {
      this.#giveBack(opened.channel, message);
    }
    opened.cancelled = true;
    await this.#answered(() => opened.channel.cancel(opened.consumerTag));
  }

  /**
   * Ends what a subscription holds on a channel, without waiting for running
   * deliveries. A batch subscription's own channel is closed, which returns
   * its unsettled messages to the queue.
   */
  async #retireConsumer(opened: OpenedConsumer | undefined): Promise<void> {
    if (opened === undefined) return;
    const { accumulator, channel, consumerTag } = opened;
    accumulator?.dispose();
    if (opened.cancelled !== true) await this.#answered(() => channel.cancel(consumerTag));
    if (accumulator !== undefined) await this.#closeChannel(channel);
  }

  /** Closes the channel of publishes. One still opening closes itself, once it is open. */
  async #closePublisher(publisher: Promise<PublishingChannel>): Promise<void> {
    let channel: PublishingChannel | undefined;
    await this.#answered(async () => (channel = await publisher));
    if (channel !== undefined) await this.#closeChannel(channel);
  }

  /** Closes a channel on purpose, so its end starts no recovery. */
  async #closeChannel(channel: object): Promise<void> {
    this.#closingChannels.add(channel);
    this.#forgetPublisher(channel);
    if (isCloseableChannel(channel)) await this.#answered(() => channel.close());
  }

  /**
   * Checks if the broker is connected (lifecycle — M70c).
   *
   * `true` while `connect()` has run and `disconnect()` has not, even during
   * a reconnect window: the lifecycle is intact, the backend is what is
   * down. Reachability is {@linkcode isHealthy}/{@linkcode reachability}.
   *
   * @returns `true` if connected, `false` otherwise
   * @since 0.1.0
   */
  isReady(): boolean {
    return this.#ready;
  }

  /**
   * Stops receiving for the subscriptions of one phase and waits for the
   * handlers that are running. @internal
   *
   * @param phase - Which subscriptions stop
   * @param timeoutMs - The longest wait; `0` does not wait
   * @returns How many deliveries still run
   */
  async drainHandlers(phase: DrainPhase, timeoutMs: number): Promise<number> {
    this.#registry.stop();
    // Each of these is refused once it is open.
    for (const consumer of this.#opening) {
      if (consumer.phase === phase) consumer.stopped = true;
    }
    await Promise.all(
      [...this.#activeConsumers.values()]
        .filter((consumer) => consumer.phase === phase)
        .map((consumer) => this.#stopReceiving(consumer)),
    );
    const left = await this.#running.wait(phase, timeoutMs);
    if (left > 0) this.#abandoned.add(phase);
    return left;
  }

  /**
   * Backend reachability (M70c; a real round trip since M95b §3.6).
   *
   * `false` while the supervisor is in a fault window (the connection
   * dropped and the drive-mode reconnect has not yet succeeded) — that
   * short-circuit performs no round trip and is read ahead of the cache —
   * and `false` with no open connection. Otherwise the answer comes from
   * {@linkcode RabbitMqBroker.#openThrowawayChannel}, cached 5 s and
   * bounded 2 s, resolving `undefined` — could not determine — for a probe
   * that does not answer inside the bound.
   *
   * The M70c probe was `Promise.resolve(!this.#supervisor.faulted)` — a
   * flag read, which a HUNG broker never trips (a paused broker keeps its
   * socket; only a stopped one drops it), so a paused broker reported
   * `reachable: true` while no AMQP handshake could complete.
   *
   * **The cache and the bound live here rather than only at the health
   * indicator**, because the indicator is not the only caller: the realtime
   * backplane's `'messaging'` transport delegates to `isHealthy()` directly
   * and documents that it keeps no cache of its own. Without this, a real
   * round trip fired once per health poll and a paused broker left that
   * caller waiting on a promise that never settled.
   *
   * One bounded-window cost is named rather than hidden: against a PAUSED
   * broker the channel open itself never settles, so each abandoned poll
   * leaves one pending open that the `finally` cannot yet run for; the
   * pending opens settle and close on recovery (or with the connection at
   * `disconnect()`), and amqplib buffers them, so the window is transient
   * rather than a leak. The 5 s cache also bounds how many such pending
   * opens a polling endpoint can accumulate.
   *
   * @returns `true` when the broker answers a channel open, `false` when
   *   it is faulted, unconnected, or refuses the round trip, `undefined`
   *   when the round trip did not answer inside the bound
   * @since 0.1.0
   */
  async reachability(): Promise<boolean | undefined> {
    // Short-circuit, no round trip and NO cache: a fault window is a
    // positively known, always-current outage, and probing through a dying
    // connection would only burn it. Reading it ahead of the cache is what
    // keeps a stopped broker's `down` immediate rather than TTL-delayed.
    if (this.#supervisor.faulted) {
      return false;
    }
    const probe = this.#probe;
    if (probe === null || this.#connection === null) {
      return false;
    }
    return await probe();
  }

  /**
   * The round trip itself (M95b §3.6): open a throwaway channel and close it.
   *
   * `connection.createChannel()` is a real AMQP exchange that a paused broker
   * cannot answer and a stopped one fails outright; it needs no queue, no
   * exchange and no extra permission. The channel is its OWN, so a failure
   * cannot touch `#channel` — the channel the subscriptions share, which a
   * passive queue declare would have closed —
   * and it is released in a `finally`, since a leaked channel per poll would
   * be its own defect.
   */
  async #openThrowawayChannel(): Promise<boolean> {
    const connection = this.#connection;
    if (connection === null) {
      return false;
    }
    try {
      await this.#closedByServer.sent(connection);
      const channel = await connection.createChannel();
      try {
        return true;
      } finally {
        if (isCloseableChannel(channel)) {
          await channel.close();
        }
      }
    } catch {
      // The round trip failed: a stopped broker fails it outright, and a
      // hung one never settles and is resolved by the bound above.
      return false;
    }
  }

  /**
   * Boolean port member (M70c): `false` only when positively unreachable.
   *
   * A probe that could not answer inside the bound reports `true` — "not
   * known down" — because the port contract is boolean and the honest
   * tri-state is what {@linkcode RabbitMqBroker.reachability} carries. This
   * is the `ServiceBusBroker.isHealthy()` shape exactly.
   *
   * @returns `true` when the broker answers the probe or could not be
   *   probed, `false` when it is faulted, unconnected, or refuses it
   * @since 0.1.0
   */
  async isHealthy(): Promise<boolean> {
    const reachable = await this.reachability();
    return reachable !== false;
  }

  /**
   * Publishes a message to a topic.
   *
   * @typeParam T - The message payload type
   * @param topic - The topic to publish to
   * @param message - The message payload
   * @param options - Caller headers, ordering key and de-duplication id
   * @returns Resolves when published
   * @throws {TypeError} When the topic is not non-blank text, or the message is not serializable
   * @throws {RangeError} When the topic exceeds 255 bytes, the headers exceed 64 KiB or the
   *   connection's frame size, or the message exceeds the `max_message_size` the server has reported
   * @throws {PublishTimeoutError} When publishTimeoutMs expires; delivery remains possible (504)
   * @throws {BackendUnavailableError} When nothing was sent — the broker had closed the channel or
   *   the connection, or the subscriptions are not open again after the exchange was deleted — so a
   *   retry is safe (503)
   * @throws {BackendOutcomeUnknownError} When the message was written but not confirmed — the
   *   channel closed first, or the broker nacked it — so it may be stored (504)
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
   * @throws {TypeError} When the topic is not non-blank text, or the message is not serializable
   * @throws {PublishTimeoutError} When publishTimeoutMs expires; delivery remains possible (504)
   * @throws {BackendUnavailableError} When nothing was sent — the broker had closed the channel or
   *   the connection, or the subscriptions are not open again after the exchange was deleted — so a
   *   retry is safe (503)
   * @throws {BackendOutcomeUnknownError} When the message was written but not confirmed — the
   *   channel closed first, or the broker nacked it — so it may be stored (504)
   * @internal
   */
  async publishWithHeaders<T>(
    topic: string,
    message: T,
    headers: Readonly<Record<string, string>>,
    options?: PublishOptions,
  ): Promise<void> {
    checkMessageTopic(topic);
    if (!this.#channel) {
      throw new Error('RabbitMqBroker is not connected');
    }
    const requireRoute =
      (options as (PublishOptions & { [PUBLISH_REQUIRE_ROUTE]?: boolean }) | undefined)?.[
        PUBLISH_REQUIRE_ROUTE
      ] === true;
    const validated = await validatePublishOptions(options);
    // M149 D7: RabbitMQ 4.4 ignores `x-opt-delivery-time` on classic and
    // exclusive queues and delivers at once (probed 2026-12-11), so a delay
    // above 0 is refused before the publish rather than delivered early.
    refuseScheduledDelivery('rabbitmq', validated);
    const wireHeaders = buildTransportHeaders(validated, headers);
    const serialized = serializeMessage(this.#serializer, message);
    // Build properties
    const properties: Record<string, unknown> = {};
    // RabbitMQ's native mapping: `deduplicationId` replaces the random uuid, so
    // a consumer's `MessageMetadata.messageId` is the producer's stable id.
    properties.messageId = validated.deduplicationId ?? this.#runtime.uuid();
    stampPublishTime(properties, wireHeaders, this.#runtime.now());
    // Left out when off: AMQP's own default is not persistent.
    if (this.#persistentMessages) {
      properties.persistent = true;
    }

    const content = Buffer.from(serialized, 'utf8');
    let used: PublishingChannel | undefined;
    try {
      await this.#publishOn(
        async () => {
          used = await this.#openPublisher();
          if (!this.#exchangeLost) return used;
          throw new BackendUnavailableError(PUBLISH_SOURCE, {
            cause: new Error('RabbitMQ no longer has the exchange'),
          });
        },
        this.#exchangeName,
        topic,
        content,
        properties,
        requireRoute,
      );
    } catch (error) {
      // This may be the message that made the limit known.
      this.#checkSize(content);
      if (
        error instanceof UnconfirmedPublishError &&
        used !== undefined &&
        this.#oversized.has(used)
      ) {
        // The message RabbitMQ refused was another one.
        throw new BackendOutcomeUnknownError(PUBLISH_SOURCE, {
          cause: new RefusedNeighbourError('RabbitMQ refused another message', { cause: error }),
        });
      }
      // Whether the channel has closed is what tells a channel that was gone
      // (nothing was sent) from any other rejection, without reading the
      // wording of amqplib's error.
      throw classifyPublishFailure(error, used !== undefined && this.#closedChannels.has(used));
    }
  }

  /**
   * The channel publishes go through: the open one, or a new one when there is
   * none or RabbitMQ has closed it. Publishes that ask together share it.
   *
   * @throws {BackendUnavailableError} When no channel could be opened
   */
  #openPublisher(): Promise<PublishingChannel> {
    if (this.#publisher !== null) return this.#publisher;
    const opening: Promise<PublishingChannel> = this.#openPublishChannel(
      () => this.#publisher === opening,
    ).catch((error: unknown) => {
      if (this.#publisher === opening) this.#publisher = null;
      throw new BackendUnavailableError(PUBLISH_SOURCE, { cause: error });
    });
    this.#publisher = opening;
    return opening;
  }

  /**
   * @param wanted - Whether publishes still wait for this channel once it is open
   * @throws {Error} When it cannot be used
   */
  async #openPublishChannel(wanted: () => boolean): Promise<PublishingChannel> {
    if (this.#channel === null) throw new Error('RabbitMqBroker is not connected');
    const channel = (await this.#openChannel()) as PublishingChannel;
    if (!wanted()) {
      // The broker was disconnected, or replaced its connection, meanwhile.
      await this.#closeChannel(channel);
      throw new Error('RabbitMQ was disconnected while a channel was opening');
    }
    this.#publishChannel = channel;
    return channel;
  }

  /** Lets the next publish open another channel, when this is the one they use. */
  #forgetPublisher(channel: object): void {
    if (this.#publishChannel !== channel) return;
    this.#publishChannel = null;
    this.#publisher = null;
  }

  /** The largest frame agreed with the server: a message's properties and headers share one. */
  #frameSize(): number {
    const model = this.#connection as { connection?: { frameMax?: unknown } } | null;
    const size = model?.connection?.frameMax;
    return typeof size === 'number' ? size : Infinity;
  }

  /**
   * Refuses a message the server is known to refuse: it answers one by closing
   * the channel, and every publish still waiting on it fails with it.
   */
  #checkSize(content: Uint8Array): void {
    if (content.length > this.#maxMessageSize) {
      throw tooLargeForAmqp(`the message exceeds the server's ${this.#maxMessageSize} bytes`);
    }
  }

  /**
   * One bounded publish path for original, retry, and dead-letter traffic.
   *
   * @param open - Gives the channel; its opening counts towards the bound
   */
  async #publishOn(
    open: () => Promise<PublishingChannel>,
    exchange: string,
    routingKey: string,
    content: Uint8Array,
    properties: Record<string, unknown>,
    requireRoute = false,
  ): Promise<void> {
    const unencodable = amqpShortStringProblem(routingKey, properties);
    if (unencodable !== null) {
      // Never quoted: the refused value may be caller data.
      throw tooLargeForAmqp(`the ${unencodable} exceeds AMQP's 255 UTF-8 byte limit`);
    }
    const dispositionId = requireRoute ? this.#runtime.uuid() : undefined;
    const outgoing =
      dispositionId === undefined
        ? properties
        : {
            ...properties,
            mandatory: true,
            headers: Object.fromEntries([
              ...Object.entries(properties.headers as Record<string, unknown>),
              [DISPOSITION_ID, dispositionId],
            ]),
          };
    const { headers, ...others } = outgoing as Record<string, unknown>;
    const room = Math.min(MAX_HEADER_TABLE, this.#frameSize() - amqpPropertiesSize(others));
    if (amqpTableSize((headers ?? {}) as object) > room) {
      // Checked here for the same reason as the names above.
      throw tooLargeForAmqp(`the headers exceed ${room} bytes`);
    }
    this.#checkSize(content);
    const timeoutMs = this.#publishTimeoutMs;
    await withDeadline(
      async (signal) => {
        const channel = await open();
        signal.throwIfAborted();
        const confirmed = this.#confirmed;
        // Normal pub/sub may legitimately have no interested queue. A disposition
        // may not: a positive confirm also arrives for an unroutable publish.
        if (requireRoute && (!confirmed || !isCloseObservable(channel))) {
          throw new Error('RabbitMQ routed publish requires confirms and on/off return listeners');
        }
        if (!confirmed) {
          channel.publish(exchange, routingKey, content, outgoing);
          return;
        }
        await publishConfirmed(
          channel,
          exchange,
          routingKey,
          content,
          outgoing,
          dispositionId,
          requireRoute ? signal : undefined,
          // amqplib 0.10 queues the confirm callback before it encodes, so after
          // a throw every later confirm on this channel would settle the
          // publish before its own.
          () => void this.#retireChannel(channel),
        );
      },
      {
        timeoutMs,
        onTimeout: () =>
          new PublishTimeoutError(
            `RabbitMQ did not accept the message published to exchange "${exchange}" ` +
              `with routing key "${routingKey}" within ${timeoutMs} ms (publishTimeoutMs); ` +
              'it may still be accepted',
            { topic: routingKey, timeoutMs },
          ),
        timing: {
          setTimer: (fn, ms) => this.#runtime.setTimeout(fn, ms),
          clearTimer: (handle) => this.#runtime.clearTimeout(handle),
        },
      },
    );
  }

  /**
   * Subscribes to a topic. `*` stands for one word of a published topic and
   * `#` for any number of them; the handler's `metadata.topic` is the topic the
   * message was published to.
   *
   * @typeParam T - The message payload type
   * @param topic - The topic to subscribe to
   * @param handler - The handler to invoke for each message
   * @param options - Optional subscription options (queue for consumer group)
   * @returns The subscription handle
   * @throws {TypeError} When the topic is not non-blank text or has a `>`
   *   segment, or the handler is not a function
   * @throws {RangeError} When the topic or the queue name does not fit AMQP
   * @throws {Error} When the broker is not connected, or `disconnect()` began meanwhile
   * @throws {QueueTopicConflictError} When `queue` already serves another topic
   * @throws {SharedDefaultQueueError} When the topic already has a subscriber
   *   without `queue` and `fanOut`
   * @throws {BackendUnavailableError} When the channel had closed, or the exchange was deleted:
   *   subscribe again once the broker is reachable
   * @throws {Error} When the application is stopping
   * @since 0.1.0
   */
  async subscribe<T>(
    topic: string,
    handler: MessageHandler<T>,
    options?: SubscribeOptions,
  ): Promise<ISubscription> {
    this.#checkSubscribe(topic, handler);
    const work = { handler: handler as MessageHandler<unknown> };
    return await this.#registry.open({ topic, kind: 'subscribe', options }, () =>
      this.#consume(topic, work, options),
    );
  }

  /** The argument checks `subscribe`, `subscribeBatch` and `respond` share. */
  #checkSubscribe(topic: unknown, handler: unknown): void {
    checkMessageTopic(topic);
    checkMessageHandler(handler);
    if (topic.split('.').includes('>')) {
      throw new TypeError(
        'RabbitMqBroker does not know the wildcard ">"; use "#" for any number of segments',
      );
    }
  }

  /**
   * Opens one subscription.
   *
   * @param topic - The topic to bind the queue to
   * @param work - The handler, with batch bounds for a batch subscription
   * @param options - The caller's options
   * @param role - Which stop phase it belongs to, when the queue does not
   *   decide it: `rest` for a responder, `null` for the reply inbox
   * @returns The subscription handle
   */
  async #consume(
    topic: string,
    work: ConsumerWork,
    options: SubscribeOptions | undefined,
    role?: DrainPhase | null,
  ): Promise<ISubscription> {
    const independent = wantsFanOut(options);
    // F3: the broker's own reply inbox names its queue AND is transient. A
    // marker on the internal call says so, never the queue's NAME: a consumer
    // group may be called `rr.inbox.orders` and stays a durable queue.
    const transient =
      (options as InternalSubscribeOptions | undefined)?.[REPLY_INBOX_TRANSIENT] === true;
    validateConsumerQueue(options?.queue, this.#consumerOptions, transient);
    // Checked before any channel operation: an oversized name would leave the
    // channel's RPC slot waiting forever, stalling every later
    // subscribe on it (M106 re-audit O1). Never quoted — either may be caller data.
    if (!fitsAmqpShortString(topic)) {
      throw new RangeError(
        "RabbitMQ cannot subscribe: the topic exceeds AMQP's 255 UTF-8 byte limit",
      );
    }
    if (options?.queue !== undefined && !fitsAmqpShortString(options.queue)) {
      throw new RangeError(
        "RabbitMQ cannot subscribe: the queue name exceeds AMQP's 255 UTF-8 byte limit",
      );
    }
    if (!this.#channel) {
      throw new Error('RabbitMqBroker is not connected');
    }
    // Refused before anything is declared: a durable queue would stay on the server.
    if (role !== null && this.#disconnecting > 0) {
      throw new Error('RabbitMqBroker disconnected while subscribing');
    }

    const isPrivate = options?.queue === undefined;
    // X10-1: a caller-supplied queue name is a consumer GROUP — durable, so it
    // survives a broker restart. A private queue is exclusive and deleted with
    // its consumer. RabbitMQ 4 refuses a transient queue that is not exclusive.
    const declareOptions: QueueDeclareOptions =
      isPrivate || transient ? { exclusive: true, autoDelete: true } : { durable: true };
    const retry = this.#consumerOptions.retry && 'durable' in declareOptions;

    // Without confirms and return listeners no failure can be disposed of, so
    // each stays unacked and the consumer stalls once `prefetch` is reached.
    // Without close() a failed disposition cannot release its channel, so the
    // replacement channel recovery opens would leave the originals stranded.
    if (
      retry &&
      (!this.#confirmed || !isCloseObservable(this.#channel) || !isCloseableChannel(this.#channel))
    ) {
      throw new Error(
        'RabbitMQ consumer retries need a confirm channel with on/off return listeners and ' +
          'close(); inject a connection providing createConfirmChannel() or set ' +
          'consumerRetry: false',
      );
    }

    const id = this.#runtime.uuid();
    const consumer: ActiveConsumer = {
      id,
      topic,
      matches: topicMatcher(topic),
      queue: options?.queue ?? `${this.#defaultQueue}-${id}`,
      isPrivate,
      declareOptions,
      retry,
      phase: role === undefined ? (isPrivate ? 'rest' : 'shared') : role,
      work,
      running: this.#newDrain(),
      stopped: false,
      reportedBinding: false,
    };
    const stops = this.#stops;
    const channel = this.#channel;
    let opened: OpenedConsumer;
    this.#opening.add(consumer);
    try {
      opened = await this.#openConsumer(consumer);
    } catch (error) {
      if (!this.#exchangeLost && isRefusal(error)) throw error;
      throw new BackendUnavailableError(SUBSCRIBE_SOURCE, { cause: error });
    } finally {
      this.#opening.delete(consumer);
    }
    // The reply inbox stays usable for as long as its channel does.
    const isLate = consumer.stopped || (stops !== this.#stops && this.#channel !== channel);
    if (this.#channel === null || isLate) {
      consumer.stopped = true;
      await this.#retireConsumer(opened);
      throw new Error('RabbitMqBroker disconnected while subscribing');
    }
    consumer.opened = opened;
    this.#activeConsumers.set(id, consumer);
    return markFanOut({ unsubscribe: () => this.#unsubscribe(consumer) }, independent);
  }

  async #unsubscribe(consumer: ActiveConsumer): Promise<void> {
    // Removed before the first await, so a replay in flight sees the
    // subscription gone and retires what it opened for it.
    if (!this.#activeConsumers.delete(consumer.id)) return;
    await this.#stopReceiving(consumer);
    // A batch subscription's own channel is closed, and with it goes the
    // settlement of a batch that is still being handled.
    if ('maxSize' in consumer.work) {
      await endAfterHandlers({
        stop: () => {},
        idle: (timeoutMs) => consumer.running.wait('rest', timeoutMs),
        finish: async () => {
          await this.#retireConsumer(consumer.opened);
          await this.#deletePrivateQueue(consumer);
        },
      });
    } else await this.#deletePrivateQueue(consumer);
  }

  async #deletePrivateQueue(consumer: ActiveConsumer): Promise<void> {
    const channel = this.#channel as ConsumeChannel | null;
    if (consumer.isPrivate && channel !== null) {
      await this.#answered(() => channel.deleteQueue(consumer.queue));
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
   * Subscribes to a topic in batches (M149 D8). RabbitMQ delivers one
   * message per callback, so a batch subscription ACCUMULATES deliveries
   * under `maxWaitMs` on its OWN channel with prefetch `maxSize` (R6): the
   * channel holds at most one full batch of unacked deliveries, and no
   * other consumer's prefetch changes. Settlement is per batch: a resolved
   * handler ACKs every message; a throw fails every message through the
   * broker's existing per-message retry and dead-letter path — the SAME
   * disposition a single message already fails through.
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
   * @throws {BackendUnavailableError} As {@linkcode subscribe}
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
    const batchHandler = handler as BatchMessageHandler<unknown>;
    return await this.#registry.open({ topic, kind: 'subscribe', options }, () =>
      this.#consume(topic, { batchHandler, maxSize, maxWaitMs }, options),
    );
  }

  /**
   * Sends a request and awaits a single correlated reply.
   *
   * @typeParam TReq - The request payload type
   * @typeParam TRes - The reply payload type
   * @param topic - Destination topic a responder is listening on
   * @param message - The request payload
   * @param options - Reply timeout behavior
   * @returns The reply
   * @since 0.1.0
   */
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
   * @typeParam TReq - The request payload type
   * @typeParam TRes - The reply payload type
   * @param topic - The request topic to respond on
   * @param handler - Invoked per request; its result is returned to the caller
   * @param options - Consumer group behavior
   * @returns The active subscription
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

  /**
   * Opens a channel on the current connection — the ONE channel
   * factory, used by `connect()` and by the drive-mode reconnect alike, so a
   * reconnected broker keeps publisher confirms.
   *
   * A connection that can open a confirm channel gets one (a real amqplib
   * connection always can). One that cannot keeps a plain channel, and the
   * broker says so once: publishes on it resolve before RabbitMQ has stored
   * anything.
   */
  async #openChannel(): Promise<unknown> {
    const connection = this.#connection;
    if (connection === null) throw new Error('RabbitMQ has no connection');
    await this.#closedByServer.sent(connection);
    if (typeof connection.createConfirmChannel === 'function') {
      const channel = await connection.createConfirmChannel();
      this.#observeChannelErrors(connection, channel);
      this.#confirmed = true;
      return channel;
    }
    const channel = await connection.createChannel();
    this.#observeChannelErrors(connection, channel);
    this.#confirmed = false;
    if (!this.#warnedUnconfirmed) {
      this.#warnedUnconfirmed = true;
      this.#logger?.warn(
        'RabbitMqBroker: the injected AMQP connection has no ' +
          'createConfirmChannel(), so publishes are NOT confirmed: publish() resolves ' +
          'before RabbitMQ has stored the message, and a broker failure can lose it',
      );
    }
    return channel;
  }

  /** Opens a channel to receive on, with the window `prefetch` gives. */
  async #createChannel(prefetch?: number): Promise<unknown> {
    const channel = await this.#openChannel();
    await this.#applyPrefetch(channel, prefetch);
    return channel;
  }

  /**
   * Gives a channel this broker opened a `'close'` listener that records it as
   * closed, and an `'error'` listener that logs once and starts drive-mode
   * recovery.
   *
   * amqplib emits `'error'` on a channel the server closes (a refused
   * declaration, a publish to a deleted exchange, an unknown delivery tag),
   * and the channel is dead from then on. A channel is an `EventEmitter`, so
   * with no listener that emit throws, and amqplib's frame handler turns the
   * throw into a protocol error that tears down the WHOLE connection. With
   * the listener the error is logged once, the call that caused it rejects
   * on its own, and a closed shared channel, or the dedicated channel of a
   * batch subscription that is consuming, faults the supervisor:
   * health reports the fault, and the reconnect opens a fresh shared channel
   * and replays every consumer, each batch subscription on a fresh dedicated
   * channel. A channel this broker is already closing or has replaced is
   * left alone, and so is the one of publishes: the next publish opens
   * another. When a call on any of them finds the exchange gone, every
   * subscription is opened again, because the bindings went with the exchange.
   * Applied to every
   * channel the shared factory opens.
   *
   * @param connection - The connection the channel was opened on
   * @param channel - The channel just opened
   */
  #observeChannelErrors(connection: IAmqpConnection, channel: unknown): void {
    const emitter = channel as {
      on?: (event: string, listener: (error: unknown) => void) => unknown;
      setMaxListeners?: (count: number) => unknown;
    } | null;
    if (typeof emitter?.on !== 'function') return;
    // Every publish waiting for its confirm holds one `close` listener and
    // removes it, so Node's leak warning at ten would name load, not a leak.
    emitter.setMaxListeners?.(0);
    emitter.on('close', () => {
      this.#closedChannels.add(emitter);
      this.#forgetPublisher(emitter);
    });
    const closedByServer = this.#closedByServer.opened(connection, channel);
    let reported = false;
    emitter.on('error', (error: unknown) => {
      if (reported) return;
      reported = true;
      closedByServer();
      const limit = OVER_MAX_MESSAGE_SIZE.exec(describeError(error))?.[1];
      if (limit !== undefined) {
        this.#maxMessageSize = Number(limit);
        this.#oversized.add(emitter);
      }
      this.#logger?.error(`RabbitMQ channel error: ${describeError(error)}`);
      // The channel is NOT closed here: amqplib emits before it marks the
      // channel closed, and a close sent now would follow its CloseOk.
      if (isExchangeGone(error)) this.#recoverExchange();
      else this.#startChannelRecovery(emitter);
    });
  }

  /** Declares a deleted exchange and opens every subscription again. */
  #recoverExchange(): void {
    this.#exchangeLost = true;
    if (this.#channel) this.#startChannelRecovery(this.#channel);
  }

  /**
   * Injected minimal facades may omit QoS; real amqplib always supplies it.
   *
   * @param channel - The channel to bound
   * @param prefetch - The window this channel carries; the broker default
   *   when absent. A batch subscription passes its `maxSize` (R6), so the
   *   channel holds at most one full batch of unacked deliveries; every
   *   other channel keeps the default.
   */
  async #applyPrefetch(channel: unknown, prefetch?: number): Promise<void> {
    const qos = channel as { prefetch?: (count: number) => Promise<unknown> };
    if (typeof qos.prefetch === 'function') {
      await qos.prefetch(prefetch ?? this.#consumerOptions.prefetch);
    } else {
      this.#logger?.error(
        'RabbitMqBroker: injected channel has no prefetch(); deliveries are unbounded',
      );
    }
  }

  /**
   * Declares the topic exchange (idempotent).
   */
  async #reassertExchange(channel: unknown): Promise<void> {
    const realChannel = channel as {
      assertExchange(exchange: string, type: string, options?: unknown): Promise<void>;
    };
    await realChannel.assertExchange(this.#exchangeName, 'topic', { durable: true });
  }

  /**
   * Opens a subscription's consumer, for a new subscription and for the replay
   * alike. A batch subscription (M149 D8) gets its OWN channel with prefetch
   * `maxSize` (R6): it can then hold at most one full batch of unsettled
   * messages, and no other consumer's prefetch changes.
   *
   * @param consumer - What the subscription asks for
   * @returns What it holds on the server
   * @throws The server's error when it refuses a declaration or the consume; a
   *   batch subscription's channel is then closed and the broker is not faulted
   */
  async #openConsumer(consumer: ActiveConsumer): Promise<OpenedConsumer> {
    if (!('maxSize' in consumer.work)) {
      return await this.#startConsumer(this.#channel as ConsumeChannel, consumer);
    }
    const channel = (await this.#createChannel(consumer.work.maxSize)) as ConsumeChannel;
    try {
      const opened = await this.#startConsumer(channel, consumer);
      // The channel joins the batch channels — whose server close faults the
      // broker — only now: before that it carries no subscription, and its
      // failure belongs to this call alone.
      this.#batchChannels.add(channel);
      return opened;
    } catch (error) {
      await this.#closeChannel(channel);
      throw error;
    }
  }

  /** Declares a consumer's queues and binding on a channel and starts it. */
  async #startConsumer(channel: ConsumeChannel, consumer: ActiveConsumer): Promise<OpenedConsumer> {
    const { queue, topic, work } = consumer;
    // The exchange is not declared here: made again after a deletion, it would
    // lack the bindings of every other queue, and no publish could tell.
    // With the shape the subscription's intent demands (X10-1), not a fixed one.
    await channel.assertQueue(queue, consumer.declareOptions);
    await channel.bindQueue(queue, this.#exchangeName, topic);
    if (consumer.retry) await this.#assertRetryTopology(channel, queue);

    const track = (delivery: Promise<void>): Promise<void> => {
      if (consumer.phase === null) return delivery;
      return this.#running.track(consumer.phase, consumer.running.track('rest', delivery));
    };
    // AMQP delivers one message per callback, so a batch ACCUMULATES under
    // `maxWaitMs`; its flushes are serialized, one batch in flight at a time.
    const accumulator =
      'maxSize' in work
        ? createBatchAccumulator<DeliveredMessage>({
            clock: {
              setTimeout: (fn, ms) => this.#runtime.setTimeout(fn, ms),
              clearTimeout: (handle) => this.#runtime.clearTimeout(handle),
            },
            maxSize: work.maxSize,
            maxWaitMs: work.maxWaitMs,
            onFlush: (items) =>
              track(this.#settleBatch(channel, consumer, work.batchHandler, items)),
          })
        : undefined;

    // A failed consume leaves the accumulator empty, so it holds no timer.
    const { consumerTag } = await channel.consume(
      queue,
      (msg) => {
        if (!msg) {
          this.#onConsumerCancelled(consumer, channel);
          return;
        }
        const message = msg as DeliveredMessage;
        if (consumer.stopped) return this.#giveBack(channel, message);
        if (accumulator !== undefined) return accumulator.add(message);
        return track(this.#settleMessage(channel, consumer, message));
      },
      { noAck: false },
    );
    return { consumerTag, channel, ...(accumulator !== undefined && { accumulator }) };
  }

  /** Returns a message that will not be handled here to its queue. */
  #giveBack(channel: ConsumeChannel, message: DeliveredMessage): void {
    try {
      channel.nack(message, false, true);
    } catch {
      // The channel is closed, which has returned the message already.
    }
  }

  /**
   * The server ended a consumer by itself, because its queue was deleted or
   * moved to another node. The connection stays open, so nothing else reports it.
   */
  #onConsumerCancelled(consumer: ActiveConsumer, channel: object): void {
    if (consumer.stopped || this.#closingChannels.has(channel)) return;
    this.#subscriptionLost = true;
    this.#fault(
      `RabbitMQ cancelled the consumer of queue ${JSON.stringify(consumer.queue)}; opening it again`,
    );
  }

  /** Starts recovery; the text is logged unless one is under way. */
  #fault(text: string): void {
    this.#faultText = text;
    this.#supervisor.fault();
  }

  /**
   * Refuses a message that reached the queue through a binding this
   * subscription did not make. The queue keeps every binding it ever had, so
   * one that another topic made earlier still delivers here. A copy from a
   * retry queue comes through the default exchange, and a message through an
   * exchange of the application's own is one it routed here itself.
   *
   * @returns Whether the message was refused
   */
  async #refuseForeign(
    channel: ConsumeChannel,
    consumer: ActiveConsumer,
    message: DeliveredMessage,
  ): Promise<boolean> {
    const { exchange, routingKey } = message.fields ?? {};
    if (exchange !== this.#exchangeName || routingKey === undefined) return false;
    if (consumer.matches(routingKey)) return false;
    const { queue, topic } = consumer;
    if (!consumer.reportedBinding) {
      consumer.reportedBinding = true;
      this.#logger?.warn(
        describeLogText(
          `RabbitMQ queue "${queue}" also receives "${routingKey}", which its subscription to "${topic}" did not ask for; ` +
            `remove that binding from exchange "${this.#exchangeName}". Its messages are not handled here`,
        ),
      );
    }
    const failure = new Error(`The queue serves the topic "${topic}"`);
    const disposition = { failed: true, failure, final: true, reported: true };
    await this.#disposeDelivery(channel, consumer, message, disposition);
    return true;
  }

  /** Runs the handler for one message and settles it. */
  async #settleMessage(
    channel: ConsumeChannel,
    consumer: ActiveConsumer,
    message: DeliveredMessage,
  ): Promise<void> {
    if (await this.#refuseForeign(channel, consumer, message)) return;
    const { handler } = consumer.work as { readonly handler: MessageHandler<unknown> };
    let disposition: DeliveryDisposition = { failed: false };
    try {
      const { message: payload, metadata } = this.#read(consumer, message);
      await handler(payload, metadata);
    } catch (failure) {
      disposition = { failed: true, failure };
    }
    await this.#disposeDelivery(channel, consumer, message, disposition);
  }

  /** Whether a failure is final; `isRetryable` is asked once. */
  #verdictOn(failure: unknown): () => Promise<boolean> {
    return sharedVerdict(failure, this.#consumerOptions, (described) =>
      this.#reportFailure(`RabbitMQ retry classifier failed: ${described}`),
    );
  }

  /** Reads one delivery. @throws {UnreadableMessageError} When the serializer cannot */
  #read(consumer: ActiveConsumer, message: DeliveredMessage): BatchMessage<unknown> {
    let payload: unknown;
    try {
      payload = this.#serializer.deserialize<unknown>(new TextDecoder().decode(message.content));
    } catch (error) {
      throw new UnreadableMessageError(error);
    }
    const topic = topicOf(message, consumer.topic);
    return { message: payload, metadata: deliveryMetadata(topic, message.properties ?? {}) };
  }

  /**
   * Asserts the retry and dead-letter topology a durable subscription's
   * shape demands — the ONE implementation shared by the per-message and
   * batch consume paths, so a batch replay re-declares exactly the shapes
   * RabbitMQ 4 expects.
   *
   * @param realChannel - The channel to assert on
   * @param queueName - The consumer's queue
   */
  async #assertRetryTopology(realChannel: ConsumeChannel, queueName: string): Promise<void> {
    const policy = this.#consumerOptions;
    for (const delay of new Set(policy.delaysMs)) {
      // The original is acked once this copy is confirmed, so the copy must
      // survive its own expiry. Classic dead-lettering is at-most-once and
      // drops the copy when Q cannot take it (measured on RabbitMQ 4: Q
      // absent at expiry, created a second later, received nothing in 240 s).
      // A quorum queue with at-least-once dead-lettering holds it and
      // redelivers once Q exists; reject-publish overflow is what that
      // strategy requires.
      await realChannel.assertQueue(`${queueName}.retry.${delay}ms`, {
        durable: true,
        arguments: {
          'x-queue-type': 'quorum',
          'x-dead-letter-strategy': 'at-least-once',
          'x-overflow': 'reject-publish',
          'x-message-ttl': delay,
          'x-dead-letter-exchange': '',
          'x-dead-letter-routing-key': queueName,
        },
      });
    }
    await realChannel.assertQueue(`${queueName}.dead`, {
      durable: true,
      arguments: { 'x-max-length': policy.deadLetterMaxLength },
    });
  }

  /**
   * The ONE per-delivery disposition path: ack a success, nack a failure
   * when retries are off, or — with the retry topology — re-publish the
   * original to its retry or dead queue and ack it. Shared by the
   * per-message consume callback and every message of a failed batch
   * (M149 D8), so batch settlement fails messages through exactly the path
   * a single message already fails through.
   *
   * Disposition runs outside the handler's try: ack/publish failures never
   * become handler failures and never trigger a second disposition. A
   * failed disposition leaves the original unacked and starts recovery —
   * channel closure returns it to the queue.
   *
   * @param realChannel - The channel the delivery arrived on
   * @param consumer - The subscription (its queue names the retry and dead ones)
   * @param message - The delivery
   * @param disposition - The handler's outcome for this delivery or batch
   */
  async #disposeDelivery(
    realChannel: ConsumeChannel,
    consumer: ActiveConsumer,
    message: DeliveredMessage,
    disposition: DeliveryDisposition,
  ): Promise<void> {
    const { failed, failure, final, reported, verdict } = disposition;
    const queueName = consumer.queue;
    const properties = message.properties ?? {};
    const policy = this.#consumerOptions;
    // Whether this delivery's own failure still has to be logged. A batch logs
    // its failure once, for the whole batch.
    let unreported = failed && reported !== true;
    try {
      if (!failed) {
        realChannel.ack(message);
        return;
      }
      if (!consumer.retry) {
        realChannel.nack(message, false, false);
        if (unreported) {
          unreported = false;
          this.#reportFailure(`Message handler failed: ${describeError(failure)}`);
        }
        return;
      }
      const incoming = properties.headers as Record<string, unknown> | undefined;
      const attemptHeader = incoming?.['x-setu-attempt'];
      const validAttempt =
        attemptHeader === undefined ||
        (Number.isSafeInteger(attemptHeader) && (attemptHeader as number) >= 1);
      const attempt = validAttempt && attemptHeader !== undefined ? (attemptHeader as number) : 1;
      let dead =
        final === true ||
        !validAttempt ||
        (await (verdict ?? this.#verdictOn(failure))()) ||
        attempt >= policy.maxAttempts;
      const delay = policy.delaysMs[Math.min(attempt - 1, policy.delaysMs.length - 1)]!;
      // Every failure is reported where it happened, as the Redis Streams and
      // NATS adapters report theirs. A message on its way to a retry queue would
      // otherwise stay silent until it is dead-lettered — about 12 minutes at
      // the defaults — and a dead-lettered one is reported by the line below,
      // so it is not reported twice.
      if (!dead && unreported) {
        unreported = false;
        this.#reportFailure(
          `Message handler failed (attempt ${attempt} of ${policy.maxAttempts}): ${describeError(failure)}`,
        );
      }
      const topic = topicOf(message, consumer.topic);
      // CC/BCC are sender-selected routing keys: re-published to the
      // default exchange they deliver the copy to any queue they name.
      const kept = Object.entries(incoming ?? {}).filter(([key]) => key !== 'CC' && key !== 'BCC');
      // RabbitMQ validates user_id against the publishing connection, so
      // another user's ID closes the channel and redelivers in a loop.
      const copied = Object.fromEntries(
        Object.entries(properties).filter(([key]) => key !== 'expiration' && key !== 'userId'),
      );
      const copyTo = (
        queue: string,
        headers: readonly [string, unknown][],
        sent: object = copied,
      ): Promise<void> => {
        // fromEntries keeps even "__proto__" as an own data property.
        const all = Object.fromEntries([...headers, [ROUTING_KEY, topic]]);
        const outgoing = { ...sent, headers: all, persistent: true };
        // On the message's own channel: when the copy fails, both go back together.
        const open = (): Promise<PublishingChannel> => Promise.resolve(realChannel);
        return this.#publishOn(open, '', queue, message.content, outgoing, true);
      };
      if (!dead) {
        try {
          const counted: [string, unknown] = ['x-setu-attempt', attempt + 1];
          await copyTo(`${queueName}.retry.${delay}ms`, [...kept, counted]);
        } catch (error) {
          if (!isTooLarge(error)) throw error;
          // No room for the attempt count, so this attempt was the last.
          dead = true;
        }
      }
      const target = `${queueName}.dead`;
      let remark = '';
      if (dead) {
        const about: [string, unknown][] = [
          ['x-setu-attempts', attempt],
          ['x-setu-topic', topic],
          ['x-setu-error', deadLetterReason(failure)],
        ];
        const original = kept.filter(([key]) => !isFailureHeader(key));
        // Without the properties that cannot be sent again.
        const plain = Object.fromEntries(Object.entries(copied).filter(isWritableProperty));
        remark = await storeDeadLetter([
          () => copyTo(target, [...original, ...about]),
          () => copyTo(target, [...original.filter(isWritableHeader), ...about], plain),
          () => copyTo(target, about, plain),
        ]);
      }
      realChannel.ack(message);
      if (dead) {
        unreported = false;
        this.#reportFailure(
          describeLogText(
            `RabbitMQ dead-lettered to "${target}", topic "${topic}", attempts ${attempt}${remark}: ${deadLetterReason(
              failure,
            )}`,
          ),
        );
      }
    } catch (error) {
      // Leave the original unacked when disposition fails; channel closure
      // returns it to Q. A timed-out confirm can arrive late, so requeueing
      // immediately would create an unbounded duplicate loop.
      // A dead-letter publish that failed never reached the line that names the
      // handler's error, so it is named here.
      if (unreported) {
        this.#reportFailure(`Message handler failed: ${describeError(failure)}`);
      }
      this.#reportFailure(
        `RabbitMQ disposition failed; original remains unacked: ${describeError(error)}`,
      );
      await this.#retireChannel(realChannel);
    }
  }

  /**
   * Reports one failure line. {@linkcode RabbitMqBroker.#disposeDelivery} treats
   * any throw inside it as a failed disposition that starts recovery, which is
   * why the logger is guarded where the broker takes it.
   *
   * @param line - The complete diagnostic; never a message body
   */
  #reportFailure(line: string): void {
    this.#logger?.error(line);
  }

  /**
   * Settles one flushed batch (M149 D8): invokes the handler ONCE with every
   * message that can be read — one that cannot fails alone — and settles per
   * batch: a resolve ACKs every message, a throw fails every message through
   * the SAME per-message retry and dead-letter path.
   *
   * @param channel - The batch subscription's dedicated channel
   * @param consumer - The subscription
   * @param handler - Its batch handler
   * @param items - The flushed deliveries, at least one and at most `maxSize`
   */
  async #settleBatch(
    channel: ConsumeChannel,
    consumer: ActiveConsumer,
    handler: BatchMessageHandler<unknown>,
    items: readonly DeliveredMessage[],
  ): Promise<void> {
    if (consumer.stopped) {
      for (const item of items) this.#giveBack(channel, item);
      return;
    }
    const taken: DeliveredMessage[] = [];
    const batch: BatchMessage<unknown>[] = [];
    for (const item of items) {
      if (await this.#refuseForeign(channel, consumer, item)) continue;
      try {
        batch.push(this.#read(consumer, item));
        taken.push(item);
      } catch (failure) {
        await this.#disposeDelivery(channel, consumer, item, { failed: true, failure });
      }
    }
    if (batch.length === 0) return;
    let disposition: DeliveryDisposition = { failed: false };
    try {
      await handler(batch);
    } catch (failure) {
      const verdict = this.#verdictOn(failure);
      disposition = { failed: true, failure, reported: true, verdict };
      // Reported ONCE, with the message count: a failed batch of 100 must not
      // write 100 identical lines. The dead-letter line stays per message,
      // where each message's own attempt is known.
      this.#reportFailure(
        `Message handler failed (batch of ${batch.length}): ${describeError(failure)}`,
      );
    }
    for (const item of taken) {
      await this.#disposeDelivery(channel, consumer, item, disposition);
    }
  }

  /**
   * Closes the channel a failed disposition, or a publish that could not be
   * encoded, ran on. For a channel with subscriptions it starts drive-mode
   * recovery: without it a live channel keeps every such original unacked until `prefetch` of them stall the consumer, because the fault listeners
   * watch the connection only and closing a channel does not reach them.
   * Closing returns the originals to `Q`; the replay re-declares the retry and
   * dead queues before consuming, so a deleted destination is repaired too.
   * Concurrent failures on one channel close it once, and a channel already
   * replaced by an earlier recovery is left alone. Batch channels (M149 D8)
   * are recovered the same way: the replay re-establishes them on a fresh
   * dedicated channel.
   */
  async #retireChannel(channel: object): Promise<void> {
    const recovers = this.#startChannelRecovery(channel);
    // Nor does the channel of publishes start any: the next publish opens another.
    if (recovers || !this.#closingChannels.has(channel)) await this.#closeChannel(channel);
  }

  /**
   * Faults the supervisor for a channel that can no longer carry work: the
   * current shared channel, or a batch subscription's dedicated channel. A
   * batch channel faults the whole broker rather than reopening just its own
   * subscription, so one recovery path serves both: the replay retires and
   * re-establishes every consumer, and no channel is left dead without
   * recovery. Each channel starts recovery once; one already closing, or a
   * shared channel an earlier recovery replaced, starts none.
   *
   * @param channel - The channel that failed
   * @returns Whether this call started recovery for the channel
   */
  #startChannelRecovery(channel: object): boolean {
    if (this.#closingChannels.has(channel)) {
      return false;
    }
    if (this.#channel !== channel && !this.#batchChannels.has(channel)) {
      return false;
    }
    this.#closingChannels.add(channel);
    // A recovery under way may have used the channel already.
    this.#subscriptionLost = true;
    this.#fault('RabbitMQ channel failed; opening a new one with every subscription');
    return true;
  }

  /**
   * Drive-mode reconnect: re-establish the connection (when the broker owns
   * it) and a fresh channel, closing the old shared channel of an injected
   * connection.
   */
  async #reconnect(): Promise<void> {
    this.#subscriptionLost = false;
    const stops = this.#stops;
    if (this.#injectedClient === undefined && this.#connection !== null) {
      this.#publisher = null;
      // A handler that ends from here on cannot settle its message. That says
      // nothing about the channels this recovery opens.
      this.#closingChannels.add(this.#channel as object);
      this.#batchChannels = new WeakSet();
      await this.#closeOwnConnection();
      this.#refuseStopped(stops);
      await this.#openConnection(stops);
    } else if (this.#channel !== null) {
      // An injected connection is the application's and stays open, so the
      // old shared channel does too unless it is closed here: every
      // per-message consumer on it would keep consuming beside its replayed
      // successor. Closing it returns their unacked deliveries to the queue.
      await this.#closeChannel(this.#channel as object);
    }
    const channel = await this.#createChannel();
    if (stops !== this.#stops) await this.#closeChannel(channel as object);
    this.#refuseStopped(stops);
    this.#channel = channel;
  }

  /**
   * Drive-mode replay: opens every active subscription again on the fresh
   * channel, a batch subscription on a fresh one of its own.
   *
   * @throws {Error} When the server ended a subscription meanwhile, which may
   *   be one this replay had opened already; the caller then tries again
   */
  async #replayConsumers(): Promise<void> {
    // An `unsubscribe`, a drain or a `disconnect` may land at any await here.
    const wanted = (consumer: ActiveConsumer): boolean =>
      !consumer.stopped && this.#activeConsumers.get(consumer.id) === consumer;
    for (const consumer of [...this.#activeConsumers.values()]) {
      if (!wanted(consumer)) continue;
      if ('maxSize' in consumer.work) {
        // The OLD consumer is retired first: with an injected connection its
        // channel may still be open (a failed disposition on the shared
        // channel starts this replay), and a live old consumer would keep
        // receiving into a buffer nothing settles, beside its successor.
        await this.#retireConsumer(consumer.opened);
        if (!wanted(consumer)) continue;
      }
      const opened = await this.#openConsumer(consumer);
      if (wanted(consumer)) consumer.opened = opened;
      // Or it would keep consuming for a subscription that is gone, beyond the
      // reach of `disconnect()`. A private queue goes with its consumer.
      else await this.#retireConsumer(opened);
    }
    if (this.#subscriptionLost) throw new Error('RabbitMQ ended a subscription meanwhile');
    this.#exchangeLost = false;
  }

  /**
   * Attaches the `'error'`/`'close'` fault listeners to the current
   * connection and returns a disposer that removes them. A client without an
   * event surface (a minimal injected fake) returns a no-op disposer; the
   * fault window is then only observable through the probe, which still
   * reports the truth (no fault flag set).
   */
  #attachFaultListeners(onFault: () => void): () => void {
    const connection = this.#connection;
    if (connection === null || typeof connection.on !== 'function') {
      return () => {};
    }
    const listener = (error?: unknown): void => {
      const cause = error === undefined ? '' : `: ${describeError(error)}`;
      this.#faultText = `RabbitMQ connection lost; connecting again${cause}`;
      // A restarted server may have another limit. Without an error the broker
      // closed the connection itself, to replace a failed channel.
      if (error !== undefined) this.#maxMessageSize = Number.POSITIVE_INFINITY;
      onFault();
    };
    connection.on('error', listener);
    connection.on('close', listener);
    return (): void => {
      if (typeof connection.off === 'function') {
        connection.off('error', listener);
        connection.off('close', listener);
      }
    };
  }
}
