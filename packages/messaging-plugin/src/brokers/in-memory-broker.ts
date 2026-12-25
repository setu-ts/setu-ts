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
  TimerHandle,
} from '@setu-ts/common';
import { parseBatchSubscribeOptions } from '@setu-ts/common';
import type { IRuntimeServices } from '@setu-ts/common';
import type { InMemoryBrokerOptions } from '../interfaces/index.ts';
import type { ISerializer } from '../serializers/serializer.ts';
import type { MessageBrokerAdapter } from './message-broker.ts';
import { writeLogLine } from './broker-logger.ts';
import { createTopicInbox } from './inbox.ts';
import { buildTransportHeaders, validatePublishOptions } from './publish-options.ts';
import { RequestReplyCore } from './request-reply-core.ts';
import { createBatchAccumulator, type BatchAccumulator } from './batch-accumulator.ts';

/**
 * Internal subscriber entry.
 */
interface Subscriber {
  id: string;
  handler: MessageHandler<unknown>;
  queue?: string;
}

/** Internal batch subscriber entry: the handler plus its accumulate buffer. */
interface BatchSubscriber {
  id: string;
  handler: BatchMessageHandler<unknown>;
  queue?: string;
  accumulator: BatchAccumulator<BatchMessage<unknown>>;
}

/**
 * The largest single `setTimeout` delay a runtime accepts: 2^31−1 ms. A delay
 * above it is delivered as a chain of timers no longer than this (M149 D7,
 * plan §3.17 F9).
 */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/**
 * In-memory message broker implementation.
 *
 * Provides fanout delivery to subscribers without a queue, and
 * load-balanced (round-robin) delivery to subscribers within a queue.
 *
 * @since 0.1.0
 */
export class InMemoryBroker implements MessageBrokerAdapter {
  #runtime: IRuntimeServices;
  #serializer: ISerializer;
  #options: InMemoryBrokerOptions | undefined;
  #subscribers: Map<string, Subscriber[]>;
  #batchSubscribers: Map<string, BatchSubscriber[]>;
  #queueCursors: Map<string, Map<string, number>>; // topic -> queue -> cursor
  /** Batch subscriptions keep their OWN cursors: a per-message and a batch
   * subscriber in one queue group are different consumption modes and must
   * not advance one another's rotation. */
  #batchQueueCursors: Map<string, Map<string, number>>;
  #ready = false;
  #rr: RequestReplyCore;
  /** Pending delayed-delivery timers, cleared on `disconnect()`. */
  #pendingDeliveries: Set<TimerHandle>;

