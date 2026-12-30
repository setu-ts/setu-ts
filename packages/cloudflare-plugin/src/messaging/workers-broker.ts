/**
 * `WorkersBroker` — the committed {@linkcode IMessageBroker} over Cloudflare
 * Queues, plus an optional Durable Object reply inbox for request-reply.
 *
 * The two halves of the contract fall differently on this platform, and the
 * shape of this class is what that asymmetry forces:
 *
 * - **`publish`** is a producer-binding call, available from any invocation.
 * - **`subscribe`** cannot be a live socket. A Cloudflare queue consumer is a
 *   module-level `queue` export, so a subscription is registered here and
 *   delivered by the handler {@linkcode createMessagingHandler} builds — the
 *   same split `WorkersQueue` already has between `process` and `dispatch`.
 * - **`request`/`respond`** need a reply path a queue cannot provide, because a
 *   queue reaches exactly one consumer Worker and never the caller. The reply
 *   travels through a Durable Object instead, which is why that half is opt-in:
 *   it needs a namespace binding and a DO class the application exports.
 *
 * @module
 * @since 0.2.0
 */

import type {
  BatchMessage,
  BatchMessageHandler,
  BatchSubscribeOptions,
  IMessageBroker,
  ISubscription,
  MessageHandler,
  MessageMetadata,
  PublishOptions,
  RequestHandler,
  RequestOptions,
  ITelemetryService,
  SubscribeOptions,
  TimerHandle,
} from '@setu-ts/common';
import {
  BAGGAGE_HEADER,
  describeError,
  checkMessageHandler,
  checkMessageTopic,
  checkSerializedMessage,
  parseBatchSubscribeOptions,
  refuseTopicWildcard,
  parseBaggage,
  parsePublishOptions,
  parseTraceparentToContext,
  TRACEPARENT_HEADER,
  traceHeaders,
} from '@setu-ts/common';

import type { LoggerSource } from '../background/wait-until.ts';
import type {
  IDurableObjectNamespace,
  IQueueMessage,
  IQueueMessageBatch,
  IQueueProducer,
  QueueSendOptions,
} from '../bindings/facades.ts';
import { CloudflareUnsupportedError } from '../errors.ts';
import { runBounded } from '../queues/bounded-map.ts';
import { oversizedMessageError } from '../queues/message-size-limit.ts';
import { chunkBatch, describeValueKind, optionChecks } from '@setu-ts/common';
import type { PublishEnvelope, QueueEnvelope, RequestEnvelope } from './message-envelope.ts';
import {
  encodePublishEnvelope,
  encodeReplyEnvelope,
  encodeRequestEnvelope,
  envelopeBaggage,
  envelopeHeaders,
  envelopeTrace,
  isQueueEnvelope,
  isReplyEnvelope,
  isRequestEnvelope,
} from './message-envelope.ts';
import { deliverReply } from './reply-delivery.ts';
import type { ReplyInbox } from './reply-inbox.ts';
import { openReplyInbox } from './reply-inbox.ts';
import { DEFAULT_REQUEST_TIMEOUT_MS, RequestCorrelation } from './request-correlation.ts';
import { SubscriptionTable } from './subscription-table.ts';

const checks = optionChecks('cloudflare-plugin');

/** How many of one topic's handlers run at a time within a delivered batch. */
const DISPATCH_CONCURRENCY = 10;

/**
 * The platform's maximum delivery delay, in seconds: Cloudflare Queues holds
 * a message for at most 24 hours (`delaySeconds` ≤ 86400).
 */
const MAX_DELAY_SECONDS = 86400;

/**
 * Rounds a `delayMs` request up to whole seconds and refuses anything the
 * platform cannot hold (M149 D7). A partial second rounds UP — the platform
 * has no sub-second resolution, so rounding down would deliver early.
 *
 * @param delayMs - The validated delay, at least 1 ms (`parsePublishOptions`
 *   drops 0, so it never arrives here)
 * @returns The delay in whole seconds
 * @throws {RangeError} When the rounded delay exceeds the platform ceiling
 */
function resolveDelaySeconds(delayMs: number): number {
  const seconds = Math.ceil(delayMs / 1000);
  if (seconds > MAX_DELAY_SECONDS) {
    throw new RangeError(
      `Cloudflare Queues cannot delay a message more than ${MAX_DELAY_SECONDS} seconds; the requested ${delayMs} ms rounds up to ${seconds}`,
    );
  }
  return seconds;
}

/** A responder, as `respond` stores it before its payload types are erased. */
type StoredResponder = RequestHandler<unknown, unknown>;

/** A registered batch subscription (M149 D8). @internal */
interface BatchSubscription {
  readonly handler: BatchMessageHandler<unknown>;
  readonly maxSize: number;
}

