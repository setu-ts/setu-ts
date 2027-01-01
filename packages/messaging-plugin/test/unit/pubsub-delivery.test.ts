/** How the Pub/Sub broker hands out, settles and gives back the messages of its streams. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BackendOutcomeUnknownError, BackendUnavailableError } from '@setu-ts/common';
import {
  GcpPubSubBroker,
  IntegrationEventRejectedError,
  MessagingPlugin,
} from '../../src/index.ts';
import { adaptPubSubModule } from '../../src/brokers/pubsub-broker.ts';
import type { PubSubOptions } from '../../src/index.ts';
import { classifyPublishFailure } from '../../src/brokers/pubsub-faults.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { clockRuntime } from '../fixtures/clock-runtime.ts';
import { flushCloud, pubSubTransport } from '../fixtures/cloud-transports.ts';

let fake: ReturnType<typeof pubSubTransport>;
let clock: ReturnType<typeof clockRuntime>;
let broker: GcpPubSubBroker;
let settled: string[];
const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn() };
const lines = (): string[] =>
  [log.error, log.warn, log.info]
    .flatMap(({ mock }) => mock.calls.map(([line]) => String(line)))
    // Every start without a dead-letter topic says so.
    .filter((line) => !line.includes('until deadLetterTopic is set'));

async function start(options: Partial<PubSubOptions> = {}): Promise<void> {
  broker = new GcpPubSubBroker(clock.runtime, new JsonSerializer(), {
    client: fake.transport,
    logger: log,
    ...options,
  });
  await broker.connect();
}
/** Delivers messages on one opened stream, and records how each is settled. */
async function deliver(
  payloads: readonly unknown[],
  { open = -1, ...extra }: { open?: number; orderingKey?: string } = {},
): Promise<void> {
  for (const payload of payloads) {
    const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
    fake.opens.at(open)!.deliver({
      payload: text,
      messageId: text,
      ack: () => void settled.push(`ack ${text}`),
      nack: () => void settled.push(`nack ${text}`),
      ...extra,
    });
  }
  await flushCloud();
}

beforeEach(() => {
  vi.resetAllMocks();
  fake = pubSubTransport();
  clock = clockRuntime();
  settled = [];
});
afterEach(async () => {
  await clock.finish(broker.disconnect());
  expect(clock.timerCount()).toBe(0);
});

describe('concurrency', () => {
  it.each([
    [undefined, 32],
    [1, 1],
    [4, 4],
  ])('%s runs %i handlers at once and tells the client to hold as many', async (value, most) => {
    await start(value === undefined ? {} : { concurrency: value });
    let running = 0;
    let highest = 0;
    const gates: (() => void)[] = [];
    const seen: unknown[] = [];
    await broker.subscribe('t', async (n) => {
      seen.push(n);
      highest = Math.max(highest, ++running);
      await new Promise<void>((resolve) => gates.push(resolve));
      running--;
    });
    expect(fake.opens[0]!.options?.maxMessages).toBe(most);
    const numbers = Array.from({ length: most + 3 }, (_, n) => n);
    await deliver(numbers);
    expect(running).toBe(most);
    while (gates.length > 0) {
      gates.shift()!();
      await flushCloud();
    }
    expect(highest).toBe(most);
    expect(seen).toEqual(numbers);
    expect(settled).toEqual(numbers.map((n) => `ack ${n}`));
  });

  it('is not taken up by the messages of one ordering key that wait for each other', async () => {
    // Only a transport built by the adapter knows that its messages are ordered.
    const ordered = adaptPubSubModule(
      { PubSub: class {} } as unknown as Parameters<typeof adaptPubSubModule>[0],
      { projectId: 'p', enableMessageOrdering: true },
    );
    await start({ concurrency: 2, client: { ...ordered, ...fake.transport } });
    const gate = Promise.withResolvers<void>();
    const seen: unknown[] = [];
    await broker.subscribe('t', async (n) => {
      seen.push(n);
      if (n === 1) await gate.promise;
    });
    await deliver([1, 2, 3], { orderingKey: 'a' });
    await deliver([4, 5], { orderingKey: 'b' });
    expect(seen).toEqual([1, 4, 5]);
    gate.resolve();
    await flushCloud();
    expect(seen).toEqual([1, 4, 5, 2, 3]);
  });

  it.each([0, -1, 1.5, Number.NaN, '4', null])(
    'refuses %j before anything starts',
    async (value) => {
      await start();
      const concurrency = value as number;
      expect(
        () => new GcpPubSubBroker(clock.runtime, new JsonSerializer(), { concurrency }),
      ).toThrow(RangeError);
      expect(() => MessagingPlugin({ broker: 'pubsub', projectId: 'p', concurrency })).toThrow(
        RangeError,
      );
    },
  );
});

