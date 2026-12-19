import { registerRoutedPublish, routedPublishAvailable } from '../brokers/publish-options.ts';
/**
 * Internal behaviour-chain decorator for message brokers (M86 §3.8).
 *
 * ONE decorator composes the ingress behaviour chain inside
 * `subscribe`/`subscribeWithHeaders` for ALL broker arms — the ten broker
 * constructors are untouched, and the underlying broker never learns the
 * chain exists. This is the `TracedBroker` decorator shape applied to the
 * behaviour chain.
 *
 * Deliberately NOT barrel-exported: it reaches an application only as the
 * registered `MessageBrokerAdapter`, and `deno doc --lint` rejects an export
 * leaking this internal type (the `BigtableTransaction` precedent).
 *
 * @module
 */

import type {
  BatchMessage,
  BatchMessageHandler,
  BatchSubscribeOptions,
  IIngressBehavior,
  IngressContext,
  IRuntimeServices,
  ISubscription,
  MessageHandler,
  MessageMetadata,
  PublishOptions,
  RequestHandler,
  RequestOptions,
  SubscribeOptions,
  TimerHandle,
} from '@setu-ts/common';
import { composeBehaviorChain } from '@setu-ts/common';
import type { MessageBrokerAdapter } from '../brokers/message-broker.ts';
import { ChainGateTimeoutError } from '../errors.ts';

/** Default bound for a dispatch held on the chain gate (`chainReadyTimeoutMs`). */
const DEFAULT_CHAIN_READY_TIMEOUT_MS = 10_000;

/**
 * Clock and bound for the held-dispatch backstop, supplied by the plugin (the
 * only production constructor site that arms the gate). Internal — never
 * barrel-exported.
 *
 * @since 0.4.0
 */
export interface ChainGateClock {
  /** Timer source — the plugin's `ctx.runtime` read once at construction. */
  runtime: IRuntimeServices;
  /**
   * Bound for a held dispatch, in milliseconds. Undefined → the 10 000 ms
   * default; `0` → wait forever (no timer is armed).
   */
  timeoutMs?: number;
}

/**
 * Wraps a broker so every subscription handler runs the messaging arm of the
 * transport-neutral ingress behaviour chain. @internal
 *
 * The behaviour list is read LIVE on every delivery — when factories are
 * configured, the plugin's `onInit` hook replaces the SAME array with the
 * full resolved sequence after subscriptions were registered, so those wrap
 * handlers registered earlier without re-subscribing.
 *
 * `respond` (brokered request-reply) is forwarded UNWRAPPED: the RPC
 * responder is a fifth developer-supplied handler that RETURNS a value where
 * the four ingress handlers are void, and it gets no arm and no chain in this
 * milestone (M86 §3.12) — pinned rather than assumed by
 * `test/unit/pipelined-broker.test.ts`.
 */
export class PipelinedBroker implements MessageBrokerAdapter {
  readonly #broker: MessageBrokerAdapter;
  readonly #behaviors: readonly IIngressBehavior[];
  /**
   * Held until the behaviour chain is FINAL, then cleared so the steady state
   * costs nothing.
   *
   * A subscription goes live the instant it is established against the
   * already-connected broker, and a broker holding a backlog delivers
   * immediately — while behaviour FACTORIES cannot resolve until `onInit`,
   * the first phase at which the registry holds every capability. Without
   * this gate a message arriving in that window reaches the handler having
   * run only the INSTANCE behaviours, silently skipping exactly the ones that
   * needed a resolved capability. Deferring the plugin's own declared
   * subscriptions is NOT sufficient: a later plugin resolves this broker in
   * its own `register()` and subscribes there, which no amount of deferral
   * inside this plugin can reach. Gating DELIVERY closes both doors with one
   * mechanism, and leaves every registration's timing unchanged.
   *
   * `undefined` when no behaviour factory is configured: the chain is already
   * final at construction and delivery is never deferred.
   *
   * Two refusing cases are distinct, and both leave the gate IN PLACE:
   * - **REJECTED** — startup failed (`failChainGate`): the chain is never
   *   completed and delivering through a partial chain is the outcome this
   *   exists to prevent, so a rejected gate refuses delivery FOREVER.
   * - **NEVER SETTLED** — `onInit` never ran at all (most often a plugin
   *   publishing during its own `register()`): with a clock configured, a
   *   dispatch held here rejects after `chainReadyTimeoutMs` (default 10 000;
   *   `0` waits forever) with {@linkcode ChainGateTimeoutError}. The gate
   *   itself stays, so later dispatches refuse the same way.
   */
  #chainReady: Promise<void> | undefined;