/**
 * The runtime capabilities this broker needs. {@linkcode IRuntimeServices}
 * satisfies it.
 *
 * Narrower than the whole of `IRuntimeServices` for the reason
 * {@linkcode JobIdSource} is: interface segregation (AI_GUIDELINES §1.1), so a
 * test double implements the four members that are read rather than the dozens
 * that are not. It is still a port rather than direct `crypto`/`setTimeout`
 * calls, because §4.2 routes every runtime capability through
 * `IRuntimeServices` — which is why the plugin constructs this class.
 *
 * @since 0.2.0
 */
export interface BrokerRuntime {
  /**
   * A fresh unique id, for message ids, correlation ids, and inbox addresses.
   *
   * @returns The id
   */
  uuid(): string;
  /**
   * Wall-clock milliseconds, for `MessageMetadata.timestamp`.
   *
   * @returns The epoch time
   */
  now(): number;
  /**
   * Schedules a reply timeout.
   *
   * @param fn - Invoked when the budget elapses
   * @param ms - The budget
   * @returns The handle to cancel with
   */
  setTimeout(fn: () => void, ms: number): TimerHandle;
  /**
   * Cancels a reply timeout.
   *
   * @param handle - The handle to cancel
   */
  clearTimeout(handle: TimerHandle): void;
}

/**
 * The Durable Object namespace serving reply inboxes, plus its binding name.
 *
 * Present only when the plugin's `messaging.rpc` arm is configured; its absence
 * is what makes `request` and `respond` refuse.
 *
 * @since 0.2.0
 */
export interface ReplyInboxBinding {
  /** The Durable Object namespace binding. */
  readonly namespace: IDurableObjectNamespace;
  /** The binding name, for error messages. */
  readonly binding: string;
  /** Reply budget when `RequestOptions.timeoutMs` is omitted. */
  readonly defaultTimeoutMs?: number;
}

/**
 * Options for {@linkcode WorkersBroker}.
 *
 * @since 0.2.0
 */
export interface WorkersBrokerOptions {
  /**
   * Resolves the logger at the moment a dispatch path needs it.
   *
   * A **thunk**, not an `ILogger`, for the reason `WorkersQueueOptions.logger`
   * documents: the plugin context resolves `logger` lazily through a Proxy that
   * answers `undefined` until a logger is registered, so capturing the value
   * during `register()` would silence a logger registered afterwards.
   */
  readonly logger?: LoggerSource;
  /**
   * Enables `request`/`respond`. Omitted, both throw
   * {@linkcode CloudflareUnsupportedError} naming the arm to add.
   */
  readonly replyInbox?: ReplyInboxBinding;
  /**
   * Resolves the telemetry service when a trace should cross the queue
   * (V13-210). A **thunk**, like `logger`. With telemetry, `publish` and
   * `request` run inside a `producer` span whose `traceparent` rides the
   * envelope's framework `trace` field, and each subscriber and responder runs
   * inside a `consumer` span parented from it. Omitted, or answering
   * `undefined`, nothing is traced and no `trace` field is written.
   * @since 0.14.0
   */
  readonly telemetry?: () => ITelemetryService | undefined;
}

/**
 * A message broker backed by Cloudflare Queues.
 *
 * Consuming requires the application to export the handler
 * {@linkcode createMessagingHandler} builds, and the queue to be declared as a
 * consumer in `wrangler.toml`:
 *
 * @example
 * ```typescript
 * const app = createApplication({
 *   plugins: [
 *     RuntimePlugin({ env, waitUntil }),
 *     CloudflarePlugin({ env, messaging: { binding: 'MESSAGES' } }),
 *   ],
 * });
 * await app.start();
 *
 * const broker = app.services.get<IMessageBroker>(CAPABILITIES.MESSAGING);
 * await broker.subscribe<{ id: string }>('user.created', async (user) => {
 *   await mailer.send(user.id);
 * });
 *
 * export default { fetch: app.fetch, queue: createMessagingHandler(app) };
 * ```
 * @since 0.2.0
 */
export class WorkersBroker implements IMessageBroker {
  readonly #producer: IQueueProducer;
  readonly #runtime: BrokerRuntime;
  readonly #logger: LoggerSource | undefined;
  readonly #replyInbox: ReplyInboxBinding | undefined;

  readonly #subscribers = new SubscriptionTable<MessageHandler<unknown>>();
  readonly #responders = new SubscriptionTable<StoredResponder>();
  /** Batch subscriptions (M149 D8); a topic listed here is consumed in batch mode. */
  readonly #batchSubscribers = new SubscriptionTable<BatchSubscription>();
  readonly #correlation: RequestCorrelation;
  readonly #telemetry: (() => ITelemetryService | undefined) | undefined;
  /**
   * Source of subscription ids: a plain counter, so registering a subscription
   * needs no randomness. Module-scope `subscribe()`/`respond()` — the Worker's
   * wiring, evaluated before any request — must be able to run on the Worker
   * runtimes, where random generation is refused outside a request.
   */
  #subscriptionSeq = 0;

  /** The stored inbox, once one request's open has finished; `null` before. */
  #inbox: ReplyInbox | null = null;
  /** Bumped by `disconnect()`, so an open finishing afterwards is retired. */
  #generation = 0;

