import { describe, expect, it } from 'vitest';
import type { IServiceRegistry, MessageMetadata } from '@setu-ts/common';
import { MessagingPlugin } from '../../src/index.ts';
import type { SubscriptionDefinition } from '../../src/index.ts';

interface Order {
  orderId: string;
}

const typed: SubscriptionDefinition<Order> = {
  topic: 'orders.created',
  handler(message, metadata) {
    expect(typeof message.orderId).toBe('string');
    expect(typeof metadata.topic).toBe('string');
  },
};
const erased: SubscriptionDefinition = typed;
const factory = (_services: IServiceRegistry): SubscriptionDefinition<Order> => typed;
const contradicted: SubscriptionDefinition<Order> = {
  topic: 'invalid',
  // @ts-expect-error The second argument is the metadata.
  handler(_message: Order, _count: number) {},
};
const wrongMessage: SubscriptionDefinition<Order> = {
  topic: 'invalid',
  // @ts-expect-error A handler cannot contradict the declared message type.
  handler(_message: { count: number }, _metadata: MessageMetadata) {},
};

describe('typed subscription definitions', () => {
  it('fit the plugin list, directly and from a factory', () => {
    expect(erased).toBe(typed);
    expect([contradicted.topic, wrongMessage.topic]).toEqual(['invalid', 'invalid']);
    expect(
      MessagingPlugin({
        broker: 'memory',
        subscriptions: [typed, factory, { topic: 'inline', handler: (_order: Order) => {} }],
      }).name,
    ).toBe('messaging-plugin');
  });
});
