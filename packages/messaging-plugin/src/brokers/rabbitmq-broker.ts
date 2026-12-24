import { UnroutableMessageError } from '../errors.ts';
import { PUBLISH_REQUIRE_ROUTE, registerRoutedPublish } from './publish-options.ts';
import { resolveConsumerRetry } from './consumer-retry.ts';
import { wantsFanOut, markFanOut } from './fan-out.ts';
import type {
  BatchMessage,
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
import { parseBatchSubscribeOptions } from '@setu-ts/common';
import type { IRuntimeServices } from '@setu-ts/common';
import {
  BackendOutcomeUnknownError,
  BackendUnavailableError,
  createCachedProbe,
  OptionalDependencyUnavailableError,
  withDeadline,
} from '@setu-ts/common';
import type { ISerializer } from '../serializers/serializer.ts';
import type { MessageBrokerAdapter } from './message-broker.ts';
import { describeError, describeLogText } from './describe-error.ts';
import { IntegrationEventRejectedError, PublishTimeoutError } from '../errors.ts';
import { normalizeTransportHeaders, type TransportHeaderValue } from './header-normalize.ts';
import {
  buildTransportHeaders,
  refuseScheduledDelivery,
  validatePublishOptions,
} from './publish-options.ts';
import { createTopicInbox, type InternalSubscribeOptions, REPLY_INBOX_TRANSIENT } from './inbox.ts';
import { RequestReplyCore } from './request-reply-core.ts';
import { resolvePublishTimeoutMs } from './publish-timeout.ts';
import { ReconnectSupervisor } from '@setu-ts/common';
import type { IAmqpConnection, RabbitMqOptions } from '../interfaces/index.ts';
import { createBatchAccumulator, type BatchAccumulator } from './batch-accumulator.ts';
// amqplib's frame codec requires a Node Buffer for message content (it throws
// `TypeError('content is not a buffer')` for a string or a Uint8Array). This is
// the sanctioned cross-runtime static `node:` import (Deno/Node/Bun all support
// it); there is no web-standard value amqplib's wire protocol accepts.
import { Buffer } from 'node:buffer';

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
  readonly isRetryable: ((error: unknown) => boolean) | undefined;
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
  const deadLetterMaxLength = options.deadLetterMaxLength ?? 10000;
  const prefetch = options.prefetch ?? 32;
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
 * Whether a value fits an AMQP short string: at most 255 UTF-8 bytes.
 *
 * Every name the broker sends in a channel operation — exchange, queue,
 * routing key, message id, header-table key — is one. amqplib prepares the
 * operation's reply slot (an RPC) or confirm callback (a publish) BEFORE it
 * encodes, so an oversized value is refused only after the channel is left
 * waiting for an answer that never comes. Each caller checks first.
 *
 * @param value - The name to measure
 * @returns Whether it can be encoded
 */
function fitsAmqpShortString(value: string): boolean {
  return new TextEncoder().encode(value).length <= 255;
}

/**
 * Names the first publish field AMQP cannot encode, or `null` when all fit.
 *
 * AMQP writes the routing key, `messageId` and every header-table
 * key as a short string of at most 255 UTF-8 bytes. amqplib's
 * `ConfirmChannel.publish` queues its confirm callback BEFORE encoding, so an
 * encoder throw leaves an orphan in the confirm window and every later confirm
 * on the channel resolves the wrong publish (M106 audit F1). Checking first
 * means `publish` is never called with a frame it cannot write.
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
  const messageId = properties.messageId;
  if (typeof messageId === 'string' && !fits(messageId)) return 'message id';
  const headers = properties.headers;
  if (typeof headers === 'object' && headers !== null) {
    for (const name of Object.keys(headers)) {
      if (!fits(name)) return 'header name';
    }
  }
  return null;
}

/** Framework-owned identifier for correlating concurrent mandatory publish returns. */
const DISPOSITION_ID = 'x-setu-disposition-id';

/** Source label of the backend fault an application publish is classified into. */
const PUBLISH_SOURCE = 'messaging-plugin: rabbitmq publish';

/**
 * Why a confirm-channel publish was not acknowledged: the channel closed
 * before the confirm arrived, or the broker refused the message outright.
 * @internal
 */
type UnconfirmedReason = 'closed' | 'nacked';

/**
 * A confirm-channel publish that did not resolve as accepted. `reason` tells a
 * close before the confirm apart from an explicit nack WITHOUT reading the
 * message text of the error the channel handed back, so the classification in
 * {@linkcode classifyPublishFailure} never depends on amqplib's wording: the
 * first may have been written to the broker, the second was refused.
 * @internal
 */
class UnconfirmedPublishError extends Error {
  override readonly name = 'UnconfirmedPublishError';
  /** Whether the channel closed first or the broker refused the message. */
  readonly reason: UnconfirmedReason;

  constructor(reason: UnconfirmedReason, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.reason = reason;
  }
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
 * Whether the server closed the channel for a protocol reason. amqplib hands
 * the pending call the close frame as an `Error` carrying the AMQP reply code
 * as a NUMBER (`406` PRECONDITION_FAILED, `403` ACCESS_REFUSED, `404`
 * NOT_FOUND). A publish keeps it verbatim when it answers its own exchange
 * declaration; {@linkcode refusesAnotherCall} tells the rest apart.
 */
function isServerCloseFrame(error: unknown): boolean {
  try {
    return error instanceof Error && typeof (error as { code?: unknown }).code === 'number';
  } catch {
    return false;
  }
}

/** The AMQP class of the exchange methods, the only call a publish waits on. */
const EXCHANGE_CLASS_ID = 40;

/**
 * Whether a close frame names a method other than an exchange declaration.
 * amqplib hands the frame to whichever call is waiting, so a publish waiting on
 * its declaration receives the refusal of a message sent before it.
 */
function refusesAnotherCall(error: unknown): boolean {
  const { classId } = error as { readonly classId?: unknown };
  return typeof classId === 'number' && classId !== EXCHANGE_CLASS_ID;
}

/**
 * Whether amqplib refused the operation because the channel (or the
 * connection) was already closed or closing. `IllegalOperationError` is the
 * class amqplib throws for every call on a dead channel; it is not exported
 * from the package's main entry, so it is recognised by its stable `name`.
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
 * - Nothing was written — the exchange declaration or the publish itself hit a
 *   channel that was gone — so repeating the message is safe:
 *   {@linkcode BackendUnavailableError}, `503`.
 * - The message was written and the channel closed before its confirm, so it
 *   may be stored: {@linkcode BackendOutcomeUnknownError}, `504`.
 * - The broker explicitly refused the publish: `BackendUnavailableError`, as
 *   the queue adapter answers it.
 *
 * A timeout, an unroutable mandatory publish, an unencodable name, a server
 * close frame that answers the exchange declaration and an already-classified
 * fault keep their own error. A close frame that answers a publish reads as a
 * closed channel, for that publish and for one still waiting on its exchange
 * declaration: it does not say which message it refused.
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
    return error.reason === 'closed'
      ? new BackendOutcomeUnknownError(PUBLISH_SOURCE, { cause: error })
      : new BackendUnavailableError(PUBLISH_SOURCE, { cause: error });
  }
  if (isServerCloseFrame(error) && !refusesAnotherCall(error)) return error;
  if (channelClosed || isServerCloseFrame(error) || isIllegalOperation(error)) {
    return new BackendUnavailableError(PUBLISH_SOURCE, { cause: error });
  }
  return error;
}

/** Error description bounded to 1 KiB of UTF-8, without splitting a code point. */
function deadLetterError(error: unknown): string {
  const encoder = new TextEncoder();
  let bytes = 0;
  let result = '';
  for (const character of describeError(error)) {
    bytes += encoder.encode(character).length;
    if (bytes > 1024) break;
    result += character;
  }
  return result;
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
 * arrives. amqplib 0.10.x drains its unconfirmed callbacks on close, but the
 * drain stops at the first slot an out-of-order confirm already settled, so
 * a later callback can never run — and with `publishTimeoutMs: 0` nothing
 * else would settle the publish. The listener is removed once the publish
 * settles either way, so a long-lived channel accumulates none.
 *
 * A callback the channel hands an error is settled ONE MICROTASK LATER, and
 * only then as a refusal (`nacked`): amqplib drains its unconfirmed callbacks
 * from a listener it registers in the channel's own constructor, so a
 * callback drained by a close runs BEFORE this publish's close listener. The
 * deferral lets that listener settle the publish as `closed` first — the
 * message may already be written — without recognising the drain by the
 * wording of the error it hands back. A refusal no close follows is the
 * broker's explicit nack.
 *
 * @param channel - The confirm channel
 * @param exchange - Target exchange
 * @param routingKey - Routing key
 * @param content - Message body
 * @param properties - Publish properties
 * @param dispositionId - Framework ID of a mandatory retry/dead copy, when routing is required
 * @param signal - Deadline cancellation for a disposition
 * @returns Resolves once RabbitMQ accepts the message
 * @throws {UnconfirmedPublishError} When the channel closed first or the broker refused the message
 */
function publishConfirmed(
  channel: PublishingChannel,
  exchange: string,
  routingKey: string,
  content: Uint8Array,
  properties: Record<string, unknown>,
  dispositionId?: string,
  signal?: AbortSignal,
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
      // Deferred so a close in progress settles first as `closed` — see the
      // JSDoc. A second deferred settle finds the publish settled and stops.
      queueMicrotask(() =>
        fail(
          new UnconfirmedPublishError(
            'nacked',
            `RabbitMQ did not confirm the message published to exchange "${exchange}" ` +
              `with routing key "${routingKey}": ${describeError(err)}`,
            err,
          ),
        ),
      );
    };
    const onClose = (): void =>
      fail(new UnconfirmedPublishError('closed', 'channel closed before the confirm arrived'));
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

/**
 * Resolve the AMQP connection: prefer injected client, then lazy-load amqplib.
 *
 * @param url - RabbitMQ connection URL
 * @param injectedClient - Optionally injected AMQP connection
 * @returns The resolved connection
 * @throws {Error} If no client injected and amqplib cannot be loaded
 */
async function resolveClient(
  url: string,
  injectedClient?: IAmqpConnection,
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
  const connection = await amqplib.connect(url);
  return connection as unknown as IAmqpConnection;
}

/**
 * Internal subscriber entry, kept as a *specification* (topic + handler +
 * queue) rather than a live channel handle. M70c: after a broker restart the
 * old channel is dead, so replay re-derives the consumer on the fresh
 * channel from this spec.
 */
interface ActiveConsumerBase {
  id: string;
  topic: string;
  queue: string | undefined; // undefined means exclusive server-named queue
  /**
   * The `assertQueue` declaration this subscription's shape demands —
   * durable for a caller-supplied consumer-group queue, transient for a
   * private per-subscriber one. Carried on the spec so the drive-mode
   * replay re-asserts the SAME shape on the fresh channel (RabbitMQ 4
   * refuses a re-declaration that disagrees with the existing queue).
   */
  declareOptions: QueueDeclareOptions;
  consumerTag: string;
  channel: unknown;
}

/** A per-message consumer entry. @internal */
interface MessageConsumer extends ActiveConsumerBase {
  readonly batch?: undefined;
  /** Absent for per-message consumers; the member exists so shared cleanup
   * code can read it off the union without narrowing. */
  readonly accumulator?: undefined;
  handler: MessageHandler<unknown>;
}

/** A batch consumer entry (M149 D8): its own channel, its accumulate buffer. @internal */
interface BatchConsumer extends ActiveConsumerBase {
  readonly batch: BatchConsumerSpec;
  handler?: undefined;
  /** The subscription's buffer; rebuilt by the replay on a fresh channel. */
  accumulator?: BatchAccumulator<BatchDelivery>;
}

type ActiveConsumer = MessageConsumer | BatchConsumer;

/** One raw AMQP delivery as the consume callbacks read it. @internal */
interface DeliveredMessage {
  content: Uint8Array;
  properties?: Record<string, unknown>;
}

/**
 * The channel members the consume paths and their dispositions use — the
 * shared channel and every dedicated batch channel present them.
 *
 * @internal
 */
interface ConsumeChannel extends PublishingChannel {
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

/** One delivery buffered by a batch subscription. @internal */
interface BatchDelivery {
  readonly msg: unknown;
  readonly delivered: DeliveredMessage;
}

/** The outcome of running the handler for one delivery or one batch. @internal */
interface DeliveryDisposition {
  readonly failed: boolean;
  readonly failure: unknown;
  readonly deterministic: boolean;
}

/** A batch subscription's spec (M149 D8). @internal */
interface BatchConsumerSpec {
  readonly handler: BatchMessageHandler<unknown>;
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
 * M70c: amqplib has no reconnect of any kind, so this broker runs the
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
  #logger?: { error: (msg: string) => void; warn?: (msg: string) => void };
  #connection: IAmqpConnection | null = null;
  #channel: unknown | null = null;
  /** The channels this broker opened that have emitted `close`. */
  readonly #closedChannels = new WeakSet<object>();
  /**
   * Whether `#channel` is a confirm channel. Set by the ONE channel factory,
   * {@linkcode RabbitMqBroker.#createChannel}, so the drive-mode reconnect
   * cannot silently fall back to unconfirmed publishing.
   */
  #confirmed = false;
  /** Whether the no-confirm-channel warning has been logged (once per broker). */
  #warnedUnconfirmed = false;
  #ready = false;
  #activeConsumers: Map<string, ActiveConsumer>;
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
   */
  constructor(runtime: IRuntimeServices, serializer: ISerializer, options?: RabbitMqOptions) {
    this.#runtime = runtime;
    this.#serializer = serializer;
    this.#url = options?.url ?? 'amqp://localhost:5672';
    this.#injectedClient = options?.client;
    // A required route needs confirms and on/off return listeners (the outbox).
    registerRoutedPublish(this, () => this.#confirmed && isCloseObservable(this.#channel));
    this.#exchangeName = options?.exchangeName ?? 'messaging';
    this.#defaultQueue = options?.defaultQueue ?? 'messaging-consumers';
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
    if (options?.logger) {
      this.#logger = options.logger;
    }
    this.#activeConsumers = new Map();
    this.#rr = new RequestReplyCore({
      warn: (message) => {
        const logger = this.#logger;
        (logger?.warn ?? logger?.error)?.call(logger, message);
      },
      publish: (topic, message, headers) => this.publishWithHeaders(topic, message, headers ?? {}),
      subscribe: (topic, handler, options) => this.subscribe(topic, handler, options),
      uuid: () => this.#runtime.uuid(),
      setTimeout: (fn, ms) => this.#runtime.setTimeout(fn, ms),
      clearTimeout: (handle) => this.#runtime.clearTimeout(handle),
      openInbox: createTopicInbox({
        subscribe: (topic, handler, options) => this.subscribe(topic, handler, options),
        uuid: () => this.#runtime.uuid(),
      }),
    });
    this.#supervisor = new ReconnectSupervisor({
      runtime,
      mode: 'drive',
      reconnect: () => this.#reconnect(),
      reassert: () => this.#reassertExchange(),
      replay: () => this.#replayConsumers(),
      attachFaultListener: (onFault) => this.#attachFaultListeners(onFault),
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
    this.#connection = await resolveClient(this.#url, this.#injectedClient);
    this.#channel = await this.#createChannel();
    await this.#reassertExchange();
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
    this.#ready = true;
    this.#supervisor.start();
  }

  /**
   * Disconnects from RabbitMQ.
   *
   * @returns Resolves when disconnected
   * @since 0.1.0
   */
  async disconnect(): Promise<void> {
    this.#supervisor.stop();
    await this.#rr.close();
    // Close all active consumers. The map is emptied BEFORE the first await:
    // a replay still opening a replacement channel checks the map once that
    // channel is open, and must find its consumer gone and retire it.
    const consumers = [...this.#activeConsumers.values()];
    this.#activeConsumers.clear();
    for (const consumer of consumers) {
      if (consumer.batch !== undefined) {
        // A batch buffer's wait timer must not fire into a stopped broker
        // (M149 D8), and its DEDICATED channel is closed: with an injected
        // connection, which outlives the broker, an open channel would keep
        // the buffered deliveries unacked and never redelivered. Closing it
        // returns them to the queue.
        await this.#retireBatchConsumer(consumer);
        continue;
      }
      try {
        const realChannel = consumer.channel as unknown as { cancel(tag: string): Promise<void> };
        await realChannel.cancel(consumer.consumerTag);
      } catch {
        // Ignore errors during shutdown
      }
    }
    this.#channel = null;
    if (this.#connection && !this.#injectedClient) {
      try {
        await (this.#connection as unknown as { close(): Promise<void> }).close();
      } catch {
        // Ignore errors during shutdown
      }
    }
    this.#connection = null;
    // Drop the cached probe WITH the connection (the M90b Service Bus rule):
    // a surviving cache would serve a stale `true` inside its TTL for a
    // broker that no longer exists, and then fire real I/O at a closed one.
    this.#probe = null;
    this.#ready = false;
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
   * cannot touch `#channel` — the single channel every publish and every
   * subscription shares, which a passive queue declare would have closed —
   * and it is released in a `finally`, since a leaked channel per poll would
   * be its own defect.
   */
  async #openThrowawayChannel(): Promise<boolean> {
    const connection = this.#connection;
    if (connection === null) {
      return false;
    }
    try {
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
   * @throws {PublishTimeoutError} When publishTimeoutMs expires; delivery remains possible (504)
   * @throws {BackendUnavailableError} When nothing was sent — the broker had closed the channel or
   *   the connection, or explicitly refused the publish — so a retry is safe (503)
   * @throws {BackendOutcomeUnknownError} When the message was written and the channel closed
   *   before its confirm, so it may be stored (504)
   * @throws {Error} The server's own close error, when it refuses the exchange declaration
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
   * @throws {PublishTimeoutError} When publishTimeoutMs expires; delivery remains possible (504)
   * @throws {BackendUnavailableError} When nothing was sent — the broker had closed the channel or
   *   the connection, or explicitly refused the publish — so a retry is safe (503)
   * @throws {BackendOutcomeUnknownError} When the message was written and the channel closed
   *   before its confirm, so it may be stored (504)
   * @throws {Error} The server's own close error, when it refuses the exchange declaration
   * @internal
   */
  async publishWithHeaders<T>(
    topic: string,
    message: T,
    headers: Readonly<Record<string, string>>,
    options?: PublishOptions,
  ): Promise<void> {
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
    const serialized = this.#serializer.serialize(message);
    const realChannel = this.#channel as unknown as PublishingChannel & {
      assertExchange(exchange: string, type: string, options?: unknown): Promise<void>;
    };

    // Build properties
    const properties: Record<string, unknown> = {};
    // RabbitMQ's native mapping: `deduplicationId` replaces the random uuid, so
    // a consumer's `MessageMetadata.messageId` is the producer's stable id.
    properties.messageId = validated.deduplicationId ?? this.#runtime.uuid();
    properties.headers = wireHeaders;
    if (typeof message === 'object' && message !== null) {
      // Try to extract existing messageId/timestamp/headers if present
      const msg = message as Record<string, unknown>;
      if (validated.deduplicationId === undefined && typeof msg.messageId === 'string') {
        properties.messageId = msg.messageId;
      }
    }
    // Set only when enabled, so `persistentMessages: false` publishes exactly
    // what every release before 0.9.0 published.
    if (this.#persistentMessages) {
      properties.persistent = true;
    }

    const content = Buffer.from(serialized, 'utf8');
    try {
      await this.#publishOn(
        realChannel,
        this.#confirmed,
        this.#exchangeName,
        topic,
        content,
        properties,
        requireRoute,
      );
    } catch (error) {
      // Whether the channel has closed is what tells a channel that was gone
      // (nothing was sent) from any other rejection, without reading the
      // wording of amqplib's error.
      throw classifyPublishFailure(error, this.#closedChannels.has(realChannel));
    }
  }

  /** One bounded publish path for original, retry, and dead-letter traffic. */
  async #publishOn(
    channel: PublishingChannel & {
      assertExchange(exchange: string, type: string, options?: unknown): Promise<void>;
    },
    confirmed: boolean,
    exchange: string,
    routingKey: string,
    content: Uint8Array,
    properties: Record<string, unknown>,
    requireRoute = false,
  ): Promise<void> {
    // Normal pub/sub may legitimately have no interested queue. A disposition
    // may not: a positive confirm also arrives for an unroutable publish.
    if (requireRoute && (!confirmed || !isCloseObservable(channel))) {
      throw new Error('RabbitMQ routed publish requires confirms and on/off return listeners');
    }
    const unencodable = amqpShortStringProblem(routingKey, properties);
    if (unencodable !== null) {
      // Never quoted: the refused value may be caller data.
      throw new RangeError(
        `RabbitMQ cannot publish: the ${unencodable} exceeds AMQP's 255 UTF-8 byte limit`,
      );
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
    const timeoutMs = this.#publishTimeoutMs;
    await withDeadline(
      async (signal) => {
        // The default exchange already exists and cannot be declared.
        if (exchange !== '') {
          await channel.assertExchange(exchange, 'topic', { durable: true });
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
   * Subscribes to a topic.
   *
   * @typeParam T - The message payload type
   * @param topic - The topic to subscribe to
   * @param handler - The handler to invoke for each message
   * @param options - Optional subscription options (queue for consumer group)
   * @returns The subscription handle
   * @since 0.1.0
   */
  async subscribe<T>(
    topic: string,
    handler: MessageHandler<T>,
    options?: SubscribeOptions,
  ): Promise<ISubscription> {
    const independent = wantsFanOut(options);
    validateConsumerQueue(
      options?.queue,
      this.#consumerOptions,
      (options as InternalSubscribeOptions | undefined)?.[REPLY_INBOX_TRANSIENT] === true,
    );
    // Checked before any channel operation: an oversized name would leave the
    // channel's RPC slot waiting forever, stalling every later publish and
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

    // Determine queue name
    const queueName = options?.queue ?? `${this.#defaultQueue}-${this.#runtime.uuid()}`;
    const isExclusive = options?.queue === undefined;

    // X10-1: the declaration carries the intent the shape already encodes.
    // A caller-supplied queue name is a consumer GROUP — durable, so it
    // survives a broker restart, which is what `queue` documents. An absent
    // name (the private per-subscriber queue) is transient: exclusive +
    // autoDelete. RabbitMQ 4 refuses the old unconditional `{ durable: false
    // }` named non-exclusive form outright (`541 INTERNAL-ERROR …
    // transient_nonexcl_queues`).
    //
    // F3: the broker's own reply inbox is ALSO transient, but that is
    // decided by a marker on the INTERNAL subscribe call (the inbox marks
    // itself in `inbox.ts`), never by pattern-matching the queue NAME —
    // `SubscribeOptions.queue` has no reserved-prefix restriction, so a
    // legitimate consumer group named e.g. `rr.inbox.orders` must stay a
    // normal durable group queue.
    // The marker is package-internal (F3): it travels on the broker's own
    // `createTopicInbox` closure call and is never on the public surface, so
    // the public `SubscribeOptions` is narrowed here to read it.
    const declareOptions: QueueDeclareOptions =
      isExclusive ||
      (options as InternalSubscribeOptions | undefined)?.[REPLY_INBOX_TRANSIENT] === true
        ? { exclusive: true, autoDelete: true }
        : { durable: true };

    // Without confirms and return listeners no failure can be disposed of, so
    // each stays unacked and the consumer stalls once `prefetch` is reached.
    // Without close() a failed disposition cannot release its channel, so the
    // replacement channel recovery opens would leave the originals stranded.
    if (
      this.#consumerOptions.retry &&
      'durable' in declareOptions &&
      (!this.#confirmed || !isCloseObservable(this.#channel) || !isCloseableChannel(this.#channel))
    ) {
      throw new Error(
        'RabbitMQ consumer retries need a confirm channel with on/off return listeners and ' +
          'close(); inject a connection providing createConfirmChannel() or set ' +
          'consumerRetry: false',
      );
    }

    const subscriptionId = this.#runtime.uuid();
    const { consumerTag, channel } = await this.#consumeOn(
      queueName,
      topic,
      handler as MessageHandler<unknown>,
      declareOptions,
    );

    this.#activeConsumers.set(subscriptionId, {
      id: subscriptionId,
      topic,
      handler: handler as MessageHandler<unknown>,
      queue: isExclusive ? undefined : queueName,
      declareOptions,
      consumerTag,
      channel,
    });

    return markFanOut(
      {
        unsubscribe: async (): Promise<void> => {
          const consumer = this.#activeConsumers.get(subscriptionId);
          if (consumer) {
            // Removed before the first await, so a replay in flight sees the
            // subscription gone and does not re-establish it.
            this.#activeConsumers.delete(subscriptionId);
            try {
              const realCh = consumer.channel as unknown as { cancel(tag: string): Promise<void> };
              await realCh.cancel(consumer.consumerTag);
            } catch {
              // Ignore errors
            }
            // Delete exclusive queue on unsubscribe
            if (isExclusive && this.#channel) {
              try {
                const ch = this.#channel as unknown as {
                  deleteQueue(queue: string): Promise<void>;
                };
                await ch.deleteQueue(queueName);
              } catch {
                // Ignore errors
              }
            }
          }
        },
      },
      independent,
    );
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
   * @since 0.14.0
   */
  async subscribeBatch<T>(
    topic: string,
    handler: BatchMessageHandler<T>,
    options?: BatchSubscribeOptions,
  ): Promise<ISubscription> {
    const bounds = parseBatchSubscribeOptions(options);
    const independent = wantsFanOut(options);
    validateConsumerQueue(options?.queue, this.#consumerOptions, false);
    // Checked before any channel operation: an oversized name would leave the
    // channel's RPC slot waiting forever (M106 re-audit O1, as for `subscribe`).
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

    const queueName = options?.queue ?? `${this.#defaultQueue}-${this.#runtime.uuid()}`;
    const isExclusive = options?.queue === undefined;
    const declareOptions: QueueDeclareOptions = isExclusive
      ? { exclusive: true, autoDelete: true }
      : { durable: true };

    // The same confirm-channel requirement as `subscribe`: without confirms
    // and return listeners no failure can be disposed of.
    if (
      this.#consumerOptions.retry &&
      'durable' in declareOptions &&
      (!this.#confirmed || !isCloseObservable(this.#channel) || !isCloseableChannel(this.#channel))
    ) {
      throw new Error(
        'RabbitMQ consumer retries need a confirm channel with on/off return listeners and ' +
          'close(); inject a connection providing createConfirmChannel() or set ' +
          'consumerRetry: false',
      );
    }

    const subscriptionId = this.#runtime.uuid();
    const batch: BatchConsumerSpec = {
      handler: handler as BatchMessageHandler<unknown>,
      maxSize: bounds.maxSize,
      maxWaitMs: bounds.maxWaitMs,
    };
    const { consumerTag, channel, accumulator } = await this.#consumeBatchOn(
      queueName,
      topic,
      batch,
      declareOptions,
    );

    this.#activeConsumers.set(subscriptionId, {
      id: subscriptionId,
      topic,
      queue: isExclusive ? undefined : queueName,
      declareOptions,
      consumerTag,
      channel,
      batch,
      accumulator,
    });

    return markFanOut(
      {
        unsubscribe: async (): Promise<void> => {
          const consumer = this.#activeConsumers.get(subscriptionId);
          if (consumer?.batch !== undefined) {
            // The batch channel is dedicated: cancel and close it. The shared
            // channel serving the per-message consumers is untouched (R6).
            // The consumer leaves the map BEFORE the first await: a replay
            // opening a replacement channel meanwhile then finds it gone and
            // retires that replacement itself.
            this.#activeConsumers.delete(subscriptionId);
            await this.#retireBatchConsumer(consumer);
            // Delete exclusive queue on unsubscribe
            if (isExclusive && this.#channel) {
              try {
                const ch = this.#channel as unknown as {
                  deleteQueue(queue: string): Promise<void>;
                };
                await ch.deleteQueue(queueName);
              } catch {
                // Ignore errors
              }
            }
          }
        },
      },
      independent,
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
   * @since 0.1.0
   */
  respond<TReq, TRes>(
    topic: string,
    handler: RequestHandler<TReq, TRes>,
    options?: SubscribeOptions,
  ): Promise<ISubscription> {
    return this.#rr.respond(
      topic,
      (message, metadata) => handler(message as TReq, metadata),
      options,
    );
  }

  /**
   * Creates the shared channel on the current connection — the ONE channel
   * factory, used by `connect()` and by the drive-mode reconnect alike, so a
   * reconnected broker keeps publisher confirms.
   *
   * A connection that can open a confirm channel gets one (a real amqplib
   * connection always can). One that cannot keeps a plain channel, and the
   * broker says so once: publishes on it resolve before RabbitMQ has stored
   * anything.
   */
  async #createChannel(prefetch?: number): Promise<unknown> {
    const connection = this.#connection as IAmqpConnection;
    if (typeof connection.createConfirmChannel === 'function') {
      const channel = await connection.createConfirmChannel();
      this.#observeChannelErrors(channel);
      this.#confirmed = true;
      await this.#applyPrefetch(channel, prefetch);
      return channel;
    }
    const channel = await connection.createChannel();
    this.#observeChannelErrors(channel);
    this.#confirmed = false;
    await this.#applyPrefetch(channel, prefetch);
    if (!this.#warnedUnconfirmed) {
      this.#warnedUnconfirmed = true;
      const message =
        'RabbitMqBroker: the injected AMQP connection has no ' +
        'createConfirmChannel(), so publishes are NOT confirmed: publish() resolves ' +
        'before RabbitMQ has stored the message, and a broker failure can lose it';
      // Called as a method, never detached: a logger may keep its state in
      // private fields (the M52c `logQueries` defect).
      if (this.#logger?.warn !== undefined) {
        this.#logger.warn(message);
      } else {
        this.#logger?.error(message);
      }
    }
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
   * left alone. Applied to every channel the shared factory opens.
   *
   * @param channel - The channel just opened
   */
  #observeChannelErrors(channel: unknown): void {
    const emitter = channel as {
      on?: (event: string, listener: (error: unknown) => void) => unknown;
      setMaxListeners?: (count: number) => unknown;
    } | null;
    if (typeof emitter?.on !== 'function') return;
    // Every publish waiting for its confirm holds one `close` listener and
    // removes it, so Node's leak warning at ten would name load, not a leak.
    emitter.setMaxListeners?.(0);
    emitter.on('close', () => this.#closedChannels.add(emitter));
    let reported = false;
    emitter.on('error', (error: unknown) => {
      if (reported) return;
      reported = true;
      this.#logger?.error(`RabbitMQ channel error: ${describeError(error)}`);
      // The channel is NOT closed here: amqplib emits before it marks the
      // channel closed, and a close sent now would follow its CloseOk.
      this.#startChannelRecovery(channel as object);
    });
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
   * Re-asserts the topic exchange on the current channel (idempotent).
   */
  async #reassertExchange(): Promise<void> {
    const realChannel = this.#channel as unknown as PublishingChannel & {
      assertExchange(exchange: string, type: string, options?: unknown): Promise<void>;
    };
    await realChannel.assertExchange(this.#exchangeName, 'topic', { durable: true });
  }

  /**
   * Establishes a consumer for a spec on the current channel, returning the
   * fresh tag and channel. Shared by {@linkcode subscribe} and the drive-mode
   * replay so both derive the consumer identically.
   */
  async #consumeOn(
    queueName: string,
    topic: string,
    handler: MessageHandler<unknown>,
    declareOptions: QueueDeclareOptions,
  ): Promise<{ consumerTag: string; channel: unknown }> {
    const realChannel = this.#channel as unknown as ConsumeChannel;

    // Assert topic exchange
    await realChannel.assertExchange(this.#exchangeName, 'topic', { durable: true });

    // Assert queue and bind to topic — with the shape the subscription's
    // intent demands (X10-1), not a fixed one.
    await realChannel.assertQueue(queueName, declareOptions);
    await realChannel.bindQueue(queueName, this.#exchangeName, topic);

    const policy = this.#consumerOptions;
    const retry = policy.retry && 'durable' in declareOptions;
    const confirmed = this.#confirmed;
    if (retry) {
      await this.#assertRetryTopology(realChannel, queueName);
    }

    const result = await realChannel.consume(
      queueName,
      async (msg) => {
        if (!msg) return;
        const delivered = msg as DeliveredMessage;
        const properties = delivered.properties ?? {};
        let failed = false;
        let failure: unknown;
        let deterministic = false;
        let deserialized: unknown;
        try {
          deserialized = this.#serializer.deserialize<unknown>(
            new TextDecoder().decode(delivered.content),
          );
        } catch (error) {
          failed = true;
          deterministic = true;
          failure = error;
        }
        if (!failed) {
          try {
            await handler(deserialized, this.#deliveryMetadata(topic, properties));
          } catch (error) {
            failed = true;
            failure = error;
            deterministic = error instanceof IntegrationEventRejectedError;
          }
        }
        await this.#disposeDelivery(
          realChannel,
          msg,
          delivered,
          queueName,
          topic,
          { failed, failure, deterministic },
          retry,
          confirmed,
        );
      },
      { noAck: false },
    );

    // The channel the consumer was registered on, not the field: a
    // `disconnect` during the awaits above has already nulled the field.
    return { consumerTag: result.consumerTag, channel: realChannel };
  }

  /**
   * Builds the delivery metadata of one AMQP message — the ONE shape both
   * the per-message consume callback and the batch settle path hand a
   * handler (M149 D8).
   *
   * @param topic - The topic the message was published to
   * @param properties - The delivery's AMQP properties
   * @returns The metadata
   */
  #deliveryMetadata(topic: string, properties: Record<string, unknown>): MessageMetadata {
    return {
      topic,
      messageId: (properties.messageId as string) ?? this.#runtime.uuid(),
      timestamp: (properties.timestamp as Date) ?? new Date(this.#runtime.now()),
      headers: Object.fromEntries(
        Object.entries(
          normalizeTransportHeaders(
            properties.headers as Readonly<Record<string, TransportHeaderValue>> | undefined,
          ),
        ).filter(([name]) => name !== DISPOSITION_ID),
      ),
    };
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
   * @param msg - The raw AMQP delivery
   * @param delivered - The decoded delivery
   * @param queueName - The consumer's queue (retry/dead targets derive from it)
   * @param topic - The topic the message was published to
   * @param disposition - The handler's outcome for this delivery or batch
   * @param retry - Whether the retry topology is in play
   * @param confirmed - Whether the channel carries publisher confirms
   * @param batch - Whether the failure was already reported once for the whole
   *   batch (`#settleBatch`), so this message adds only a dead-letter line
   */
  async #disposeDelivery(
    realChannel: ConsumeChannel,
    msg: unknown,
    delivered: DeliveredMessage,
    queueName: string,
    topic: string,
    disposition: DeliveryDisposition,
    retry: boolean,
    confirmed: boolean,
    batch = false,
  ): Promise<void> {
    const { failed, failure, deterministic } = disposition;
    const properties = delivered.properties ?? {};
    const policy = this.#consumerOptions;
    // Whether this delivery's own failure still has to be logged. A batch logs
    // its failure once, for the whole batch.
    let unreported = failed && !batch;
    try {
      if (!failed) {
        realChannel.ack(msg);
        return;
      }
      if (!retry) {
        realChannel.nack(msg, false, false);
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
      let retryable = !deterministic && validAttempt;
      if (retryable && policy.isRetryable !== undefined) {
        try {
          retryable = policy.isRetryable(failure) !== false;
        } catch (error) {
          this.#reportFailure(`RabbitMQ retry classifier failed: ${describeError(error)}`);
        }
      }
      const dead = !retryable || attempt >= policy.maxAttempts;
      const delay = policy.delaysMs[Math.min(attempt - 1, policy.delaysMs.length - 1)]!;
      const target = dead ? `${queueName}.dead` : `${queueName}.retry.${delay}ms`;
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
      // fromEntries keeps even "__proto__" as an own data property.
      // CC/BCC are sender-selected routing keys: re-published to the
      // default exchange they deliver the copy to any queue they name.
      const headers = Object.fromEntries([
        ...Object.entries(incoming ?? {}).filter(([key]) => key !== 'CC' && key !== 'BCC'),
        ...(dead
          ? [
              ['x-setu-attempts', attempt],
              ['x-setu-topic', topic],
              ['x-setu-error', deadLetterError(failure)],
            ]
          : [['x-setu-attempt', attempt + 1]]),
      ]);
      // RabbitMQ validates user_id against the publishing connection, so
      // another user's ID closes the channel and redelivers in a loop.
      const copied = Object.fromEntries(
        Object.entries(properties).filter(([key]) => key !== 'expiration' && key !== 'userId'),
      );
      copied.headers = headers;
      copied.persistent = true;
      await this.#publishOn(realChannel, confirmed, '', target, delivered.content, copied, true);
      realChannel.ack(msg);
      if (dead) {
        unreported = false;
        this.#reportFailure(
          describeLogText(
            `RabbitMQ dead-lettered to "${target}", topic "${topic}", attempts ${attempt}: ${deadLetterError(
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
      await this.#recoverAfterDispositionFailure(realChannel);
    }
  }

  /**
   * Reports one failure line through the logger without letting a throwing
   * reporter change the delivery's outcome. The reporter is an
   * application-supplied callback with no non-throwing contract, and
   * {@linkcode RabbitMqBroker.#disposeDelivery} treats ANY throw inside it as
   * a failed disposition that starts recovery — so a logger that threw while
   * reporting a handler failure would cost the message its ack, and one that
   * threw from the `catch` would stop the recovery it reports. Called as a
   * method, never detached: a logger may keep its state in private fields.
   *
   * @param line - The complete diagnostic; never a message body
   */
  #reportFailure(line: string): void {
    try {
      this.#logger?.error(line);
    } catch {
      // Swallowed deliberately — see above, and the NATS adapter's `fail`.
    }
  }

  /**
   * Settles one flushed batch (M149 D8): deserializes every buffered
   * delivery — an undecodable one fails deterministically through the
   * existing per-message path while the rest of the batch still runs —
   * invokes the handler ONCE with the parsed batch, and settles per batch:
   * a resolve ACKs every message, a throw fails every message through the
   * SAME per-message retry and dead-letter path.
   *
   * @param realChannel - The batch subscription's dedicated channel
   * @param queueName - The consumer's queue
   * @param topic - The topic the messages were published to
   * @param items - The flushed deliveries, at least one and at most `maxSize`
   * @param handler - The subscription's batch handler
   * @param retry - Whether the retry topology is in play
   * @param confirmed - Whether the channel carries publisher confirms
   */
  async #settleBatch(
    realChannel: ConsumeChannel,
    queueName: string,
    topic: string,
    items: readonly BatchDelivery[],
    handler: BatchMessageHandler<unknown>,
    retry: boolean,
    confirmed: boolean,
  ): Promise<void> {
    const parsed: Array<{
      delivery: BatchDelivery;
      message: unknown;
      metadata: MessageMetadata;
    }> = [];
    for (const { msg, delivered } of items) {
      const properties = delivered.properties ?? {};
      let message: unknown;
      try {
        message = this.#serializer.deserialize<unknown>(
          new TextDecoder().decode(delivered.content),
        );
      } catch (error) {
        // Undecodable: this message fails deterministically through the
        // existing path; the rest of the batch still runs.
        await this.#disposeDelivery(
          realChannel,
          msg,
          delivered,
          queueName,
          topic,
          { failed: true, failure: error, deterministic: true },
          retry,
          confirmed,
        );
        continue;
      }
      parsed.push({
        delivery: { msg, delivered },
        message,
        metadata: this.#deliveryMetadata(topic, properties),
      });
    }
    if (parsed.length === 0) {
      return;
    }
    const batch: BatchMessage<unknown>[] = parsed.map(({ message, metadata }) => ({
      message,
      metadata,
    }));
    let disposition: DeliveryDisposition = {
      failed: false,
      failure: undefined,
      deterministic: false,
    };
    try {
      await handler(batch);
    } catch (error) {
      disposition = {
        failed: true,
        failure: error,
        deterministic: error instanceof IntegrationEventRejectedError,
      };
    }
    // A thrown batch handler is reported ONCE, with the message count: every
    // message below then fails through the same per-message path, so a failed
    // batch of 100 must not write 100 identical lines. The dead-letter line
    // stays per message, where each message's own attempt is known.
    if (disposition.failed) {
      this.#reportFailure(
        `Message handler failed (batch of ${parsed.length}): ${describeError(disposition.failure)}`,
      );
    }
    // Settlement is per batch: a throw fails EVERY message through the
    // existing per-message retry and dead-letter path.
    for (const { delivery } of parsed) {
      await this.#disposeDelivery(
        realChannel,
        delivery.msg,
        delivery.delivered,
        queueName,
        topic,
        disposition,
        retry,
        confirmed,
        true,
      );
    }
  }

  /**
   * Establishes a batch consumer (M149 D8) on its OWN channel with prefetch
   * `maxSize` (R6): the accumulator can then hold at most one full batch of
   * unacked deliveries, and no other consumer's prefetch changes. The
   * topology assertions match {@linkcode RabbitMqBroker.#consumeOn} exactly,
   * so the drive-mode replay re-declares the SAME shapes RabbitMQ 4 demands.
   *
   * @param queueName - The consumer's queue
   * @param topic - The topic to consume
   * @param batch - The subscription's spec: handler and bounds
   * @param declareOptions - The queue declaration shape the spec demands
   * @returns The fresh consumer tag, the dedicated channel, and the
   *   subscription's accumulate buffer
   * @throws The server's error when it refuses a declaration or the consume;
   *   the dedicated channel is then closed and the broker is not faulted
   */
  async #consumeBatchOn(
    queueName: string,
    topic: string,
    batch: BatchConsumerSpec,
    declareOptions: QueueDeclareOptions,
  ): Promise<{
    consumerTag: string;
    channel: unknown;
    accumulator: BatchAccumulator<BatchDelivery>;
  }> {
    const channel = await this.#createChannel(batch.maxSize);
    const realChannel = channel as unknown as ConsumeChannel;
    try {
      return await this.#startBatchConsumer(realChannel, queueName, topic, batch, declareOptions);
    } catch (error) {
      // A refused declaration (406, 403) or consume fails this call alone: the
      // channel never carried a consumer, so it is closed and dropped rather
      // than faulting the broker, and the error reaches the caller unchanged.
      // A channel is always an object (amqplib returns one, or the injected
      // client's stand-in); the cast satisfies WeakSet's constraint.
      this.#closingChannels.add(channel as object);
      if (isCloseableChannel(channel)) {
        try {
          await channel.close();
        } catch {
          // Already closed by the server's refusal.
        }
      }
      throw error;
    }
  }

  /**
   * Declares the batch consumer's topology on its fresh dedicated channel and
   * starts consuming. The channel joins the batch channels — whose server
   * close faults the broker — only once `consume` resolves: before that it
   * carries no subscription, and its failure belongs to the call alone.
   */
  async #startBatchConsumer(
    realChannel: ConsumeChannel,
    queueName: string,
    topic: string,
    batch: BatchConsumerSpec,
    declareOptions: QueueDeclareOptions,
  ): Promise<{
    consumerTag: string;
    channel: unknown;
    accumulator: BatchAccumulator<BatchDelivery>;
  }> {
    await realChannel.assertExchange(this.#exchangeName, 'topic', { durable: true });
    await realChannel.assertQueue(queueName, declareOptions);
    await realChannel.bindQueue(queueName, this.#exchangeName, topic);

    const policy = this.#consumerOptions;
    const retry = policy.retry && 'durable' in declareOptions;
    const confirmed = this.#confirmed;
    if (retry) {
      await this.#assertRetryTopology(realChannel, queueName);
    }

    // AMQP delivers one message per callback, so deliveries ACCUMULATE under
    // `maxWaitMs`; the shared accumulator flushes at `maxSize` or the wait
    // bound, and its flushes are serialized (one batch in flight at a time).
    const accumulator = createBatchAccumulator<BatchDelivery>({
      clock: {
        setTimeout: (fn, ms) => this.#runtime.setTimeout(fn, ms),
        clearTimeout: (handle) => this.#runtime.clearTimeout(handle),
      },
      maxSize: batch.maxSize,
      maxWaitMs: batch.maxWaitMs,
      onFlush: (items) =>
        this.#settleBatch(realChannel, queueName, topic, items, batch.handler, retry, confirmed),
    });

    // A failed consume leaves the accumulator empty, so it holds no timer.
    const result = await realChannel.consume(
      queueName,
      (msg) => {
        if (!msg) return;
        accumulator.add({ msg, delivered: msg as DeliveredMessage });
      },
      { noAck: false },
    );
    this.#batchChannels.add(realChannel);

    return { consumerTag: result.consumerTag, channel: realChannel, accumulator };
  }

  /**
   * Closes the channel a failed disposition ran on and starts drive-mode
   * recovery. Without it a live channel keeps every such original unacked
   * until `prefetch` of them stall the consumer, because the fault listeners
   * watch the connection only and closing a channel does not reach them.
   * Closing returns the originals to `Q`; the replay re-declares the retry and
   * dead queues before consuming, so a deleted destination is repaired too.
   * Concurrent failures on one channel close it once, and a channel already
   * replaced by an earlier recovery is left alone. Batch channels (M149 D8)
   * are recovered the same way: the replay re-establishes them on a fresh
   * dedicated channel.
   */
  async #recoverAfterDispositionFailure(channel: object): Promise<void> {
    if (!this.#startChannelRecovery(channel)) {
      return;
    }
    if (isCloseableChannel(channel)) {
      try {
        await channel.close();
      } catch {
        // Already closed by the broker or a concurrent failure.
      }
    }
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
    this.#supervisor.fault();
    return true;
  }

  /**
   * Drive-mode reconnect: re-establish the connection (when the broker owns
   * it) and a fresh channel, closing the old shared channel of an injected
   * connection.
   */
  async #reconnect(): Promise<void> {
    if (this.#injectedClient === undefined && this.#connection !== null) {
      try {
        await (this.#connection as unknown as { close(): Promise<void> }).close();
      } catch {
        // The old connection is already gone; ignore close failures
      }
      this.#connection = await resolveClient(this.#url, undefined);
    } else if (isCloseableChannel(this.#channel)) {
      // An injected connection is the application's and stays open, so the
      // old shared channel does too unless it is closed here: every
      // per-message consumer on it would keep consuming beside its replayed
      // successor. Closing it returns their unacked deliveries to the queue.
      const previous = this.#channel;
      this.#closingChannels.add(previous);
      try {
        await previous.close();
      } catch {
        // Already closed by the broker or a failed disposition.
      }
    }
    this.#channel = await this.#createChannel();
  }

  /**
   * Retires a batch consumer's current dedicated channel (M149 D8): drops
   * its buffer without flushing, cancels its consumer and closes the channel,
   * each best effort. The unacked deliveries return to the queue with the
   * channel. Shared by `unsubscribe`, `disconnect` and the replay, so no path
   * leaves an old batch consumer feeding a buffer nothing settles.
   *
   * @param consumer - The batch consumer whose channel is retired
   */
  async #retireBatchConsumer(consumer: BatchConsumer): Promise<void> {
    consumer.accumulator?.dispose();
    const channel = consumer.channel;
    try {
      await (channel as { cancel(tag: string): Promise<void> }).cancel(consumer.consumerTag);
    } catch {
      // Already cancelled, or the channel is already closed.
    }
    if (isCloseableChannel(channel)) {
      this.#closingChannels.add(channel);
      try {
        await channel.close();
      } catch {
        // Already closed by the broker or a failed disposition.
      }
    }
  }

  /**
   * Drive-mode replay: re-subscribe every active consumer on the fresh
   * channel. This is why X2-1's queues showed no consumers after a broker
   * restart and never recovered — without it the subscriptions are lost.
   * Batch consumers (M149 D8) are re-established on a fresh DEDICATED
   * channel; the old consumer is retired first — buffer disposed, consumer
   * cancelled, channel closed — so its unacked deliveries return to the
   * queue and are redelivered.
   */
  async #replayConsumers(): Promise<void> {
    for (const consumer of [...this.#activeConsumers.values()]) {
      const queueName = consumer.queue ?? `${this.#defaultQueue}-${consumer.id}`;
      if (consumer.batch !== undefined) {
        // The OLD consumer is retired first: with an injected connection its
        // channel may still be open (a failed disposition on the shared
        // channel starts this replay), and a live old consumer would keep
        // receiving into a buffer nothing settles, beside its successor.
        await this.#retireBatchConsumer(consumer);
        // An `unsubscribe` that landed while this replay awaited has already
        // retired the consumer and removed it: nothing is re-established.
        if (this.#activeConsumers.get(consumer.id) !== consumer) continue;
        const replayed = await this.#consumeBatchOn(
          queueName,
          consumer.topic,
          consumer.batch,
          consumer.declareOptions,
        );
        if (this.#activeConsumers.get(consumer.id) !== consumer) {
          // Unsubscribed while the replacement was opening: retire the
          // replacement too, or it would keep consuming for a subscription
          // that is gone, beyond the reach of `disconnect()`.
          await this.#retireBatchConsumer({ ...consumer, ...replayed });
          continue;
        }
        consumer.consumerTag = replayed.consumerTag;
        consumer.channel = replayed.channel;
        consumer.accumulator = replayed.accumulator;
        continue;
      }
      // An `unsubscribe` or `disconnect` that landed while an earlier
      // consumer in this replay was being re-established has already removed
      // this one: nothing is re-created for it.
      if (this.#activeConsumers.get(consumer.id) !== consumer) continue;
      const { consumerTag, channel } = await this.#consumeOn(
        queueName,
        consumer.topic,
        consumer.handler,
        consumer.declareOptions,
      );
      if (this.#activeConsumers.get(consumer.id) !== consumer) {
        // Removed while the consumer was being re-created: cancel it, or it
        // would keep consuming for a subscription that is gone. A private
        // queue is exclusive and auto-deleted, so the cancel removes it too.
        try {
          await (channel as { cancel(tag: string): Promise<void> }).cancel(consumerTag);
        } catch {
          // The channel is already closed: the consumer went with it.
        }
        continue;
      }
      consumer.consumerTag = consumerTag;
      consumer.channel = channel;
    }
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
    const listener = (err?: unknown): void => {
      void err;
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