  /**
   * Builds a broker over one Queues producer binding.
   *
   * @param producer - The Queues producer binding
   * @param runtime - Id, clock, and timer source; pass `IRuntimeServices`
   * @param options - Logger thunk and the optional reply-inbox binding
   */
  constructor(
    producer: IQueueProducer,
    runtime: BrokerRuntime,
    options: WorkersBrokerOptions = {},
  ) {
    this.#producer = producer;
    this.#runtime = runtime;
    this.#logger = options.logger;
    checks.timerMs('replyInbox.defaultTimeoutMs', options.replyInbox?.defaultTimeoutMs);
    this.#replyInbox = options.replyInbox;
    this.#telemetry = options.telemetry;
    this.#correlation = new RequestCorrelation({
      setTimeout: (fn, ms) => runtime.setTimeout(fn, ms),
      clearTimeout: (handle) => runtime.clearTimeout(handle),
    });
  }

  /**
   * No-op: a producer binding is ready as soon as the Worker has its `env`, and
   * there is no connection to open.
   *
   * @returns Resolves immediately
   */
  connect(): Promise<void> {
    return Promise.resolve();
  }

  /**
   * Closes the stored reply inbox, rejects every in-flight request, and drops
   * every subscription. An open another request is still running closes its
   * own inbox when it finishes, so this does not wait for it.
   *
   * @returns Resolves once the stored inbox is closed
   */
  async disconnect(): Promise<void> {
    this.#generation += 1;
    this.#correlation.rejectAll(
      new Error('The Cloudflare message broker disconnected before a reply was received.'),
    );
    this.#subscribers.clear();
    this.#batchSubscribers.clear();
    this.#responders.clear();

    const stored = this.#inbox;
    this.#inbox = null;
    if (stored === null) return;
    await stored.close();
  }

  /**
   * Publishes a message to a topic.
   *
   * @typeParam T - The payload type
   * @param topic - Destination topic
   * @param message - The payload, serialized as JSON by the platform
   * @param options - Ordering, de-duplication and delay options (M106, M149
   *   D7); refused as a rejected promise when invalid
   * @returns Resolves once the platform has accepted the message
   * @throws {RangeError} As a rejected promise when `delayMs` exceeds the
   *   platform's 24-hour ceiling once rounded up to whole seconds
   * @throws {TypeError} As a rejected promise when the topic is not
   *   non-blank text, or the message has no JSON form
   */
  async publish<T>(topic: string, message: T, options?: PublishOptions): Promise<void> {
    checkMessageTopic(topic);
    checkSerializedMessage(JSON.stringify(message));
    const { delaySeconds, ...fields } = this.#optionFields(options);
    await this.#produce(`publish ${topic}`, topic, async (propagation) => {
      const envelope = encodePublishEnvelope(topic, this.#runtime.uuid(), message, {
        ...fields,
        ...(propagation?.trace === undefined ? {} : { trace: propagation.trace }),
        ...(propagation?.baggage === undefined ? {} : { baggage: propagation.baggage }),
      });
      if (delaySeconds === undefined) {
        await this.#send(envelope);
        return;
      }
      // M149 D7: the delay is a SEND option — the platform holds the message
      // and delivers it no earlier than the scheduled instant. It never rides
      // the envelope: subscribers must not read it back.
      await this.#send(envelope, { delaySeconds });
    });
  }

  /**
   * Sends one body through the producer, naming a refusal the platform's size
   * limit explains: a failed send whose JSON body is larger than the 128 KB a
   * queue message takes is rethrown as `CloudflareUnsupportedError` with the
   * original failure as its `cause`. Every other failure passes unchanged.
   */
  async #send(body: unknown, options?: QueueSendOptions): Promise<void> {
    try {
      await this.#producer.send(body, options);
    } catch (error: unknown) {
      throw oversizedMessageError(body, error) ?? error;
    }
  }

  /**
   * Runs `send` inside a `producer` span when telemetry is registered, handing
   * it the span's propagation headers — `traceparent` beside the request's
   * allowlisted `baggage`, from `common`'s `traceHeaders`;
   * otherwise runs it untraced.
   */
  #produce<R>(
    name: string,
    topic: string,
    send: (propagation: { trace?: string; baggage?: string } | undefined) => Promise<R>,
  ): Promise<R> {
    const telemetry = this.#telemetry?.();
    if (telemetry === undefined) return send(undefined);
    return telemetry.withSpan(
      name,
      (span) => {
        const baggage = this.#activeBaggage();
        const headers = traceHeaders(span.spanContext(), baggage);
        return send({
          ...(headers[TRACEPARENT_HEADER] === undefined
            ? {}
            : { trace: headers[TRACEPARENT_HEADER] }),
          ...(headers[BAGGAGE_HEADER] === undefined ? {} : { baggage: headers[BAGGAGE_HEADER] }),
        });
      },
      { kind: 'producer', attributes: traceAttributes(topic, 'publish') },
    );
  }

  /** The active telemetry context's allowlisted baggage, when it reports one. */
  #activeBaggage(): Readonly<Record<string, string>> | undefined {
    const baggage = this.#telemetry?.()?.activeBaggage?.();
    return baggage !== undefined && Object.keys(baggage).length > 0 ? baggage : undefined;
  }

  /**
   * Runs a subscriber or responder inside a `consumer` span parented from the
   * envelope's `trace` when telemetry is registered; otherwise runs it as is.
   * The envelope's `baggage` is decoded and filtered through the
   * telemetry plugin's allowlist — the one shared gate inbound HTTP uses — so
   * the consumer span carries only the keys the app allowed. With the baggage
   * option off, nothing is restored.
   */
  #consume<R>(envelope: QueueEnvelope, run: () => Promise<R>): Promise<R> {
    const telemetry = this.#telemetry?.();
    if (telemetry === undefined) return run();
    const parent = parseTraceparentToContext(envelopeTrace(envelope));
    const baggage =
      telemetry.filterDeliveredBaggage?.(parseBaggage(envelopeBaggage(envelope))) ?? {};
    return telemetry.withSpan(`receive ${envelope.topic}`, run, {
      kind: 'consumer',
      attributes: {
        ...traceAttributes(envelope.topic, 'receive'),
        'messaging.message.id': envelope.id,
      },
      parentContext: Object.keys(baggage).length > 0 ? { ...parent, baggage } : parent,
    });
  }

  /**
   * Validates the caller's publish options and reduces them to the envelope
   * fields a Cloudflare queue can carry (M106 §3.3): the two option ids, the
   * caller's headers — which ride the envelope, because a Cloudflare queue has
   * no transport header channel to carry them — and the send-side delay (M149
   * D7), which is a `send` option rather than an envelope field.
   *
   * The whole parse is `common`'s `parsePublishOptions`, the one implementation
   * `messaging-plugin` uses too (§11.1): the copy-once read, every rule, the
   * refusal text, and the `Object.fromEntries` copy that keeps a `__proto__`
   * header on runtimes that still have the `Object.prototype.__proto__` setter.
   * Its synchronous throw becomes a rejection inside the async `publish`.
   */
  #optionFields(options: PublishOptions | undefined): {
    orderingKey?: string;
    deduplicationId?: string;
    headers?: Readonly<Record<string, string>>;
    delaySeconds?: number;
  } {
    const parsed = parsePublishOptions(options);
    return {
      ...(parsed.orderingKey !== undefined ? { orderingKey: parsed.orderingKey } : {}),
      ...(parsed.deduplicationId !== undefined ? { deduplicationId: parsed.deduplicationId } : {}),
      ...(Object.keys(parsed.headers).length > 0 ? { headers: parsed.headers } : {}),
      ...(parsed.delayMs !== undefined
        ? { delaySeconds: resolveDelaySeconds(parsed.delayMs) }
        : {}),
    };
  }

  /**
   * Subscribes to a topic.
   *
   * Registration only: delivery happens when the Worker's `queue` export
   * dispatches a batch into {@linkcode WorkersBroker.dispatch}.
   *
   * @typeParam T - The payload type
   * @param topic - Source topic
   * @param handler - Invoked per delivered message
   * @param options - `queue` load-balances across members of one group
   * @returns The active subscription
   */
  // Intentionally async: a refusal below must reject, not throw.
  // eslint-disable-next-line require-await
  async subscribe<T>(
    topic: string,
    handler: MessageHandler<T>,
    options?: SubscribeOptions,
  ): Promise<ISubscription> {
    checkSubscription(topic, handler, options);
    return this.#register(this.#subscribers, topic, handler as MessageHandler<unknown>, options);
  }

  /**
   * Subscribes to a topic in batches (M149 D8). A Cloudflare queue delivers
   * one platform batch per dispatch; this broker regroups that batch by
   * topic and splits each topic's messages into `maxSize` chunks before the
   * handler runs (R6). Settlement is per chunk: a resolved chunk ACKs every
   * message of the chunk, and a thrown chunk RETRIES every message of the
   * chunk, leaving the queue's own `max_retries` and dead-letter
   * configuration to decide what happens next.
   *
   * A topic with batch subscribers is consumed in batch mode: per-message
   * subscribers on the SAME topic do not receive its messages, because the
   * batch phase owns the messages' single disposition.
   *
   * `maxWaitMs` is advisory here: wrangler's `max_batch_size` (≤ 100) and
   * `max_batch_timeout` (≤ 60 s) bound how long the platform waits before
   * delivering a partial batch; the broker cannot shorten that wait and
   * enforces only `maxSize`, by splitting.
   *
   * @typeParam T - The payload type
   * @param topic - Source topic
   * @param handler - Invoked per chunk of messages
   * @param options - `queue` load-balances across members of one group; the
   *   batch bounds
   * @returns The active subscription
   * @throws {RangeError} As a rejected promise when the batch bounds are out
   *   of range, before anything registers
   */
  // Intentionally async: the bounds parse throws synchronously and the
  // contract requires a rejected promise (M52b); registration is synchronous.
  // eslint-disable-next-line require-await
  async subscribeBatch<T>(
    topic: string,
    handler: BatchMessageHandler<T>,
    options?: BatchSubscribeOptions,
  ): Promise<ISubscription> {
    checkSubscription(topic, handler, options);
    const bounds = parseBatchSubscribeOptions(options);
    return this.#register(
      this.#batchSubscribers,
      topic,
      { handler: handler as BatchMessageHandler<unknown>, maxSize: bounds.maxSize },
      options,
    );
  }

  /**
   * Sends a request and awaits its single correlated reply.
   *
   * @typeParam TReq - The request payload type
   * @typeParam TRes - The reply payload type
   * @param topic - Destination topic a responder is listening on
   * @param message - The request payload
   * @param options - Reply timeout behavior
   * @returns The reply payload
   * @throws {CloudflareUnsupportedError} When the `messaging.rpc` arm is absent
   * @throws {CloudflareRequestTimeoutError} When no reply arrives in time
   * @throws {CloudflareRemoteHandlerError} When the responder threw
   */
  async request<TReq, TRes>(topic: string, message: TReq, options?: RequestOptions): Promise<TRes> {
    checkMessageTopic(topic);
    const givenTimeoutMs = checks.timerMs(
      'timeoutMs',
      checks.object('options', options)?.timeoutMs,
    );
    const inboxBinding = this.#requireReplyInbox('request');
    const generation = this.#generation;
    const inbox = await this.#openInbox(inboxBinding);

    if (generation !== this.#generation) {
      throw new Error('The Cloudflare message broker disconnected before a reply was received.');
    }

    const correlationId = this.#runtime.uuid();
    const timeoutMs = givenTimeoutMs ?? inboxBinding.defaultTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

    // Registered BEFORE the publish, so a reply that arrives while `send` is
    // still settling finds its pending entry rather than being dropped as late.
    const reply = this.#correlation.register<TRes>(correlationId, topic, timeoutMs);

    try {
      await this.#produce(`publish rr.req.${topic}`, `rr.req.${topic}`, async (propagation) => {
        await this.#send(
          encodeRequestEnvelope(
            topic,
            this.#runtime.uuid(),
            correlationId,
            inbox.address,
            message,
            propagation?.trace,
            propagation?.baggage,
          ),
        );
      });
    } catch (error: unknown) {
      // The caller receives this failure directly, so the pending entry would
      // otherwise hold a timer for a request that never left.
      this.#correlation.abandon(correlationId);
      throw error;
    }

    return await reply;
  }

  /**
   * Registers a responder for a request topic.
   *
   * @typeParam TReq - The request payload type
   * @typeParam TRes - The reply payload type
   * @param topic - The request topic to respond on
   * @param handler - Invoked per request; its result is returned to the caller
   * @param options - `queue` load-balances across members of one group
   * @returns The active subscription
   * @throws {CloudflareUnsupportedError} When the `messaging.rpc` arm is absent
   */
  // eslint-disable-next-line require-await -- the refusal below must REJECT, not throw
  async respond<TReq, TRes>(
    topic: string,
    handler: RequestHandler<TReq, TRes>,
    options?: SubscribeOptions,
  ): Promise<ISubscription> {
    // `async` so a missing `rpc` arm arrives as a rejection: this is declared
    // `=> Promise<ISubscription>`, and a caller writing
    // `broker.respond(...).catch(report)` would not catch a synchronous throw.
    // The same reasoning as `createQueueHandler`'s handler.
    checkSubscription(topic, handler, options);
    this.#requireReplyInbox('respond');
    return this.#register(this.#responders, topic, handler as StoredResponder, options);
  }

  /**
   * Dispatches one delivered batch into the registered subscribers and
   * responders.
   *
   * Every message is acked or retried exactly once:
   *
   * - a body that is not a readable envelope → `retry()`, because a foreign
   *   producer or a version skew is a configuration problem and acking would
   *   discard the message permanently and silently;
   * - a publish whose topic has **no** subscriber → `ack()`, because publishing
   *   to a topic nobody listens on is ordinary pub/sub, and retrying would burn
   *   the queue's retry budget and dead-letter every fire-and-forget message;
   * - a publish whose topic has **batch** subscribers → the batch phase: the
   *   topic's messages regroup, split into `maxSize` chunks, and settle per
   *   chunk — a resolved chunk acks its messages, a thrown chunk retries its
   *   messages (M149 D8);
   * - a publish whose handler throws → `retry()`, leaving the queue's own
   *   `max_retries` and dead-letter configuration to decide what happens next;
   * - a request whose topic has no responder, or whose responder throws →
   *   `ack()` after sending the caller a failed reply, because the caller is
   *   waiting and a redelivery would re-run a handler that already ran.
   *
   * @param batch - The delivered batch
   * @returns Resolves once every message has been acked or retried
   */
  async dispatch(batch: IQueueMessageBatch): Promise<void> {
    const routable: { readonly message: IQueueMessage; readonly envelope: QueueEnvelope }[] = [];
    const batched: {
      readonly topic: string;
      readonly message: IQueueMessage;
      readonly envelope: PublishEnvelope;
    }[] = [];

    for (const message of batch.messages) {
      if (!isQueueEnvelope(message.body)) {
        this.#logger?.()?.error('cloudflare-messaging: message not readable, retried', {
          queue: batch.queue,
          messageId: message.id,
          reason: 'body is not a Setu-TS message envelope',
        });
        message.retry();
        continue;
      }
      const envelope = message.body;
      // M149 D8: a publish whose topic has batch subscribers goes through the
      // batch phase, which owns the message's single disposition; a
      // per-message subscriber on that topic does not receive it. `has` tests
      // membership without advancing a queue group's round-robin cursor:
      // `select` runs once per topic chunk at delivery, below.
      if (!isRequestEnvelope(envelope) && this.#batchSubscribers.has(envelope.topic)) {
        batched.push({ topic: envelope.topic, message, envelope });
        continue;
      }
      routable.push({ message, envelope });
    }

    await this.#dispatchBatchTopics(batch.queue, batched);

    await runBounded(routable, DISPATCH_CONCURRENCY, ({ message, envelope }) =>
      isRequestEnvelope(envelope)
        ? this.#dispatchRequest(batch.queue, message, envelope)
        : this.#dispatchPublish(batch.queue, message, envelope),
    );
  }

  /**
   * Delivers one platform batch's publishes of batch-consumed topics
   * (M149 D8): regroups them by topic (R6), splits each topic's messages
   * into `maxSize` chunks, and settles per chunk — a resolved chunk ACKs
   * every message of the chunk, a thrown chunk RETRIES every message of the
   * chunk (the queue's own `max_retries` and dead-letter configuration
   * decide what happens next). A message is retried when ANY subscription's
   * chunk containing it failed, which keeps the disposition consistent when
   * several batch subscriptions share one topic.
   *
   * @param queue - The queue the batch arrived from, for logs
   * @param batched - The batch's publish entries whose topic has batch subscribers
   */
  async #dispatchBatchTopics(
    queue: string,
    batched: readonly {
      readonly topic: string;
      readonly message: IQueueMessage;
      readonly envelope: PublishEnvelope;
    }[],
  ): Promise<void> {
    if (batched.length === 0) return;
    const byTopic = new Map<
      string,
      {
        readonly topic: string;
        readonly message: IQueueMessage;
        readonly envelope: PublishEnvelope;
      }[]
    >();
    for (const entry of batched) {
      const group = byTopic.get(entry.topic);
      if (group === undefined) byTopic.set(entry.topic, [entry]);
      else group.push(entry);
    }
    for (const [topic, entries] of byTopic) {
      const selected = this.#batchSubscribers.select(topic);
      if (selected.length === 0) {
        // Unsubscribed between selection and dispatch: publishing to a topic
        // nobody listens on is ordinary pub/sub, not a failure.
        this.#logger?.()?.debug('cloudflare-messaging: no batch subscriber for topic, acked', {
          queue,
          topic,
          subscribed: this.#batchSubscribers.topics(),
        });
        for (const { message } of entries) message.ack();
        continue;
      }
      const items: BatchMessage<unknown>[] = entries.map(({ envelope }) => ({
        message: envelope.payload,
        metadata: this.#metadataFor(envelope),
      }));
      // Per message: retried when any chunk containing it failed, else acked.
      const retried = new Set<IQueueMessage>();
      for (const registration of selected) {
        const { handler, maxSize } = registration.handler;
        const chunks = chunkBatch(items, maxSize);
        for (const [index, chunk] of chunks.entries()) {
          const chunkStart = index * maxSize;
          // A chunk is never empty (`chunkBatch` guarantees it) and
          // `entries` and `items` are the same length, so the slice has one
          // entry per chunk message and `chunkEntries[0]` cannot be absent.
          const chunkEntries = entries.slice(chunkStart, chunkStart + chunk.length);
          const first = chunkEntries[0]!;
          try {
            // One consumer span per chunk, parented from the FIRST message's
            // trace, since a chunk has no single trace of its own. The async
            // wrapper normalizes the handler's `void | Promise<void>` return.
            await this.#consume(first.envelope, async () => {
              await handler(chunk as readonly BatchMessage<unknown>[]);
            });
          } catch (error: unknown) {
            // Fix L8: the log build and the logger call are guarded — a
            // null-prototype thrown value makes `String(error)` throw, and a
            // throwing logger would abort the loop BEFORE any message in the
            // batch is settled, redelivering even the chunks that succeeded.
            // The retried set is recorded FIRST, so the messages retry even
            // if the logging throws.
            for (const { message } of chunkEntries) retried.add(message);
            try {
              this.#logger?.()?.error('cloudflare-messaging: batch handler failed, chunk retried', {
                queue,
                topic,
                attempts: first.message.attempts,
                error: describeError(error),
              });
            } catch {
              // Only the log line is lost; the messages retry either way.
            }
          }
        }
      }
      // Settlement is per chunk: every message acked, except those a failed
      // chunk covers, which retry.
      for (const { message } of entries) {
        if (retried.has(message)) message.retry();
        else message.ack();
      }
    }
  }

  /**
   * Routes one arriving reply into the request awaiting it.
   *
   * @param raw - The payload as the inbox socket delivered it
   */
  #onReply(raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // A reply inbox is addressed by a UUID no other producer knows, so this
      // is version skew rather than cross-talk. Dropping it lets the caller's
      // timeout report a diagnosable failure.
      return;
    }
    if (!isReplyEnvelope(parsed)) return;
    this.#correlation.settle(parsed);
  }

  /** Delivers one publish to every selected subscriber. */
  async #dispatchPublish(
    queue: string,
    message: IQueueMessage,
    envelope: PublishEnvelope,
  ): Promise<void> {
    const selected = this.#subscribers.select(envelope.topic);
    if (selected.length === 0) {
      this.#logger?.()?.debug('cloudflare-messaging: no subscriber for topic, acked', {
        queue,
        topic: envelope.topic,
        subscribed: this.#subscribers.topics(),
      });
      message.ack();
      return;
    }

    const metadata = this.#metadataFor(envelope);
    try {
      for (const subscription of selected) {
        await this.#consume(envelope, async () => {
          await subscription.handler(envelope.payload, metadata);
        });
      }
    } catch (error: unknown) {
      this.#logger?.()?.error('cloudflare-messaging: subscriber failed, message retried', {
        queue,
        topic: envelope.topic,
        messageId: envelope.id,
        attempts: message.attempts,
        error: error instanceof Error ? error.message : String(error),
      });
      message.retry();
      return;
    }

    // Outside the try, deliberately — the `WorkersQueue.dispatch` reasoning: a
    // throwing `ack()` caught above would report a subscriber failure that did
    // not happen and then also `retry()`, giving one message two dispositions.
    message.ack();
  }

  /** Runs one request through its responder and delivers the reply. */
  async #dispatchRequest(
    queue: string,
    message: IQueueMessage,
    envelope: RequestEnvelope,
  ): Promise<void> {
    const selected = this.#responders.select(envelope.topic);
    const responder = selected[0];

    if (responder === undefined) {
      // Answered rather than retried: the caller is blocked on this, so an
      // immediate, named failure beats making it wait out its whole budget for
      // a responder that is not registered here.
      this.#logger?.()?.error('cloudflare-messaging: no responder for request topic', {
        queue,
        topic: envelope.topic,
        responding: this.#responders.topics(),
      });
      await this.#sendReply(envelope, {
        ok: false,
        error: `No responder is registered for '${envelope.topic}' on the consuming Worker.`,
      });
      message.ack();
      return;
    }

    const metadata = this.#metadataFor(envelope);
    try {
      const result = await this.#consume(
        envelope,
        async () => await responder.handler(envelope.payload, metadata),
      );
      await this.#sendReply(envelope, { ok: true, payload: result });
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      this.#logger?.()?.error('cloudflare-messaging: responder failed, caller informed', {
        queue,
        topic: envelope.topic,
        messageId: envelope.id,
        error: reason,
      });
      await this.#sendReply(envelope, { ok: false, error: reason });
    }

    // Acked on both paths, and outside the try for the reason above. A request
    // is not retried: the caller has already been told what happened, and a
    // redelivery would re-run a responder whose side effects already landed.
    message.ack();
  }

  /** Posts one reply to the inbox object the request named. */
  async #sendReply(
    envelope: RequestEnvelope,
    outcome:
      | { readonly ok: true; readonly payload: unknown }
      | {
          readonly ok: false;
          readonly error: string;
        },
  ): Promise<void> {
    const inbox = this.#replyInbox;
    if (inbox === undefined) {
      // Unreachable through `respond`, which refuses without the arm — but a
      // request can arrive at a consumer configured without RPC, and silently
      // dropping it would leave the caller to time out with nothing logged.
      this.#logger?.()?.error('cloudflare-messaging: reply undeliverable, no rpc arm configured', {
        topic: envelope.topic,
        replyTo: envelope.replyTo,
      });
      return;
    }
    await deliverReply(
      inbox.namespace,
      envelope.replyTo,
      encodeReplyEnvelope(envelope.correlationId, outcome),
      this.#logger,
    );
  }

  /** Builds the transport metadata a handler receives. */
  #metadataFor(envelope: QueueEnvelope): MessageMetadata {
    return {
      topic: envelope.topic,
      messageId: envelope.id,
      timestamp: new Date(this.#runtime.now()),
      // M106 §3.3: the envelope's ordering/de-duplication fields surface as the
      // same transport headers every other broker writes. A field failing the
      // shared id rule is dropped, never surfaced (§3.4).
      headers: envelopeHeaders(envelope),
    };
  }

  /**
   * Adds one entry to a table and returns the subscription that removes it.
   *
   * The id is an identity in the table alone, so it is a counter, not a
   * random value: nothing on this path may need randomness, a timer or I/O —
   * a Worker can register its subscriptions in module scope, before any
   * request exists.
   */
  #register<THandler>(
    table: SubscriptionTable<THandler>,
    topic: string,
    handler: THandler,
    options: SubscribeOptions | undefined,
  ): ISubscription {
    const id = `subscription-${(this.#subscriptionSeq += 1)}`;
    table.add({
      id,
      topic,
      handler,
      ...(options?.queue === undefined ? {} : { queue: options.queue }),
    });
    return {
      unsubscribe: (): Promise<void> => {
        table.remove(topic, id);
        return Promise.resolve();
      },
    };
  }

  /** Reads the reply-inbox arm, refusing by name when it is absent. */
  #requireReplyInbox(method: 'request' | 'respond'): ReplyInboxBinding {
    if (this.#replyInbox !== undefined) return this.#replyInbox;
    throw new CloudflareUnsupportedError(
      `${method}() needs a reply inbox, which a Cloudflare queue cannot provide: a queue ` +
        'reaches its one consumer Worker and never the caller waiting for a reply. Add the ' +
        "`rpc` arm — CloudflarePlugin({ messaging: { binding: '…', rpc: { binding: 'REPLY_INBOX' } } }) " +
        '— bind a Durable Object namespace to a class delegating to ReplyInboxObjectCore, and ' +
        'set `max_batch_timeout = 0` on the queue consumer.',
    );
  }

  /**
   * Returns the stored reply inbox, opening one for this request until
   * another request's open has stored one.
   *
   * Each request runs its own open until one is stored, so a request never
   * waits for another request's I/O. An open that finishes beside a stored
   * inbox closes its own and answers with the stored one. An open that
   * finishes after `disconnect()` ran closes its own and refuses its request.
   *
   * @param binding - The reply-inbox namespace, already narrowed
   */
  async #openInbox(binding: ReplyInboxBinding): Promise<ReplyInbox> {
    const stored = this.#inbox;
    if (stored !== null) return stored;
    const generation = this.#generation;
    // The open that `onClosed` below answers for: assigned once the inbox
    // exists, so a drop that arrives later can be matched to it.
    const opened: { inbox?: ReplyInbox } = {};
    const inbox = await openReplyInbox({
      namespace: binding.namespace,
      binding: binding.binding,
      uuid: () => this.#runtime.uuid(),
      onReply: (raw) => {
        this.#onReply(raw);
      },
      onClosed: () => {
        // Only the STORED inbox carries replies; its socket is the only path a
        // reply can take, so a drop dooms every in-flight request. An unused
        // inbox closing changes nothing. Cleared before the stored one, so a
        // closing inbox never rejects requests of its replacement.
        const own = opened.inbox;
        if (own === undefined || this.#inbox !== own) return;
        this.#inbox = null;
        this.#correlation.rejectAll(
          new Error('The Cloudflare reply inbox closed before a reply was received.'),
        );
      },
    });
    opened.inbox = inbox;
    const first = this.#inbox;
    if (first !== null) {
      // Another request's open stored one first: use it, and release this one.
      await inbox.close();
      return first;
    }
    if (generation !== this.#generation) {
      await inbox.close();
      throw new Error('The Cloudflare message broker disconnected before a reply was received.');
    }
    this.#inbox = inbox;
    return inbox;
  }
}

