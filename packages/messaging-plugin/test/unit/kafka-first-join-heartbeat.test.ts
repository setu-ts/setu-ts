/**
 * A Kafka page waiting on the first-join decision keeps the member in its
 * group: kafkajs heartbeats only from its runner, never while `eachBatch` is
 * pending, so the broker heartbeats through the page's own `heartbeat()`
 * until the decision settles or the consumer is released. Covered for both
 * arms, `subscribe` and `subscribeBatch`, which share the wait.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { KafkaBroker } from '../../src/brokers/kafka-broker.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';
import {
  FakeKafkaAdmin,
  FakeKafkaFactory,
  FakeKafkaMessage,
} from '../fixtures/fake-kafkajs-client.ts';
import type { ISubscription } from '@setu-ts/common';

type Arm = 'subscribe' | 'subscribeBatch';

async function setup(arm: Arm): Promise<{
  broker: KafkaBroker;
  admin: FakeKafkaAdmin;
  factory: FakeKafkaFactory;
  subscription: ISubscription;
}> {
  const factory = new FakeKafkaFactory();
  const admin = new FakeKafkaAdmin();
  vi.spyOn(factory, 'admin').mockReturnValue(admin);
  const broker = new KafkaBroker(createFakeRuntime(), new JsonSerializer(), { client: factory });
  await broker.connect();
  const subscription =
    arm === 'subscribe'
      ? await broker.subscribe('orders', () => {}, { queue: 'workers' })
      : await broker.subscribeBatch('orders', () => {}, { queue: 'workers' });
  return { broker, admin, factory, subscription };
}

afterEach(() => {
  vi.useRealTimers();
});

describe.each<Arm>(['subscribe', 'subscribeBatch'])('KafkaBroker.%s first-join wait', (arm) => {
  it('heartbeats while the decision is pending, and stops once it settles', async () => {
    const { broker, admin, factory } = await setup(arm);
    try {
      const consumer = factory.consumer({ groupId: 'workers' });
      const pending = Promise.withResolvers<Awaited<ReturnType<typeof admin.fetchOffsets>>>();
      vi.spyOn(admin, 'fetchOffsets').mockReturnValueOnce(pending.promise);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const join = consumer.join({ orders: [0] });
      const page = consumer.deliverBatch('orders', [new FakeKafkaMessage('{}', '2', '1000', {})]);

      // A decision longer than kafkajs's 30 s default session timeout.
      await vi.advanceTimersByTimeAsync(35_000);
      expect(consumer.heartbeats).toBeGreaterThanOrEqual(30);

      pending.resolve([{ topic: 'orders', partitions: [{ partition: 0, offset: '-1' }] }]);
      await join;
      await page;
      const settled = consumer.heartbeats;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(consumer.heartbeats).toBe(settled);
    } finally {
      vi.useRealTimers();
      await broker.disconnect();
    }
  });

  it('stops heartbeating once the consumer is released', async () => {
    const { broker, admin, factory, subscription } = await setup(arm);
    try {
      const consumer = factory.consumer({ groupId: 'workers' });
      const pending = Promise.withResolvers<Awaited<ReturnType<typeof admin.fetchOffsets>>>();
      vi.spyOn(admin, 'fetchOffsets').mockReturnValueOnce(pending.promise);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const join = consumer.join({ orders: [0] });
      const page = consumer.deliverBatch('orders', [new FakeKafkaMessage('{}', '2', '1000', {})]);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(consumer.heartbeats).toBeGreaterThan(0);

      const released = subscription.unsubscribe();
      await vi.advanceTimersByTimeAsync(1_000);
      const atRelease = consumer.heartbeats;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(consumer.heartbeats).toBe(atRelease);

      pending.resolve([{ topic: 'orders', partitions: [{ partition: 0, offset: '-1' }] }]);
      await vi.advanceTimersByTimeAsync(20_000);
      await released;
      await join;
      await page;
    } finally {
      vi.useRealTimers();
      await broker.disconnect();
    }
  });
});
