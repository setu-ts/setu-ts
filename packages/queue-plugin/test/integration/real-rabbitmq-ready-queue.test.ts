/**
 * A `.ready` queue made without priorities, on live RabbitMQ: it is refused by
 * name, and nothing else stops working.
 *
 * @module
 */
import { describe, expect, it, onTestFinished } from 'vitest';
import { connect } from 'amqplib';
import type { IQueue } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { RabbitMqQueueRefusedError } from '../../src/errors.ts';
import { QueuePlugin } from '../../src/plugin/queue-plugin.ts';

const url = process.env['RABBITMQ_URL'];

describe('an old RabbitMQ ready queue', { skip: url === undefined }, () => {
  /** Makes `<prefix>.old.ready` as releases before 0.14.0 did, and removes every queue later. */
  async function oldQueue() {
    const prefix = `old-ready.${crypto.randomUUID()}`;
    const connection = await connect(url!);
    const channel = await connection.createChannel();
    await channel.assertQueue(`${prefix}.old.ready`, { durable: true });
    onTestFinished(async () => {
      for (const name of ['old', 'new']) {
        for (const suffix of ['ready', 'delay', 'dead']) {
          await channel.deleteQueue(`${prefix}.${name}.${suffix}`);
        }
      }
      await connection.close();
    });
    return { prefix, remove: () => channel.deleteQueue(`${prefix}.old.ready`) };
  }

  const application = (prefix: string, processors: string[]) =>
    createApplication({
      plugins: [
        RuntimePlugin(),
        QueuePlugin({
          adapter: 'rabbitmq',
          url: url!,
          prefix,
          pollIntervalMs: 50,
          processors: processors.map((name) => ({ name, processor: () => {} })),
        }),
      ],
    });

  it('stops the start of an application that declares a processor for it', async () => {
    const { prefix } = await oldQueue();
    const app = application(prefix, ['new', 'old']);
    onTestFinished(() => app.stop());
    const error: unknown = await app.start().catch((failure: unknown) => failure);
    const refused = error instanceof RabbitMqQueueRefusedError ? error : (error as Error).cause;
    expect(refused).toMatchObject({
      name: 'RabbitMqQueueRefusedError',
      code: 406,
      queue: `${prefix}.old.ready`,
    });
    expect((refused as Error).message).toContain('x-max-priority 9');
  });

  it('refuses its jobs until it is deleted, and leaves other names working', async () => {
    const { prefix, remove } = await oldQueue();
    const app = application(prefix, []);
    await app.start();
    onTestFinished(() => app.stop());
    const queue = app.services.get<IQueue>('queue');
    const ran: string[] = [];
    queue.process('new', () => void ran.push('new'));
    queue.process('old', () => void ran.push('old'));
    await expect(queue.add('old', {})).rejects.toBeInstanceOf(RabbitMqQueueRefusedError);
    await queue.add('new', {});
    await expect.poll(() => ran, { timeout: 5000 }).toEqual(['new']);
    await remove();
    await queue.add('old', {});
  });
});
