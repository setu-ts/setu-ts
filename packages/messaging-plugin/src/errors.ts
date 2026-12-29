/**
 * Error classes exported for consumer `instanceof` handling: request-reply,
 * the chain gate, the NATS JetStream prerequisites, and integration-event
 * delivery rejections.
 *
 * @module
 */
import { withHttpStatusHint } from '@setu-ts/common';
import { findErrorInChain } from './brokers/find-error-in-chain.ts';

/** A required RabbitMQ route returned the publication without accepting it. @since 0.14.1 */
export class UnroutableMessageError extends Error {
  /**
   * @param topic - Destination exchange or topic
   * @param routingKey - Unroutable routing key
   * @returns The routing refusal
   * @throws Never
   * @since 0.14.0
   */
  constructor(topic: string, routingKey: string) {
    super(
      `RabbitMQ message to topic ${JSON.stringify(topic)} with routing key ${JSON.stringify(routingKey)} is unroutable`,
    );
    this.name = 'UnroutableMessageError';
  }
}

/** Outbox activation requires publisher confirms on RabbitMQ. @since 0.14.1 */
export class OutboxPublisherConfirmsRequiredError extends Error {
  /**
   * @returns The startup refusal
   * @throws Never
   * @since 0.14.0
   */
  constructor() {
    super(
      'RabbitMQ outbox requires publisher confirms and return listeners; inject a connection providing createConfirmChannel() with on/off listeners',
    );
    this.name = 'OutboxPublisherConfirmsRequiredError';
  }
}

/** A newly created Pub/Sub subscription has no existing dead-letter topic. @since 0.14.1 */
export class PubSubDeadLetterTopicMissingError extends Error {
  /**
   * @param topic - Missing dead-letter topic
   * @param cause - Original subscription creation failure
   * @returns The startup refusal
   * @throws Never
   * @since 0.14.0
   */
  constructor(topic: string, cause: unknown) {
    super(
      `Pub/Sub dead-letter topic ${JSON.stringify(topic)} does not exist; create it before consuming`,
      { cause },
    );
    this.name = 'PubSubDeadLetterTopicMissingError';
  }
}

/**
 * Thrown by {@link IMessageBroker.request} when no correlated reply arrives
 * within the configured `timeoutMs` window. The pending request is abandoned
 * and its correlation entry cleaned up; a reply that arrives afterwards is
 * dropped.
 *
 * @since 0.1.0
 */
export class RequestTimeoutError extends Error {
  /** The requested topic, when supplied by the broker. @since 0.14.0 */
  readonly topic: string | undefined;
  /** The reply wait bound in milliseconds. @since 0.14.0 */
  readonly timeoutMs: number | undefined;

  /**
   * @param message - Diagnostic message
   * @param details - Requested topic and reply wait bound
   * @throws Never
   * @since 0.14.0
   */
  constructor(
    message = 'Request timed out waiting for a reply',
    details?: { topic: string; timeoutMs: number },
  ) {
    super(message);
    this.name = 'RequestTimeoutError';
    this.topic = details?.topic;
    this.timeoutMs = details?.timeoutMs;
    withHttpStatusHint(this, {
      status: 504,
      title: 'Gateway Timeout',
      detail: 'No reply arrived in time; the request may have been handled.',
    });
  }
}

/**
 * A publish exceeded its acknowledgement bound and may still be delivered.
 * Applications can distinguish this uncertain outcome from a broker refusal.
 * @since 0.11.0
 */
export class PublishTimeoutError extends Error {
  /** The topic whose publish exceeded its bound. */
  readonly topic: string;
  /** The configured acknowledgement bound in milliseconds. */
  readonly timeoutMs: number;

  /**
   * @param message - Transport-specific description of the uncertain outcome
   * @param details - Published topic and configured bound
   */
  constructor(message: string, details: { topic: string; timeoutMs: number }) {
    super(message);
    this.name = 'PublishTimeoutError';
    this.topic = details.topic;
    this.timeoutMs = details.timeoutMs;
    // M131a X88-5: the uncertain outcome is a 504, not a masked 500 — a
    // retrying client reads the hint and uses an idempotency key.
    withHttpStatusHint(this, {
      status: 504,
      title: 'Gateway Timeout',
      detail: 'The backend did not answer; the request may have been applied.',
    });
  }
}

