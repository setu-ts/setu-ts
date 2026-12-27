/**
 * @module
 *
 * Message broker plugin for cross-service integration events.
 *
 * Provides an `IMessageBroker` implementation with support for in-memory,
 * Redis Streams, RabbitMQ, NATS (JetStream), Kafka, GCP Pub/Sub, Azure
 * Service Bus, and custom-injected backends, plus an optional bridge from
 * the in-process event bus to external messaging.
 *
 * @example
 * ```typescript
 * import { MessagingPlugin } from '@setu-ts/messaging-plugin';
 * import { CAPABILITIES } from '@setu-ts/common';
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
 * // Custom broker
 * app.register(MessagingPlugin({
 *   broker: 'custom',
 *   instance: myBroker,
 * }));
 * ```
 *
 * @since 0.1.0
 */

// Plugin factories
export {
  UnroutableMessageError,
  OutboxPublisherConfirmsRequiredError,
  PubSubDeadLetterTopicMissingError,
  PubSubTopicMissingError,
} from './errors.ts';
export { MessagingPlugin } from './plugin/messaging-plugin.ts';
export { EventsMessagingBridge } from './bridge/events-messaging-bridge.ts';

// Broker implementations
export { InMemoryBroker } from './brokers/in-memory-broker.ts';
export { RedisStreamsBroker } from './brokers/redis-streams-broker.ts';
export { RabbitMqBroker } from './brokers/rabbitmq-broker.ts';
export { NatsBroker } from './brokers/nats-broker.ts';
export { KafkaBroker } from './brokers/kafka-broker.ts';
export { GcpPubSubBroker } from './brokers/pubsub-broker.ts';
export { ServiceBusBroker } from './brokers/service-bus-broker.ts';

// Adapter / load helpers
export { adaptPubSubModule, loadPubSubModule } from './brokers/pubsub-broker.ts';
export type { PubSubSdkModule } from './brokers/pubsub-broker.ts';
export { adaptServiceBusModule, loadServiceBusModule } from './brokers/service-bus-broker.ts';
export type { ServiceBusSdkModule } from './brokers/service-bus-broker.ts';

// Serializer
export { JsonSerializer } from './serializers/json-serializer.ts';
export type { ISerializer } from './serializers/serializer.ts';

// Request-reply, gate, NATS-prerequisite, and integration-event rejection
// error classes (for consumer `instanceof` handling)
export {
  ChainGateTimeoutError,
  CloudBrokerUnavailableError,
  CustomBrokerMissingError,
  IntegrationEventRejectedError,
  JetStreamStreamError,
  JetStreamUnavailableError,
  KafkaTopicUnavailableError,
  MessagingNotSupportedError,
  NatsConsumerNameCollisionError,
  PubSubSubscriptionBoundElsewhereError,
  DeadLetterTopicNameError,
  QueueTopicConflictError,
  RemoteHandlerError,
  ReplyInboxUnavailableError,
  RequestTimeoutError,
  SharedDefaultQueueError,
  PublishTimeoutError,
} from './errors.ts';
export type { IntegrationEventRejectionReason } from './errors.ts';

// Integration-event contracts (M93b)
export { defineIntegrationEvent } from './integration/definition.ts';
export type { IntegrationEventDefinition } from './integration/definition.ts';
export type { IntegrationEventEnvelope } from './integration/envelope.ts';
export { causedBy, publishIntegrationEvent } from './integration/publish.ts';
export type { IntegrationEventMetadata } from './integration/publish.ts';
export { onIntegrationEvent } from './integration/subscribe.ts';
export type {
  IntegrationEventHandler,
  IntegrationEventInboxHandler,
  IntegrationEventInboxOptions,
  IntegrationEventSubscribeOptions,
} from './integration/subscribe.ts';

// Transactional outbox (M107)
export {
  OutboxEnvelopeTooLargeError,
  OutboxNotReadyError,
  OutboxRelayUnscheduledError,
  OutboxReleaseFailedUnsupportedError,
  OutboxRowStateError,
  OutboxStoreVerifyTimeoutError,
  OutboxUnknownTenantError,
} from './outbox/errors.ts';
export type {
  IOutbox,
  OutboxCommonOptions,
  OutboxHealthOptions,
  OutboxOptions,
  OutboxRelayOptions,
  OutboxStoreEntry,
  OutboxSweepResult,
  OutboxWriteInput,
} from './interfaces/index.ts';

// Consumer inbox (M108)
export {
  InboxConsumerConflictError,
  InboxNotConfiguredError,
  InboxNotReadyError,
  InboxPurgeUnscheduledError,
  InboxRowStateError,
  InboxStoreVerifyTimeoutError,
} from './inbox/errors.ts';
export type {
  IInbox,
  InboxOptions,
  InboxPurgeOptions,
  InboxReleaseResult,
  InboxStoreEntry,
  ParkedInboxEntry,
} from './interfaces/index.ts';

// Option types
export type {
  ConsumerRetryOptions,
  CustomMessagingOptions,
  ICustomMessageBroker,
  EventsMessagingBridgeOptions,
  INatsHeaders,
  InMemoryBrokerOptions,
  KafkaMessagingOptions,
  KafkaOptions,
  MemoryMessagingOptions,
  MessagingBrokerType,
  MessagingCommonOptions,
  MessagingPluginOptions,
  NatsMessagingOptions,
  NatsOptions,
  PubSubMessagingOptions,
  RabbitMqMessagingOptions,
  RabbitMqOptions,
  RedisStreamsMessagingOptions,
  RedisStreamsOptions,
  ServiceBusMessagingOptions,
  ServiceBusRetryOptions,
  SubscriptionDefinition,
  SubscriptionEntry,
} from './interfaces/index.ts';

// Port types
export type {
  IPubSubSubscription,
  IPubSubTransport,
  PubSubCreateOptions,
  PubSubOpenOptions,
  PubSubOptions,
} from './brokers/pubsub-broker.ts';
export type {
  IServiceBusProcessErrorArgs,
  IServiceBusReceiver,
  IServiceBusSubscribeOptions,
  IServiceBusSubscription,
  IServiceBusTransport,
  ServiceBusOptions,
} from './brokers/service-bus-broker.ts';

// Re-export common messaging types (owned by @setu-ts/common)
export type {
  IMessageBroker,
  ISubscription,
  MessageHandler,
  MessageMetadata,
  RequestHandler,
  RequestOptions,
  SubscribeOptions,
} from '@setu-ts/common';
