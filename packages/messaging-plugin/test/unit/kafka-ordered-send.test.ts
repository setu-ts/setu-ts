/**
 * Kafka keeps the publish order of one ordering key: one send at a time per
 * topic and key, with what is published meanwhile together in the next one.
 *
 * @module
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BackendUnavailableError } from '@setu-ts/common';
import type { IRuntimeServices, TimerHandle } from '@setu-ts/common';
import { KafkaBroker } from '../../src/brokers/kafka-broker.ts';
import { MAX_GROUP_BYTES, MAX_GROUP_MESSAGES } from '../../src/brokers/kafka-ordered-sender.ts';
import { PublishTimeoutError } from '../../src/errors.ts';
import type { KafkaOptions } from '../../src/interfaces/index.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { FakeKafkaFactory } from '../fixtures/fake-kafkajs-client.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

/** One `producer.send()` call, held until the test answers it. */
interface Sent {
  readonly topic: string;
  readonly values: unknown[];
  readonly key: string | undefined;
  readonly context: unknown;
  readonly answer: () => void;
  readonly refuse: (error: Error) => void;
}

const context = new AsyncLocalStorage<string>();

async function setup(options: KafkaOptions = {}) {
  const factory = new FakeKafkaFactory();
  const producer = factory.producer();
  const sent: Sent[] = [];
  producer.send = ({ topic, messages }) => {
    const answer = Promise.withResolvers<void>();
    sent.push({
      topic,
      values: messages.map((message) => JSON.parse(message.value)),
      key: (messages[0] as { key?: string }).key,
      context: context.getStore(),
      answer: answer.resolve,
      refuse: answer.reject,
    });
    return answer.promise;
  };
  factory.producer = () => producer;
  const runtime = {
    ...createFakeRuntime(),
    hrtime: () => performance.now(),
    setTimeout: (fn: () => void, ms: number): TimerHandle => setTimeout(fn, ms),
    clearTimeout: (handle: TimerHandle): void => clearTimeout(handle as number),
  } as IRuntimeServices;
  const broker = new KafkaBroker(runtime, new JsonSerializer(), { ...options, client: factory });
  await broker.connect();
  const outcomes: Record<string, unknown> = {};
  /** Publishes without waiting and records how it ends; `null` is no key. */
  const publish = (value: string, key: string | null = 'k', topic = 't'): void => {
    broker.publish(topic, value, key === null ? {} : { orderingKey: key }).then(
      () => (outcomes[value] = 'sent'),
      (error: unknown) => (outcomes[value] = error),
    );
  };
  return { broker, factory, producer, sent, outcomes, publish };
}

