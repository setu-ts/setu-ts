/**
 * Pub/Sub `subscribeBatch` lifecycle: the refusals before a stream opens, the
 * fan-out subscription's creation policy and deletion, settlement of a batch
 * whose subscription ends mid-flight, and the streaming-pull recovery the
 * batch arm shares with `subscribe` — backoff, a stream that closes while it
 * opens, late handles, and deliveries from a superseded stream.
 */
import { describe, expect, it, vi } from 'vitest';
import type { BatchMessage } from '@setu-ts/common';

import { GcpPubSubBroker } from '../../src/brokers/pubsub-broker.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { clockRuntime } from '../fixtures/clock-runtime.ts';
import { flushCloud, pubSubTransport } from '../fixtures/cloud-transports.ts';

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

function delivery(payload: string, extra: Record<string, unknown> = {}) {
  const ack = vi.fn();
  const nack = vi.fn();
  return { msg: { payload, ack, nack, ...extra }, ack, nack };
}

/** Records a new stream the way the fake's default `open` does. */
function recordingOpen(h: ReturnType<typeof harness>): void {
  vi.mocked(h.transport.open).mockImplementation((topic, name, deliver, options) => {
    const close = vi.fn(() => Promise.resolve());
    h.opens.push({ topic, name, deliver, ...(options === undefined ? {} : { options }), close });
    return Promise.resolve({ close, created: true });
  });
}

describe('GcpPubSubBroker.subscribeBatch refusals', () => {
  it('refuses before connect', async () => {
    const h = harness();
    await expect(h.broker.subscribeBatch('t', () => {})).rejects.toThrow(
      'GcpPubSubBroker is not connected',
    );
  });

  it('refuses a subscription name over the service limit before opening a stream', async () => {
    const h = harness();
    await h.broker.connect();
    await expect(
      h.broker.subscribeBatch('t', () => {}, { queue: 'q'.repeat(256) }),
    ).rejects.toThrow('is 256 characters; the service allows at most 255');
    expect(h.transport.open).not.toHaveBeenCalled();
    await h.broker.disconnect();
  });

  it('refuses, closing the handle, when the broker disconnects while the stream opens', async () => {
    const h = harness();
    await h.broker.connect();
    const opening = Promise.withResolvers<{ close: () => Promise<void>; created: boolean }>();
    vi.mocked(h.transport.open).mockReturnValueOnce(opening.promise);
    const subscribing = h.broker.subscribeBatch('t', () => {});
    await flushCloud();
    const stopping = h.broker.disconnect();
    const close = vi.fn(() => Promise.resolve());
    opening.resolve({ close, created: true });

    await expect(subscribing).rejects.toThrow('GcpPubSubBroker disconnected while subscribing');
    await stopping;
    expect(close).toHaveBeenCalledOnce();
    expect(h.transport.deleteSubscription).not.toHaveBeenCalled();
  });

  it('deletes a fan-out subscription opened during a disconnect', async () => {
    const h = harness();
    await h.broker.connect();
    const opening = Promise.withResolvers<{ close: () => Promise<void>; created: boolean }>();
    vi.mocked(h.transport.open).mockReturnValueOnce(opening.promise);
    const subscribing = h.broker.subscribeBatch('t', () => {}, { fanOut: true });
    await flushCloud();
    const stopping = h.broker.disconnect();
    opening.resolve({ close: vi.fn(() => Promise.resolve()), created: true });

    await expect(subscribing).rejects.toThrow('disconnected while subscribing');
    await stopping;
    expect(h.transport.deleteSubscription).toHaveBeenCalledOnce();
  });

  it('a fan-out stream that closes while opening is disposed and its subscription deleted', async () => {
    const h = harness();
    await h.broker.connect();
    const close = vi.fn(() => Promise.resolve());
    vi.mocked(h.transport.open).mockImplementationOnce((_topic, _name, _deliver, options) => {
      options?.onClosed?.(undefined);
      return Promise.resolve({ close, created: true });
    });
    vi.mocked(h.transport.deleteSubscription).mockRejectedValueOnce({ code: 7 });

    await expect(h.broker.subscribeBatch('t', () => {}, { fanOut: true })).rejects.toThrow(
      'Pub/Sub stream closed while opening',
    );
    expect(close).toHaveBeenCalledOnce();
    expect(h.transport.deleteSubscription).toHaveBeenCalledOnce();
    expect(h.logger.warn).toHaveBeenCalledWith(expect.stringContaining('was not deleted (code 7)'));
    // Initial setup owns the closed handle: no recovery was scheduled.
    expect(h.timerCount()).toBe(0);
    await h.broker.disconnect();
  });
});

