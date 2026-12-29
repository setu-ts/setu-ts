/**
 * NATS scheduled delivery uses one schedule subject space PER STREAM
 * (`_setu_sched.<stream>.>`): NATS refuses two streams whose subjects overlap,
 * so a single fixed `_setu_sched.>` let only one broker-created stream exist
 * per server. The subject a delayed publish rides, the subject the stream
 * captures, and the support check all come from one helper.
 */
import { describe, expect, it } from 'vitest';
import { ScheduledDeliveryUnsupportedError } from '@setu-ts/common';

import { NatsBroker } from '../../src/brokers/nats-broker.ts';
import { scheduleSubjects } from '../../src/brokers/nats-subjects.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import type { INatsHeaders } from '../../src/interfaces/index.ts';
import { FakeNatsConnection } from '../fixtures/fake-nats-client.ts';
import { clockRuntime } from '../fixtures/clock-runtime.ts';

function headersFactory(): INatsHeaders {
  const map = new Map<string, string>();
  return {
    set: (key, value) => {
      map.set(key, value);
    },
    get: (key) => map.get(key),
    keys: () => map.keys(),
  };
}

describe('scheduleSubjects', () => {
  it.each([
    ['MESSAGING', '_setu_sched.MESSAGING.>', '_setu_sched.MESSAGING.orders.created.id-1'],
    ['billing-v2', '_setu_sched.billing-v2.>', '_setu_sched.billing-v2.orders.created.id-1'],
    ['ORDERS_EU', '_setu_sched.ORDERS_EU.>', '_setu_sched.ORDERS_EU.orders.created.id-1'],
  ])('derives the subject space of stream %s', (stream, wildcard, subject) => {
    const subjects = scheduleSubjects(stream);
    expect(subjects.wildcard).toBe(wildcard);
    expect(subjects.subject('orders.created', 'id-1')).toBe(subject);
    // The publish subject lies inside the space the stream captures.
    expect(subject.startsWith(wildcard.slice(0, -1))).toBe(true);
  });

  it('gives two streams disjoint spaces', () => {
    const orders = scheduleSubjects('ORDERS');
    const billing = scheduleSubjects('BILLING');
    expect(orders.subject('t', 'u').startsWith(billing.wildcard.slice(0, -1))).toBe(false);
    expect(billing.subject('t', 'u').startsWith(orders.wildcard.slice(0, -1))).toBe(false);
  });
});

describe('NatsBroker schedule subjects per stream', () => {
  it('two brokers on one server create, and publish into, their own schedule spaces', async () => {
    const { runtime } = clockRuntime();
    const connection = new FakeNatsConnection({ existingStreams: [] });
    const brokers = ['ORDERS', 'BILLING'].map(
      (streamName) =>
        new NatsBroker(runtime, new JsonSerializer(), {
          client: connection,
          headersFactory,
          streamName,
          streamSubjects: [`${streamName.toLowerCase()}.>`],
        }),
    );
    for (const broker of brokers) await broker.connect();

    await brokers[0]!.publish('orders.created', 1, { delayMs: 1000 });
    await brokers[1]!.publish('billing.charged', 2, { delayMs: 1000 });

    const jsm = await connection.fakeJetstreamManager();
    const created = jsm.calls
      .filter((c) => c.method === 'streams.add')
      .map((c) => c.args[0] as { name: string; subjects: string[] });
    expect(created).toEqual([
      expect.objectContaining({
        name: 'ORDERS',
        subjects: ['orders.>', '_setu_sched.ORDERS.>', '_setu_dead.ORDERS.>'],
      }),
      expect.objectContaining({
        name: 'BILLING',
        subjects: ['billing.>', '_setu_sched.BILLING.>', '_setu_dead.BILLING.>'],
      }),
    ]);
    const published = connection
      .fakeJetstream()
      .calls.filter((c) => c.method === 'publish')
      .map((c) => c.args[0] as string);
    expect(published[0]).toMatch(/^_setu_sched\.ORDERS\.orders\.created\./u);
    expect(published[1]).toMatch(/^_setu_sched\.BILLING\.billing\.charged\./u);
    for (const broker of brokers) await broker.disconnect();
  });

  it.each([
    ['the old shared space', '_setu_sched.>'],
    ["another stream's space", '_setu_sched.OTHER.>'],
  ])('refuses a delay on an existing stream that captures %s', async (_label, captured) => {
    const { runtime } = clockRuntime();
    const connection = new FakeNatsConnection({
      existingStreamConfigs: [
        { name: 'MESSAGING', subjects: ['orders.>', captured], allow_msg_schedules: true },
      ],
    });
    const broker = new NatsBroker(runtime, new JsonSerializer(), {
      client: connection,
      headersFactory,
    });
    await broker.connect();

    const error = await broker
      .publish('orders.created', 1, { delayMs: 1000 })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ScheduledDeliveryUnsupportedError);
    expect((error as Error).message).toContain(
      'the stream "MESSAGING" scheduled delivery needs both the "_setu_sched.MESSAGING.>" subject',
    );
    expect(connection.fakeJetstream().calls.some((c) => c.method === 'publish')).toBe(false);
    await broker.disconnect();
  });
});