/** Refuses a topic or handler that could never receive a message. */
function checkSubscription(topic: string, handler: unknown, options?: SubscribeOptions): void {
  const given: { readonly queue?: unknown; readonly fanOut?: unknown } | undefined = checks.object(
    'options',
    options,
  );
  const queue = given?.queue;
  if (queue !== undefined && (typeof queue !== 'string' || queue.trim() === '')) {
    throw new TypeError(
      `cloudflare-plugin: 'options.queue' must be a non-blank string; received ${describeValueKind(queue)}.`,
    );
  }
  if (given?.fanOut !== undefined && given.fanOut !== true) {
    throw new TypeError(
      `cloudflare-plugin: 'options.fanOut' must be true, or left out; received ${describeValueKind(given.fanOut)}.`,
    );
  }
  checkMessageTopic(topic);
  checkMessageHandler(handler);
  refuseTopicWildcard('The Cloudflare message broker', topic);
}

/** The messaging span attributes, as `messaging-plugin`'s `TracedBroker` writes them. */
function traceAttributes(
  topic: string,
  operation: 'publish' | 'receive',
): Readonly<Record<string, string>> {
  return {
    'messaging.system': 'cloudflare_queues',
    'messaging.destination.name': topic,
    'messaging.operation': operation,
  };
}
