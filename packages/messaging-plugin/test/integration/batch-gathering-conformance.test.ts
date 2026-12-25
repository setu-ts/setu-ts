/**
 * What `maxWaitMs` means per broker, as the messaging guide tables it.
 *
 * Two messages are published 300 ms apart, well inside `maxWaitMs`. A broker
 * that gathers delivers both together when the wait ends. One that delivers what
 * a read returned hands over the first at once.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { IMessageBroker } from '@setu-ts/common';
import { createNodeRuntimeServices } from '@setu-ts/runtime';
import { InMemoryBroker, JsonSerializer } from '../../src/index.ts';
import {
  REAL_FAN_OUT_ARMS,
  realFanOutEnabled,
  realFanOutPair,
  untilReal,
  type RealFanOutArm,
} from '../fixtures/real-fan-out.ts';

const GATHERING: Readonly<Record<'memory' | RealFanOutArm, 'gathers' | 'one read'>> = {
  memory: 'gathers',
  rabbitmq: 'gathers',
  pubsub: 'gathers',
  nats: 'gathers',
  'redis-streams': 'one read',
  kafka: 'one read',
  // Waits `maxWaitMs` for the first message, then at most one second for more.
  'service-bus': 'gathers',
};

async function open(arm: 'memory' | RealFanOutArm) {
  if (arm !== 'memory') {
    const pair = await realFanOutPair(arm);
    return { broker: pair.brokers[0], topic: pair.topic, close: pair.close };
  }
  const broker: IMessageBroker & InMemoryBroker = new InMemoryBroker(
    createNodeRuntimeServices(),
    new JsonSerializer(),
  );
  await broker.connect();
  return { broker, topic: 'frames', close: () => broker.disconnect() };
}

describe.each(['memory', ...REAL_FAN_OUT_ARMS] as const)('a %s batch', (arm) => {
  it(
    `${GATHERING[arm]}: two messages 300 ms apart`,
    { skip: arm !== 'memory' && !realFanOutEnabled(arm), timeout: 60_000 },
    async () => {
      const { broker, topic, close } = await open(arm);
      try {
        const batches: unknown[][] = [];
        await broker.subscribeBatch!(
          topic,
          (batch) => void batches.push(batch.map((entry) => entry.message)),
          { maxWaitMs: 3000 },
        );
        // A first round trip, so a consumer still joining is not what is timed.
        await broker.publish(topic, 'joined');
        await untilReal(() => batches.length === 1);
        await broker.publish(topic, 1);
        await new Promise((resolve) => setTimeout(resolve, 300));
        await broker.publish(topic, 2);
        await untilReal(() => batches.flat().length === 3);
        expect(batches.slice(1)).toEqual(GATHERING[arm] === 'gathers' ? [[1, 2]] : [[1], [2]]);
      } finally {
        await close();
      }
    },
  );
});
