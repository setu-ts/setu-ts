/**
 * M149 D8 — Pub/Sub `subscribeBatch`.
 *
 * Pub/Sub has no native batch primitive, so deliveries ACCUMULATE under
 * `maxWaitMs` and the shared accumulator flushes at `maxSize` or the wait
 * bound — a 250-message stream reaches the handler as 100 + 100 + 50 (R6).
 * Settlement is per batch: a resolved handler ACKs every delivery; a throw
 * fails every delivery through the SAME per-message failure path (classify,
 * terminal-forward to the dead-letter topic when one is configured and the
 * failure is not retryable, otherwise NACK).
 */
import { describe, expect, it, vi } from 'vitest';
import type { BatchMessage } from '@setu-ts/common';

import { GcpPubSubBroker } from '../../src/brokers/pubsub-broker.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { clockRuntime } from '../fixtures/clock-runtime.ts';
import { pubSubTransport } from '../fixtures/cloud-transports.ts';

function harness(options: ConstructorParameters<typeof GcpPubSubBroker>[2] = {}) {
  const fake = pubSubTransport();
  const clock = clockRuntime();
  const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn() };
  const broker = new GcpPubSubBroker(clock.runtime, new JsonSerializer(), {
    client: fake.transport,
    projectId: 'p',
    logger,
    ...options,
  });
  return { ...fake, ...clock, logger, broker };
}

/** Yields enough microtasks for settle's per-message dispositions. */
async function flush(): Promise<void> {
  for (let index = 0; index < 4000; index++) await Promise.resolve();
}

/** One deliverable message with recorded settlement. */
function delivery(payload: string, attributes?: Record<string, string>) {
  const ack = vi.fn();
  const nack = vi.fn();
  return {
    msg: { payload, ack, nack, ...(attributes === undefined ? {} : { attributes }) },
    ack,
    nack,
  };
}

describe('GcpPubSubBroker.subscribeBatch', () => {
  it('delivers a 250-message stream as 100 + 100 + 50 (R6)', async () => {
    const h = harness();
    await h.broker.connect();
    const batches: number[] = [];
    await h.broker.subscribeBatch('t', (messages) => {
      batches.push(messages.length);
    });
    const { deliver } = h.opens[0] ?? {};
    if (deliver === undefined) throw new Error('the stream was never opened');
    for (let index = 0; index < 250; index++) {
      deliver({ payload: JSON.stringify({ n: index }), ack: vi.fn(), nack: vi.fn() });
    }
    await flush();
    // The two full batches flush on arrival; the trailing partial batch waits
    // out maxWaitMs, exactly as the bound documents.
    expect(batches).toEqual([100, 100]);
    await h.advance(1000);
    await flush();

    expect(batches).toEqual([100, 100, 50]);
    await h.broker.disconnect();
  });

  it('a resolved batch ACKs every delivery', async () => {
    const h = harness();
    await h.broker.connect();
    const received: BatchMessage<{ n: number }>[] = [];
    await h.broker.subscribeBatch<{ n: number }>('t', (messages) => {
      received.push(...messages);
    });
    const { deliver } = h.opens[0] ?? {};
    if (deliver === undefined) throw new Error('the stream was never opened');
    const items = [delivery('{"n":0}'), delivery('{"n":1}'), delivery('{"n":2}')];
    for (const { msg } of items) deliver(msg);

    // Three deliveries are below maxSize: the wait bound delivers them.
    await h.advance(1000);
    await flush();

    expect(received.map((item) => item.message)).toEqual([{ n: 0 }, { n: 1 }, { n: 2 }]);
    expect(items.every(({ ack }) => vi.mocked(ack).mock.calls.length === 1)).toBe(true);
    expect(items.every(({ nack }) => vi.mocked(nack).mock.calls.length === 0)).toBe(true);
    await h.broker.disconnect();
  });

  it('a thrown batch NACKs every delivery through the per-message path', async () => {
    const h = harness();
    await h.broker.connect();
    await h.broker.subscribeBatch('t', () => {
      throw new Error('batch failed');
    });
    const { deliver } = h.opens[0] ?? {};
    if (deliver === undefined) throw new Error('the stream was never opened');
    const items = [delivery('{"n":0}'), delivery('{"n":1}')];
    for (const { msg } of items) deliver(msg);

    await h.advance(1000);
    await flush();

    // No dead-letter topic is configured: every delivery NACKs for the
    // platform's own redelivery, and the batch failure is reported once.
    expect(items.every(({ nack }) => vi.mocked(nack).mock.calls.length === 1)).toBe(true);
    expect(items.every(({ ack }) => vi.mocked(ack).mock.calls.length === 0)).toBe(true);
    expect(h.logger.error).toHaveBeenCalled();
    await h.broker.disconnect();
  });

  it('forwards a non-retryable batch failure to the dead-letter topic, then ACKs', async () => {
    const h = harness({
      deadLetterTopic: 'dead',
      consumerRetry: { isRetryable: () => false },
    });
    await h.broker.connect();
    await h.broker.subscribeBatch('t', () => {
      throw new Error('not retryable');
    });
    const { deliver } = h.opens[0] ?? {};
    if (deliver === undefined) throw new Error('the stream was never opened');
    const { msg, ack, nack } = delivery('{"n":1}', { tenant: 'safe' });
    deliver(msg);

    await h.advance(1000);
    await flush();

    // The ORIGINAL payload forwards with the reason attribute, then the
    // delivery ACKs — the terminal path a single message already takes.
    expect(vi.mocked(h.transport.publish)).toHaveBeenCalledWith(
      'dead',
      new TextEncoder().encode('{"n":1}'),
      { tenant: 'safe', 'setu-dead-letter-reason': 'not-retryable' },
    );
    expect(vi.mocked(ack).mock.calls.length).toBe(1);
    expect(vi.mocked(nack).mock.calls.length).toBe(0);
    await h.broker.disconnect();
  });

  it('an undecodable payload fails that one delivery while the rest run', async () => {
    const h = harness();
    await h.broker.connect();
    const received: BatchMessage<{ n: number }>[] = [];
    await h.broker.subscribeBatch<{ n: number }>('t', (messages) => {
      received.push(...messages);
    });
    const { deliver } = h.opens[0] ?? {};
    if (deliver === undefined) throw new Error('the stream was never opened');
    const bad = delivery('not-json');
    const good = delivery('{"n":1}');
    deliver(bad.msg);
    deliver(good.msg);

    await h.advance(1000);
    await flush();

    // The handler ran for the decodable one; the undecodable NACKed alone.
    expect(received.map((item) => item.message)).toEqual([{ n: 1 }]);
    expect(vi.mocked(bad.nack).mock.calls.length).toBe(1);
    expect(vi.mocked(good.ack).mock.calls.length).toBe(1);
    await h.broker.disconnect();
  });

  it('refuses out-of-range batch bounds before anything subscribes', async () => {
    const h = harness();
    await h.broker.connect();

    await expect(h.broker.subscribeBatch('t', () => {}, { maxSize: 0 })).rejects.toThrow(
      RangeError,
    );
    // Nothing subscribed: the stream was never opened.
    expect(h.opens).toHaveLength(0);
    await h.broker.disconnect();
  });

  it('unsubscribing closes the stream and drops the buffer', async () => {
    const h = harness();
    await h.broker.connect();
    const subscription = await h.broker.subscribeBatch('t', () => {});
    const opened = h.opens[0];
    if (opened === undefined) throw new Error('the stream was never opened');

    await subscription.unsubscribe();

    expect(vi.mocked(opened.close).mock.calls.length).toBe(1);
    await h.broker.disconnect();
  });
});
