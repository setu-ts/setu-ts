import { registerRoutedPublish, routedPublishAvailable } from '../brokers/publish-options.ts';
/** Internal telemetry decorator for message brokers. */

import {
  BAGGAGE_HEADER,
  type BatchMessage,
  type BatchMessageHandler,
  type BatchSubscribeOptions,
  type ISubscription,
  type ITelemetryService,
  type MessageHandler,
  parseBaggage,
  parseTraceparentToContext,
  type PublishOptions,
  type RequestHandler,
  type RequestOptions,
  type SubscribeOptions,
  type TelemetryContext,
  TRACEPARENT_HEADER,
  traceHeaders,
} from '@setu-ts/common';
import type { MessageBrokerAdapter } from '../brokers/message-broker.ts';

/** Wraps a broker with producer and consumer tracing. @internal */
export class TracedBroker implements MessageBrokerAdapter {
  readonly #broker: MessageBrokerAdapter;
  readonly #telemetry: ITelemetryService;
  readonly #system: string;

  constructor(broker: MessageBrokerAdapter, telemetry: ITelemetryService, system: string) {
    this.#broker = broker;
    registerRoutedPublish(this, () => routedPublishAvailable(broker));
    this.#telemetry = telemetry;
    this.#system = system;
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

  publish<T>(topic: string, message: T, options?: PublishOptions): Promise<void> {
    return this.publishWithHeaders(topic, message, {}, options);
  }

  publishWithHeaders<T>(
    topic: string,
    message: T,
    headers: Readonly<Record<string, string>>,
    options?: PublishOptions,
  ): Promise<void> {
    return this.#telemetry.withSpan(
      `publish ${topic}`,
      (span) => {
        // `traceparent` is a FRAMEWORK header: it rides the framework channel and
        // is never merged into the caller's options, so the reserved-name rule
        // has nothing to refuse and the caller cannot overwrite the trace.
        const propagated = this.#propagated(headers, span);
        return this.#broker.publishWithHeaders(topic, message, propagated, options);
      },
      { kind: 'producer', attributes: this.#attributes(topic, 'publish') },
    );
  }

  subscribe<T>(
    topic: string,
    handler: MessageHandler<T>,
    options?: SubscribeOptions,
  ): Promise<ISubscription> {
    return this.subscribeWithHeaders(topic, handler, options);
  }

  subscribeWithHeaders<T>(
    topic: string,
    handler: MessageHandler<T>,
    options?: SubscribeOptions,
  ): Promise<ISubscription> {
    return this.#broker.subscribeWithHeaders(
      topic,
      (message, metadata) =>
        this.#telemetry.withSpan(
          `receive ${topic}`,
          async () => await handler(message as T, metadata),
          {
            kind: 'consumer',
            attributes: {
              ...this.#attributes(topic, 'receive'),
              ...(metadata.messageId ? { 'messaging.message.id': metadata.messageId } : {}),
            },
            parentContext: consumerParentContext(
              parseTraceparentToContext(metadata.headers?.[TRACEPARENT_HEADER] ?? null),
              this.#filterDelivered(parseBaggage(metadata.headers?.[BAGGAGE_HEADER] ?? null)),
            ),
          },
        ),
      options,
    );
  }

  /**
   * Forwards {@linkcode IMessageBroker.subscribeBatch} with ONE consumer span
   * per batch (M149 D8, R5/I5): the span wraps the whole handler invocation,
   * not one span per message. It has NO parent — it roots its own trace — and
   * offers one LINK per message's propagated context, so the batch is
   * summarized by its own trace while staying linked to each message's trace.
   * The OpenTelemetry SDK keeps at most `linkCountLimit` links per span (128
   * by default, `OTEL_SPAN_LINK_COUNT_LIMIT` or the tracer provider's
   * `spanLimits` to change it): each link past the limit drops the OLDEST
   * one, so a batch larger than that limit (`maxSize` goes up to 1000)
   * stays linked to its last messages only.
   *
   * @typeParam T - The message payload type
   * @param topic - Source topic
   * @param handler - Invoked per batch
   * @param options - Batch bounds and consumer group behavior
   * @returns The active subscription
   * @since 0.14.0
   */
  subscribeBatch<T>(
    topic: string,
    handler: BatchMessageHandler<T>,
    options?: BatchSubscribeOptions,
  ): Promise<ISubscription> {
    return this.#broker.subscribeBatch(
      topic,
      (messages: readonly BatchMessage<unknown>[]) => {
        const links = messageContexts(messages);
        return this.#telemetry.withSpan(
          `receive ${topic}`,
          async () => await handler(messages as readonly BatchMessage<T>[]),
          {
            kind: 'consumer',
            attributes: this.#attributes(topic, 'receive'),
            // The batch span has NO parent (M149 I5): it summarizes every
            // message, so it roots its own trace and LINKS each message's
            // propagated context instead of parenting to the first message.
            root: true,
            ...(links.length > 0 ? { links } : {}),
          },
        );
      },
      options,
    );
  }

  request<TReq, TRes>(topic: string, message: TReq, options?: RequestOptions): Promise<TRes> {
    return this.requestWithHeaders(topic, message, {}, options);
  }

  requestWithHeaders<TReq, TRes>(
    topic: string,
    message: TReq,
    headers: Readonly<Record<string, string>>,
    options?: RequestOptions,
  ): Promise<TRes> {
    return this.#telemetry.withSpan(
      `publish rr.req.${topic}`,
      (span) => {
        return this.#broker.requestWithHeaders(
          topic,
          message,
          this.#propagated(headers, span),
          options,
        );
      },
      { kind: 'producer', attributes: this.#attributes(`rr.req.${topic}`, 'publish') },
    );
  }

  respond<TReq, TRes>(
    topic: string,
    handler: RequestHandler<TReq, TRes>,
    options?: SubscribeOptions,
  ): Promise<ISubscription> {
    return this.#broker.respond(
      topic,
      (message, metadata) =>
        this.#telemetry.withSpan(
          `receive ${metadata.topic}`,
          async () => await handler(message as TReq, metadata),
          {
            kind: 'consumer',
            attributes: {
              ...this.#attributes(metadata.topic, 'receive'),
              ...(metadata.messageId ? { 'messaging.message.id': metadata.messageId } : {}),
            },
            // The request's delivered baggage rides the SAME filter and the
            // SAME parent-context attachment as `subscribeWithHeaders` below:
            // a request-reply responder is a consumer hop like any other, and
            // the caller's outbound calls must propagate exactly the keys the
            // allowlist accepted — and nothing when baggage is off.
            parentContext: consumerParentContext(
              parseTraceparentToContext(metadata.headers?.[TRACEPARENT_HEADER] ?? null),
              this.#filterDelivered(parseBaggage(metadata.headers?.[BAGGAGE_HEADER] ?? null)),
            ),
          },
        ),
      options,
    );
  }

  #attributes(topic: string, operation: 'publish' | 'receive'): Readonly<Record<string, string>> {
    return {
      'messaging.system': this.#system,
      'messaging.destination.name': topic,
      'messaging.operation': operation,
    };
  }

  /**
   * The caller's headers with the span's propagation headers merged ON TOP:
   * `traceparent` (and `tracestate`) beside the request's allowlisted
   * `baggage`, written by `common`'s `traceHeaders` — never
   * hand-built here. The framework headers WIN over a caller-supplied header
   * of the same name: the producer span is by construction the message's
   * parent, so a caller value would detach the message from the span that
   * actually created it (the traced-queue asymmetry, mirrored here).
   */
  #propagated(
    headers: Readonly<Record<string, string>>,
    span: { spanContext(): { traceId: string; spanId: string; traceFlags: string } },
  ): Readonly<Record<string, string>> {
    const baggage = this.#activeBaggage();
    const propagation = traceHeaders(span.spanContext(), baggage);
    if (Object.keys(propagation).length === 0) return headers;
    return { ...headers, ...propagation };
  }

  /** The active telemetry context's allowlisted baggage, when it reports one. */
  #activeBaggage(): Readonly<Record<string, string>> | undefined {
    const baggage = this.#telemetry.activeBaggage?.();
    return baggage !== undefined && Object.keys(baggage).length > 0 ? baggage : undefined;
  }

  /**
   * Filters delivered entries through the telemetry plugin's allowlist — the
   * one shared gate inbound HTTP uses. With the baggage option
   * off, the answer is `{}`: delivered baggage is not restored.
   *
   * @param delivered - The delivered baggage entries
   * @returns The accepted entries, or `{}` when baggage is off
   */
  #filterDelivered(delivered: Readonly<Record<string, string>>): Readonly<Record<string, string>> {
    return this.#telemetry.filterDeliveredBaggage?.(delivered) ?? {};
  }
}

