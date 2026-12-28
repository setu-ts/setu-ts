import {
  resolveKafkaRetry,
  resolveNatsRetry,
  resolvePubSubRetry,
  resolveRedisRetry,
  resolveServiceBusRetry,
} from '../brokers/consumer-retry.ts';
import { routedPublishAvailable } from '../brokers/publish-options.ts';
import { CustomBrokerMissingError, OutboxPublisherConfirmsRequiredError } from '../errors.ts';
import { type ConnectionOptions, connectionLine } from './connection-line.ts';
import { registerDrain, resolveDrainTimeoutMs } from './drain.ts';
import type {
  HealthIndicatorFn,
  IInboxStore,
  IIngressBehavior,
  IMessageBroker,
  IMetricsService,
  IOutboxStore,
  IPlugin,
  IPluginContext,
  IScheduler,
  ITelemetryService,
  RegistryFactory,
} from '@setu-ts/common';
import {
  CAPABILITIES,
  createCachedProbe,
  createCapabilityToken,
  createConnectionErrorReporter,
  PLUGIN_PRIORITY,
  resolveProbeTiming,
  resolveRegistryEntry,
  withDeadline,
} from '@setu-ts/common';
import { writeLogLine } from '../brokers/broker-logger.ts';
import { InMemoryBroker } from '../brokers/in-memory-broker.ts';
import { RedisStreamsBroker } from '../brokers/redis-streams-broker.ts';
import {
  RabbitMqBroker,
  resolveConsumerOptions,
  validateConsumerQueue,
} from '../brokers/rabbitmq-broker.ts';
import { resolvePublishTimeoutMs } from '../brokers/publish-timeout.ts';
import { resolveConcurrency } from '../brokers/concurrency.ts';
import { NatsBroker, resolveNatsReconnect } from '../brokers/nats-broker.ts';
import { KafkaBroker, resolveSubscribeRetry } from '../brokers/kafka-broker.ts';
import { GcpPubSubBroker } from '../brokers/pubsub-broker.ts';
import { ServiceBusBroker } from '../brokers/service-bus-broker.ts';
import { resolveServiceBusConcurrency } from '../brokers/service-bus-faults.ts';
import type { MessageBrokerAdapter } from '../brokers/message-broker.ts';
import { asBrokerAdapter } from '../brokers/custom-adapter.ts';
import { TracedBroker } from '../tracing/traced-broker.ts';
import { PipelinedBroker } from '../pipeline/pipelined-broker.ts';
import { JsonSerializer } from '../serializers/json-serializer.ts';
import { OutboxRelayUnscheduledError, OutboxStoreVerifyTimeoutError } from '../outbox/errors.ts';
import { OutboxCollector } from '../outbox/outbox-collector.ts';
import { createOutboxHealthIndicator } from '../outbox/outbox-health.ts';
import type { ActiveOutboxStores } from '../outbox/outbox-service.ts';
import { OutboxService } from '../outbox/outbox-service.ts';
import type { ResolvedOutboxOptions } from '../outbox/options.ts';
import { resolveOutboxOptions } from '../outbox/options.ts';
import { InboxPurgeUnscheduledError, InboxStoreVerifyTimeoutError } from '../inbox/errors.ts';
import { createInboxHealthIndicator } from '../inbox/inbox-health.ts';
import { InboxService } from '../inbox/inbox-service.ts';
import type { ResolvedInboxOptions } from '../inbox/options.ts';
import { resolveInboxOptions } from '../inbox/options.ts';
import type {
  IInbox,
  CustomMessagingOptions,
  ICustomMessageBroker,
  IKafkaFactory,
  INatsConnection,
  IOutbox,
  IRedisStreamsClient,
  KafkaOptions,
  MessagingBrokerType,
  MessagingPluginOptions,
  NatsOptions,
  OutboxStoreEntry,
  RabbitMqMessagingOptions,
  RabbitMqOptions,
  RedisStreamsOptions,
  SubscriptionDefinition,
  SubscriptionEntry,
} from '../interfaces/index.ts';
import {
  BROKER_TYPES,
  checkBehavior,
  checkBrokerOptions,
  checkCustomBroker,
  checks,
  checkSubscription,
  readList,
  refusing,
} from '../options.ts';
import { VERSION } from '../version.ts';

/**
 * Creates a capability token for a named messaging instance.
 *
 * @param name - The instance name
 * @returns The dot-namespaced capability token
 * @throws {TypeError} If the name contains invalid characters
 */
function createNamedToken(name: string): string {
  return createCapabilityToken(`messaging.${name}`);
}

/** Reachability-probe cache lifetime at the indicator (M95b §3.6), in ms. */
const INDICATOR_PROBE_TTL_MS = 5000;

/** Per-probe timeout at the indicator (M95b §3.6), in ms. */
const INDICATOR_PROBE_TIMEOUT_MS = 2000;

/**
 * Creates a capability token for a named messaging plugin.
 *
 * @param name - The instance name
 * @returns The plugin name for the named instance
 */
function createPluginName(name?: string): string {
  return name ? `messaging-plugin.${name}` : 'messaging-plugin';
}

/**
 * Validates the `chainReadyTimeoutMs` domain at the single point the option is
 * resolved into the chain-gate clock. `NaN`, a negative value, or `Infinity`
 * would otherwise reach `setTimeout`, which clamps them to ~0–1 ms — silently
 * INVERTING the bound into an immediate refusal of every startup-window
 * dispatch (`Infinity` intuitively means "never refuse"; a `NaN` from a bad
 * env parse would refuse everything). `0` is the documented wait-forever value
 * and is accepted.
 *
 * @param value - The configured `chainReadyTimeoutMs`
 * @returns The validated value, unchanged
 * @throws {RangeError} Naming the option unless the value is a finite,
 * non-negative number of milliseconds
 */
const MAX_CHAIN_READY_TIMEOUT_MS = 2_147_483_647;

function assertChainReadyTimeoutMs(value: number): number {
  if (!Number.isFinite(value) || value < 0 || value > MAX_CHAIN_READY_TIMEOUT_MS) {
    throw new RangeError(
      `MessagingPlugin option 'chainReadyTimeoutMs' must be a finite, ` +
        `non-negative number of milliseconds no greater than ${MAX_CHAIN_READY_TIMEOUT_MS} ` +
        `(received ${value}); 0 waits forever.`,
    );
  }
  return value;
}

