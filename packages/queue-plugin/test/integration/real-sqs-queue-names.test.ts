/**
 * Two job names on two real queues, through an application: neither name's
 * worker takes the other's jobs, and one queue for both names is refused before
 * anything is sent. Guarded by `SQS_ENDPOINT_URL`.
 *
 * @module
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import type { IQueue } from '@setu-ts/common';
import { QueuePlugin } from '../../src/plugin/queue-plugin.ts';

const endpoint = process.env['SQS_ENDPOINT_URL'];
const connection = {
  endpoint: endpoint ?? '',
  region: process.env['SQS_REGION'] ?? 'us-east-1',
  credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
};
const runId = crypto.randomUUID().slice(0, 8);
const JOBS = 20;

describe('two job names on real SQS', { skip: !endpoint }, () => {
  const urls: Record<'mail' | 'report' | 'dead', string> = { mail: '', report: '', dead: '' };
  let remove: () => Promise<void> = () => Promise.resolve();
  let left: (url: string) => Promise<number>;

  beforeAll(async () => {
    const sdk = await import('@aws-sdk/client-sqs');
    const client = new sdk.SQSClient(connection);
    for (const name of ['mail', 'report', 'dead'] as const) {
      const made = await client.send(
        new sdk.CreateQueueCommand({ QueueName: `names-${name}-${runId}` }),
      );
      urls[name] = made.QueueUrl!;
    }
    left = async (url) => {
      const read = await client.send(
        new sdk.GetQueueAttributesCommand({
          QueueUrl: url,
          AttributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible'],
        }),
      );
      return (
        Number(read.Attributes?.ApproximateNumberOfMessages) +
        Number(read.Attributes?.ApproximateNumberOfMessagesNotVisible)
      );
    };
    remove = async () => {
      for (const url of Object.values(urls)) {
        await client.send(new sdk.DeleteQueueCommand({ QueueUrl: url }));
      }
      client.destroy();
    };
  });
  afterAll(() => remove());

  it('delivers every job to its own processor and dead-letters none', async () => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        QueuePlugin({
          adapter: 'sqs',
          pollIntervalMs: 20,
          sqs: {
            ...connection,
            queues: { mail: urls.mail, report: urls.report },
            deadLetterQueues: { mail: urls.dead, report: urls.dead },
            waitTimeSeconds: 1,
          },
        }),
      ],
    });
    await app.start();
    try {
      const queue = app.services.get<IQueue>('queue');
      const seen = { mail: new Set<number>(), report: new Set<number>() };
      for (const name of ['mail', 'report'] as const) {
        queue.process<{ to: string; n: number }>(name, (job) => {
          if (job.data.to === name) seen[name].add(job.data.n);
        });
      }
      for (let n = 0; n < JOBS; n++) {
        await queue.add('mail', { to: 'mail', n });
        await queue.add('report', { to: 'report', n });
      }
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline && seen.mail.size + seen.report.size < 2 * JOBS) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect([seen.mail.size, seen.report.size]).toEqual([JOBS, JOBS]);
    } finally {
      await app.stop();
    }
    expect(await left(urls.dead)).toBe(0);
  }, 40_000);

  it('refuses one queue for both names before the application starts', () => {
    const start = async (): Promise<void> => {
      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          QueuePlugin({
            adapter: 'sqs',
            sqs: { ...connection, queues: { mail: urls.mail, report: urls.mail } },
          }),
        ],
      });
      await app.start();
    };
    return expect(start()).rejects.toThrow(/"mail" and "report" have the same queue URL/);
  });
});