/**
 * Thrown by {@link IMessageBroker.request} when the remote responder threw while
 * handling the request. The responder's error message is propagated back to the
 * caller in {@linkcode remoteMessage}.
 *
 * @since 0.1.0
 */
export class RemoteHandlerError extends Error {
  /** The error message reported by the remote responder. */
  readonly remoteMessage: string;

  constructor(remoteMessage: string) {
    super(`Remote responder failed: ${remoteMessage}`);
    this.name = 'RemoteHandlerError';
    this.remoteMessage = remoteMessage;
    withHttpStatusHint(this, {
      status: 502,
      title: 'Bad Gateway',
      detail: 'The service that handled the request failed.',
    });
  }
}

/** A subscription could not be created because its topic is missing. @since 0.14.1 */
export class PubSubTopicMissingError extends Error {
  /** Requested topic. @since 0.14.0 */
  readonly topic: string;
  /** Requested subscription. @since 0.14.0 */
  readonly subscription: string;

  /**
   * @param topic - Missing source topic
   * @param subscription - Subscription being created
   * @param cause - Original gRPC creation failure
   * @param possibleDeadLetterTopic - Unverified dead-letter topic that may also be missing
   * @throws Never
   * @since 0.14.0
   */
  constructor(
    topic: string,
    subscription: string,
    cause: unknown,
    possibleDeadLetterTopic?: string,
  ) {
    super(
      `Pub/Sub topic ${JSON.stringify(topic)} is missing while creating subscription ${JSON.stringify(subscription)}; create the topic before consuming` +
        (possibleDeadLetterTopic === undefined
          ? ''
          : `; dead-letter topic ${JSON.stringify(possibleDeadLetterTopic)} may also be missing`),
      { cause },
    );
    this.name = 'PubSubTopicMissingError';
    this.topic = topic;
    this.subscription = subscription;
  }
}

/**
 * Signals that a broker's transport cannot support brokered request-reply.
 *
 * **No broker throws this as of `0.3.0`.** It was introduced in
 * `0.1.0-alpha.1` for the Kafka broker, which rejected `request`/`respond`
 * outright; Kafka now implements both over a shared reply topic read by a
 * per-instance consumer group, so all seven brokers are reply-capable. The class
 * is retained so consumer `instanceof` checks written against `alpha.1` /
 * `alpha.2` keep compiling and catching.
 *
 * @deprecated No broker throws this. Nothing replaces it — delete the
 * corresponding `instanceof MessagingNotSupportedError` branch. Will be removed
 * in the next major version.
 * @since 0.1.0
 */
export class MessagingNotSupportedError extends Error {
  constructor(
    message = 'This broker does not support request-reply; use in-memory, redis-streams, rabbitmq, or nats',
  ) {
    super(message);
    this.name = 'MessagingNotSupportedError';
  }
}

/**
 * Thrown by a cloud broker's {@linkcode IMessageBroker.connect} when the
 * runtime platform is Cloudflare Workers and the SDK cannot function (gRPC,
 * AMQP, or long-poll — not `fetch`). The throw fails {@linkcode app.start()}
 * at the earliest possible point.
 *
 * @since 0.1.0
 */
export class CloudBrokerUnavailableError extends Error {
  constructor(backend: string, specifier: string) {
    super(
      `${backend} (${specifier}) is not available on Cloudflare Workers — ` +
        'the SDK requires Node/Deno/Bun (gRPC/AMQP/long-poll, not fetch)',
    );
    this.name = 'CloudBrokerUnavailableError';
  }
}

/**
 * Thrown by {@linkcode GcpPubSubBroker} and {@linkcode ServiceBusBroker} when
 * the per-instance RPC reply subscription cannot be created (missing `Manage`
 * right or the reply topic does not exist), by {@linkcode RedisStreamsBroker}
 * when the server refuses the expiry a reply inbox needs (allow `EXPIRE` and
 * `DEL` for the broker's user), and by {@linkcode NatsBroker},
 * {@linkcode KafkaBroker} and {@linkcode GcpPubSubBroker} when a reply inbox
 * does not open in time. Only expiry of the inbox open limit carries an HTTP
 * 503 hint with title `Service Unavailable` and detail
 * `The reply inbox did not open in time; the request was not sent.`.
 *
 * @since 0.1.0
 */