describe('GcpPubSubBroker.subscribeBatch creation policy', () => {
  it('a fan-out subscription expires on its own, is marked fan-out, and is deleted on unsubscribe', async () => {
    const h = harness({ deadLetterTopic: 'dead' });
    await h.broker.connect();
    const subscription = await h.broker.subscribeBatch('t', () => {}, { fanOut: true });

    const opened = h.opens[0]!;
    expect(subscription.fanOut).toBe(true);
    expect(opened.name).toMatch(/-fanout-/u);
    expect(opened.options?.create).toMatchObject({
      messageRetentionSeconds: 600,
      expirationTtlSeconds: 86400,
    });
    // A fan-out subscription carries no dead-letter policy.
    expect(opened.options?.create?.deadLetterPolicy).toBeUndefined();
    vi.mocked(h.transport.deleteSubscription).mockRejectedValueOnce({ code: 7 });

    await Promise.all([subscription.unsubscribe(), subscription.unsubscribe()]);
    expect(opened.close).toHaveBeenCalledOnce();
    expect(h.transport.deleteSubscription).toHaveBeenCalledExactlyOnceWith(opened.name);
    expect(h.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('expires after one idle day'),
    );
    await h.broker.disconnect();
  });

  it('creates no retry policy when consumer retry is off', async () => {
    const h = harness({ consumerRetry: false });
    await h.broker.connect();
    await h.broker.subscribeBatch('t', () => {});

    expect(h.opens[0]!.options?.create?.retryPolicy).toBeUndefined();
    await h.broker.disconnect();
  });
});

describe('GcpPubSubBroker.subscribeBatch settlement', () => {
  it('carries the message id and publish time into the batch metadata', async () => {
    const h = harness();
    await h.broker.connect();
    const received: BatchMessage<unknown>[] = [];
    await h.broker.subscribeBatch('t', (messages) => {
      received.push(...messages);
    });
    const timestamp = new Date(1000);
    const { msg, ack } = delivery('{"n":1}', { messageId: 'm-1', timestamp });
    h.opens[0]!.deliver(msg);
    await h.advance(1000);
    await flush();

    expect(received[0]?.metadata).toMatchObject({ topic: 't', messageId: 'm-1', timestamp });
    expect(ack).toHaveBeenCalledOnce();
    await h.broker.disconnect();
  });

  it('never calls the handler for a batch that is entirely undecodable', async () => {
    const h = harness();
    await h.broker.connect();
    const handler = vi.fn();
    await h.broker.subscribeBatch('t', handler);
    const bad = [delivery('not-json'), delivery('{oops')];
    for (const { msg } of bad) h.opens[0]!.deliver(msg);
    await h.advance(1000);
    await flush();

    expect(handler).not.toHaveBeenCalled();
    expect(bad.every(({ nack }) => nack.mock.calls.length === 1)).toBe(true);
    await h.broker.disconnect();
  });

  it('NACKs a non-retryable failure whose dead-letter forward fails', async () => {
    const h = harness({ deadLetterTopic: 'dead', consumerRetry: { isRetryable: () => false } });
    await h.broker.connect();
    await h.broker.subscribeBatch('t', () => {
      throw new Error('not retryable');
    });
    vi.mocked(h.transport.publish).mockRejectedValueOnce(new Error('dead topic down'));
    const { msg, ack, nack } = delivery('{"n":1}');
    h.opens[0]!.deliver(msg);
    await h.advance(1000);
    await flush();

    expect(nack).toHaveBeenCalledOnce();
    expect(ack).not.toHaveBeenCalled();
    await h.broker.disconnect();
  });

  it('gives the message back when the subscription ends while a dead-letter forward is pending', async () => {
    const h = harness({ deadLetterTopic: 'dead', consumerRetry: { isRetryable: () => false } });
    await h.broker.connect();
    const subscription = await h.broker.subscribeBatch('t', () => {
      throw new Error('not retryable');
    });
    vi.mocked(h.transport.publish).mockReturnValueOnce(new Promise<void>(() => {}));
    const { msg, ack, nack } = delivery('{"n":1}');
    h.opens[0]!.deliver(msg);
    await h.advance(1000);
    await flush();

    // The wait for the forward ends five seconds later, and with it the forward.
    const ending = subscription.unsubscribe();
    await h.advance(6_000);
    await ending;
    expect(ack).not.toHaveBeenCalled();
    expect(nack).toHaveBeenCalledOnce();
    await h.broker.disconnect();
  });

  it('gives the message back when the batch handler outlasts the end of its subscription', async () => {
    const h = harness();
    await h.broker.connect();
    const running = Promise.withResolvers<void>();
    const subscription = await h.broker.subscribeBatch('t', () => running.promise);
    const { msg, ack, nack } = delivery('{"n":1}');
    h.opens[0]!.deliver(msg);
    await h.advance(1000);
    await flush();

    const ending = subscription.unsubscribe();
    await h.advance(6_000);
    await ending;
    expect(nack).toHaveBeenCalledOnce();
    running.resolve();
    await flush();
    expect(ack).not.toHaveBeenCalled();
    expect(nack).toHaveBeenCalledOnce();
    await h.broker.disconnect();
  });
});

