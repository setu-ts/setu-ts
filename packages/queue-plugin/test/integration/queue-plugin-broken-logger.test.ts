/**
 * A logger registered by hand that throws or rejects must not end the process
 * from the queue's background lines, whichever part of the plugin logs.
 */
import process from 'node:process';
import { describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { ILogger } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { QueuePlugin } from '../../src/index.ts';
import type { QueuePluginOptions } from '../../src/index.ts';

const failures: ReadonlyArray<readonly [string, () => unknown]> = [
  [
    'throws',
    () => {
      throw new Error('sink');
    },
  ],
  ['rejects', () => Promise.reject(new Error('sink'))],
];

/** Plain functions, not spies: a spy handles the rejection of what it returns. */
function brokenLogger(fail: () => unknown): { logger: ILogger; calls: string[] } {
  const calls: string[] = [];
  const method = (message: string): unknown => {
    calls.push(message);
    return fail();
  };
  const logger = {
    level: 'info',
    fatal: method,
    error: method,
    warn: method,
    info: method,
    debug: method,
    trace: method,
    child: () => logger,
  };
  return { logger: logger as unknown as ILogger, calls };
}

/** Runs the queue until it logged `expected`; returns what nothing handled. */
async function runUntilLogged(
  fail: () => unknown,
  options: QueuePluginOptions,
  handler: () => void,
  expected: string,
): Promise<readonly unknown[]> {
  const { logger, calls } = brokenLogger(fail);
  const unhandled: unknown[] = [];
  const record = (reason: unknown): void => void unhandled.push(reason);
  process.on('unhandledRejection', record);
  const app = createApplication({ plugins: [RuntimePlugin(), QueuePlugin(options)] });
  app.services.register(CAPABILITIES.LOGGER, logger);
  try {
    await app.start();
    const queue = app.services.get(CAPABILITIES.QUEUE);
    queue.process('jobs', handler);
    if (options.adapter === 'memory') await queue.add('jobs', {});
    await expect.poll(() => calls.join('\n'), { timeout: 5_000 }).toContain(expected);
    await new Promise((resolve) => setTimeout(resolve, 10));
  } finally {
    await app.stop();
    process.off('unhandledRejection', record);
  }
  return unhandled;
}

describe('QueuePlugin with a logger that fails', () => {
  it.each(failures)('survives reporting a failed job when it %s', async (_how, fail) => {
    const unhandled = await runUntilLogged(
      fail,
      { adapter: 'memory' },
      () => {
        throw new Error('job');
      },
      'queue job failed',
    );
    expect(unhandled).toEqual([]);
  });

  it.each(failures)('survives reporting an unreadable message when it %s', async (_how, fail) => {
    let unread = [{ messageId: 'm1', receiptHandle: 'r1', body: 'not JSON' }];
    const unhandled = await runUntilLogged(
      fail,
      {
        adapter: 'sqs',
        sqs: {
          queues: { jobs: 'http://localhost:9324/jobs' },
          deadLetterQueues: { jobs: 'http://localhost:9324/dead' },
          client: {
            send: () => Promise.resolve(),
            receive: () => {
              const batch = unread;
              unread = [];
              return Promise.resolve(batch);
            },
            delete: () => Promise.resolve(),
            changeVisibility: () => Promise.resolve(),
            close: () => Promise.resolve(),
          },
        },
      } as unknown as QueuePluginOptions,
      () => {},
      'SQS unreadable message on "jobs"',
    );
    expect(unhandled).toEqual([]);
  });
});