const flush = (): Promise<unknown> => vi.advanceTimersByTimeAsync(0);
const refusal = (type: string): Error => Object.assign(new Error(type), { type });

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('Kafka publishes with an ordering key', () => {
  it('sends what is published during a send together in the next one, in call order', async () => {
    const { sent, outcomes, publish } = await setup();
    for (const value of ['1', '2', '3']) publish(value);
    await flush();
    expect(sent.map((send) => send.values)).toEqual([['1']]);
    publish('4');
    await flush();
    sent[0]!.answer();
    await flush();
    expect(sent.map((send) => send.values)).toEqual([['1'], ['2', '3', '4']]);
    expect(sent[1]!.key).toBe('k');
    expect(outcomes).toEqual({ 1: 'sent' });
    sent[1]!.answer();
    await flush();
    publish('5');
    await flush();
    expect(sent.at(-1)!.values).toEqual(['5']);
  });

  it('never holds back another key, another topic or a publish without a key', async () => {
    const { sent, publish } = await setup();
    publish('stuck');
    publish('other key', 'k2');
    publish('other topic', 'k', 't2');
    publish('no key 1', null);
    publish('no key 2', null);
    await flush();
    expect(sent.map(({ values, key, topic }) => [values, key, topic])).toEqual([
      [['stuck'], 'k', 't'],
      [['other key'], 'k2', 't'],
      [['other topic'], 'k', 't2'],
      [['no key 1'], undefined, 't'],
      [['no key 2'], undefined, 't'],
    ]);
  });

  it('caps a send at the message count and at the bytes, one larger message alone', async () => {
    const { sent, publish } = await setup();
    publish('first');
    for (let n = 0; n <= MAX_GROUP_MESSAGES; n++) publish(`m${n}`);
    const large = 'x'.repeat(MAX_GROUP_BYTES + 1);
    const half = 'y'.repeat(MAX_GROUP_BYTES / 2);
    for (const value of [large, half, `${half}2`, 'last']) publish(value);
    for (let n = 0; n < 6; n++) {
      await flush();
      sent[n]?.answer();
    }
    await flush();
    expect(sent.map((send) => send.values.length)).toEqual([1, MAX_GROUP_MESSAGES, 1, 1, 1, 2]);
    expect(sent[3]!.values).toEqual([large]);
  });

  for (const type of [
    'MESSAGE_TOO_LARGE',
    'RECORD_LIST_TOO_LARGE',
    'INVALID_RECORD',
    'INVALID_TIMESTAMP',
  ]) {
    it(`after ${type} sends the group one by one, so only the bad message fails`, async () => {
      const { sent, outcomes, publish } = await setup();
      for (const value of ['1', 'good', 'bad', 'good 2']) publish(value);
      await flush();
      sent[0]!.answer();
      await flush();
      // As kafkajs reports it: the answer wrapped in its retry error.
      sent[1]!.refuse(Object.assign(new Error('retry'), { cause: refusal(type) }));
      await flush();
      sent[2]!.answer();
      await flush();
      const bad = refusal(type);
      sent[3]!.refuse(bad);
      await flush();
      sent[4]!.answer();
      await flush();
      expect(sent.slice(2).map((send) => send.values)).toEqual([['good'], ['bad'], ['good 2']]);
      expect(outcomes).toEqual({ 1: 'sent', good: 'sent', bad, 'good 2': 'sent' });
    });
  }

  it('refuses a message with no serialized form alone, before it joins a group', async () => {
    const { broker, sent, outcomes, publish } = await setup();
    publish('1');
    publish('2');
    const refused = expect(broker.publish('t', undefined, { orderingKey: 'k' })).rejects.toThrow(
      new TypeError(
        'The message published to "t" has no serialized form (it is undefined, a function or a symbol)',
      ),
    );
    publish('3');
    await flush();
    await refused;
    sent[0]!.answer();
    await flush();
    sent[1]!.answer();
    await flush();
    expect(sent.map((send) => send.values)).toEqual([['1'], ['2', '3']]);
    expect(outcomes).toEqual({ 1: 'sent', 2: 'sent', 3: 'sent' });
  });

  it('gives any other failure to every caller of the group, and sends nothing again', async () => {
    const { sent, outcomes, publish } = await setup();
    for (const value of ['1', '2', '3']) publish(value);
    await flush();
    sent[0]!.answer();
    await flush();
    const outage = new Error('no leader');
    sent[1]!.refuse(outage);
    await flush();
    expect(sent).toHaveLength(2);
    expect(outcomes).toEqual({ 1: 'sent', 2: outage, 3: outage });
    publish('4');
    await flush();
    expect(sent.at(-1)!.values).toEqual(['4']);
  });

  it('ends a publish at its bound: 504 once sent, 503 and never sent while waiting', async () => {
    const { sent, outcomes, publish } = await setup({ publishTimeoutMs: 100 });
    publish('sent');
    await flush();
    await vi.advanceTimersByTimeAsync(60);
    publish('waits');
    publish('waits too');
    await vi.advanceTimersByTimeAsync(40);
    expect(outcomes['sent']).toBeInstanceOf(PublishTimeoutError);
    expect(outcomes['waits']).toBeUndefined();
    await vi.advanceTimersByTimeAsync(60);
    expect(outcomes['waits']).toBeInstanceOf(BackendUnavailableError);
    expect(outcomes['waits too']).toBeInstanceOf(BackendUnavailableError);

    // kafkajs still works on the first send; the next one waits for it.
    publish('next');
    await flush();
    expect(sent).toHaveLength(1);
    sent[0]!.answer();
    await flush();
    expect(sent.at(-1)!.values).toEqual(['next']);
    sent[1]!.answer();
    await flush();
    expect(outcomes['next']).toBe('sent');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('makes a shared send in the context of its first waiting caller', async () => {
    const { sent, publish } = await setup();
    for (const value of ['1', '2', '3']) context.run(`trace ${value}`, () => publish(value));
    await flush();
    sent[0]!.answer();
    await flush();
    expect(sent.map((send) => send.context)).toEqual(['trace 1', 'trace 2']);
  });
});

describe('Kafka shutdown with keyed publishes waiting', () => {
  it('sends what waits before it closes the producer', async () => {
    const { broker, producer, sent, outcomes, publish } = await setup();
    publish('1');
    publish('2');
    await flush();
    const closing = broker.disconnect();
    await flush();
    await expect(broker.publish('t', 'late')).rejects.toThrow('KafkaBroker is not connected');
    sent[0]!.answer();
    await flush();
    expect(producer.calls.some((call) => call.method === 'disconnect')).toBe(false);
    sent[1]!.answer();
    await closing;
    expect(outcomes).toEqual({ 1: 'sent', 2: 'sent' });
    expect(producer.calls.filter((call) => call.method === 'disconnect')).toHaveLength(1);
  });

  it('with a stuck send, fails what waits as not sent at 5 s and ends within 10 s', async () => {
    const { broker, producer, sent, outcomes, publish } = await setup({ publishTimeoutMs: 0 });
    producer.disconnect = () => new Promise(() => {});
    publish('stuck');
    publish('waits');
    await flush();
    let closed = false;
    void broker.disconnect().then(() => (closed = true));
    await vi.advanceTimersByTimeAsync(4_999);
    expect(outcomes).toEqual({});
    await vi.advanceTimersByTimeAsync(1);
    expect(outcomes['waits']).toBeInstanceOf(BackendUnavailableError);
    expect(closed).toBe(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(closed).toBe(true);
    expect(sent).toHaveLength(1);
  });

  it('sends nothing more of a refused group once the wait is over', async () => {
    const { broker, sent, outcomes, publish } = await setup({ publishTimeoutMs: 0 });
    for (const value of ['1', '2', '3']) publish(value);
    await flush();
    sent[0]!.answer();
    await flush();
    const closing = broker.disconnect();
    await vi.advanceTimersByTimeAsync(5_000);
    sent[1]!.refuse(refusal('MESSAGE_TOO_LARGE'));
    await closing;
    await flush();
    expect(sent).toHaveLength(2);
    expect(outcomes['2']).toBeInstanceOf(BackendUnavailableError);
    expect(outcomes['3']).toBeInstanceOf(BackendUnavailableError);
  });

  it('still takes a publish from a handler that is finishing', async () => {
    const { broker, factory, sent, outcomes, publish } = await setup();
    await broker.subscribe('in', () => {}, { queue: 'g' });
    const consumer = factory.consumer({ groupId: 'g' });
    const disconnect = consumer.disconnect.bind(consumer);
    consumer.disconnect = async () => {
      // kafkajs waits for the running handler before a consumer disconnects.
      publish('from the handler');
      await flush();
      await disconnect();
    };
    const closing = broker.disconnect();
    await flush();
    sent[0]!.answer();
    await closing;
    expect(outcomes).toEqual({ 'from the handler': 'sent' });
  });

  it('answers a publish that meets the shutdown at any point as sent or as not connected', async () => {
    const outcomes = new Set<string>();
    for (let steps = 0; steps < 40; steps++) {
      const { broker, producer, sent } = await setup();
      let closedAt = Infinity;
      producer.disconnect = () => {
        closedAt = sent.length;
        return Promise.resolve();
      };
      const closing = broker.disconnect();
      for (let step = 0; step < steps; step++) await Promise.resolve();
      const outcome = broker.publish('t', 'late', { orderingKey: 'k' }).then(
        () => 'sent',
        (error: Error) => error.message,
      );
      await flush();
      for (const send of sent) send.answer();
      await closing;
      outcomes.add(await outcome);
      expect(sent.length).toBeLessThanOrEqual(closedAt);
    }
    expect([...outcomes].sort()).toEqual(['KafkaBroker is not connected', 'sent']);
  });
});
