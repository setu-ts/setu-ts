import { describe, expect, it } from 'vitest';

import { consumerQueue } from '../../src/utils/consumer-queue.ts';

describe('consumerQueue', () => {
  it('joins the service and the handler with a dot, and marks a responder', () => {
    expect(consumerQueue('orders', 'order-created', 'subscription')).toBe('orders.order-created');
    expect(consumerQueue('orders', 'order-created', 'responder')).toBe('orders.order-created.rpc');
  });

  it('is accepted by every broker for any service and handler name', () => {
    const services = ['orders', '1shop', 'My Shop!', 'amq', 'goog', 'a.b', '', 's'.repeat(214)];
    const handlers = ['a', 'order-created', 'n'.repeat(100)];
    for (const service of services)
      for (const handler of handlers)
        for (const kind of ['subscription', 'responder'] as const) {
          const queue = consumerQueue(service, handler, kind);
          // Service Bus subscriptions stop at 50; Pub/Sub starts with a letter and
          // refuses `goog`; RabbitMQ reserves `amq.`.
          expect(queue, `${service}/${handler}`).toMatch(/^[A-Za-z][A-Za-z0-9._-]{2,49}$/);
          expect(queue).not.toMatch(/^(goog|amq\.)/i);
        }
  });

  it('gives two different names two different queues', () => {
    const queues = [
      ['a-b', 'c'],
      ['a.b', 'c'],
      ['a_b', 'c'],
      ['a', 'b-c'],
      ['1shop', 'c'],
      ['svc-1shop', 'c'],
      ['s'.repeat(80), 'c'],
      [`${'s'.repeat(80)}t`, 'c'],
      ['a', 'n'.repeat(80)],
      ['a', `${'n'.repeat(80)}o`],
    ].map(([service, handler]) => consumerQueue(service!, handler!, 'subscription'));
    expect(new Set(queues).size).toBe(queues.length);
  });
});
