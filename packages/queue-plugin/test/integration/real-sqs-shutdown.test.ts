/**
 * An application that stops while a one-attempt job runs, on real SQS: the job
 * is delivered again with its attempt, and a job that fails still counts one.
 * Guarded by `SQS_ENDPOINT_URL`.
 *
 * @module
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import type { IJob, IQueue } from '@setu-ts/common';
import { QueuePlugin } from '../../src/plugin/queue-plugin.ts';

const endpoint = process.env['SQS_ENDPOINT_URL'];
const connection = {
  endpoint: endpoint ?? '',
  region: process.env['SQS_REGION'] ?? 'us-east-1',
  credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
};
const runId = crypto.randomUUID().slice(0, 8);

describe('stopping during a job on real SQS', { skip: !endpoint }, () => {
  const urls = { build: '', dead: '' };
  let remove: () => Promise<void> = () => Promise.resolve();
  let deadLetters: () => Promise<number>;

  beforeAll(async () => {
    const sdk = await import('@aws-sdk/client-sqs');
    const client = new sdk.SQSClient(connection);
    for (const name of ['build', 'dead'] as const) {
      const made = await client.send(
        new sdk.CreateQueueCommand({ QueueName: `shutdown-${name}-${runId}` }),
      );
      urls[name] = made.QueueUrl!;
    }
    deadLetters = async () => {
      const read = await client.send(
        new sdk.GetQueueAttributesCommand({
          QueueUrl: urls.dead,
          AttributeNames: ['ApproximateNumberOfMessages'],
        }),
      );
      return Number(read.Attributes?.ApproximateNumberOfMessages);
    };
    remove = async () => {
      for (const url of Object.values(urls))
        await client.send(new sdk.DeleteQueueCommand({ QueueUrl: url }));
      client.destroy();
    };
  });
  afterAll(() => remove());

  async function application(processor: (job: IJob) => Promise<void> | void) {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        QueuePlugin({
          adapter: 'sqs',
          pollIntervalMs: 20,
          drainTimeoutMs: 600,
          sqs: {
            ...connection,
            queues: { build: urls.build },
            deadLetterQueues: { build: urls.dead },
            waitTimeSeconds: 1,
          },
          processors: [{ name: 'build', processor }],
        }),
      ],
    });
    await app.start();
    return app;
  }

  it('gives a one-attempt job back, twice, and then runs it', async () => {
    const runs: number[] = [];
    for (let restart = 0; restart < 2; restart++) {
      const running = Promise.withResolvers<void>();
      const app = await application(
        (job) =>
          new Promise((_, reject) => {
            runs.push(job.attempts);
            running.resolve();
            job.signal.addEventListener('abort', () => {
              setTimeout(() => reject(job.signal.reason), 50);
            });
          }),
      );
      if (restart === 0)
        await app.services.get<IQueue>('queue').add('build', {}, { maxAttempts: 1 });
      await running.promise;
      await app.stop();
    }
    const last = Promise.withResolvers<number>();
    const app = await application((job) => last.resolve(job.attempts));
    try {
      runs.push(await last.promise);
      expect(runs).toEqual([1, 1, 1]);
    } finally {
      await app.stop();
    }
    expect(await deadLetters()).toBe(0);
  }, 30_000);

  it('still dead-letters a one-attempt job that fails', async () => {
    const app = await application(() => Promise.reject(new Error('failed')));
    try {
      await app.services.get<IQueue>('queue').add('build', {}, { maxAttempts: 1 });
      await vi.waitFor(async () => expect(await deadLetters()).toBe(1), { timeout: 10_000 });
    } finally {
      await app.stop();
    }
  }, 30_000);
});