describe('a message no further attempt can help', () => {
  const rejected = new IntegrationEventRejectedError({
    reason: 'parse',
    topic: 't',
    expectedType: 'e',
    expectedVersion: 1,
    detail: 'invalid',
  });

  it('is stored in the dead-letter topic at once, bytes and attributes unchanged', async () => {
    await start({ deadLetterTopic: 'dead' });
    await broker.subscribe('t', () => {
      throw rejected;
    });
    await deliver(['1', '{unreadable']);
    expect(settled).toEqual(['ack 1', 'ack {unreadable']);
    const copies = vi.mocked(fake.transport.publish).mock.calls;
    expect(copies.map(([topic]) => topic)).toEqual(['dead', 'dead']);
    expect(copies.map(([, bytes]) => new TextDecoder().decode(bytes as Uint8Array))).toEqual([
      '1',
      '{unreadable',
    ]);
    expect(copies[0]![2]).toEqual({ 'setu-dead-letter-reason': 'not-retryable' });
  });

  it.each([
    ['refused', () => Promise.reject(new Error('NOT_FOUND'))],
    ['never answered', () => new Promise<never>(() => {})],
  ])('is given back when the copy is %s', async (_label, publish) => {
    await start({ deadLetterTopic: 'dead' });
    await broker.subscribe('t', () => {
      throw rejected;
    });
    vi.mocked(fake.transport.publish).mockImplementation(publish);
    await deliver(['1']);
    await clock.advance(15_001);
    expect(settled).toEqual(['nack 1']);
  });

  it('is given back without a dead-letter topic', async () => {
    await start();
    await broker.subscribe('t', () => {});
    await deliver(['{unreadable']);
    expect(settled).toEqual(['nack {unreadable']);
  });

  it('takes only itself out of a batch', async () => {
    await start({ deadLetterTopic: 'dead' });
    const batches: unknown[] = [];
    await broker.subscribeBatch('t', (batch) => void batches.push(batch.map((m) => m.message)), {
      maxSize: 3,
    });
    await deliver(['1', '{unreadable', '3']);
    expect(batches).toEqual([[1, 3]]);
    expect(settled.toSorted()).toEqual(['ack 1', 'ack 3', 'ack {unreadable']);
  });
});

it('keeps settling when one message cannot be settled', async () => {
  await start();
  const seen: unknown[] = [];
  await broker.subscribe('t', (n) => void seen.push(n));
  fake.opens[0]!.deliver({
    payload: '1',
    messageId: '1',
    ack: () => {
      throw new Error('stream is gone');
    },
    nack: () => {},
  });
  await deliver([2]);
  expect(seen).toEqual([1, 2]);
  expect(settled).toEqual(['ack 2']);
  expect(lines()).toHaveLength(1);
});

describe('stopping', () => {
  it('refuses a subscription while it closes', async () => {
    await start();
    const gate = Promise.withResolvers<void>();
    await broker.subscribe('t', () => gate.promise);
    await deliver([1]);
    const closing = broker.disconnect();
    await flushCloud();
    await expect(broker.subscribe('late', () => {})).rejects.toThrow('while subscribing');
    expect(fake.opens).toHaveLength(1);
    gate.resolve();
    await clock.finish(closing);
    await broker.connect();
    await broker.subscribe('late', () => {});
    expect(fake.opens).toHaveLength(2);
  });

  it('waits for running handlers and gives back what waits for a slot or arrives late', async () => {
    await start({ concurrency: 1 });
    const gate = Promise.withResolvers<void>();
    const seen: unknown[] = [];
    await broker.subscribe('t', async (n) => {
      seen.push(n);
      await gate.promise;
    });
    await deliver([1, 2]);
    let left: number | undefined;
    const drained = broker.drainHandlers('shared', 5_000).then((count) => (left = count));
    await deliver([3]);
    expect(settled).toEqual(['nack 2', 'nack 3']);
    expect(left).toBeUndefined();
    // The client holds the running message for as long as the wait lasts, and longer.
    expect(fake.opens[0]!.close).toHaveBeenCalledExactlyOnceWith({ timeoutMs: 7_000 });
    gate.resolve();
    await clock.finish(drained);
    expect(left).toBe(0);
    expect(seen).toEqual([1]);
    expect(settled.at(-1)).toBe('ack 1');
  });

  it('gives a half-collected batch back', async () => {
    await start();
    const handler = vi.fn();
    await broker.subscribeBatch('t', handler, { maxSize: 5, maxWaitMs: 60_000 });
    await deliver([1, 2]);
    await clock.finish(broker.drainHandlers('shared', 5_000));
    expect(settled).toEqual(['nack 1', 'nack 2']);
    expect(handler).not.toHaveBeenCalled();
  });

  it('gives a hung message back when it closes, and ignores the late result', async () => {
    await start();
    const gate = Promise.withResolvers<void>();
    await broker.subscribe('t', () => gate.promise);
    await deliver([1]);
    await clock.finish(broker.disconnect(), 6_000);
    expect(settled).toEqual(['nack 1']);
    gate.resolve();
    await flushCloud();
    expect(settled).toEqual(['nack 1']);
  });

  it('lets a handler end its own subscription, and settles its message once', async () => {
    await start();
    let ended = false;
    const subscription = await broker.subscribe('t', async () => {
      await subscription.unsubscribe();
      ended = true;
    });
    await deliver([1]);
    await clock.advance(7_000);
    expect(ended).toBe(true);
    expect(settled).toEqual(['ack 1']);
  });
});