  /** Clock + bound for the never-settled-gate backstop; absent → unbounded. */
  readonly #clock: ChainGateClock | undefined;

  /**
   * Prefix for a queue-less or fanOut subscription's consumer id (M109a §3.19). The
   * plugin passes a per-process UUID, so two app instances (or two replicas)
   * never mint the same id.
   */
  readonly #subscriptionIdPrefix: string;

  /** Monotonic counter behind `subscription:<prefix>:<n>`. */
  #subscriptions = 0;

  constructor(
    broker: MessageBrokerAdapter,
    behaviors: readonly IIngressBehavior[],
    chainReady?: Promise<void>,
    clock?: ChainGateClock,
    subscriptionIdPrefix = 'pipelined',
  ) {
    this.#broker = broker;
    registerRoutedPublish(this, () => routedPublishAvailable(broker));
    this.#behaviors = behaviors;
    this.#chainReady = chainReady;
    this.#clock = clock;
    this.#subscriptionIdPrefix = subscriptionIdPrefix;
    // Clear the gate once settled so later deliveries take the direct path.
    // A REJECTED gate is deliberately left in place (see the field JSDoc for
    // the two refusing cases and why neither clears it).
    void chainReady?.then(
      () => {
        this.#chainReady = undefined;
      },
      () => {},
    );
  }

  connect(): Promise<void> {
    return this.#broker.connect();
  }

  disconnect(): Promise<void> {
    return this.#broker.disconnect();
  }

  isReady(): boolean {
    return this.#broker.isReady();
  }

  reachability(): Promise<boolean | undefined> {
    return this.#broker.reachability();
  }

  isHealthy(): Promise<boolean> {
    return this.#broker.isHealthy?.() ?? Promise.resolve(true);
  }

  /** Publishes through the underlying broker — publishing is not ingress work. */
  publish<T>(topic: string, message: T, options?: PublishOptions): Promise<void> {
    return this.#broker.publish(topic, message, options);
  }

  publishWithHeaders<T>(
    topic: string,
    message: T,
    headers: Readonly<Record<string, string>>,
    options?: PublishOptions,
  ): Promise<void> {
    return this.#broker.publishWithHeaders(topic, message, headers, options);
  }

  subscribe<T>(
    topic: string,
    handler: MessageHandler<T>,
    options?: SubscribeOptions,
  ): Promise<ISubscription> {
    return this.subscribeWithHeaders(topic, handler, options);
  }