export class ReplyInboxUnavailableError extends Error {
  /**
   * @param topic - The reply topic or inbox address that could not be opened
   * @param options - Since 0.15.0: `reason` replaces the default explanation
   *   in the message, and `cause` carries the underlying error
   */
  constructor(topic: string, options?: { readonly reason?: string; readonly cause?: unknown }) {
    super(
      options?.reason === undefined
        ? `Cannot create reply subscription on topic "${topic}" — ` +
            'the reply topic must pre-exist and the identity needs the Manage right'
        : `Cannot open the reply inbox "${topic}": ${options.reason}`,
      options?.cause === undefined ? undefined : { cause: options.cause },
    );
    this.name = 'ReplyInboxUnavailableError';
  }
}

/**
 * Thrown when a delivery held on the ingress behaviour-chain gate
 * (`PipelinedBroker`) waits longer than the configured
 * `chainReadyTimeoutMs` (default 10 000 ms; `0` waits forever) for the
 * behaviour chain to open.
 *
 * The gate opens at the end of `onInit`; a dispatch still held past the bound
 * means `onInit` never ran to completion — most often a plugin that publishes
 * during its own `register()` while a behaviour factory is configured, which
 * closes a circular wait (publish → delivery → gate → `onInit` → the
 * `register()` that never returns). The gate itself is left in place, so
 * later dispatches refuse the same way rather than delivering through a
 * partial chain.
 *
 * @since 0.4.0
 */
export class ChainGateTimeoutError extends Error {
  /** The bound that fired, in milliseconds. */
  readonly timeoutMs: number;