describe('a stream that closes', () => {
  it('is opened again; a late result of the old stream settles nothing', async () => {
    await start();
    const gate = Promise.withResolvers<void>();
    const seen: unknown[] = [];
    await broker.subscribe('t', async (n) => {
      seen.push(n);
      if (n === 1) await gate.promise;
    });
    await deliver([1]);
    fake.opens[0]!.options!.onClosed!(new Error('stream closed'));
    gate.resolve();
    await flushCloud();
    expect(settled).toEqual([]);
    await clock.advance(1_000);
    expect(fake.opens).toHaveLength(2);
    await deliver([2], { open: 0 });
    await deliver([3]);
    expect(seen).toEqual([1, 3]);
    expect(settled).toEqual(['ack 3']);
    expect(lines()).toEqual([
      expect.stringContaining('stream closed; re-opening'),
      expect.stringContaining('stream recovered'),
    ]);
  });

  it('waits longer after each failed attempt, and reports the outage once', async () => {
    await start();
    await broker.subscribe('t', () => {});
    const at: number[] = [];
    vi.mocked(fake.transport.open).mockImplementation(() => {
      at.push(clock.runtime.now());
      return Promise.reject(new Error('UNAVAILABLE'));
    });
    fake.opens[0]!.options!.onClosed!(new Error('stream closed'));
    await clock.advance(90_000);
    expect(at.map((time, index) => time - (at[index - 1] ?? 0))).toEqual([
      1_000, 2_000, 5_000, 10_000, 30_000, 30_000,
    ]);
    expect(lines()).toHaveLength(1);
  });
});

describe('the reply inbox', () => {
  const inboxes = (): string[] =>
    fake.opens.map(({ name }) => name).filter((name) => name.includes('inbox'));

  it('expires by itself and is opened again when it closes', async () => {
    await start();
    const reply = broker.request('rpc', 1, { timeoutMs: 5_000 });
    reply.catch(() => {});
    await flushCloud();
    expect(inboxes()).toHaveLength(1);
    const inbox = fake.opens.find(({ name }) => name.includes('inbox'))!;
    expect(inbox.options?.create).toMatchObject({ expirationTtlSeconds: 86_400 });
    inbox.options!.onClosed!(new Error('stream closed'));
    await clock.advance(1_000);
    expect(inboxes()).toHaveLength(2);
    expect(inboxes()[1]).toBe(inboxes()[0]);
    await clock.advance(5_000);
    await expect(reply).rejects.toThrow();
  });
});

describe('a publish that fails', () => {
  it.each<[string, unknown, unknown]>([
    ['UNAVAILABLE', Object.assign(new Error('x'), { code: 14 }), BackendOutcomeUnknownError],
    ['DEADLINE_EXCEEDED', Object.assign(new Error('x'), { code: 4 }), BackendOutcomeUnknownError],
    [
      'no connection',
      Object.assign(new Error('x'), { code: 'ECONNREFUSED' }),
      BackendUnavailableError,
    ],
  ])('with %s is an outage', async (_label, cause, type) => {
    await start();
    vi.mocked(fake.transport.publish).mockRejectedValue(cause);
    await expect(broker.publish('t', 1)).rejects.toThrow(type as new () => Error);
  });

  it.each([Object.assign(new Error('NOT_FOUND'), { code: 5 }), 'text', null, undefined])(
    'for another reason keeps its error: %s',
    async (cause) => {
      await start();
      expect(classifyPublishFailure(cause)).toBe(cause);
    },
  );
});