/**
 * MessagingPlugin factory.
 *
 * Creates a plugin that registers an IMessageBroker implementation based on
 * the configured backend type. Supports multi-instance deployment via the
 * `name` option.
 *
 * @param options - Plugin configuration options (discriminated union on `broker`)
 * @returns A configured IPlugin instance
 *
 * @example
 * ```typescript
 * // Default in-memory broker
 * app.register(MessagingPlugin());
 *
 * // GCP Pub/Sub
 * app.register(MessagingPlugin({
 *   broker: 'pubsub',
 *   projectId: 'my-project',
 * }));
 *
 * // Azure Service Bus
 * app.register(MessagingPlugin({
 *   broker: 'service-bus',
 *   connectionString: 'Endpoint=sb://...',
 * }));
 *
 * // Custom broker instance
 * app.register(MessagingPlugin({
 *   broker: 'custom',
 *   instance: myCustomBroker,
 * }));
 * ```
 *
 * @throws {TypeError} When an option has the wrong type, `broker` is none of its words, or a custom
 *   `instance` lacks a method
 * @throws {RangeError} When a number is out of its range or a list needs an entry
 * @throws {Error} When a field of Kafka's `retry` is wrong
 * @throws {CustomBrokerMissingError} When `broker` is `'custom'` without an `instance`
 * @since 0.1.0
 */
export function MessagingPlugin(options: MessagingPluginOptions = {}): IPlugin {
  return refusing(options, () => createMessagingPlugin(options));
}

