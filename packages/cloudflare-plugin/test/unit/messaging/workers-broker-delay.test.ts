/**
 * M149 D7 — `WorkersBroker.publish` scheduled delivery.
 *
 * A Cloudflare queue holds a message with the SEND-side `delaySeconds` option
 * (whole seconds, ≤ 24 h), never with an envelope field: subscribers must not
 * read the delay back. `delayMs` is rounded UP to whole seconds (the platform
 * has no sub-second resolution, so rounding down would deliver early) and
 * anything above the ceiling is refused before the producer is touched.
 */
import { describe, expect, it } from 'vitest';

import { WorkersBroker } from '../../../src/messaging/workers-broker.ts';
import { FakeQueueProducer } from '../../fakes.ts';
import { FakeBrokerRuntime } from '../../messaging-fakes.ts';

function makeBroker(): { broker: WorkersBroker; producer: FakeQueueProducer } {
  const producer = new FakeQueueProducer();
  const broker = new WorkersBroker(producer, new FakeBrokerRuntime());
  return { broker, producer };
}

describe('WorkersBroker.publish — scheduled delivery (M149 D7)', () => {
  it('sends delaySeconds rounded up to whole seconds', async () => {
    const { broker, producer } = makeBroker();

    await broker.publish('t', { id: 1 }, { delayMs: 5000 });

    expect(producer.sends[0]?.options).toEqual({ delaySeconds: 5 });
  });

  it('rounds a partial second UP, never down', async () => {
    const { broker, producer } = makeBroker();

    await broker.publish('t', { id: 1 }, { delayMs: 1500 });

    // 1.5 s rounds to 2: rounding down would deliver before the deadline.
    expect(producer.sends[0]?.options).toEqual({ delaySeconds: 2 });
  });

  it('sends no options when the delay is 0 (no delay)', async () => {
    const { broker, producer } = makeBroker();

    await broker.publish('t', { id: 1 }, { delayMs: 0 });

    expect(producer.sends[0]?.options).toBeUndefined();
  });

  it('never rides the delay on the envelope', async () => {
    const { broker, producer } = makeBroker();

    await broker.publish('t', { id: 1 }, { delayMs: 5000 });

    const body = producer.sends[0]?.body as { delaySeconds?: unknown };
    expect(body.delaySeconds).toBeUndefined();
  });

  it('accepts the platform ceiling of 24 hours', async () => {
    const { broker, producer } = makeBroker();

    await broker.publish('t', { id: 1 }, { delayMs: 86_400_000 });

    expect(producer.sends[0]?.options).toEqual({ delaySeconds: 86_400 });
  });

  it('refuses a delay above the 24-hour ceiling, naming it', async () => {
    const { broker, producer } = makeBroker();

    await expect(broker.publish('t', { id: 1 }, { delayMs: 86_400_001 })).rejects.toThrow(
      RangeError,
    );
    await expect(broker.publish('t', { id: 1 }, { delayMs: 86_400_001 })).rejects.toThrow(/86400/);
    // Refused BEFORE the producer is touched.
    expect(producer.sends).toHaveLength(0);
  });

  it('refuses a negative or non-whole delay through the shared parser', async () => {
    const { broker, producer } = makeBroker();

    await expect(broker.publish('t', { id: 1 }, { delayMs: -1 })).rejects.toThrow(RangeError);
    await expect(broker.publish('t', { id: 1 }, { delayMs: 1.5 })).rejects.toThrow(RangeError);
    expect(producer.sends).toHaveLength(0);
  });
});
