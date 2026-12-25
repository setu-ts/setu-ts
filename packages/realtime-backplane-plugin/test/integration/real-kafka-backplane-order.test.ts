/**
 * One instance's frames keep their order over a real Kafka topic with several
 * partitions. Guarded by `KAFKA_BROKERS`.
 *
 * @module
 */
import { describe, expect, it, vi } from 'vitest';
import type { IRealtimeBackplane } from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { MessagingPlugin } from '@setu-ts/messaging-plugin';
import { RuntimePlugin } from '@setu-ts/runtime';
import { RealtimeBackplanePlugin } from '../../src/index.ts';
import { realKafkaTopic } from '../../../messaging-plugin/test/fixtures/real-kafka-topic.ts';

const brokers = process.env['KAFKA_BROKERS'];
const FRAMES = 2_000;

describe('realtime backplane over real Kafka', { skip: brokers === undefined }, () => {
  it(`delivers ${FRAMES} frames of one instance in order on three partitions`, async () => {
    const topic = `frames-${crypto.randomUUID()}`;
    const deleteTopic = await realKafkaTopic(brokers!.split(','), topic, 3);

    const start = async (origin: string) => {
      const app = createApplication();
      app.register(RuntimePlugin());
      app.register(
        MessagingPlugin({ broker: 'kafka', brokers: brokers!.split(','), clientId: origin }),
      );
      app.register(RealtimeBackplanePlugin({ transport: 'messaging', topic, origin }));
      await app.start();
      return {
        app,
        backplane: app.services.get<IRealtimeBackplane>(CAPABILITIES.REALTIME_BACKPLANE),
      };
    };
    // A configured origin a key refuses: the key is the plugin's own id.
    const sender = await start('köln\n1');
    const receiver = await start('receiver');
    try {
      const got: number[] = [];
      await receiver.backplane.subscribe((frame) => void got.push(Number(frame.data)));
      const send = (data: string): Promise<void> =>
        sender.backplane.publish({ kind: 'ws-room', origin: 'köln\n1', name: 'room', data });
      // The receiver's group has joined once a first frame arrives.
      await vi.waitFor(
        async () => {
          await send('-1');
          expect(got.length).toBeGreaterThan(0);
        },
        { timeout: 40_000, interval: 500 },
      );
      const publishing: Promise<void>[] = [];
      for (let n = 0; n < FRAMES; n++) {
        publishing.push(send(String(n)));
        if (n % 50 === 49) await new Promise((resolve) => setTimeout(resolve, 5));
      }
      await Promise.all(publishing);
      await vi.waitFor(() => expect(got).toContain(FRAMES - 1), { timeout: 20_000 });
      expect(got.filter((n) => n >= 0)).toEqual(Array.from({ length: FRAMES }, (_, n) => n));
    } finally {
      await sender.app.stop();
      await receiver.app.stop();
      await deleteTopic();
    }
  }, 120_000);
});