/** Builds the plugin of {@linkcode MessagingPlugin}, which reads the promises in refused options. */
function createMessagingPlugin(options: MessagingPluginOptions): IPlugin {
  checks.required.object('options', options);
  const brokerType: MessagingBrokerType =
    checks.oneOf('broker', options.broker, BROKER_TYPES) ?? 'memory';
  let rabbitConsumerOptions: ReturnType<typeof resolveConsumerOptions> | undefined;
  // Refused HERE, before any application exists, like every other bound
  // (the M90a/M101a rule) — not at `start()`, where a typo would surface as a
  // boot failure far from the line that caused it.
  if (
    brokerType === 'kafka' ||
    brokerType === 'pubsub' ||
    brokerType === 'rabbitmq' ||
    brokerType === 'redis-streams' ||
    brokerType === 'nats' ||
    brokerType === 'service-bus'
  ) {
    resolvePublishTimeoutMs((options as { publishTimeoutMs?: number }).publishTimeoutMs);
  }
  if (
    brokerType === 'custom' &&
    ((options as { instance?: unknown }).instance ?? undefined) === undefined
  ) {
    throw new CustomBrokerMissingError();
  }
  if (brokerType === 'custom') checkCustomBroker((options as CustomMessagingOptions).instance);
  checkBrokerOptions(brokerType, options);
  checks.boolean('tracing', options.tracing);
  const drainTimeoutMs = resolveDrainTimeoutMs(options.drainTimeoutMs);
  if (brokerType === 'pubsub') {
    const pubSub = options as import('../brokers/pubsub-broker.ts').PubSubOptions;
    resolvePubSubRetry(pubSub);
    resolveConcurrency(pubSub.concurrency, 'GcpPubSubBroker');
  }
  if (brokerType === 'service-bus') {
    const serviceBus = options as import('../brokers/service-bus-broker.ts').ServiceBusOptions;
    resolveServiceBusConcurrency(serviceBus.maxConcurrentCalls);
    resolveServiceBusRetry(serviceBus.consumerRetry);
  }
  if (brokerType === 'redis-streams') {
    resolveRedisRetry((options as RedisStreamsOptions).consumerRetry);
  }
  if (brokerType === 'kafka') {
    const kafka = options as KafkaOptions;
    resolveSubscribeRetry(kafka.retry);
    resolveKafkaRetry(kafka.consumerRetry);
  }
  if (brokerType === 'nats') {
    const nats = options as NatsOptions;
    resolveNatsReconnect(nats);
    resolveNatsRetry(nats.consumerRetry);
    resolveConcurrency(nats.concurrency, 'NatsBroker');
  }
  if (brokerType === 'rabbitmq') {
    const rabbit = options as RabbitMqMessagingOptions;
    rabbitConsumerOptions = resolveConsumerOptions(rabbit);
  }
  const instanceName = checks.text('name', options.name);
  const givenSerializer = checks.object('serializer', options.serializer);
  if (givenSerializer !== undefined) {
    checks.required.func('serializer.serialize', givenSerializer.serialize);
    checks.required.func('serializer.deserialize', givenSerializer.deserialize);
  }
  const serializer = givenSerializer ?? new JsonSerializer();

  // Determine the token based on whether this is a named instance
  const token = instanceName ? createNamedToken(instanceName) : CAPABILITIES.MESSAGING;

  const pluginName = createPluginName(instanceName);

  // M107: the outbox arm is validated HERE, at plugin construction, like every
  // other bound (the M90a rule). Absent, nothing below changes: no capability,
  // no lifecycle hook, no indicator and no ordering edge is added.
  const outboxOptions =
    options.outbox === undefined ? undefined : resolveOutboxOptions(options.outbox);
  const outboxToken = instanceName
    ? createCapabilityToken(`outbox.${instanceName}`)
    : CAPABILITIES.OUTBOX;
  const outboxJobSuffix = instanceName ? `.${instanceName}` : '';
  const relayJobName = `outbox-relay${outboxJobSuffix}`;
  const purgeJobName = `outbox-purge${outboxJobSuffix}`;

  // M108: the inbox arm, validated here like the outbox's. Absent, nothing
  // below changes.
  const inboxOptions = options.inbox === undefined ? undefined : resolveInboxOptions(options.inbox);
  const inboxToken = instanceName
    ? createCapabilityToken(`inbox.${instanceName}`)
    : CAPABILITIES.INBOX;
  const inboxPurgeJobName = `inbox-purge${outboxJobSuffix}`;

  // The registration arms are split ONCE, here at plugin construction, so
  // `register` and the `onInit` hook each read a single list (the M70d arm
  // pattern, M86 §3.5). Instance entries keep their pre-arm `register()`
  // timing; factories are resolved in `onInit`, the first phase at which the
  // registry holds every capability. Each factory carries the index it holds
  // in the DECLARED array, not its position among the factories: the index is
  // the only thing the error label has to point a developer at the failing
  // entry, and filtering first made it name a different — working — entry
  // whenever the two arms were mixed.
  const subscriptions: readonly SubscriptionEntry[] = readList(
    'subscriptions',
    options.subscriptions,
  );
  const behaviors: readonly (IIngressBehavior | RegistryFactory<IIngressBehavior>)[] = readList(
    'behaviors',
    options.behaviors,
  );
  for (const [index, entry] of subscriptions.entries()) {
    if (typeof entry !== 'function') checkSubscription(entry, index);
  }
  for (const [index, entry] of behaviors.entries()) {
    if (typeof entry !== 'function') checkBehavior(entry, index);
  }
  const subscriptionInstances = subscriptions.filter(
    (entry): entry is SubscriptionDefinition => typeof entry !== 'function',
  );
  if (rabbitConsumerOptions !== undefined) {
    for (const subscription of subscriptionInstances) {
      validateConsumerQueue(subscription.options?.queue, rabbitConsumerOptions);
    }
  }
  const subscriptionFactories = subscriptions
    .map((entry, index) => ({ entry, index }))
    .filter(
      (slot): slot is { entry: RegistryFactory<SubscriptionDefinition>; index: number } =>
        typeof slot.entry === 'function',
    );
  const behaviorInstances = behaviors.filter(
    (entry): entry is IIngressBehavior => typeof entry !== 'function',
  );
  const behaviorFactories = behaviors
    .map((entry, index) => ({ entry, index }))
    .filter(
      (slot): slot is { entry: RegistryFactory<IIngressBehavior>; index: number } =>
        typeof slot.entry === 'function',
    );
  // The LIVE behaviour list the chain reads on every delivery. Instances are
  // available at registration; when factories exist, `onInit` replaces it
  // with the complete declared sequence before the app serves.
  const behaviorChain: IIngressBehavior[] = [...behaviorInstances];
  const declaredBehaviors = behaviors.length > 0;
  // Held while behaviour FACTORIES are still unresolved. Delivery waits on it
  // so no message reaches a handler through a partial chain; `openChainGate`
  // is called at the end of `onInit`, once `behaviorChain` is final.
  // `withResolvers` rather than a `new Promise` executor with `() => {}`
  // placeholders: those placeholders are never called, so they are dead
  // functions the coverage bar counts.
  //
  // `failChainGate` is called when `onInit` fails, so work held on the gate
  // FAILS into this ingress's own failure path instead of hanging on a promise
  // that can never settle. Running it through the partial chain remains the
  // one thing the gate will not do.
  const {
    promise: chainReady,
    resolve: openChainGate,
    reject: failChainGate,
  } = Promise.withResolvers<void>();
  // The gate is awaited per dispatch, so its rejection is always observed
  // there; this keeps an unobserved rejection from surfacing when nothing is
  // currently held.
  chainReady.catch(() => {});

  return {
    name: pluginName,
    version: VERSION,
    provides: [
      token,
      ...(outboxOptions === undefined ? [] : [outboxToken]),
      ...(inboxOptions === undefined ? [] : [inboxToken]),
    ],
    // The scheduler and metrics edges exist only with an outbox or an inbox:
    // they order SchedulerPlugin (and, for the outbox, MetricsPlugin) before
    // this one so the jobs can be scheduled and instruments created. Without
    // either the ordering is exactly the pre-M107 one.
    optionalDependencies: [
      'logger',
      CAPABILITIES.TELEMETRY,
      ...(outboxOptions !== undefined || inboxOptions !== undefined
        ? [CAPABILITIES.SCHEDULER]
        : []),
      ...(outboxOptions === undefined ? [] : [CAPABILITIES.METRICS]),
    ],
    priority: PLUGIN_PRIORITY.NORMAL,

    async register(ctx: IPluginContext): Promise<void> {
      // Validate before constructing or connecting a broker. If this option is
      // invalid, registration must leave an externally backed broker untouched.
      // Checked without a behavior factory too, where nothing uses the value.
      const chainReadyTimeoutMs =
        options.chainReadyTimeoutMs !== undefined
          ? assertChainReadyTimeoutMs(options.chainReadyTimeoutMs)
          : undefined;

      // Resolve optional logger
      let logger:
        | {
            error: (msg: string) => void;
            warn?: (msg: string) => void;
            info?: (msg: string) => void;
          }
        | undefined;
      if (ctx.services.has('logger')) {
        logger = ctx.services.get('logger');
      }
      // Read through `ctx` at call time: a logger registered later is still seen.
      const warn = (message: string): void => writeLogLine(() => ctx.logger?.warn(message));
      const telemetry =
        options.tracing !== false && ctx.services.has(CAPABILITIES.TELEMETRY)
          ? ctx.services.get<ITelemetryService>(CAPABILITIES.TELEMETRY)
          : undefined;

      // Build the broker based on type
      let broker: MessageBrokerAdapter;

      if (brokerType === 'memory') {
        broker = new InMemoryBroker(ctx.runtime, serializer, {
          warn,
          // `publish` resolves on dispatch hand-off (M89c), so a rejected
          // handler's only observable outcome is this report. The logger is
          // read at CALL time, not captured here — the M52b lesson, where a
          // logger captured at register() silenced every later report.
          onDispatchError: (error, metadata) => {
            const logger = ctx.services.has('logger')
              ? ctx.services.get<{ error: (msg: string) => void }>('logger')
              : undefined;
            const detail = error instanceof Error ? error.message : String(error);
            writeLogLine(() =>
              logger?.error(
                `In-memory broker handler rejected for topic "${metadata.topic}" ` +
                  `(messageId: ${metadata.messageId}): ${detail}`,
              ),
            );
          },
        });
      } else if (brokerType === 'redis-streams') {
        const opts = options as {
          publishTimeoutMs?: number;
          url?: string;
          client?: IRedisStreamsClient;
          defaultQueue?: string;
          pollIntervalMs?: number;
          blockSizeMs?: number;
          consumerRetry?: RedisStreamsOptions['consumerRetry'];
          reclaimIntervalMs?: number;
          deadLetterMaxLen?: number;
          consumerIdleSweepMs?: number;
          trimHandled?: boolean;
          maxStreamLength?: number;
        };
        const redisOptions: RedisStreamsOptions = {};
        if (opts.publishTimeoutMs !== undefined)
          redisOptions.publishTimeoutMs = opts.publishTimeoutMs;
        if (opts.url !== undefined) redisOptions.url = opts.url;
        if (opts.client !== undefined) redisOptions.client = opts.client;
        if (opts.defaultQueue !== undefined) redisOptions.defaultQueue = opts.defaultQueue;
        if (opts.pollIntervalMs !== undefined) redisOptions.pollIntervalMs = opts.pollIntervalMs;
        if (opts.blockSizeMs !== undefined) redisOptions.blockSizeMs = opts.blockSizeMs;
        if (opts.consumerRetry !== undefined) redisOptions.consumerRetry = opts.consumerRetry;
        if (opts.reclaimIntervalMs !== undefined) {
          redisOptions.reclaimIntervalMs = opts.reclaimIntervalMs;
        }
        if (opts.deadLetterMaxLen !== undefined) {
          redisOptions.deadLetterMaxLen = opts.deadLetterMaxLen;
        }
        if (opts.consumerIdleSweepMs !== undefined) {
          redisOptions.consumerIdleSweepMs = opts.consumerIdleSweepMs;
        }
        if (opts.trimHandled !== undefined) redisOptions.trimHandled = opts.trimHandled;
        if (opts.maxStreamLength !== undefined) {
          redisOptions.maxStreamLength = opts.maxStreamLength;
        }
        if (logger !== undefined) redisOptions.logger = logger;
        // The built client's reconnect failures go to the logger (read at call
        // time) rather than being dropped.
        const line =
          (level: 'debug' | 'info' | 'warn') =>
          (message: string, metadata?: Record<string, unknown>): void =>
            writeLogLine(() => ctx.logger?.[level](message, metadata));
        redisOptions.connectionErrorReporter = createConnectionErrorReporter({
          source: `${pluginName}: redis-streams broker`,
          logger: () => ({ debug: line('debug'), info: line('info'), warn: line('warn') }),
        });
        broker = new RedisStreamsBroker(ctx.runtime, serializer, redisOptions);
      } else if (brokerType === 'rabbitmq') {
        const opts = options as RabbitMqMessagingOptions;
        const rabbitOptions: RabbitMqOptions = {};
        if (opts.url !== undefined) rabbitOptions.url = opts.url;
        if (opts.client !== undefined) rabbitOptions.client = opts.client;
        if (opts.exchangeName !== undefined) rabbitOptions.exchangeName = opts.exchangeName;
        if (opts.defaultQueue !== undefined) rabbitOptions.defaultQueue = opts.defaultQueue;
        if (opts.persistentMessages !== undefined) {
          rabbitOptions.persistentMessages = opts.persistentMessages;
        }
        if (opts.publishTimeoutMs !== undefined) {
          rabbitOptions.publishTimeoutMs = opts.publishTimeoutMs;
        }
        if (opts.consumerRetry !== undefined) rabbitOptions.consumerRetry = opts.consumerRetry;
        if (opts.deadLetterMaxLength !== undefined) {
          rabbitOptions.deadLetterMaxLength = opts.deadLetterMaxLength;
        }
        if (opts.prefetch !== undefined) rabbitOptions.prefetch = opts.prefetch;
        if (logger !== undefined) rabbitOptions.logger = logger;
        broker = new RabbitMqBroker(ctx.runtime, serializer, rabbitOptions);
      } else if (brokerType === 'nats') {
        const opts = options as {
          publishTimeoutMs?: number;
          url?: string;
          client?: INatsConnection;
          streamName?: string;
          streamSubjects?: NatsOptions['streamSubjects'];
          defaultQueue?: string;
          headersFactory?: NatsOptions['headersFactory'];
          reconnect?: NatsOptions['reconnect'];
          consumerRetry?: NatsOptions['consumerRetry'];
          concurrency?: number;
        };
        const natsOptions: NatsOptions = {};
        if (opts.reconnect !== undefined) natsOptions.reconnect = opts.reconnect;
        if (opts.consumerRetry !== undefined) natsOptions.consumerRetry = opts.consumerRetry;
        if (opts.concurrency !== undefined) natsOptions.concurrency = opts.concurrency;
        if (opts.publishTimeoutMs !== undefined)
          natsOptions.publishTimeoutMs = opts.publishTimeoutMs;
        if (opts.url !== undefined) natsOptions.url = opts.url;
        if (opts.client !== undefined) natsOptions.client = opts.client;
        if (opts.streamName !== undefined) natsOptions.streamName = opts.streamName;
        if (opts.streamSubjects !== undefined) natsOptions.streamSubjects = opts.streamSubjects;
        if (opts.defaultQueue !== undefined) natsOptions.defaultQueue = opts.defaultQueue;
        if (opts.headersFactory !== undefined) natsOptions.headersFactory = opts.headersFactory;
        if (logger !== undefined) natsOptions.logger = logger;
        broker = new NatsBroker(ctx.runtime, serializer, natsOptions);
      } else if (brokerType === 'kafka') {
        const opts = options as {
          brokers?: readonly string[];
          client?: IKafkaFactory;
          clientId?: string;
          defaultQueue?: string;
          replyTopic?: string;
          retry?: KafkaOptions['retry'];
          consumerRetry?: KafkaOptions['consumerRetry'];
          publishTimeoutMs?: number;
        };
        const kafkaOptions: KafkaOptions = {};
        if (opts.brokers !== undefined) kafkaOptions.brokers = opts.brokers;
        if (opts.client !== undefined) kafkaOptions.client = opts.client;
        if (opts.clientId !== undefined) kafkaOptions.clientId = opts.clientId;
        if (opts.defaultQueue !== undefined) kafkaOptions.defaultQueue = opts.defaultQueue;
        if (opts.replyTopic !== undefined) kafkaOptions.replyTopic = opts.replyTopic;
        if (opts.retry !== undefined) kafkaOptions.retry = opts.retry;
        if (opts.consumerRetry !== undefined) kafkaOptions.consumerRetry = opts.consumerRetry;
        if (opts.publishTimeoutMs !== undefined)
          kafkaOptions.publishTimeoutMs = opts.publishTimeoutMs;
        if (logger !== undefined) kafkaOptions.logger = logger;
        broker = new KafkaBroker(ctx.runtime, serializer, kafkaOptions);
      } else if (brokerType === 'pubsub') {
        const pubSubOpts = options as {
          consumerRetry?: false | import('../interfaces/index.ts').ConsumerRetryOptions;
          deadLetterTopic?: string;
          concurrency?: number;
          projectId?: string;
          credentials?: unknown;
          client?: import('../brokers/pubsub-broker.ts').IPubSubTransport;
          defaultQueue?: string;
          replyTopic?: string;
          enableMessageOrdering?: boolean;
          publishTimeoutMs?: number;
        };
        const pubSubOptions: import('../brokers/pubsub-broker.ts').PubSubOptions = {};
        if (pubSubOpts.consumerRetry !== undefined)
          pubSubOptions.consumerRetry = pubSubOpts.consumerRetry;
        if (pubSubOpts.deadLetterTopic !== undefined)
          pubSubOptions.deadLetterTopic = pubSubOpts.deadLetterTopic;
        if (pubSubOpts.concurrency !== undefined)
          pubSubOptions.concurrency = pubSubOpts.concurrency;
        if (pubSubOpts.projectId !== undefined) pubSubOptions.projectId = pubSubOpts.projectId;
        if (pubSubOpts.credentials !== undefined) {
          pubSubOptions.credentials = pubSubOpts.credentials;
        }
        if (pubSubOpts.publishTimeoutMs !== undefined)
          pubSubOptions.publishTimeoutMs = pubSubOpts.publishTimeoutMs;
        if (pubSubOpts.client !== undefined) pubSubOptions.client = pubSubOpts.client;
        if (pubSubOpts.defaultQueue !== undefined) {
          pubSubOptions.defaultQueue = pubSubOpts.defaultQueue;
        }
        if (pubSubOpts.replyTopic !== undefined) pubSubOptions.replyTopic = pubSubOpts.replyTopic;
        if (pubSubOpts.enableMessageOrdering !== undefined) {
          pubSubOptions.enableMessageOrdering = pubSubOpts.enableMessageOrdering;
        }
        if (logger !== undefined) pubSubOptions.logger = logger;
        broker = new GcpPubSubBroker(ctx.runtime, serializer, pubSubOptions);
      } else if (brokerType === 'service-bus') {
        const serviceBusOpts = options as {
          publishTimeoutMs?: number;
          maxConcurrentCalls?: number;
          consumerRetry?: false | import('../interfaces/index.ts').ConsumerRetryOptions;
          connectionString?: string;
          adminConnectionString?: string;
          client?: import('../brokers/service-bus-broker.ts').IServiceBusTransport;
          defaultQueue?: string;
          replyTopic?: string;
          retryOptions?: import('../interfaces/index.ts').ServiceBusRetryOptions;
        };
        const serviceBusOptions: import('../brokers/service-bus-broker.ts').ServiceBusOptions = {};
        if (serviceBusOpts.publishTimeoutMs !== undefined)
          serviceBusOptions.publishTimeoutMs = serviceBusOpts.publishTimeoutMs;
        if (serviceBusOpts.maxConcurrentCalls !== undefined)
          serviceBusOptions.maxConcurrentCalls = serviceBusOpts.maxConcurrentCalls;
        if (serviceBusOpts.consumerRetry !== undefined)
          serviceBusOptions.consumerRetry = serviceBusOpts.consumerRetry;
        if (serviceBusOpts.connectionString !== undefined) {
          serviceBusOptions.connectionString = serviceBusOpts.connectionString;
        }
        if (serviceBusOpts.adminConnectionString !== undefined) {
          serviceBusOptions.adminConnectionString = serviceBusOpts.adminConnectionString;
        }
        if (serviceBusOpts.client !== undefined) serviceBusOptions.client = serviceBusOpts.client;
        if (serviceBusOpts.defaultQueue !== undefined) {
          serviceBusOptions.defaultQueue = serviceBusOpts.defaultQueue;
        }
        if (serviceBusOpts.replyTopic !== undefined) {
          serviceBusOptions.replyTopic = serviceBusOpts.replyTopic;
        }
        if (serviceBusOpts.retryOptions !== undefined) {
          serviceBusOptions.retryOptions = serviceBusOpts.retryOptions;
        }
        if (logger !== undefined) serviceBusOptions.logger = logger;
        broker = new ServiceBusBroker(ctx.runtime, serializer, serviceBusOptions);
      } else {
        const opts = options as { instance: ICustomMessageBroker };
        broker = asBrokerAdapter(opts.instance, warn, ctx.runtime);
      }

      // M107 §3.8: the outbox drain is registered BEFORE the broker's close
      // hook. On a normal stop it runs in `onShutdown`, which the kernel runs
      // before ANY close hook; on a failed start only close hooks run, and
      // close hooks run in registration order — so registering here, ahead of
      // the broker's, keeps the drain ahead of the broker disconnect on that
      // path too. Both hooks share one memoized drain.
      let outboxRuntime: OutboxRuntime | undefined;
      const outboxDrain =
        outboxOptions === undefined ? undefined : createOutboxDrain(ctx, () => outboxRuntime);
      if (outboxDrain !== undefined) {
        ctx.lifecycle.onShutdown(outboxDrain);
        ctx.lifecycle.onClose(outboxDrain);
      }

      // The close hook is registered BEFORE connecting. When startup fails or is
      // stopped, the kernel runs the close hooks it knows: a connect that fails
      // or takes long, and a declared subscription below that rejects, must
      // each find this one, or the open connection keeps the process alive. It
      // reads `broker` at close time, so it reaches the decorators applied below.
      let isClosed = false;
      ctx.lifecycle.onClose(async () => {
        isClosed = true;
        await broker.disconnect();
      });
      await broker.connect();
      if (isClosed) {
        // The hook ran before there was a connection to close.
        await broker.disconnect();
        throw new Error('MessagingPlugin: the application stopped while the broker was connecting');
      }
      if (brokerType !== 'memory') {
        writeLogLine(() =>
          ctx.logger?.info(connectionLine(pluginName, brokerType, options as ConnectionOptions)),
        );
      }

      if (telemetry) {
        broker = new TracedBroker(broker, telemetry, brokerType);
      }

      // M86 §3.8: ONE decorator composes the behaviour chain inside
      // `subscribe`/`subscribeWithHeaders` for every broker arm — the broker
      // constructors above are untouched. Applied ONLY when at least one
      // behaviour is configured, so the zero-configuration broker chain is
      // byte-identical to the pre-arm behaviour (§3.9). The chain reads the
      // live list, so `onInit`-resolved factory behaviours also wrap
      // subscriptions registered here.
      if (declaredBehaviors) {
        // The gate exists only when a FACTORY is declared: with instances
        // alone the chain is already final here and delivery is never
        // deferred. It closes the startup window for EVERY subscription —
        // this plugin's own declared entries and any a later plugin makes
        // imperatively through the registered broker — so no registration's
        // timing has to change.
        // The per-process subscription-id prefix (M109a §3.19): a queue-less
        // subscription's consumer id is `subscription:<uuid>:<n>`, unique per
        // subscription per process so a redelivery to another process is not
        // mistaken for a duplicate.
        const subscriptionIdPrefix = ctx.runtime.uuid();
        broker =
          behaviorFactories.length === 0
            ? new PipelinedBroker(broker, behaviorChain, undefined, undefined, subscriptionIdPrefix)
            : new PipelinedBroker(
                broker,
                behaviorChain,
                chainReady,
                {
                  runtime: ctx.runtime,
                  // exactOptionalPropertyTypes: omit the option when unset so the
                  // broker applies its own default bound. The validated value is
                  // resolved before any external broker is connected.
                  ...(chainReadyTimeoutMs !== undefined ? { timeoutMs: chainReadyTimeoutMs } : {}),
                },
                subscriptionIdPrefix,
              );
      }

      // Register the broker as IMessageBroker
      ctx.services.register<IMessageBroker>(token, broker);

      // M107: the outbox publishes through the COMPOSED broker, so a relayed
      // row gets the same tracing and broker behaviour as a direct publish.
      if (outboxOptions !== undefined) {
        outboxRuntime = registerOutbox(ctx, {
          options: outboxOptions,
          broker,
          outboxToken,
          relayJobName,
          purgeJobName,
          ...(telemetry !== undefined ? { telemetry } : {}),
        });
      }

      // M108: registered AFTER the broker's close hook, so the inbox closes
      // only once consumption has stopped, and BEFORE the subscription hook
      // below, so the store is verified before any inbox subscription is
      // resolved.
      if (inboxOptions !== undefined) {
        registerInbox(ctx, { options: inboxOptions, inboxToken, purgeJobName: inboxPurgeJobName });
      }

      registerDrain(ctx, broker, drainTimeoutMs);

      // Declared subscription INSTANCES register now, exactly as an
      // imperative `broker.subscribe()` call made before this arm existed
      // (M86 §3.5) — and they coexist with imperative subscriptions.
      //
      // UNLESS a behaviour FACTORY is declared. A subscription goes live the
      // moment it is established against the already-connected broker, and a
      // broker holding a backlog delivers immediately — so a message arriving
      // before `onInit` resolved the factory behaviours would reach the
      // handler through a PARTIAL chain, skipping exactly the behaviours that
      // needed a resolved capability. Deferring the whole set into the same
      // `onInit` hook, after the chain is final, is what makes the arm's
      // guarantee true. With no factory declared the chain is already
      // complete here and the timing is unchanged.
      for (const definition of subscriptionInstances) {
        await subscribeDefinition(broker, definition, warn);
      }

      // Register health indicator. M70c: reports BOTH signals. `isReady()` is
      // lifecycle (never started / shut down → `down`); `reachability()` is
      // reachability (the backend answers right now). A ready-but-unreachable
      // broker is `down` with `data.reachable: false` — the distinction an
      // operator needs to tell "we never started" from "the broker restarted
      // under us". An unprobeable broker (custom arm without `isHealthy`) is
      // `up` with `data.reachable: 'unknown'`, honestly reporting "we did not
      // check".
      // M95b §3.6: the indicator bounds EVERY arm's probe through the same
      // `createCachedProbe` the Service Bus broker builds internally (5 s
      // TTL, 2 s bound, `undefined` fallback). Before this, the indicator
      // awaited `broker.reachability()` directly — an unbounded direct
      // await — so a probe that never settled, the condition a HUNG backend
      // (docker pause) produces and a stopped one never does, held `/health`
      // and `/ready` open indefinitely. A probe exceeding the bound now
      // reports `reachable: 'unknown'` instead of hanging the endpoint; no
      // arm's success or failure mapping changes. Built ONCE at registration
      // (§14: hoist per-request work), so polling shares one cache.
      const boundedReachability = createCachedProbe<boolean | undefined>({
        probe: () => broker.reachability(),
        // A probe that times out or rejects has told us nothing, not that
        // the backend is gone — the V5-2 rule at the indicator too.
        fallback: undefined,
        ttlMs: INDICATOR_PROBE_TTL_MS,
        timeoutMs: INDICATOR_PROBE_TIMEOUT_MS,
        hrtime: ctx.runtime.hrtime.bind(ctx.runtime),
        setTimer: (fn, ms) => ctx.runtime.setTimeout(fn, ms),
        clearTimer: (handle) => ctx.runtime.clearTimeout(handle),
      });
      const healthIndicator: HealthIndicatorFn = async () => {
        if (!broker.isReady()) {
          return { status: 'down', data: { broker: brokerType, reachable: false } };
        }
        const reachable = await boundedReachability();
        if (reachable === false) {
          return { status: 'down', data: { broker: brokerType, reachable: false } };
        }
        if (reachable === undefined) {
          return { status: 'up', data: { broker: brokerType, reachable: 'unknown' } };
        }
        return { status: 'up', data: { broker: brokerType, reachable: true } };
      };
      ctx.health.register(token, healthIndicator);

      // Factory entries resolve at `onInit` — the first phase at which the
      // registry holds every capability, and still before the application
      // serves. Each `subscribe()` is AWAITED there so a declared subscription
      // is established before the app accepts traffic (M86 §3.5). A throwing
      // factory rejects `start()` naming the option and the entry's DECLARED
      // index. The hook is registered only when a factory is configured: with
      // instances alone there is nothing to resolve, so a zero-factory
      // configuration gains no lifecycle hook at all.
      if (subscriptionFactories.length > 0 || behaviorFactories.length > 0) {
        ctx.lifecycle.onInit(async () => {
          try {
            // The chain is completed FIRST, before any factory subscription is
            // established below, so nothing ever subscribes against a partial
            // chain.
            behaviorChain.splice(
              0,
              behaviorChain.length,
              ...behaviors.map((entry, index) =>
                typeof entry === 'function'
                  ? checkBehavior(
                      resolveRegistryEntry(
                        entry,
                        ctx.services,
                        `MessagingPlugin({ behaviors })[${index}]`,
                      ),
                      index,
                    )
                  : entry,
              ),
            );

            for (const slot of subscriptionFactories) {
              const definition = checkSubscription(
                resolveRegistryEntry(
                  slot.entry,
                  ctx.services,
                  `MessagingPlugin({ subscriptions })[${slot.index}]`,
                ),
                slot.index,
              );
              await subscribeDefinition(broker, definition, warn);
            }

            // LAST: the chain is final, so any delivery held during startup may
            // now proceed. A hook that threw above never reaches this, leaving
            // the gate closed — which is correct, since `start()` has failed and
            // delivering through a partial chain is what this prevents.
            openChainGate();
          } catch (error) {
            // Fail the gate so held work rejects into this ingress's own
            // failure path rather than waiting on a promise that can never
            // settle, then surface the startup failure to the caller.
            failChainGate(error);
            throw error;
          }
        });
      }
    },
  };
}