  /**
   * Subscribes through the underlying broker with the handler wrapped in the
   * behaviour chain — the decorator's SINGLE insertion point.
   *
   * The envelope is built PER DELIVERY and is immutable, carrying
   * `kind: 'messaging'`, the topic as `name`, the delivered message as
   * `payload`, and the transport headers from `MessageMetadata` when the
   * channel carried any. There is deliberately NO `attempt`: brokers
   * redeliver and none tracks a delivery count, so a fabricated number would
   * lie (M86 §3.3). The wrapped handler keeps its native
   * `(message, metadata)` signature; only the chain sees the envelope.
   */
  subscribeWithHeaders<T>(
    topic: string,
    handler: MessageHandler<T>,
    options?: SubscribeOptions,
  ): Promise<ISubscription> {
    // The consumer identity is minted ONCE per subscription (M109a §3.19): the
    // subscription's `queue` when given — a competing-consumer group shared
    // across replicas — otherwise a per-process id unique to this subscription,
    // so two subscribers on one topic never share an idempotency record.
    const consumer =
      options?.queue ?? `subscription:${this.#subscriptionIdPrefix}:${++this.#subscriptions}`;

    const dispatch = (message: unknown, metadata: MessageMetadata): void | Promise<void> => {
      if (this.#behaviors.length === 0) {
        return handler(message as T, metadata);
      }

      const envelope: IngressContext = {
        kind: 'messaging',
        name: topic,
        payload: message as T,
        consumer,
        ...(metadata.headers !== undefined ? { headers: metadata.headers } : {}),
      };
      return composeBehaviorChain<IngressContext, void>(envelope, this.#behaviors, () =>
        Promise.resolve(handler(message as T, metadata)),
      );
    };

    return this.#broker.subscribeWithHeaders(
      topic,
      (message, metadata) => {
        // Read the gate PER DELIVERY: it is cleared once the chain is final,
        // so only messages arriving in the startup window are deferred.
        const gate = this.#chainReady;
        // The deferred result is RETURNED, not discarded: a handler rejection
        // must still reach the broker's own failure path (a nack/redelivery),
        // never become an unhandled rejection.
        return gate === undefined
          ? dispatch(message, metadata)
          : this.#throughGate(gate).then(() => dispatch(message, metadata));
      },
      options,
    );
  }

  /**
   * Subscribes in batches through the underlying broker with the batch handler
   * wrapped in the behaviour chain (M149 D8, R5). The envelope is built PER
   * BATCH and carries `kind: 'messaging-batch'`, the topic as `name`, the
   * readonly array of {@linkcode BatchMessage}s as `payload`, and the
   * subscription's consumer identity. There is deliberately NO `headers` (each
   * message has its own, read from `BatchMessage.metadata`) and NO `attempt`
   * (brokers redeliver and none tracks a delivery count). Behaviours DO run on
   * a batch — with `kind: 'messaging-batch'` — and must branch on `kind`
   * themselves: `composeBehaviorChain` does not filter by kind, so a behaviour
   * written for one message (kind `'messaging'`) also sees `'messaging-batch'`.
   * Settlement stays the underlying broker's: this wrapper only runs the chain
   * around the handler and returns its rejection unchanged.
   *
   * @typeParam T - The message payload type
   * @param topic - Source topic
   * @param handler - Invoked per batch
   * @param options - Batch bounds and consumer group behavior
   * @returns The active subscription
   * @throws {RangeError} As a rejected promise when the batch bounds are out
   *   of range, before anything subscribes
   * @since 0.14.0
   */
  subscribeBatch<T>(
    topic: string,
    handler: BatchMessageHandler<T>,
    options?: BatchSubscribeOptions,
  ): Promise<ISubscription> {
    const consumer =
      options?.queue ?? `subscription:${this.#subscriptionIdPrefix}:${++this.#subscriptions}`;

    const dispatchBatch = (messages: readonly BatchMessage<unknown>[]): void | Promise<void> => {
      if (this.#behaviors.length === 0) {
        return handler(messages as readonly BatchMessage<T>[]);
      }
      const envelope: IngressContext = {
        kind: 'messaging-batch',
        name: topic,
        payload: messages as readonly BatchMessage<T>[],
        consumer,
      };
      return composeBehaviorChain<IngressContext, void>(envelope, this.#behaviors, () =>
        Promise.resolve(handler(messages as readonly BatchMessage<T>[])),
      );
    };

    return this.#broker.subscribeBatch(
      topic,
      (messages) => {
        const gate = this.#chainReady;
        return gate === undefined
          ? dispatchBatch(messages)
          : this.#throughGate(gate).then(() => dispatchBatch(messages));
      },
      options,
    );
  }

  /**
   * Awaits the gate — bounded when a clock is configured. A gate that has
   * neither settled nor rejected (the `onInit`-never-ran case) rejects after
   * the bound with {@linkcode ChainGateTimeoutError}; a REJECTED gate still
   * refuses forever, and `timeoutMs: 0` restores wait-forever.
   */
  #throughGate(gate: Promise<void>): Promise<void> {
    const clock = this.#clock;
    const timeoutMs = clock?.timeoutMs ?? DEFAULT_CHAIN_READY_TIMEOUT_MS;
    if (clock === undefined || timeoutMs === 0) {
      return gate;
    }
    let timer: TimerHandle | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = clock.runtime.setTimeout(() => {
        reject(new ChainGateTimeoutError(timeoutMs));
      }, timeoutMs);
    });
    // When the gate wins the race the timer is cleared below and this promise
    // never settles; when the timeout fires, this handler observes the
    // rejection alongside the race so nothing is left unhandled.
    timeout.catch(() => {});
    return Promise.race([gate, timeout]).finally(() => {
      if (timer !== undefined) {
        clock.runtime.clearTimeout(timer);
      }
    });
  }

  /** Sends RPC traffic through the underlying broker — the caller side of RPC. */
  request<TReq, TRes>(topic: string, message: TReq, options?: RequestOptions): Promise<TRes> {
    return this.#broker.request(topic, message, options);
  }

  requestWithHeaders<TReq, TRes>(
    topic: string,
    message: TReq,
    headers: Readonly<Record<string, string>>,
    options?: RequestOptions,
  ): Promise<TRes> {
    return this.#broker.requestWithHeaders(topic, message, headers, options);
  }

  /**
   * Registers a responder through the underlying broker UNWRAPPED — no chain
   * sits in front of the RPC handler (M86 §3.12 deferral, pinned by test).
   */
  respond<TReq, TRes>(
    topic: string,
    handler: RequestHandler<TReq, TRes>,
    options?: SubscribeOptions,
  ): Promise<ISubscription> {
    return this.#broker.respond(topic, handler, options);
  }
}