  /**
   * Creates a new in-memory broker.
   *
   * @param runtime - Runtime services for uuid, timestamps, and timers
   * @param serializer - Serializer for message payloads
   * @param options - Optional behaviour, currently the dispatch-error reporter
   */
  constructor(runtime: IRuntimeServices, serializer: ISerializer, options?: InMemoryBrokerOptions) {
    this.#runtime = runtime;
    this.#serializer = serializer;
    this.#options = options;
    this.#subscribers = new Map();
    this.#batchSubscribers = new Map();
    this.#queueCursors = new Map();
    this.#batchQueueCursors = new Map();
    this.#pendingDeliveries = new Set();
    this.#rr = new RequestReplyCore({
      warn: (message) => writeLogLine(() => this.#options?.warn?.(message)),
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
  }

  /**
   * Connects the broker (idempotent no-op for in-memory).
   *
   * @returns Resolves when connected
   * @since 0.1.0
   */
  // eslint-disable-next-line require-await
  async connect(): Promise<void> {
    this.#ready = true;
  }

  /**
   * Disconnects the broker and clears all subscriptions.
   *
   * Pending delayed deliveries are CANCELLED here (M149 D7): a timer that
   * fires after `disconnect()` would deliver into a broker the application
   * has stopped, so the set is cleared and no delivery follows.
   *
   * @returns Resolves when disconnected
   * @since 0.1.0
   */
  async disconnect(): Promise<void> {
    await this.#rr.close();
    for (const handle of this.#pendingDeliveries) {
      this.#runtime.clearTimeout(handle);
    }
    this.#pendingDeliveries.clear();
    for (const entries of this.#batchSubscribers.values()) {
      for (const entry of entries) {
        entry.accumulator.dispose();
      }
    }
    this.#subscribers.clear();
    this.#batchSubscribers.clear();
    this.#queueCursors.clear();
    this.#batchQueueCursors.clear();
    this.#ready = false;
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
   * Tri-state backend reachability (M70c).
   *
   * There is no backend to be unreachable: the bus is in-process, so the
   * answer is simply whether the broker is running. `true` while ready,
   * `false` before `connect()` or after `disconnect()`.
   *
   * @returns `true` when the broker is running, `false` otherwise
   * @since 0.1.0
   */
  reachability(): Promise<boolean> {
    return Promise.resolve(this.#ready);
  }

  /**
   * Boolean port member (M70c).
   *
   * @returns `true` when the broker is running, `false` otherwise
   * @since 0.1.0
   */
  isHealthy(): Promise<boolean> {
    return this.reachability();
  }

  /**
   * Publishes a message to a topic.
   *
   * Delivers to all subscribers without a queue (fanout), and to one
   * subscriber per queue (round-robin load balancing). A `delayMs` above 0
   * (M149 D7) holds the message back with a runtime timer — the handlers run
   * when it fires, and `disconnect()` cancels a delivery that has not fired.
   *
   * @typeParam T - The message payload type
   * @param topic - The topic to publish to
   * @param message - The message payload
   * @param options - Caller publish options, including `delayMs`
   * @returns Resolves once every matching subscription's work item has been
   * handed to dispatch — NOT once every handler has returned. A handler's
   * rejection reaches the configured `onDispatchError` (or is observed and
   * dropped when none is configured); it never rejects the publish and never
   * becomes an unhandled rejection. This is the guarantee real brokers give —
   * `publish` returns before delivery — so the in-memory double honours it
   * too. Since M89c it also means one slow or throwing fan-out handler no
   * longer delays or aborts delivery to its siblings. A delayed publish
   * resolves once the delivery is SCHEDULED.
   * @since 0.1.0
   */
  publish<T>(topic: string, message: T, options?: PublishOptions): Promise<void> {
    return this.publishWithHeaders(topic, message, {}, options);
  }

  /**
   * Publishes a message with framework-owned transport headers. Resolves on
   * dispatch hand-off (see {@linkcode publish}); each invoked handler's
   * promise is RETAINED and its rejection routed to the failure path below —
   * never dropped, never unhandled. @internal
   *
   * A `delayMs` above 0 (M149 D7) is delivered by a runtime timer: this
   * method resolves once the delivery is SCHEDULED, and the handlers run when
   * the timer fires — after `disconnect()` has cancelled it, never.
   */
  // Resolves-on-hand-off is still the documented contract; the await below is
  // real (options validation), so this is no longer a lint exception.
  async publishWithHeaders<T>(
    topic: string,
    message: T,
    headers: Readonly<Record<string, string>>,
    options?: PublishOptions,
  ): Promise<void> {
    const validated = await validatePublishOptions(options);
    const wireHeaders = buildTransportHeaders(validated, headers);
    // Serialize NOW: the payload snapshot is what a delayed delivery carries,
    // so a caller mutating the object afterwards cannot change it.
    const serialized = this.#serializer.serialize(message);
    if (validated.delayMs !== undefined) {
      this.#scheduleDelivery(validated.delayMs, () =>
        this.#deliverDelivered(topic, serialized, wireHeaders),
      );
      return;
    }
    const hasSubscribers =
      (this.#subscribers.get(topic) ?? []).length > 0 ||
      (this.#batchSubscribers.get(topic) ?? []).length > 0;
    if (!hasSubscribers) {
      return;
    }
    this.#deliverDelivered(topic, serialized, wireHeaders);
  }

  /**
   * Arms the runtime timer chain for a delayed delivery (M149 D7). A delay
   * above 2^31−1 ms — the largest a single `setTimeout` accepts — is delivered
   * as a chain of timers no longer than that, so the whole delay elapses
   * (plan §3.17 F9). Every armed handle is tracked so `disconnect()` can
   * cancel a delivery that has not fired yet.
   *
   * @param delayMs - The whole delay, above 0
   * @param deliver - Runs once the full delay has elapsed
   */
  #scheduleDelivery(delayMs: number, deliver: () => void): void {
    const arm = (remainingMs: number): void => {
      if (remainingMs <= 0) {
        deliver();
        return;
      }
      const chunk = Math.min(remainingMs, MAX_TIMER_DELAY_MS);
      const rest = remainingMs - chunk;
      const handle = this.#runtime.setTimeout(() => {
        this.#pendingDeliveries.delete(handle);
        arm(rest);
      }, chunk);
      this.#pendingDeliveries.add(handle);
    };
    arm(delayMs);
  }

  /**
   * The ONE delivery path: deserializes the snapshot, builds the delivery
   * metadata at DELIVERY time, and hands the message to the per-message and
   * batch subscribers of the topic under the broker's recipient rule.
   *
   * @param topic - The topic being delivered to
   * @param serialized - The payload snapshot taken at publish time
   * @param wireHeaders - The transport headers built at publish time
   */
  #deliverDelivered(
    topic: string,
    serialized: string,
    wireHeaders: Readonly<Record<string, string>>,
  ): void {
    const subs = this.#subscribers.get(topic) ?? [];
    const batchSubs = this.#batchSubscribers.get(topic) ?? [];
    if (subs.length === 0 && batchSubs.length === 0) {
      return;
    }

    const deserialized = this.#serializer.deserialize<unknown>(serialized);

    const metadata: MessageMetadata = {
      topic,
      messageId: this.#runtime.uuid(),
      timestamp: new Date(this.#runtime.now()),
      headers: wireHeaders,
    };

    // Deliver to all no-queue subscribers (fanout): INVOKE each, retain its
    // promise, and move on — no await, so one handler's completion or failure
    // never gates its siblings.
    const perMessage = this.#selectRecipients(topic, subs, (sub) => sub.queue, this.#queueCursors);
    for (const sub of perMessage.fanout) {
      this.#invoke(sub, deserialized, metadata);
    }
    for (const sub of perMessage.selected) {
      this.#invoke(sub, deserialized, metadata);
    }

    // Batch subscribers get the same recipient rule with their OWN cursors;
    // the item joins their accumulate buffer, which flushes under the
    // subscription's bounds.
    const batched = this.#selectRecipients(
      topic,
      batchSubs,
      (sub) => sub.queue,
      this.#batchQueueCursors,
    );
    const item: BatchMessage<unknown> = { message: deserialized, metadata };
    for (const sub of batched.fanout) {
      sub.accumulator.add(item);
    }
    for (const sub of batched.selected) {
      sub.accumulator.add(item);
    }
  }