/**
 * Registers one declarative subscription — the declarative form of exactly
 * one imperative `broker.subscribe()` call (M86 §3.5).
 *
 * @param broker - The broker the plugin registered (already wrapped with
 * `TracedBroker`/`PipelinedBroker` when configured)
 * @param definition - The definition to register
 * @returns Resolves when the subscription is established
 */
async function subscribeDefinition(
  broker: IMessageBroker,
  definition: SubscriptionDefinition,
  warn: (message: string) => void,
): Promise<void> {
  const subscription = await broker.subscribe(
    definition.topic,
    (message, metadata) => definition.handler(message, metadata),
    definition.options,
  );
  if (definition.options?.fanOut === true && subscription.fanOut !== true) {
    warn('Messaging declarative fanOut subscription was not confirmed by the broker');
  }
}

/**
 * The outbox's live state inside one plugin instance: the service, and the
 * scheduler jobs it registered (removed by the drain).
 */
interface OutboxRuntime {
  readonly service: OutboxService;
  /** Jobs scheduled at `onInit`, with the scheduler they were scheduled on. */
  scheduled: { readonly scheduler: IScheduler; readonly jobs: string[] } | undefined;
}

/** What {@linkcode registerOutbox} needs from the plugin. */
interface OutboxRegistration {
  readonly options: ResolvedOutboxOptions;
  /**
   * The composed broker the relay publishes through. Typed as the internal
   * adapter the caller already passes, so the relay can ask its reachability
   * when classifying an uncertain publish outcome.
   */
  readonly broker: MessageBrokerAdapter;
  /** `outbox` or `outbox.<name>`: the capability and the indicator name. */
  readonly outboxToken: string;
  readonly relayJobName: string;
  readonly purgeJobName: string;
  readonly telemetry?: ITelemetryService;
}

