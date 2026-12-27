/** One table of wrong arguments, run through every entry of a broker and of each wrapper. */
import { describe, expect, it } from 'vitest';
import type { IMessageBroker } from '@setu-ts/common';
import { asBrokerAdapter } from '../../src/brokers/custom-adapter.ts';
import type { MessageBrokerAdapter } from '../../src/brokers/message-broker.ts';
import { describeValueKind } from '@setu-ts/common';
import { PipelinedBroker } from '../../src/pipeline/pipelined-broker.ts';
import { TracedBroker } from '../../src/tracing/traced-broker.ts';
import { FAN_OUT_ARMS, fanOutPair } from '../fixtures/fan-out-backends.ts';
import { recordingTelemetry } from '../fixtures/outbox.ts';

const handler = (): void => {};
/** Segments a broker does not read as a wildcard, and so refuses to subscribe to. */
const WILDCARDS_REFUSED: Record<(typeof FAN_OUT_ARMS)[number], readonly string[]> = {
  memory: ['orders.*', '>', '#'],
  'redis-streams': ['orders.*', '>', '#'],
  rabbitmq: ['orders.>'],
  nats: ['orders.#'],
  kafka: ['orders.*', '>', '#'],
  pubsub: ['orders.*', '>', '#'],
  'service-bus': ['orders.*', '>', '#'],
};

function wrongCalls(broker: MessageBrokerAdapter): [string, () => Promise<unknown>, string][] {
  const calls: [string, () => Promise<unknown>, string][] = [];
  for (const topic of [undefined, null, '', 42] as unknown as string[]) {
    const label = String(topic === '' ? "''" : topic);
    const message = `A message topic must be non-blank text; received ${describeValueKind(topic)}`;
    calls.push(
      [`publish(${label})`, () => broker.publish(topic, 1), message],
      [`publishWithHeaders(${label})`, () => broker.publishWithHeaders(topic, 1, {}), message],
      [`subscribe(${label})`, () => broker.subscribe(topic, handler), message],
      [
        `subscribeWithHeaders(${label})`,
        () => broker.subscribeWithHeaders(topic, handler),
        message,
      ],
      [`subscribeBatch(${label})`, () => broker.subscribeBatch!(topic, handler), message],
      [`request(${label})`, () => broker.request(topic, 1), message],
      [`requestWithHeaders(${label})`, () => broker.requestWithHeaders(topic, 1, {}), message],
      [`respond(${label})`, () => broker.respond(topic, handler), message],
    );
  }
  for (const wrong of [undefined, null, 'x', {}] as unknown as (() => void)[]) {
    const label = JSON.stringify(wrong) ?? 'undefined';
    const message = `A message handler must be a function; received ${describeValueKind(wrong)}`;
    calls.push(
      [`subscribe(t, ${label})`, () => broker.subscribe('t', wrong), message],
      [`subscribeWithHeaders(t, ${label})`, () => broker.subscribeWithHeaders('t', wrong), message],
      [`subscribeBatch(t, ${label})`, () => broker.subscribeBatch!('t', wrong), message],
      [`respond(t, ${label})`, () => broker.respond('t', wrong), message],
    );
  }
  return calls;
}

/** A custom broker that records every call that reaches it. */
function recordingBroker(): { instance: IMessageBroker; calls: string[] } {
  const calls: string[] = [];
  const record =
    (name: string) =>
    (...args: unknown[]): Promise<never> => {
      calls.push(`${name}(${String(args[0])})`);
      return Promise.resolve({ unsubscribe: () => Promise.resolve() } as never);
    };
  const instance = {
    connect: () => Promise.resolve(),
    disconnect: () => Promise.resolve(),
    publish: record('publish'),
    subscribe: record('subscribe'),
    subscribeBatch: record('subscribeBatch'),
    request: record('request'),
    respond: record('respond'),
  } as unknown as IMessageBroker;
  return { instance, calls };
}

const wrappers: [string, (broker: MessageBrokerAdapter) => MessageBrokerAdapter][] = [
  ['bare', (broker) => broker],
  ['traced', (broker) => new TracedBroker(broker, recordingTelemetry(), 'test')],
  ['piped', (broker) => new PipelinedBroker(broker, [])],
  [
    'traced and piped',
    (broker) => new PipelinedBroker(new TracedBroker(broker, recordingTelemetry(), 'test'), []),
  ],
];

describe.each(wrappers)('wrong arguments, %s', (_name, wrap) => {
  it.each(FAN_OUT_ARMS)('are refused by %s, and leave nothing behind', async (arm) => {
    const h = await fanOutPair(arm);
    const broker = wrap(h.brokers[0]);
    try {
      for (const [label, call, message] of wrongCalls(broker)) {
        await expect(call(), label).rejects.toThrow(new TypeError(message));
      }
      for (const value of [undefined, handler, Symbol('x')]) {
        await expect(broker.publish('t', value)).rejects.toThrow(/must serialize to text/);
      }
      for (const topic of WILDCARDS_REFUSED[arm]) {
        for (const call of [
          () => broker.subscribe(topic, handler),
          () => broker.subscribeBatch!(topic, handler),
          () => broker.respond(topic, handler),
        ]) {
          await expect(call(), topic).rejects.toThrow(/wildcard/);
        }
      }
      // Nothing was registered: a queue-less subscriber on `t` is still the first.
      const seen: unknown[] = [];
      await broker.subscribe('t', (message) => void seen.push(message));
      await broker.publish('t', null);
      await h.tick();
      expect(seen).toEqual([null]);
    } finally {
      await h.close();
    }
  });

  it('never reach a custom broker', async () => {
    const { instance, calls } = recordingBroker();
    const broker = wrap(asBrokerAdapter(instance));
    for (const [label, call, message] of wrongCalls(broker)) {
      await expect(call(), label).rejects.toThrow(new TypeError(message));
    }
    expect(calls).toEqual([]);
    await broker.subscribe('orders.*', handler);
    expect(calls).toEqual(['subscribe(orders.*)']);
  });
});