  /**
   * The ONE recipient-selection rule of this broker, shared by the per-message
   * and batch paths: every subscriber without a queue (fanout), plus exactly
   * one subscriber per named queue group, round-robin over the topic's
   * cursors.
   *
   * @param topic - The topic being delivered to
   * @param entries - The topic's subscribers
   * @param queueOf - Reads each entry's queue group
   * @returns The fanout recipients and the one selected per queue group
   */
  #selectRecipients<T>(
    topic: string,
    entries: readonly T[],
    queueOf: (entry: T) => string | undefined,
    cursors: Map<string, Map<string, number>>,
  ): { readonly fanout: T[]; readonly selected: T[] } {
    const noQueue: T[] = [];
    const queueMap = new Map<string, T[]>();
    for (const entry of entries) {
      const queue = queueOf(entry);
      if (queue === undefined) {
        noQueue.push(entry);
        continue;
      }
      const group = queueMap.get(queue);
      if (group === undefined) {
        queueMap.set(queue, [entry]);
      } else {
        group.push(entry);
      }
    }
    const selected: T[] = [];
    for (const [queue, group] of queueMap.entries()) {
      // Initialize cursor if not present
      if (!cursors.has(topic)) {
        cursors.set(topic, new Map());
      }
      const topicCursors = cursors.get(topic)!;
      if (!topicCursors.has(queue)) {
        topicCursors.set(queue, 0);
      }
      const cursor = topicCursors.get(queue)!;
      // Round-robin: select subscriber at cursor position
      selected.push(group[cursor % group.length] as T);
      // Advance cursor
      topicCursors.set(queue, (cursor + 1) % group.length);
    }
    return { fanout: noQueue, selected };
  }

  /**
   * Hands one work item to a subscriber and RETAINS the returned promise.
   * A rejection — synchronous or asynchronous — is observed here and routed
   * to the broker's failure path, so a failing handler can never surface as
   * an unhandled rejection; without this retain, resolving `publish` on
   * hand-off would orphan every in-flight handler promise.
   */
  #invoke(sub: Subscriber, message: unknown, metadata: MessageMetadata): void {
    let result: void | Promise<void>;
    try {
      result = sub.handler(message, metadata);
    } catch (error) {
      this.#reportDispatchError(error, metadata);
      return;
    }
    void Promise.resolve(result).catch((error: unknown) => {
      this.#reportDispatchError(error, metadata);
    });
  }

  /**
   * The terminus of this broker's failure path. Unlike a real broker — where
   * a rejection reaching the failure path can nack and redeliver — the
   * in-memory double has no ack model and no redelivery, so reporting is the
   * whole of it: the rejection has been observed and settled, and with no
   * reporter configured it is dropped.
   *
   * A reporter that itself throws or rejects is swallowed HERE, at the single chokepoint
   * both call sites share: the reporter is the last-resort sink, and letting
   * its throw escape would abort the sibling fan-out from the synchronous
   * catch (rejecting `publish`) or orphan the void-ed retained-promise chain
   * as a genuine unhandled rejection (the asynchronous one). Falling back
   * further only moves the hole.
   */
  #reportDispatchError(error: unknown, metadata: MessageMetadata): void {
    const reporter = this.#options?.onDispatchError;
    if (reporter !== undefined) {
      try {
        void Promise.resolve(reporter(error, metadata)).catch(() => {});
      } catch {
        // Swallowed deliberately — see the doc comment above.
      }
    }
  }

  /**
   * Subscribes to a topic.
   *
   * @typeParam T - The message payload type
   * @param topic - The topic to subscribe to
   * @param handler - The handler to invoke for each message
   * @param options - Optional subscription options (queue for load balancing)
   * @returns The subscription handle
   * @since 0.1.0
   */
  // eslint-disable-next-line require-await
  async subscribe<T>(
    topic: string,
    handler: MessageHandler<T>,
    options?: SubscribeOptions,
  ): Promise<ISubscription> {
    const independent = wantsFanOut(options);
    const id = this.#runtime.uuid();
    const subscriber: Subscriber = {
      id,
      handler: handler as MessageHandler<unknown>,
      ...(options?.queue && { queue: options.queue }),
    };

    if (!this.#subscribers.has(topic)) {
      this.#subscribers.set(topic, []);
    }
    this.#subscribers.get(topic)!.push(subscriber);

    return markFanOut(
      {
        // eslint-disable-next-line require-await
        unsubscribe: async (): Promise<void> => {
          const subs = this.#subscribers.get(topic);
          if (subs) {
            const idx = subs.findIndex((s) => s.id === id);
            if (idx !== -1) {
              subs.splice(idx, 1);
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
   * Subscribes to a topic in batches (M149 D8). The memory broker has no
   * native batch primitive, so deliveries ACCUMULATE under `maxWaitMs` and
   * flush at `maxSize` or the wait bound, whichever comes first; the shared
   * accumulator splits anything larger than `maxSize` (R6).
   *
   * Settlement is per batch: a resolved handler acknowledges every message —
   * which for the in-memory double is the whole of it, since it has no ack
   * model — and a throw fails every message through the broker's existing
   * failure path (`onDispatchError`, report-and-drop), one report per message.
   *
   * @typeParam T - The message payload type
   * @param topic - The topic to subscribe to
   * @param handler - The handler to invoke per batch
   * @param options - Batch bounds and consumer-group options
   * @returns The subscription handle
   * @throws {RangeError} As a rejected promise when the batch bounds are out
   *   of range, before anything subscribes
   * @since 0.14.0
   */
  // Intentionally async: the bounds parse throws synchronously and the
  // contract requires a rejected promise (M52b); accumulation is synchronous.
  // eslint-disable-next-line require-await
  async subscribeBatch<T>(
    topic: string,
    handler: BatchMessageHandler<T>,
    options?: BatchSubscribeOptions,
  ): Promise<ISubscription> {
    const bounds = parseBatchSubscribeOptions(options);
    const independent = wantsFanOut(options);
    const id = this.#runtime.uuid();
    const settled = handler as BatchMessageHandler<unknown>;
    const subscriber: BatchSubscriber = {
      id,
      handler: settled,
      ...(options?.queue && { queue: options.queue }),
      accumulator: createBatchAccumulator<BatchMessage<unknown>>({
        clock: {
          setTimeout: (fn, ms) => this.#runtime.setTimeout(fn, ms),
          clearTimeout: (handle) => this.#runtime.clearTimeout(handle),
        },
        maxSize: bounds.maxSize,
        maxWaitMs: bounds.maxWaitMs,
        // The handler's promise is RETURNED, so the accumulator's serialized
        // drain waits for it: two batch-handler invocations never overlap on
        // one subscription, as on every other broker.
        onFlush: (items) => this.#settleBatch(subscriber, items),
      }),
    };

    if (!this.#batchSubscribers.has(topic)) {
      this.#batchSubscribers.set(topic, []);
    }
    this.#batchSubscribers.get(topic)!.push(subscriber);

    return markFanOut(
      {
        // eslint-disable-next-line require-await
        unsubscribe: async (): Promise<void> => {
          const subs = this.#batchSubscribers.get(topic);
          if (subs) {
            const idx = subs.findIndex((s) => s.id === id);
            if (idx !== -1) {
              const [removed] = subs.splice(idx, 1);
              removed?.accumulator.dispose();
            }
          }
        },
      },
      independent,
    );
  }

  /**
   * Settles one flushed batch: invokes the handler once with the whole batch.
   * A throw fails EVERY message through the broker's existing failure path —
   * one report per message — mirroring what a per-message handler rejection
   * already does; a resolve acknowledges the batch (a no-op here, the double
   * has no ack model).
   *
   * @param subscriber - The batch subscription that owns the handler
   * @param items - The flushed batch, at least one and at most `maxSize`
   * @returns Resolves once the handler has settled, so the accumulator never
   *   starts the next flush while this one runs
   */
  async #settleBatch(
    subscriber: BatchSubscriber,
    items: readonly BatchMessage<unknown>[],
  ): Promise<void> {
    try {
      await subscriber.handler(items);
    } catch (error) {
      for (const item of items) {
        this.#reportDispatchError(error, item.metadata);
      }
    }
  }

  /**
   * Sends a request and awaits a single correlated reply.
   *
   * @typeParam TReq - The request payload type
   * @typeParam TRes - The reply payload type
   * @param topic - Destination topic a responder is listening on
   * @param message - The request payload
   * @param options - Reply timeout behavior
   * @returns The reply payload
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
}