/**
 * Builds the outbox at `register()` and wires its `onInit` (M107 §3.4, §3.8,
 * §3.11, §3.14): registers the `IOutbox`, the `outbox` health indicator and —
 * when `CAPABILITIES.METRICS` is registered — the collector; at `onInit`
 * resolves every store, runs each `verify()` (a refusal fails `start()`),
 * activates the outbox and schedules the relay and purge jobs.
 *
 * @param ctx - The plugin context
 * @param registration - Options, composed broker, token and job names
 * @returns The live outbox state the drain reads
 */
function registerOutbox(ctx: IPluginContext, registration: OutboxRegistration): OutboxRuntime {
  const { options, broker, outboxToken, relayJobName, purgeJobName, telemetry } = registration;
  const collector = ctx.services.has(CAPABILITIES.METRICS)
    ? new OutboxCollector(
        ctx.services.get<IMetricsService>(CAPABILITIES.METRICS),
        outboxToken,
        // Read through `ctx` at CALL time (the M52b lesson).
        (error: Error): void => {
          writeLogLine(() =>
            ctx.logger?.warn('outbox metrics write failed', { error: error.message }),
          );
        },
      )
    : undefined;
  const service = new OutboxService({
    runtime: ctx.runtime,
    broker,
    options,
    logger: () => ctx.logger,
    reachable: () => broker.reachability(),
    ...(telemetry !== undefined ? { telemetry } : {}),
    ...(collector !== undefined ? { observer: collector } : {}),
  });
  ctx.services.register<IOutbox>(outboxToken, service);
  // A second derived indicator name in this package: `test/plugin-claims-gate.test.ts`
  // lists the expression `outboxToken` beside `token`.
  ctx.health.register(
    outboxToken,
    createOutboxHealthIndicator({
      runtime: ctx.runtime,
      source: service,
      options,
      ...(collector !== undefined ? { collector } : {}),
    }),
  );

  const runtime: OutboxRuntime = { service, scheduled: undefined };

  ctx.lifecycle.onInit(async () => {
    // Checked first, before any store I/O: a relay that can never run is a
    // configuration error, refused by name.
    let scheduler: IScheduler | undefined;
    if (options.schedule) {
      if (!ctx.services.has(CAPABILITIES.SCHEDULER)) throw new OutboxRelayUnscheduledError();
      scheduler = ctx.services.get<IScheduler>(CAPABILITIES.SCHEDULER);
    }
    if (routedPublishAvailable(broker) === false) throw new OutboxPublisherConfirmsRequiredError();
    const active = resolveOutboxStores(ctx, options);
    const stores = active.kind === 'single' ? [active.store] : [...active.stores.values()];
    for (const store of stores) {
      // A refusal (`OutboxStoreUnavailableError` from the database bridge)
      // propagates and fails `start()` by name. The bound turns a store that
      // never answers into a named startup failure rather than a `start()`
      // that waits on the driver's own timeout, which may be none.
      await withDeadline(() => store.verify(), {
        timeoutMs: options.storeTimeoutMs,
        onTimeout: () => new OutboxStoreVerifyTimeoutError(options.storeTimeoutMs),
        timing: resolveProbeTiming(ctx.runtime),
      });
    }
    service.activate(active);
    if (scheduler === undefined) return;
    // The drain must remove whatever was scheduled, even when the second
    // `every` rejects after the first succeeded.
    const scheduled = { scheduler, jobs: [] as string[] };
    runtime.scheduled = scheduled;
    // Registered here, at `onInit`, and not at `register()`: these hooks run in
    // reverse order of registration, so this one runs before the scheduler's
    // own wait for its running jobs, whatever order the plugins are listed in.
    ctx.lifecycle.onStopping(() => service.endScheduledSweeps());
    await scheduler.every(relayJobName, options.intervalMs, async () => {
      await service.sweepOnSchedule();
    });
    scheduled.jobs.push(relayJobName);
    await scheduler.every(purgeJobName, options.purgeIntervalMs, async () => {
      await service.purge();
    });
    scheduled.jobs.push(purgeJobName);
  });
  return runtime;
}