  /**
   * Creates the error reported for a dispatch that outlived the bound while
   * the gate had neither settled nor rejected.
   *
   * @param timeoutMs - The configured `chainReadyTimeoutMs` bound that fired
   */
  constructor(timeoutMs: number) {
    super(
      `Messaging behaviour chain did not open within ${timeoutMs}ms — ` +
        'delivery is held on the ingress behaviour-chain gate, and a plugin ' +
        'that publishes during its own register() is the likely cause. ' +
        'Check plugins resolving the messaging broker in register(), or set ' +
        'MessagingPlugin({ chainReadyTimeoutMs: 0 }) to wait indefinitely.',
    );
    this.name = 'ChainGateTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

/**
 * Why an integration-event delivery was refused before the application
 * handler ran. The four values are the four distinct producer-side faults an
 * operator triaging a dead-letter needs to tell apart.
 *
 * @since 0.6.0
 */
export type IntegrationEventRejectionReason =
  'malformed' | 'type-mismatch' | 'version-mismatch' | 'parse';

/**
 * Thrown by {@linkcode onIntegrationEvent}'s wrapper when a delivered message
 * is refused before the application handler runs. One class rather than four
 * keeps the consumer's `instanceof` branch a single import, while `reason`
 * discriminates.
 *
 * The `message` carries the whole diagnostic on its own — the reason, the
 * topic, and the expected against the observed `type`/`version` — because the
 * default in-memory composition's dispatch reporter flattens a rejection to
 * `error.message` in one log string, so on that path the structured fields
 * never reach an operator and the message is all that survives. The fields
 * serve an application's `instanceof` branch on a path that surfaces the error
 * object itself (a real broker's nack handler, or a bespoke sink on the
 * `'custom'` broker arm).
 *
 * For `reason: 'parse'`, the thrown parser error is carried as `cause` — a
 * schema error's field paths are the most useful diagnostic in the whole path.
 * The field is typed `unknown` and set verbatim: a parser that throws a
 * non-`Error` value (a string, most commonly) is preserved as-is, and the
 * rejection's own message still names the topic and reason without it.
 *
 * @since 0.6.0
 */
export class IntegrationEventRejectedError extends Error {
  /** Why the delivery was refused. */
  readonly reason: IntegrationEventRejectionReason;
  /** The topic the message was consumed from. */
  readonly topic: string;
  /** The `type` the consuming definition expects. */
  readonly expectedType: string;
  /** The `version` the consuming definition expects. */
  readonly expectedVersion: number;

  /**
   * Creates the rejection. The message is composed here so every refusal
   * reads the same way on the flattened log path.
   *
   * @param details - The refusal's structured fields, the human-readable
   *   `detail` naming the observed fault, and the parser's thrown value as
   *   `cause` when `reason` is `'parse'`
   */
  constructor(details: {
    reason: IntegrationEventRejectionReason;
    topic: string;
    expectedType: string;
    expectedVersion: number;
    detail: string;
    cause?: unknown;
  }) {
    super(
      `Integration event rejected on topic "${details.topic}" (reason: ${details.reason}) — ` +
        `expected type "${details.expectedType}" version ${details.expectedVersion}: ${details.detail}`,
      details.cause === undefined ? undefined : { cause: details.cause },
    );
    this.name = 'IntegrationEventRejectedError';
    this.reason = details.reason;
    this.topic = details.topic;
    this.expectedType = details.expectedType;
    this.expectedVersion = details.expectedVersion;
  }
}

/**
 * Thrown by {@linkcode NatsBroker.connect} when its JetStream check fails: the server has no
 * JetStream, does not allow this user to use it, or gave no usable answer, for example because the
 * connection is reconnecting or draining. The message says which. The client's own error is the
 * {@linkcode cause}.
 *
 * Remedies: start the server with the `-js` flag, or enable `jetstream` in
 * its configuration file; allow the user to use JetStream; or pass a connection that is open.
 *
 * @since 0.5.0
 */
export class JetStreamUnavailableError extends Error {
  /**
   * Creates the error reported when JetStream cannot be probed at all.
   *
   * @param cause - The platform error the probe rejected with
   */
  constructor(cause: unknown) {
    const has = (wanted: string): boolean => findErrorInChain(cause, ({ name }) => name === wanted);
    super(
      has('PermissionViolationError')
        ? 'The NATS server does not allow this user to use JetStream. To connect, allow the user to ' +
            'publish to `$JS.API.>` and to subscribe to its reply inbox (`_INBOX.>` by default).'
        : has('JetStreamNotEnabled') || has('NoResponders')
          ? 'The NATS server has no JetStream enabled, which the nats broker ' +
            'requires. Start the server with the `-js` flag (or set `jetstream` ' +
            'in its configuration).'
          : 'The JetStream check got no usable answer from the NATS server. The connection may be ' +
            'reconnecting, draining or closed; the cause says what the client reported.',
      { cause },
    );
    this.name = 'JetStreamUnavailableError';
  }
}

/**
 * Thrown by {@linkcode NatsBroker.connect} when the JetStream stream could
 * not be ensured: the stream is absent and `NatsOptions.streamSubjects` was
 * not supplied, or the platform refused the stream read/create. The platform's
 * own error is carried as {@linkcode cause} when there is one.
 *
 * The message names both remedies: create the stream out of band (for example
 * `nats stream add <name>`), or supply `NatsOptions.streamSubjects` so the
 * broker can create it with explicit subjects. The broker deliberately sends
 * no catch-all subject: NATS refuses `subjects: ['>']` without `no_ack`, and
 * with `no_ack` every publish would reject unobserved — so a subject set must
 * come from the application.
 *
 * @since 0.5.0
 */
export class JetStreamStreamError extends Error {
  /** The stream name the broker tried to ensure. */
  readonly stream: string;

  /**
   * Creates the error reported when the stream could not be ensured.
   *
   * @param stream - The JetStream stream name
   * @param cause - The platform error, when the stream read/create was
   *   attempted and rejected; omitted when the stream is simply absent and no
   *   subject set was configured
   */
  constructor(stream: string, cause?: unknown) {
    super(
      `JetStream stream "${stream}" could not be ensured. Create the stream ` +
        'out of band (for example `nats stream add ' +
        stream +
        '`), or supply ' +
        'NatsOptions.streamSubjects so the broker can create it with explicit ' +
        'subjects — a catch-all subject is refused by the server.',
      cause === undefined ? undefined : { cause },
    );
    this.name = 'JetStreamStreamError';
    this.stream = stream;
  }
}

/**
 * Thrown when a GCP Pub/Sub subscription the broker would attach to already
 * exists but is bound to a DIFFERENT topic (M101b, V8-2).
 *
 * Pub/Sub subscription names are project-global. Before this check the broker
 * swallowed `ALREADY_EXISTS` and attached to whatever topic the existing
 * subscription was bound to, so a second topic's handler silently consumed the
 * first topic's messages. The broker now reads the existing subscription's
 * topic and refuses a mismatch.
 *
 * Remedies: pass a distinct `SubscribeOptions.queue` for this topic, or delete
 * the existing subscription.
 *
 * @since 0.9.0
 */
export class PubSubSubscriptionBoundElsewhereError extends Error {
  /** The subscription name that already exists. */
  readonly subscription: string;
  /** The topic the existing subscription is bound to, as the service reports it. */
  readonly boundTopic: string;
  /** The topic this subscribe call asked for. */
  readonly requestedTopic: string;

  /**
   * Creates the error reported for a subscription bound to another topic.
   *
   * @param subscription - The existing subscription name
   * @param boundTopic - The topic the service reports it is bound to
   *   (`'(unknown)'` when the service reported none)
   * @param requestedTopic - The topic the caller subscribed to
   */
  constructor(subscription: string, boundTopic: string, requestedTopic: string) {
    super(
      `Pub/Sub subscription ${JSON.stringify(subscription)} already exists and is bound to ` +
        `topic ${JSON.stringify(boundTopic)}, not the requested topic ` +
        `${JSON.stringify(requestedTopic)}. Pass a distinct SubscribeOptions.queue for this ` +
        'topic, or delete the existing subscription.',
    );
    this.name = 'PubSubSubscriptionBoundElsewhereError';
    this.subscription = subscription;
    this.boundTopic = boundTopic;
    this.requestedTopic = requestedTopic;
  }
}

/**
 * Thrown by `NatsBroker.subscribe` when two DIFFERENT
 * `SubscribeOptions.queue` values map to one JetStream consumer name, or when
 * the consumer already on the server under that name was created for another
 * queue or another topic (M101b, V8-6).
 *
 * JetStream refuses `.`, `*`, `>`, `/`, `\` and whitespace in a consumer
 * name, so the broker escapes each as `_` plus two hex digits (`orders.eu` →
 * `orders_2eeu`). A queue that literally spells such an escape collides with
 * the dotted queue it encodes from; attaching both would make two independent
 * queues split one consumer's deliveries, so the second is refused.
 *
 * @since 0.9.0
 */
export class NatsConsumerNameCollisionError extends Error {
  /** The queue this subscribe call asked for. */
  readonly queue: string;
  /** The queue (or, for a consumer from before 0.9.0, the durable name) already holding the name. */
  readonly existingQueue: string;
  /** The JetStream consumer name both map to. */
  readonly consumerName: string;

  /**
   * Creates the error reported for a consumer-name collision.
   *
   * @param queue - The requested queue
   * @param existingQueue - The queue already holding the consumer name
   * @param consumerName - The encoded JetStream consumer name
   */
  constructor(queue: string, existingQueue: string, consumerName: string) {
    super(
      `NATS queue ${JSON.stringify(queue)} maps to JetStream consumer ` +
        `${JSON.stringify(consumerName)}, which already belongs to ${JSON.stringify(
          existingQueue,
        )} (a different queue or topic). Choose a queue name that does not collide.`,
    );
    this.name = 'NatsConsumerNameCollisionError';
    this.queue = queue;
    this.existingQueue = existingQueue;
    this.consumerName = consumerName;
  }
}

/**
 * Thrown by `KafkaBroker.subscribe` when the broker still reports the topic
 * does not exist (`UNKNOWN_TOPIC_OR_PARTITION`) after the subscribe retry
 * budget (`KafkaOptions.retry`) is spent (M101b, V8-26). The platform error is
 * carried as {@linkcode cause}.
 *
 * Remedies: pre-create the topic, or enable `auto.create.topics.enable` on the
 * broker.
 *
 * @since 0.9.0
 */
export class KafkaTopicUnavailableError extends Error {
  /** The topic that could not be subscribed. */
  readonly topic: string;
  /** The consumer group the subscription used. */
  readonly groupId: string;

  /**
   * Creates the error reported for a topic that could not be subscribed.
   *
   * @param topic - The topic
   * @param groupId - The consumer group
   * @param cause - The platform error
   */
  constructor(topic: string, groupId: string, cause: unknown) {
    super(
      `Kafka topic ${JSON.stringify(topic)} could not be subscribed by consumer group ` +
        `${JSON.stringify(groupId)}: the broker reports it does not exist. Pre-create the ` +
        'topic, or enable auto.create.topics.enable on the broker.',
      { cause },
    );
    this.name = 'KafkaTopicUnavailableError';
    this.topic = topic;
    this.groupId = groupId;
  }
}

/**
 * The dead-letter topic of a Kafka subscription would have a name longer than
 * Kafka accepts, so a failed message could never be kept.
 *
 * Use a shorter topic or queue name, or set `consumerRetry: false`.
 *
 * @since 0.15.0
 */
export class DeadLetterTopicNameError extends Error {
  /** The topic subscribed to. */
  readonly topic: string;
  /** The consumer group. */
  readonly groupId: string;

  /**
   * @param topic - The topic subscribed to
   * @param groupId - The consumer group
   * @param length - The length the name would have
   * @param limit - The longest name Kafka accepts
   */
  constructor(topic: string, groupId: string, length: number, limit: number) {
    super(
      `The dead-letter topic for topic ${JSON.stringify(topic)} and consumer group ` +
        `${JSON.stringify(groupId)} would have ${length} characters, and Kafka accepts ${limit}. ` +
        'Use a shorter topic or queue name, or set consumerRetry: false.',
    );
    this.name = 'DeadLetterTopicNameError';
    this.topic = topic;
    this.groupId = groupId;
  }
}

/**
 * A queue is already used for another topic.
 *
 * A queue holds one line of waiting messages. With two topics in it, a
 * subscription would receive messages of the topic it did not ask for, so the
 * second subscription is refused before anything is sent to the broker.
 *
 * @since 0.15.0
 */
export class QueueTopicConflictError extends Error {
  /** The queue both subscriptions name. */
  readonly queue: string;
  /** The topic the queue already serves. */
  readonly activeTopic: string;
  /** The topic that was refused. */
  readonly topic: string;

  /**
   * @param queue - The queue both subscriptions name
   * @param activeTopic - The topic the queue already serves
   * @param topic - The topic that was refused
   */
  constructor(queue: string, activeTopic: string, topic: string) {
    super(
      `Queue ${JSON.stringify(queue)} already serves topic ${JSON.stringify(activeTopic)} and cannot also serve ${JSON.stringify(topic)}; use one queue per topic`,
    );
    this.name = 'QueueTopicConflictError';
    this.queue = queue;
    this.activeTopic = activeTopic;
    this.topic = topic;
  }
}

/**
 * A topic already has a subscriber without `queue` and without `fanOut`.
 *
 * Whether two such subscribers share the messages or each receive all of them
 * differs between brokers, so the second one has to say which it wants.
 *
 * @since 0.15.0
 */
export class SharedDefaultQueueError extends Error {
  /** The topic that already has a subscriber. */
  readonly topic: string;

  /** @param topic - The topic that already has a subscriber */
  constructor(topic: string) {
    super(
      `Topic ${JSON.stringify(topic)} already has a subscriber without a queue; give each its own \`queue\`, or pass \`fanOut: true\` for its own copy of every message`,
    );
    this.name = 'SharedDefaultQueueError';
    this.topic = topic;
  }
}

/** `MessagingPlugin({ broker: 'custom' })` was given no broker. @since 0.15.0 */
export class CustomBrokerMissingError extends Error {
  /** Creates the error. */
  constructor() {
    super(
      "MessagingPlugin({ broker: 'custom' }) needs your broker in the `instance` option: MessagingPlugin({ broker: 'custom', instance: myBroker })",
    );
    this.name = 'CustomBrokerMissingError';
  }
}