describe('GcpPubSubBroker.subscribeBatch stream recovery', () => {
  it('re-opens after a closure, reporting it once, and ignores the superseded stream', async () => {
    const h = harness({ consumerRetry: false });
    await h.broker.connect();
    const received: unknown[] = [];
    await h.broker.subscribeBatch('t', (messages) => {
      received.push(...messages.map((item) => item.message));
    });
    const first = h.opens[0]!;
    first.options?.onClosed?.({ code: 14 });
    first.options?.onClosed?.({ code: 14 });
    expect(h.logger.warn.mock.calls).toEqual([
      ['Pub/Sub batch subscription stream closed; re-opening'],
    ]);

    await h.advance(1000);
    expect(h.opens).toHaveLength(2);
    expect(first.close).toHaveBeenCalledOnce();
    expect(h.logger.warn).toHaveBeenLastCalledWith('Pub/Sub batch subscription stream recovered');
    // The old stream's late closure and late delivery belong to a superseded
    // generation: no recovery, no settlement.
    first.options?.onClosed?.(undefined);
    const stale = delivery('{"n":0}');
    first.deliver(stale.msg);
    await h.advance(1000);
    await flush();
    expect(received).toEqual([]);
    const fresh = delivery('{"n":1}');
    h.opens[1]!.deliver(fresh.msg);
    await h.advance(1000);
    await flush();

    expect(received).toEqual([{ n: 1 }]);
    expect(fresh.ack).toHaveBeenCalledOnce();
    expect(stale.ack).not.toHaveBeenCalled();
    expect(stale.nack).not.toHaveBeenCalled();
    expect(h.timerCount()).toBe(0);
    await h.broker.disconnect();
  });

  it('backs off 1, 2, 5, 10, then 30 seconds while re-opening fails', async () => {
    const h = harness({ consumerRetry: false });
    await h.broker.connect();
    await h.broker.subscribeBatch('t', () => {});
    h.opens[0]!.options?.onClosed?.(undefined);
    const open = vi.mocked(h.transport.open);
    open.mockRejectedValue(new Error('unavailable'));

    for (const delay of [1000, 2000, 5000, 10000, 30000, 30000]) {
      const calls = open.mock.calls.length;
      await h.advance(delay - 1);
      expect(open).toHaveBeenCalledTimes(calls);
      await h.advance(1);
      expect(open).toHaveBeenCalledTimes(calls + 1);
    }
    recordingOpen(h);
    await h.advance(30000);
    expect(h.logger.warn).toHaveBeenLastCalledWith('Pub/Sub batch subscription stream recovered');
    await h.broker.disconnect();
    expect(h.timerCount()).toBe(0);
  });

  it('a replacement that closes while opening waits for its disposal before the next attempt', async () => {
    const h = harness({ consumerRetry: false });
    await h.broker.connect();
    await h.broker.subscribeBatch('t', () => {});
    const held = Promise.withResolvers<void>();
    const close = vi.fn(() => held.promise);
    vi.mocked(h.transport.open).mockImplementationOnce((_topic, _name, _deliver, options) => {
      options?.onClosed?.(undefined);
      return Promise.resolve({ close, created: true });
    });
    h.opens[0]!.options?.onClosed?.(undefined);

    await h.advance(1000);
    expect(close).toHaveBeenCalledOnce();
    await h.advance(30000);
    // No new attempt starts while the failed replacement is still closing.
    expect(h.transport.open).toHaveBeenCalledTimes(2);
    held.resolve();
    await flushCloud();
    await h.advance(2000);

    expect(h.transport.open).toHaveBeenCalledTimes(3);
    expect(h.logger.warn).toHaveBeenLastCalledWith('Pub/Sub batch subscription stream recovered');
    await h.broker.disconnect();
    expect(h.timerCount()).toBe(0);
  });

  it.each(['unsubscribe', 'disconnect'] as const)(
    'cancels a pending recovery on %s',
    async (kind) => {
      const h = harness({ consumerRetry: false });
      await h.broker.connect();
      const subscription = await h.broker.subscribeBatch('t', () => {});
      h.opens[0]!.options?.onClosed?.(undefined);
      expect(h.timerCount()).toBe(1);

      await (kind === 'unsubscribe' ? subscription.unsubscribe() : h.broker.disconnect());
      expect(h.timerCount()).toBe(0);
      await h.advance(60000);
      expect(h.transport.open).toHaveBeenCalledOnce();
      await h.broker.disconnect();
    },
  );

  it.each([
    ['shared', false],
    ['fan-out', true],
  ] as const)('closes a %s replacement that opens after unsubscribe', async (_label, fanOut) => {
    const h = harness({ consumerRetry: false });
    await h.broker.connect();
    const subscription = await h.broker.subscribeBatch(
      't',
      () => {},
      fanOut ? { fanOut: true } : {},
    );
    h.opens[0]!.options?.onClosed?.(undefined);
    const pending = Promise.withResolvers<{ close: () => Promise<void>; created: boolean }>();
    vi.mocked(h.transport.open).mockReturnValueOnce(pending.promise);
    await h.advance(1000);

    await subscription.unsubscribe();
    const deletes = vi.mocked(h.transport.deleteSubscription).mock.calls.length;
    const close = vi.fn(() => Promise.resolve());
    pending.resolve({ close, created: true });
    await flushCloud();

    expect(close).toHaveBeenCalledOnce();
    expect(vi.mocked(h.transport.deleteSubscription).mock.calls.length).toBe(
      deletes + (fanOut ? 1 : 0),
    );
    expect(h.timerCount()).toBe(0);
    await h.broker.disconnect();
  });

  it('abandons recovery when unsubscribed while the old stream is still closing', async () => {
    const h = harness({ consumerRetry: false });
    await h.broker.connect();
    const subscription = await h.broker.subscribeBatch('t', () => {});
    const held = Promise.withResolvers<void>();
    vi.mocked(h.opens[0]!.close).mockReturnValueOnce(held.promise);
    h.opens[0]!.options?.onClosed?.(undefined);
    await h.advance(1000);

    await subscription.unsubscribe();
    held.resolve();
    await flushCloud();
    await h.advance(60000);

    expect(h.transport.open).toHaveBeenCalledOnce();
    expect(h.timerCount()).toBe(0);
    await h.broker.disconnect();
  });
});

describe('GcpPubSubBroker reply inbox deliveries', () => {
  it('reports and NACKs an undecodable reply, and ignores a reply after the inbox closes', async () => {
    const h = harness();
    await h.broker.connect();
    const outcome = h.broker
      .request('svc', { q: 1 }, { timeoutMs: 1000 })
      .then(() => 'replied')
      .catch((error: unknown) => (error as Error).name);
    await flushCloud();
    const inbox = h.opens.find((opened) => opened.name.startsWith('rr-inbox-'));
    if (inbox === undefined) throw new Error('the reply inbox was never opened');

    const bad = delivery('not-json');
    inbox.deliver(bad.msg);
    await flushCloud();
    expect(bad.nack).toHaveBeenCalledOnce();
    expect(h.logger.error).toHaveBeenCalledWith(
      expect.stringContaining('Pub/Sub reply deserialization error'),
    );

    await h.advance(1000);
    expect(await outcome).toBe('RequestTimeoutError');
    await h.broker.disconnect();
    const late = delivery('{}');
    inbox.deliver(late.msg);
    await flushCloud();
    expect(late.ack).not.toHaveBeenCalled();
    expect(late.nack).not.toHaveBeenCalled();
  });
});
