/**
 * Two RabbitMQ messages can carry one job id (an application's own `id`, or a
 * publish the broker accepted twice). Each delivery is settled on its own.
 */
import { describe, expect, it, vi } from 'vitest';

import { RabbitMqQueue } from '../../src/adapters/rabbitmq-queue.ts';
import { StaleClaimError } from '../../src/errors.ts';
import type { IAmqpQueueMessage } from '../../src/interfaces/index.ts';
import {
  createFakeAmqpConnection,
  type FakeAmqpQueueOptions,
} from '../fixtures/fake-amqplib-client.ts';
import { FakeRuntimeServices } from '../fixtures/fake-runtime.ts';

type Settle = (queue: RabbitMqQueue, token: string | undefined, id?: string) => Promise<void>;

const SETTLEMENTS: ReadonlyArray<readonly [string, Settle]> = [
  ['ack', (queue, token, id = 'same') => queue.ack('email', id, token)],
  ['requeue', (queue, token, id = 'same') => queue.requeue('email', id, 1000, 2, token)],
  ['deadLetter', (queue, token, id = 'same') => queue.deadLetter('email', id, 0, token)],
];

async function setup(messages: number) {
  const options: FakeAmqpQueueOptions = {};
  const connection = createFakeAmqpConnection(options);
  const queue = new RabbitMqQueue(new FakeRuntimeServices(0), { client: connection });
  await queue.connect();
  const add = (n: number) =>
    queue.enqueue({
      id: 'same',
      name: 'email',
      data: { n },
      attempts: 1,
      maxAttempts: 3,
      availableAtMs: 0,
    });
  for (let n = 1; n <= messages; n++) await add(n);
  const channel = connection.consumer;
  /** The delivery tags acknowledged at the broker, in order. */
  const acked = () =>
    channel.calls
      .filter((call) => call.method === 'ack')
      .map((call) => (call.args[0] as IAmqpQueueMessage).fields);
  return { queue, publisher: connection.publisher, options, add, acked };
}

describe('RabbitMqQueue with two messages under one job id', () => {
  for (const [name, settle] of SETTLEMENTS) {
    it(`${name} settles each delivery with its own claim`, async () => {
      const { queue, acked } = await setup(2);
      const [first, second] = await queue.reserve<{ n: number }>('email', 2, 0);
      expect([first?.data.n, second?.data.n]).toEqual([1, 2]);

      await settle(queue, first?.claimToken);
      expect(acked()).toEqual([{ deliveryTag: 1 }]);
      await settle(queue, second?.claimToken);
      expect(acked()).toEqual([{ deliveryTag: 1 }, { deliveryTag: 2 }]);

      // A settled claim stays spent.
      await expect(settle(queue, first?.claimToken)).rejects.toBeInstanceOf(StaleClaimError);
      expect(acked()).toHaveLength(2);
      await queue.disconnect();
    });

    it(`${name} refuses a missing claim and another job's id`, async () => {
      const { queue, acked } = await setup(1);
      const [job] = await queue.reserve('email', 1, 0);
      await expect(settle(queue, undefined)).rejects.toBeInstanceOf(StaleClaimError);
      await expect(settle(queue, job?.claimToken, 'other')).rejects.toBeInstanceOf(StaleClaimError);
      expect(acked()).toEqual([]);
      await settle(queue, job?.claimToken);
      expect(acked()).toEqual([{ deliveryTag: 1 }]);
      await queue.disconnect();
    });
  }

  for (const [name, settle] of SETTLEMENTS.slice(1)) {
    it(`${name} leaves a delivery reserved while its publish waits`, async () => {
      const { queue, publisher, options, add, acked } = await setup(1);
      const [first] = await queue.reserve('email', 1, 0);
      await add(2);
      options.withholdConfirms = true;
      const settling = settle(queue, first?.claimToken);
      const [second] = await queue.reserve('email', 1, 0);
      expect(second?.id).toBe('same');
      // Let the settlement publish, then have the broker accept it.
      await vi.waitFor(() => {
        expect(publisher.calls.filter(({ method }) => method === 'publish')).toHaveLength(3);
      });
      options.withholdConfirms = false;
      publisher.releaseConfirms();
      await settling;
      expect(acked()).toEqual([{ deliveryTag: 1 }]);

      await queue.ack('email', 'same', second?.claimToken);
      expect(acked()).toEqual([{ deliveryTag: 1 }, { deliveryTag: 2 }]);
      await queue.disconnect();
    });
  }
});
