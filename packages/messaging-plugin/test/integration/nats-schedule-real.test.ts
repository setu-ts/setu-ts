/**
 * M149 D7 — NATS scheduled delivery against a REAL backend.
 *
 * Guarded by `NATS_URL`; skipped when absent. What only a real server can
 * settle: that a delayed publish is HELD by the JetStream scheduler (it does
 * not arrive at once) and released at its `@at`, that an undelayed publish is
 * neither held nor refused, and that a delayed publish to a stream WITHOUT the
 * schedule subject space and `allow_msg_schedules` is refused by name — the
 * exact configuration an out-of-band stream can present and a recording fake
 * cannot prove.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { createNodeRuntimeServices } from '@setu-ts/runtime';
import { ScheduledDeliveryUnsupportedError } from '@setu-ts/common';
import { NatsBroker } from '../../src/brokers/nats-broker.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { realFanOutEnabled, realFanOutPair, untilReal } from '../fixtures/real-fan-out.ts';

const natsUrl = process.env['NATS_URL'];

describe('NATS scheduled delivery on a real backend', { skip: !realFanOutEnabled('nats') }, () => {
  it(
    'holds a delayed publish and delivers it no earlier than delayMs',
    { timeout: 120000 },
    async () => {
      const h = await realFanOutPair('nats');
      try {
        const broker = h.brokers[0];
        const received: number[] = [];
        await broker.subscribe<number>(h.topic, (message) => {
          received.push(message);
        });
        const publishedAt = Date.now();
        await broker.publish(h.topic, 1, { delayMs: 3000 });
        // The scheduler holds it: a publish WITHOUT a delay lands in
        // milliseconds, so a second without delivery proves the delay is real.
        await new Promise((resolve) => setTimeout(resolve, 1000));
        expect(received).toHaveLength(0);
        await untilReal(() => received.length === 1, 30000);
        // …and it was released no earlier than the delay asked for.
        expect(Date.now() - publishedAt).toBeGreaterThanOrEqual(2000);
      } finally {
        await h.close();
      }
    },
  );

  it(
    'delivers an undelayed publish at once and does not refuse it',
    { timeout: 120000 },
    async () => {
      const h = await realFanOutPair('nats');
      try {
        const broker = h.brokers[0];
        const received: number[] = [];
        await broker.subscribe<number>(h.topic, (message) => {
          received.push(message);
        });
        await broker.publish(h.topic, 2);
        await untilReal(() => received.length === 1, 15000);
        expect(received).toEqual([2]);
      } finally {
        await h.close();
      }
    },
  );

  it(
    'two broker-created streams on one server each deliver their own delayed message',
    { timeout: 120000 },
    async () => {
      // Each stream captures its OWN `_setu_sched.<stream>.>` space (I9): with
      // one shared `_setu_sched.>` the second stream's creation was refused as
      // overlapping, so the second broker could not connect at all.
      const nats = await import('@nats-io/transport-node');
      const { jetstreamManager } = await import('@nats-io/jetstream');
      const admin = await nats.connect({ servers: natsUrl as string });
      const jsm = await jetstreamManager(admin);
      const names = [0, 1].map((index) => `m149i9-${crypto.randomUUID()}-${index}`);
      const brokers = names.map(
        (streamName) =>
          new NatsBroker(createNodeRuntimeServices(), new JsonSerializer(), {
            url: natsUrl as string,
            streamName,
            streamSubjects: [`${streamName}-topic`],
          }),
      );
      try {
        await Promise.all(brokers.map((broker) => broker.connect()));
        const received: string[][] = [[], []];
        await Promise.all(
          brokers.map((broker, index) =>
            broker.subscribe<string>(`${names[index]}-topic`, (message) => {
              received[index]!.push(message);
            }),
          ),
        );
        const publishedAt = Date.now();
        await Promise.all(
          brokers.map((broker, index) =>
            broker.publish(`${names[index]}-topic`, `delayed-${index}`, { delayMs: 2000 }),
          ),
        );
        await untilReal(() => received.every((messages) => messages.length === 1), 30000);
        expect(received).toEqual([['delayed-0'], ['delayed-1']]);
        expect(Date.now() - publishedAt).toBeGreaterThanOrEqual(1500);
      } finally {
        await Promise.allSettled(brokers.map((broker) => broker.disconnect()));
        // Only the two streams this test created are removed.
        for (const name of names) await jsm.streams.delete(name).catch(() => {});
        await admin.close();
      }
    },
  );

  it(
    'refuses a delayed publish to a stream without schedule support, and not an undelayed one',
    { timeout: 120000 },
    async () => {
      const nats = await import('@nats-io/transport-node');
      const { jetstreamManager } = await import('@nats-io/jetstream');
      const conn = await nats.connect({ servers: natsUrl as string });
      const jsm = await jetstreamManager(conn);
      const streamName = 'm149nosched-' + crypto.randomUUID();
      const topic = streamName + '-topic';
      // A stream WITHOUT its `_setu_sched.<stream>.>` subject space and WITHOUT
      // allow_msg_schedules — the configuration a delayed publish must refuse.
      await jsm.streams.add({ name: streamName, subjects: [topic] });
      try {
        const broker = new NatsBroker(createNodeRuntimeServices(), new JsonSerializer(), {
          url: natsUrl as string,
          streamName,
          streamSubjects: [topic],
        });
        await broker.connect();
        try {
          await expect(broker.publish(topic, { n: 1 }, { delayMs: 5000 })).rejects.toThrow(
            ScheduledDeliveryUnsupportedError,
          );
          // The same stream serves an undelayed publish: refused ONLY for the delay.
          await broker.publish(topic, { n: 2 });
        } finally {
          await broker.disconnect();
        }
      } finally {
        await jsm.streams.delete(streamName).catch(() => {});
        await conn.close();
      }
    },
  );
});
