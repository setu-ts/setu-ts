import { describe, expect, it } from 'vitest';
import type { SubscribeOptions } from '@setu-ts/common';
import { SubscriptionRegistry } from '../../src/brokers/subscription-registry.ts';
import {
  GcpPubSubBroker,
  KafkaBroker,
  NatsBroker,
  QueueTopicConflictError,
  RabbitMqBroker,
  RedisStreamsBroker,
  ServiceBusBroker,
  SharedDefaultQueueError,
} from '../../src/index.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

const sub = (topic: string, options?: SubscribeOptions) =>
  ({ topic, kind: 'subscribe', options }) as const;
const respond = (topic: string, options?: SubscribeOptions) =>
  ({ topic, kind: 'respond', options }) as const;

describe('subscription rules shared by the brokers', () => {
  it('refuses a second topic on one queue and names both topics', () => {
    const registry = new SubscriptionRegistry();
    registry.claim(sub('orders', { queue: 'billing' }));
    let error: unknown;
    try {
      registry.claim(sub('invoices', { queue: 'billing' }));
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(QueueTopicConflictError);
    expect(error).toMatchObject({
      name: 'QueueTopicConflictError',
      queue: 'billing',
      activeTopic: 'orders',
      topic: 'invoices',
      message:
        'Queue "billing" already serves topic "orders" and cannot also serve "invoices"; use one queue per topic',
    });
  });

  it('refuses a subscriber and a responder on one queue in either order', () => {
    const first = new SubscriptionRegistry();
    first.claim(sub('a', { queue: 'q' }));
    expect(() => first.claim(respond('rr.req.a', { queue: 'q' }))).toThrow(QueueTopicConflictError);
    const second = new SubscriptionRegistry();
    second.claim(respond('rr.req.a', { queue: 'q' }));
    expect(() => second.claim(sub('a', { queue: 'q' }))).toThrow(QueueTopicConflictError);
  });

  it('lets two consumers share a queue on one topic, until the last one leaves', () => {
    const registry = new SubscriptionRegistry();
    const first = registry.claim(sub('orders', { queue: 'q' }));
    const second = registry.claim(sub('orders', { queue: 'q' }));
    first();
    first();
    expect(() => registry.claim(sub('other', { queue: 'q' }))).toThrow(QueueTopicConflictError);
    second();
    expect(() => registry.claim(sub('other', { queue: 'q' }))).not.toThrow();
  });

  it('refuses a queue that is not well-formed text, and holds nothing for it', () => {
    const registry = new SubscriptionRegistry();
    for (const queue of ['\ud800', 'a\udc00b']) {
      expect(() => registry.claim(sub('a', { queue }))).toThrow(
        new TypeError("messaging-plugin: 'queue' must be well-formed Unicode text"),
      );
    }
    expect(() => registry.claim(sub('a', { queue: 'caf\u00e9 \ud83d\ude00' }))).not.toThrow();
  });

  it.each([
    ['RedisStreamsBroker', RedisStreamsBroker],
    ['NatsBroker', NatsBroker],
    ['RabbitMqBroker', RabbitMqBroker],
    ['KafkaBroker', KafkaBroker],
    ['GcpPubSubBroker', GcpPubSubBroker],
    ['ServiceBusBroker', ServiceBusBroker],
  ])('%s refuses such a defaultQueue when it is created', (_name, Broker) => {
    const create = (defaultQueue: string): unknown =>
      new Broker(createFakeRuntime(), new JsonSerializer(), { defaultQueue, projectId: 'p' });
    expect(() => create('a\ud800')).toThrow(
      new TypeError("messaging-plugin: 'defaultQueue' must be well-formed Unicode text"),
    );
    expect(() => create('a')).not.toThrow();
  });

  it('refuses a second subscriber without queue and fanOut', () => {
    const registry = new SubscriptionRegistry();
    const release = registry.claim(sub('orders'));
    expect(() => registry.claim(sub('orders', {}))).toThrow(new SharedDefaultQueueError('orders'));
    expect(new SharedDefaultQueueError('orders')).toMatchObject({
      name: 'SharedDefaultQueueError',
      topic: 'orders',
    });
    registry.claim(sub('orders', { fanOut: true }));
    registry.claim(sub('orders', { fanOut: true }));
    registry.claim(sub('orders', { queue: 'q' }));
    registry.claim(sub('invoices'));
    registry.claim(respond('rr.req.orders'));
    registry.claim(respond('rr.req.orders'));
    release();
    expect(() => registry.claim(sub('orders'))).not.toThrow();
  });

  it('does not let a release from before a disconnect free a later claim', () => {
    const registry = new SubscriptionRegistry();
    const staleDefault = registry.claim(sub('orders'));
    const staleQueue = registry.claim(sub('orders', { queue: 'q' }));
    registry.clear();
    registry.claim(sub('orders'));
    registry.claim(sub('orders', { queue: 'q' }));
    staleDefault();
    staleQueue();
    expect(() => registry.claim(sub('orders'))).toThrow(SharedDefaultQueueError);
    expect(() => registry.claim(sub('other', { queue: 'q' }))).toThrow(QueueTopicConflictError);
  });

  it('takes the claim before opening, and gives it back when opening fails', async () => {
    const registry = new SubscriptionRegistry();
    const opening = Promise.withResolvers<{ unsubscribe: () => Promise<void> }>();
    const first = registry.open(sub('orders'), () => opening.promise);
    await expect(
      registry.open(sub('orders'), () => Promise.reject(new Error('must not open'))),
    ).rejects.toBeInstanceOf(SharedDefaultQueueError);
    opening.reject(new Error('broker down'));
    await expect(first).rejects.toThrow('broker down');
    expect(() => registry.claim(sub('orders'))).not.toThrow();
  });

  it('gives the claim back when the subscription ends, even when that fails', async () => {
    const registry = new SubscriptionRegistry();
    const subscription = await registry.open(sub('orders'), () =>
      Promise.resolve({
        fanOut: true as const,
        unsubscribe: () => Promise.reject(new Error('gone')),
      }),
    );
    expect(subscription.fanOut).toBe(true);
    await expect(subscription.unsubscribe()).rejects.toThrow('gone');
    expect(() => registry.claim(sub('orders'))).not.toThrow();
  });
});