/**
 * Builds the inbox at `register()` and wires its lifecycle (M108 §3.11):
 * registers the `IInbox` and the `inbox` health indicator; at `onInit`
 * resolves the store, runs its bounded `verify()` (a refusal fails
 * `start()`), activates the inbox and schedules the purge. The purge job is
 * removed in `onShutdown`; the inbox closes in an `onClose` hook registered
 * after the broker's, so a delivery still in flight while the broker
 * disconnects is not refused.
 *
 * @param ctx - The plugin context
 * @param registration - The resolved options, the token and the job name
 */
function registerInbox(
  ctx: IPluginContext,
  registration: {
    readonly options: ResolvedInboxOptions;
    readonly inboxToken: string;
    readonly purgeJobName: string;
  },
): void {
  const { options, inboxToken, purgeJobName } = registration;
  const service = new InboxService({
    runtime: ctx.runtime,
    options,
    logger: () => ctx.logger,
  });
  ctx.services.register<IInbox>(inboxToken, service);
  // A third derived indicator name in this package: `test/plugin-claims-gate.test.ts`
  // lists the expression `inboxToken` beside `token` and `outboxToken`.
  ctx.health.register(inboxToken, createInboxHealthIndicator(ctx.runtime, service));

  let scheduler: IScheduler | undefined;
  const unschedule = async (): Promise<void> => {
    const active = scheduler;
    scheduler = undefined;
    if (active === undefined) return;
    try {
      await active.remove(purgeJobName);
    } catch (error) {
      writeLogLine(() =>
        ctx.logger?.warn('inbox: could not remove the purge job while stopping', {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  };
  ctx.lifecycle.onShutdown(unschedule);
  ctx.lifecycle.onClose(async () => {
    service.close();
    await unschedule();
  });

  ctx.lifecycle.onInit(async () => {
    // Checked first, before any store I/O: a purge that can never run is a
    // configuration error, refused by name.
    let purgeScheduler: IScheduler | undefined;
    if (options.schedule) {
      if (!ctx.services.has(CAPABILITIES.SCHEDULER)) throw new InboxPurgeUnscheduledError();
      purgeScheduler = ctx.services.get<IScheduler>(CAPABILITIES.SCHEDULER);
    }
    const entry = options.store;
    const store: IInboxStore =
      typeof entry === 'function'
        ? resolveRegistryEntry(entry, ctx.services, 'MessagingPlugin({ inbox: { store } })')
        : entry;
    await withDeadline(() => store.verify(), {
      timeoutMs: options.storeTimeoutMs,
      onTimeout: () => new InboxStoreVerifyTimeoutError(options.storeTimeoutMs),
      timing: resolveProbeTiming(ctx.runtime),
    });
    service.activate(store);
    if (purgeScheduler === undefined) return;
    await purgeScheduler.every(purgeJobName, options.purgeIntervalMs, async () => {
      await service.purge();
    });
    scheduler = purgeScheduler;
  });
}

/**
 * Resolves the configured store entries: an instance is used as is; a
 * {@linkcode RegistryFactory} is resolved against the registry, a throwing one
 * rejecting `start()` with a label naming the option (never a tenant id).
 *
 * @param ctx - The plugin context
 * @param options - The resolved outbox options
 * @returns The active stores
 */
function resolveOutboxStores(
  ctx: IPluginContext,
  options: ResolvedOutboxOptions,
): ActiveOutboxStores {
  const resolve = (entry: OutboxStoreEntry, label: string): IOutboxStore =>
    typeof entry === 'function' ? resolveRegistryEntry(entry, ctx.services, label) : entry;
  const configured = options.stores;
  if (configured.kind === 'single') {
    return {
      kind: 'single',
      store: resolve(configured.entry, 'MessagingPlugin({ outbox: { store } })'),
    };
  }
  const stores = new Map<string, IOutboxStore>();
  let index = 0;
  for (const [tenantId, entry] of configured.entries) {
    stores.set(tenantId, resolve(entry, `MessagingPlugin({ outbox: { stores } })[${index}]`));
    index++;
  }
  return { kind: 'per-tenant', stores };
}

/**
 * Builds the outbox drain (M107 §3.8), shared by the `onShutdown` and
 * `onClose` hooks and memoized, so the second call awaits the first.
 *
 * It sets the outbox closing FIRST — synchronously, so `dispatch()` is a
 * no-op and a scheduled fire that lands meanwhile sweeps nothing — then
 * removes the relay and purge jobs, then awaits the in-flight sweep. A job
 * the scheduler refuses to remove is reported, not rethrown: the outbox is
 * already closing, so a stray fire does no work, and a failed removal must
 * not keep the in-flight sweep from being awaited.
 *
 * @param ctx - The plugin context (the logger is read at call time)
 * @param current - The live outbox state, absent before `register()` built it
 * @returns The drain
 */
function createOutboxDrain(
  ctx: IPluginContext,
  current: () => OutboxRuntime | undefined,
): () => Promise<void> {
  let drained: Promise<void> | undefined;
  return () =>
    (drained ??= (async () => {
      const outbox = current();
      if (outbox === undefined) return;
      const closed = outbox.service.close();
      const scheduled = outbox.scheduled;
      if (scheduled !== undefined) {
        for (const job of scheduled.jobs.splice(0)) {
          try {
            await scheduled.scheduler.remove(job);
          } catch (error) {
            writeLogLine(() =>
              ctx.logger?.warn('outbox: could not remove a scheduled job while draining', {
                job,
                error: error instanceof Error ? error.message : String(error),
              }),
            );
          }
        }
      }
      await closed;
    })());
}