/**
 * The propagated contexts of EVERY message of a batch that carries a
 * parseable `traceparent`, in delivery order — the links of the per-batch
 * consumer span (M149 D8, R5/I5). An invalid or absent header parses to an
 * opaque context with no span identity, which links nothing, so the search
 * skips it.
 *
 * @param messages - The batch, in delivery order
 * @returns The contexts carrying a span identity, in delivery order
 */
function messageContexts(messages: readonly BatchMessage<unknown>[]): TelemetryContext[] {
  const contexts: TelemetryContext[] = [];
  for (const message of messages) {
    const context = parseTraceparentToContext(
      message.metadata.headers?.[TRACEPARENT_HEADER] ?? null,
    );
    if (context.traceId !== undefined && context.spanId !== undefined) contexts.push(context);
  }
  return contexts;
}

/**
 * The consumer span's parent context: the delivered `traceparent`, with
 * `baggage` already filtered through the telemetry plugin's allowlist
 * attached — so a subscriber's outbound calls propagate only the
 * keys the app allowed. An empty filter answer restores nothing.
 *
 * @param parent - The parsed parent context
 * @param baggage - The allowlist-filtered delivered entries
 * @returns The parent context
 */
function consumerParentContext(
  parent: TelemetryContext,
  baggage: Readonly<Record<string, string>>,
): TelemetryContext {
  return Object.keys(baggage).length > 0 ? { ...parent, baggage } : parent;
}
