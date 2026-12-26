/** Wrong arguments are refused before the queue binding or the tables are touched. */
import { describe, expect, it } from 'vitest';

import { WorkersBroker } from '../../../src/messaging/workers-broker.ts';
import { FakeQueueProducer } from '../../fakes.ts';
import { FakeBrokerRuntime } from '../../messaging-fakes.ts';

const handler = (): void => {};

describe('WorkersBroker arguments', () => {
  it('refuses a topic that is no text, a handler that is no function, and a wildcard', async () => {
    const producer = new FakeQueueProducer();
    const broker = new WorkersBroker(producer, new FakeBrokerRuntime());
    for (const topic of [undefined, null, '', 42] as unknown as string[]) {
      for (const call of [
        () => broker.publish(topic, 1),
        () => broker.subscribe(topic, handler),
        () => broker.subscribeBatch(topic, handler),
        () => broker.request(topic, 1),
        () => broker.respond(topic, handler),
      ]) {
        await expect(call()).rejects.toThrow(
          new TypeError('A message topic must be a non-empty string'),
        );
      }
    }
    for (const wrong of [undefined, null, 'x', {}] as unknown as (() => void)[]) {
      for (const call of [
        () => broker.subscribe('t', wrong),
        () => broker.subscribeBatch('t', wrong),
        () => broker.respond('t', wrong),
      ]) {
        await expect(call()).rejects.toThrow(new TypeError('A message handler must be a function'));
      }
    }
    for (const topic of ['orders.*', '>', 'a.#']) {
      for (const call of [
        () => broker.subscribe(topic, handler),
        () => broker.subscribeBatch(topic, handler),
        () => broker.respond(topic, handler),
      ]) {
        await expect(call()).rejects.toThrow(/does not support wildcard topics/);
      }
    }
    expect(producer.sends).toEqual([]);
  });

  it('refuses a message without a JSON form, and sends null', async () => {
    const producer = new FakeQueueProducer();
    const broker = new WorkersBroker(producer, new FakeBrokerRuntime());
    for (const message of [undefined, handler, Symbol('x')]) {
      await expect(broker.publish('t', message)).rejects.toThrow(/must serialize to text/);
    }
    expect(producer.sends).toEqual([]);
    await broker.publish('t', null);
    expect(producer.sends).toHaveLength(1);
  });
});
