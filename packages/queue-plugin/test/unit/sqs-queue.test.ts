import { describe, expect, it, vi } from 'vitest';
import type { IRuntimeServices } from '@setu-ts/common';
import { SqsQueue } from '../../src/adapters/sqs-queue.ts';
import type { ISqsTransport } from '../../src/adapters/sqs-queue.ts';
import { FakeSqsTransport } from '../fixtures/fake-sqs-transport.ts';
import {
  QueueBackendUnavailableError,
  SqsDelayTooLongError,
  SqsQueueNotConfiguredError,
} from '../../src/errors.ts';

function createRuntime(platform: string = 'node'): IRuntimeServices {
  return {
    platform: () => platform as ReturnType<IRuntimeServices['platform']>,
    uuid: () => 'uuid-1',
    now: () => 1000000,
    setTimeout: (_fn: () => void) => 1 as unknown as ReturnType<typeof setTimeout>,
    clearTimeout: () => {},
    setInterval: () => 1 as unknown as ReturnType<typeof setInterval>,
    clearInterval: () => {},
    randomBytes: () => new Uint8Array(16),
    subtle: undefined,
    hostname: 'test',
    version: '0.1.0',
    hrtime: () => 0,
    fs: undefined,
    env: {},
    exit: () => {},
  } as unknown as IRuntimeServices;
}

describe('the queues SqsQueue refuses at construction', () => {
  const build = (queues: Record<string, string>, deadLetterQueues?: Record<string, string>) => () =>
    new SqsQueue(createRuntime(), {
      queues,
      ...(deadLetterQueues === undefined ? {} : { deadLetterQueues }),
    });

  it('one URL for two names, naming both', () => {
    expect(build({ mail: 'https://sqs/1/work', other: 'x', report: 'https://sqs/1/work' })).toThrow(
      /"mail" and "report" have the same queue URL \(\/1\/work\)/,
    );
  });

  it.each([
    ['queues', { mail: 'https://sqs/1/mail.fifo' }, undefined],
    ['deadLetterQueues', { mail: 'https://sqs/1/mail' }, { mail: 'https://sqs/1/dead.fifo' }],
  ])('a FIFO queue in %s', (option, queues, dead) => {
    const refused = build(queues, dead);
    expect(refused).toThrow(RangeError);
    expect(refused).toThrow(`SQS ${option}["mail"] is a FIFO queue`);
    expect(refused).toThrow('only standard queues');
  });

  it('without showing credentials in a queue URL', () => {
    const url = 'https://user:planted-secret@sqs.internal/1/work';
    const messages = [
      build({ a: url, b: url }),
      build({ a: `${url}.fifo` }),
      build({ a: 'https://sqs/1/a' }, { a: `${url}?key=planted-secret.fifo` }),
    ].map((make) => {
      try {
        make();
        return 'accepted';
      } catch (error) {
        return (error as Error).message;
      }
    });
    expect(messages.map((text) => text.includes('/1/work'))).toEqual([true, true, true]);
    expect(messages.join()).not.toMatch(/planted-secret|sqs\.internal|user/);
    expect(build({ a: 'plain.fifo' })).toThrow('FIFO queue (not a URL)');
  });

  it('a name whose URL is not set, but not an unset dead-letter queue', () => {
    const unset = undefined as unknown as string;
    expect(build({ mail: unset })).toThrow(new TypeError('SQS queues["mail"] is not a queue URL'));
    expect(build({ mail: 'https://sqs/1/mail' }, { mail: unset })).not.toThrow();
  });

  it('nothing else: names may share a dead-letter queue', () => {
    expect(build({ a: 'one', b: 'two' }, { a: 'dead', b: 'dead' })).not.toThrow();
  });
});

describe('SqsQueue', () => {
  describe('connect()', () => {
    it('uses injected client', async () => {
      const transport: ISqsTransport = {
        send: () => Promise.resolve(),
        receive: () => Promise.resolve([]),
        delete: () => Promise.resolve(),
        changeVisibility: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      const queue = new SqsQueue(createRuntime(), {
        queues: { jobs: 'https://sqs.us-east-1.amazonaws.com/123456/jobs' },
        deadLetterQueues: { jobs: 'https://sqs.local/dead' },
        client: transport,
      });

      await queue.connect();
      expect(queue.isReady()).toBe(true);
    });

    it('throws QueueBackendUnavailableError on cloudflare-workers', async () => {
      const queue = new SqsQueue(createRuntime('cloudflare-workers'), {
        queues: { jobs: 'https://sqs.us-east-1.amazonaws.com/123456/jobs' },
        deadLetterQueues: { jobs: 'https://sqs.local/dead' },
      });

      await expect(queue.connect()).rejects.toThrow(QueueBackendUnavailableError);
    });
  });

  describe('enqueue()', () => {
    it('sends job envelope to correct queue', async () => {
      const sent: Array<{ queueUrl: string; body: string }> = [];
      const transport: ISqsTransport = {
        send: (q, b) => {
          sent.push({ queueUrl: q, body: b });
          return Promise.resolve();
        },
        receive: () => Promise.resolve([]),
        delete: () => Promise.resolve(),
        changeVisibility: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      const queue = new SqsQueue(createRuntime(), {
        queues: { jobs: 'https://sqs.us-east-1.amazonaws.com/123456/jobs' },
        deadLetterQueues: { jobs: 'https://sqs.local/dead' },
        client: transport,
      });
      await queue.connect();

      await queue.enqueue({
        id: 'job-1',
        name: 'jobs',
        data: { payload: 'test' },
        attempts: 0,
        maxAttempts: 3,
        availableAtMs: 0,
      });

      expect(sent).toHaveLength(1);
      expect(sent[0].queueUrl).toBe('https://sqs.us-east-1.amazonaws.com/123456/jobs');
      const body = JSON.parse(sent[0].body);
      expect(body.v).toBe(1);
      expect(body.id).toBe('job-1');
    });

    it('throws SqsQueueNotConfiguredError for unmapped name', async () => {
      const queue = new SqsQueue(createRuntime(), {
        queues: { jobs: 'https://sqs.us-east-1.amazonaws.com/123456/jobs' },
        deadLetterQueues: { jobs: 'https://sqs.local/dead' },
      });
      await queue.connect();

      await expect(
        queue.enqueue({
          id: 'job-1',
          name: 'unknown',
          data: {},
          attempts: 0,
          maxAttempts: 3,
          availableAtMs: 0,
        }),
      ).rejects.toThrow(SqsQueueNotConfiguredError);
    });

    it('throws SqsDelayTooLongError when delay exceeds 900s', async () => {
      const queue = new SqsQueue(createRuntime(), {
        queues: { jobs: 'https://sqs.us-east-1.amazonaws.com/123456/jobs' },
        deadLetterQueues: { jobs: 'https://sqs.local/dead' },
      });
      await queue.connect();

      await expect(
        queue.enqueue({
          id: 'job-1',
          name: 'jobs',
          data: {},
          attempts: 0,
          maxAttempts: 3,
          availableAtMs: 1000000 + 1_000_000,
        }),
      ).rejects.toThrow(SqsDelayTooLongError);
    });

    it('sends with delaySeconds when availableAtMs > now', async () => {
      let sentDelay: number | undefined;
      const transport: ISqsTransport = {
        send: (_q, _b, delaySeconds) => {
          sentDelay = delaySeconds;
          return Promise.resolve();
        },
        receive: () => Promise.resolve([]),
        delete: () => Promise.resolve(),
        changeVisibility: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      const queue = new SqsQueue(createRuntime(), {
        queues: { jobs: 'https://sqs.us-east-1.amazonaws.com/123456/jobs' },
        deadLetterQueues: { jobs: 'https://sqs.local/dead' },
        client: transport,
      });
      await queue.connect();

      // availableAtMs = 1000000 + 30s, now = 1000000 → delaySeconds = 30
      await queue.enqueue({
        id: 'job-1',
        name: 'jobs',
        data: {},
        attempts: 0,
        maxAttempts: 3,
        availableAtMs: 1000000 + 30_000,
      });

      expect(sentDelay).toBe(30);
    });

    it('sends without delaySeconds when availableAtMs is 0', async () => {
      let sentDelay: number | undefined;
      const transport: ISqsTransport = {
        send: (_q, _b, delaySeconds) => {
          sentDelay = delaySeconds;
          return Promise.resolve();
        },
        receive: () => Promise.resolve([]),
        delete: () => Promise.resolve(),
        changeVisibility: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      const queue = new SqsQueue(createRuntime(), {
        queues: { jobs: 'https://sqs.us-east-1.amazonaws.com/123456/jobs' },
        deadLetterQueues: { jobs: 'https://sqs.local/dead' },
        client: transport,
      });
      await queue.connect();

      // availableAtMs = 0 → delaySeconds stays undefined
      await queue.enqueue({
        id: 'job-1',
        name: 'jobs',
        data: {},
        attempts: 0,
        maxAttempts: 3,
        availableAtMs: 0,
      });

      expect(sentDelay).toBeUndefined();
    });

    it('sends without delaySeconds when availableAtMs is in the past', async () => {
      let sentDelay: number | undefined;
      const transport: ISqsTransport = {
        send: (_q, _b, delaySeconds) => {
          sentDelay = delaySeconds;
          return Promise.resolve();
        },
        receive: () => Promise.resolve([]),
        delete: () => Promise.resolve(),
        changeVisibility: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      const queue = new SqsQueue(createRuntime(), {
        queues: { jobs: 'https://sqs.us-east-1.amazonaws.com/123456/jobs' },
        deadLetterQueues: { jobs: 'https://sqs.local/dead' },
        client: transport,
      });
      await queue.connect();

      // availableAtMs < now → delayMs = 0 → delaySeconds = 0 → still passed
      await queue.enqueue({
        id: 'job-1',
        name: 'jobs',
        data: {},
        attempts: 0,
        maxAttempts: 3,
        availableAtMs: 999999,
      });

      // delaySeconds = ceil(0/1000) = 0
      expect(sentDelay).toBe(0);
    });
  });

  describe('reserve()', () => {
    it('receives with correct params', async () => {
      let receivedMax = 0;
      const transport: ISqsTransport = {
        send: () => Promise.resolve(),
        receive: (_q, max) => {
          receivedMax = max;
          return Promise.resolve([
            {
              body: JSON.stringify({
                v: 1,
                id: 'job-1',
                name: 'jobs',
                data: { ok: true },
                maxAttempts: 3,
              }),
              receiptHandle: 'handle-1',
              approximateReceiveCount: '2',
            },
          ]);
        },
        delete: () => Promise.resolve(),
        changeVisibility: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      const queue = new SqsQueue(createRuntime(), {
        queues: { jobs: 'https://sqs.us-east-1.amazonaws.com/123456/jobs' },
        deadLetterQueues: { jobs: 'https://sqs.local/dead' },
        client: transport,
      });
      await queue.connect();

      const jobs = await queue.reserve<{ ok: boolean }>('jobs', 5, 1000000);

      expect(jobs).toHaveLength(1);
      expect(jobs[0].attempts).toBe(2);
      expect(receivedMax).toBe(5);
    });

    it('clamps limit to 10', async () => {
      let receivedMax = 0;
      const transport: ISqsTransport = {
        send: () => Promise.resolve(),
        receive: (_q, max) => {
          receivedMax = max;
          return Promise.resolve([]);
        },
        delete: () => Promise.resolve(),
        changeVisibility: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      const queue = new SqsQueue(createRuntime(), {
        queues: { jobs: 'https://sqs.us-east-1.amazonaws.com/123456/jobs' },
        deadLetterQueues: { jobs: 'https://sqs.local/dead' },
        client: transport,
      });
      await queue.connect();

      await queue.reserve('jobs', 20, 1000000);
      expect(receivedMax).toBe(10);
    });
  });

  describe('recurring (in-memory)', () => {
    it('stores and fetches due recurring jobs', async () => {
      const transport: ISqsTransport = {
        send: () => Promise.resolve(),
        receive: () => Promise.resolve([]),
        delete: () => Promise.resolve(),
        changeVisibility: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      const queue = new SqsQueue(createRuntime(), {
        queues: { jobs: 'https://sqs.us-east-1.amazonaws.com/123456/jobs' },
        deadLetterQueues: { jobs: 'https://sqs.local/dead' },
        client: transport,
      });
      await queue.connect();

      await queue.storeRecurring({
        id: 'rec-1',
        name: 'jobs',
        data: {},
        cron: '*/5 * * * *',
        nextRunAtMs: 1000000,
      });

      const due = await queue.fetchRecurringDue(1000000);
      expect(due).toHaveLength(1);

      await queue.advanceRecurring('rec-1', 2000000);
      const dueAfter = await queue.fetchRecurringDue(1000000);
      expect(dueAfter).toHaveLength(0);
    });
  });

  describe('ack()', () => {
    it('deletes message via transport', async () => {
      let deletedReceipt = '';
      const transport: ISqsTransport = {
        send: () => Promise.resolve(),
        receive: () =>
          Promise.resolve([
            {
              body: JSON.stringify({ v: 1, id: 'j1', name: 'jobs', data: {}, maxAttempts: 3 }),
              receiptHandle: 'handle-j1',
              approximateReceiveCount: '1',
            },
          ]),
        delete: (_q, receipt) => {
          deletedReceipt = receipt;
          return Promise.resolve();
        },
        changeVisibility: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      const queue = new SqsQueue(createRuntime(), {
        queues: { jobs: 'https://sqs.us-east-1.amazonaws.com/123456/jobs' },
        deadLetterQueues: { jobs: 'https://sqs.local/dead' },
        client: transport,
      });
      await queue.connect();

      const jobs = await queue.reserve('jobs', 1, 1000000);
      await queue.ack('jobs', jobs[0].id, jobs[0].claimToken ?? jobs[0].id);

      expect(deletedReceipt).toBe('handle-j1');
    });

    it('rejects unknown id', async () => {
      const transport: ISqsTransport = {
        send: () => Promise.resolve(),
        receive: () => Promise.resolve([]),
        delete: () => Promise.resolve(),
        changeVisibility: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      const queue = new SqsQueue(createRuntime(), {
        queues: { jobs: 'https://sqs.us-east-1.amazonaws.com/123456/jobs' },
        deadLetterQueues: { jobs: 'https://sqs.local/dead' },
        client: transport,
      });
      await queue.connect();

      // Absent claims cannot settle.
      await expect(queue.ack('jobs', 'nonexistent-id', 'claim-token')).rejects.toThrow(
        'queue job claim is stale',
      );
    });
  });

  describe('requeue()', () => {
    it('calls changeVisibility with backoff seconds', async () => {
      let visibilitySeconds = 0;
      const transport: ISqsTransport = {
        send: () => Promise.resolve(),
        receive: () =>
          Promise.resolve([
            {
              body: JSON.stringify({ v: 1, id: 'j1', name: 'jobs', data: {}, maxAttempts: 3 }),
              receiptHandle: 'handle-j1',
              approximateReceiveCount: '2',
            },
          ]),
        delete: () => Promise.resolve(),
        changeVisibility: (_q, _r, seconds) => {
          visibilitySeconds = seconds;
          return Promise.resolve();
        },
        close: () => Promise.resolve(),
      };
      const runtime = createRuntime();
      const queue = new SqsQueue(runtime, {
        queues: { jobs: 'https://sqs.us-east-1.amazonaws.com/123456/jobs' },
        deadLetterQueues: { jobs: 'https://sqs.local/dead' },
        client: transport,
      });
      await queue.connect();

      const jobs = await queue.reserve('jobs', 1, 1000000);
      await queue.requeue(
        'jobs',
        jobs[0].id,
        1000000 + 60000,
        jobs[0].attempts,
        jobs[0].claimToken ?? jobs[0].id,
      );

      expect(visibilitySeconds).toBe(60);
    });

    it('rejects unknown id', async () => {
      const transport: ISqsTransport = {
        send: () => Promise.resolve(),
        receive: () => Promise.resolve([]),
        delete: () => Promise.resolve(),
        changeVisibility: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      const queue = new SqsQueue(createRuntime(), {
        queues: { jobs: 'https://sqs.us-east-1.amazonaws.com/123456/jobs' },
        deadLetterQueues: { jobs: 'https://sqs.local/dead' },
        client: transport,
      });
      await queue.connect();

      await expect(
        queue.requeue('jobs', 'nonexistent-id', 2000000, 2, 'claim-token'),
      ).rejects.toThrow('queue job claim is stale');
    });
  });

  describe('deadLetter()', () => {
    it('sends to DLQ then deletes from source', async () => {
      let dlqSent = false;
      let deletedReceipt = '';
      const transport: ISqsTransport = {
        send: (q) => {
          if (q.includes('dlq')) dlqSent = true;
          return Promise.resolve();
        },
        receive: () =>
          Promise.resolve([
            {
              body: JSON.stringify({ v: 1, id: 'j1', name: 'jobs', data: {}, maxAttempts: 3 }),
              receiptHandle: 'handle-j1',
              approximateReceiveCount: '3',
            },
          ]),
        delete: (_q, receipt) => {
          deletedReceipt = receipt;
          return Promise.resolve();
        },
        changeVisibility: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      const queue = new SqsQueue(createRuntime(), {
        queues: { jobs: 'https://sqs.us-east-1.amazonaws.com/123456/jobs' },
        deadLetterQueues: { jobs: 'https://sqs.us-east-1.amazonaws.com/123456/jobs-dlq' },
        client: transport,
      });
      await queue.connect();

      const jobs = await queue.reserve('jobs', 1, 1000000);
      await queue.deadLetter('jobs', jobs[0].id, 1000000, jobs[0].claimToken ?? jobs[0].id);

      expect(dlqSent).toBe(true);
      expect(deletedReceipt).toBe('handle-j1');
    });

    it('deletes from source with explicit discard', async () => {
      let deletedReceipt = '';
      const transport: ISqsTransport = {
        send: () => Promise.resolve(),
        receive: () =>
          Promise.resolve([
            {
              body: JSON.stringify({ v: 1, id: 'j1', name: 'jobs', data: {}, maxAttempts: 3 }),
              receiptHandle: 'handle-j1',
              approximateReceiveCount: '3',
            },
          ]),
        delete: (_q, receipt) => {
          deletedReceipt = receipt;
          return Promise.resolve();
        },
        changeVisibility: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      const queue = new SqsQueue(createRuntime(), {
        queues: { jobs: 'https://sqs.us-east-1.amazonaws.com/123456/jobs' },
        deadLetterQueues: { jobs: false },
        client: transport,
      });
      await queue.connect();

      const jobs = await queue.reserve('jobs', 1, 1000000);
      await queue.deadLetter('jobs', jobs[0].id, 1000000, jobs[0].claimToken ?? jobs[0].id);

      expect(deletedReceipt).toBe('handle-j1');
    });
  });

  describe('reserve() edge cases', () => {
    it('skips messages with no receiptHandle', async () => {
      const transport: ISqsTransport = {
        send: () => Promise.resolve(),
        receive: () =>
          Promise.resolve([
            {
              body: JSON.stringify({ v: 1, id: 'j1', name: 'jobs', data: {}, maxAttempts: 3 }),
              receiptHandle: '',
              approximateReceiveCount: '1',
            },
          ]),
        delete: () => Promise.resolve(),
        changeVisibility: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      const queue = new SqsQueue(createRuntime(), {
        queues: { jobs: 'https://sqs.us-east-1.amazonaws.com/123456/jobs' },
        deadLetterQueues: { jobs: 'https://sqs.local/dead' },
        client: transport,
      });
      await queue.connect();

      const jobs = await queue.reserve('jobs', 1, 1000000);
      expect(jobs).toHaveLength(0);
    });

    it('skips malformed messages', async () => {
      const transport: ISqsTransport = {
        send: () => Promise.resolve(),
        receive: () =>
          Promise.resolve([
            {
              body: 'not-json',
              receiptHandle: 'handle-1',
              approximateReceiveCount: '1',
            },
          ]),
        delete: () => Promise.resolve(),
        changeVisibility: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      const queue = new SqsQueue(createRuntime(), {
        queues: { jobs: 'https://sqs.us-east-1.amazonaws.com/123456/jobs' },
        deadLetterQueues: { jobs: 'https://sqs.local/dead' },
        client: transport,
      });
      await queue.connect();

      const jobs = await queue.reserve('jobs', 1, 1000000);
      expect(jobs).toHaveLength(0);
    });

    it('defaults attempts to 1 when no ApproximateReceiveCount', async () => {
      const transport: ISqsTransport = {
        send: () => Promise.resolve(),
        receive: () =>
          Promise.resolve([
            {
              body: JSON.stringify({ v: 1, id: 'j1', name: 'jobs', data: {}, maxAttempts: 3 }),
              receiptHandle: 'handle-1',
              approximateReceiveCount: undefined,
            },
          ]),
        delete: () => Promise.resolve(),
        changeVisibility: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      const queue = new SqsQueue(createRuntime(), {
        queues: { jobs: 'https://sqs.us-east-1.amazonaws.com/123456/jobs' },
        deadLetterQueues: { jobs: 'https://sqs.local/dead' },
        client: transport,
      });
      await queue.connect();

      const jobs = await queue.reserve('jobs', 1, 1000000);
      expect(jobs).toHaveLength(1);
      expect(jobs[0].attempts).toBe(1);
    });
  });

  describe('disconnect()', () => {
    it('clears receipts and sets ready false', async () => {
      let closed = false;
      const transport: ISqsTransport = {
        send: () => Promise.resolve(),
        receive: () => Promise.resolve([]),
        delete: () => Promise.resolve(),
        changeVisibility: () => Promise.resolve(),
        close: () => {
          closed = true;
          return Promise.resolve();
        },
      };
      const queue = new SqsQueue(createRuntime(), {
        queues: { jobs: 'https://sqs.us-east-1.amazonaws.com/123456/jobs' },
        deadLetterQueues: { jobs: 'https://sqs.local/dead' },
        client: transport,
      });
      await queue.connect();
      expect(queue.isReady()).toBe(true);

      await queue.disconnect();
      expect(closed).toBe(true);
      expect(queue.isReady()).toBe(false);
    });
  });

  describe('not connected errors', () => {
    it('throws when enqueue without connection', async () => {
      const queue = new SqsQueue(createRuntime(), {
        queues: { jobs: 'https://sqs.us-east-1.amazonaws.com/123456/jobs' },
        deadLetterQueues: { jobs: 'https://sqs.local/dead' },
      });

      await expect(
        queue.enqueue({
          id: 'j1',
          name: 'jobs',
          data: {},
          attempts: 0,
          maxAttempts: 3,
          availableAtMs: 0,
        }),
      ).rejects.toThrow('not connected');
    });

    it('throws when reserve without connection', async () => {
      const queue = new SqsQueue(createRuntime(), {
        queues: { jobs: 'https://sqs.us-east-1.amazonaws.com/123456/jobs' },
        deadLetterQueues: { jobs: 'https://sqs.local/dead' },
      });

      await expect(queue.reserve('jobs', 1, 1000000)).rejects.toThrow('not connected');
    });
  });

  describe('logger branches', () => {
    it('logs ack for unknown receipt handle', async () => {
      let logged = '';
      const transport: ISqsTransport = {
        send: () => Promise.resolve(),
        receive: () => Promise.resolve([]),
        delete: () => Promise.resolve(),
        changeVisibility: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      const queue = new SqsQueue(
        createRuntime(),
        {
          queues: { jobs: 'https://sqs.us-east-1.amazonaws.com/123456/jobs' },
          deadLetterQueues: { jobs: 'https://sqs.local/dead' },
          client: transport,
        },
        {
          error: (msg: string) => {
            logged = msg;
          },
          warn: (msg: string) => {
            logged = msg;
          },
        },
      );
      await queue.connect();

      await expect(queue.ack('jobs', 'nonexistent', 'claim-token')).rejects.toThrow(
        'queue job claim is stale',
      );
      expect(logged).toBe('');
    });

    it('logs requeue for unknown receipt handle', async () => {
      let logged = '';
      const transport: ISqsTransport = {
        send: () => Promise.resolve(),
        receive: () => Promise.resolve([]),
        delete: () => Promise.resolve(),
        changeVisibility: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      const queue = new SqsQueue(
        createRuntime(),
        {
          queues: { jobs: 'https://sqs.us-east-1.amazonaws.com/123456/jobs' },
          deadLetterQueues: { jobs: 'https://sqs.local/dead' },
          client: transport,
        },
        {
          error: (msg: string) => {
            logged = msg;
          },
          warn: (msg: string) => {
            logged = msg;
          },
        },
      );
      await queue.connect();

      await expect(queue.requeue('jobs', 'nonexistent', 2000000, 1, 'claim-token')).rejects.toThrow(
        'queue job claim is stale',
      );
      expect(logged).toBe('');
    });

    it('logs deadLetter for unknown receipt handle', async () => {
      let logged = '';
      const transport: ISqsTransport = {
        send: () => Promise.resolve(),
        receive: () => Promise.resolve([]),
        delete: () => Promise.resolve(),
        changeVisibility: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      const queue = new SqsQueue(
        createRuntime(),
        {
          queues: { jobs: 'https://sqs.us-east-1.amazonaws.com/123456/jobs' },
          deadLetterQueues: { jobs: 'https://sqs.local/dead' },
          client: transport,
        },
        {
          error: (msg: string) => {
            logged = msg;
          },
          warn: (msg: string) => {
            logged = msg;
          },
        },
      );
      await queue.connect();

      await expect(queue.deadLetter('jobs', 'nonexistent', 1000000, 'claim-token')).rejects.toThrow(
        'queue job claim is stale',
      );
      expect(logged).toBe('');
    });

    it('warns on explicit discard', async () => {
      let logged = '';
      const transport: ISqsTransport = {
        send: () => Promise.resolve(),
        receive: () =>
          Promise.resolve([
            {
              body: JSON.stringify({ v: 1, id: 'j1', name: 'jobs', data: {}, maxAttempts: 3 }),
              receiptHandle: 'handle-j1',
              approximateReceiveCount: '3',
            },
          ]),
        delete: () => Promise.resolve(),
        changeVisibility: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      const queue = new SqsQueue(
        createRuntime(),
        {
          queues: { jobs: 'https://sqs.us-east-1.amazonaws.com/123456/jobs' },
          deadLetterQueues: { jobs: false },
          client: transport,
        },
        {
          error: (msg: string) => {
            logged = msg;
          },
          warn: (msg: string) => {
            logged = msg;
          },
        },
      );
      await queue.connect();

      const jobs = await queue.reserve('jobs', 1, 1000000);
      await queue.deadLetter('jobs', jobs[0].id, 1000000, jobs[0].claimToken ?? jobs[0].id);
      expect(logged).toContain('deadLetterQueues[name] is false');
    });

    it('rejects DLQ send failure and leaves source undeleted', async () => {
      let logged = '';
      let deletedReceipt = '';
      const transport: ISqsTransport = {
        send: (q) => {
          if (q.includes('dlq')) return Promise.reject(new Error('DLQ network error'));
          return Promise.resolve();
        },
        receive: () =>
          Promise.resolve([
            {
              body: JSON.stringify({ v: 1, id: 'j1', name: 'jobs', data: {}, maxAttempts: 3 }),
              receiptHandle: 'handle-j1',
              approximateReceiveCount: '3',
            },
          ]),
        delete: (_q, receipt) => {
          deletedReceipt = receipt;
          return Promise.resolve();
        },
        changeVisibility: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      const queue = new SqsQueue(
        createRuntime(),
        {
          queues: { jobs: 'https://sqs.us-east-1.amazonaws.com/123456/jobs' },
          deadLetterQueues: { jobs: 'https://sqs.us-east-1.amazonaws.com/123456/jobs-dlq' },
          client: transport,
        },
        {
          error: (msg: string) => {
            logged = msg;
          },
          warn: (msg: string) => {
            logged = msg;
          },
        },
      );
      await queue.connect();

      const jobs = await queue.reserve('jobs', 1, 1000000);
      await expect(
        queue.deadLetter('jobs', jobs[0].id, 1000000, jobs[0].claimToken ?? jobs[0].id),
      ).rejects.toThrow('network error');

      expect(logged).not.toContain('DLQ network error');
      // Source message should NOT be deleted when DLQ send fails
      expect(deletedReceipt).toBe('');
    });

    it('source delete failure logs duplicate-risk message (DLQ send succeeds)', async () => {
      let logged = '';
      let deletedReceipt = '';
      const transport: ISqsTransport = {
        send: () => Promise.resolve(), // DLQ send succeeds
        receive: () =>
          Promise.resolve([
            {
              body: JSON.stringify({ v: 1, id: 'j1', name: 'jobs', data: {}, maxAttempts: 3 }),
              receiptHandle: 'handle-j1',
              approximateReceiveCount: '3',
            },
          ]),
        delete: (_q, receipt) => {
          deletedReceipt = receipt;
          return Promise.reject(new Error('source delete network error'));
        },
        changeVisibility: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      const queue = new SqsQueue(
        createRuntime(),
        {
          queues: { jobs: 'https://sqs.us-east-1.amazonaws.com/123456/jobs' },
          deadLetterQueues: { jobs: 'https://sqs.us-east-1.amazonaws.com/123456/jobs-dlq' },
          client: transport,
        },
        {
          error: (msg: string) => {
            logged = msg;
          },
          warn: (msg: string) => {
            logged = msg;
          },
        },
      );
      await queue.connect();

      const jobs = await queue.reserve('jobs', 1, 1000000);
      await expect(
        queue.deadLetter('jobs', jobs[0].id, 1000000, jobs[0].claimToken ?? jobs[0].id),
      ).rejects.toThrow('network error');

      // Source-delete failure logs duplicate-risk message
      expect(logged).toContain('possible duplicate on re-claim');
      // DLQ send DID succeed (no DLQ send failure log)
      expect(logged).not.toContain('DLQ send');
      // Delete was attempted
      expect(deletedReceipt).toBe('handle-j1');
    });
  });

  describe('reserve() with logger', () => {
    it('logs when message has no receiptHandle', async () => {
      let logged = '';
      const transport: ISqsTransport = {
        send: () => Promise.resolve(),
        receive: () =>
          Promise.resolve([
            {
              body: JSON.stringify({ v: 1, id: 'j1', name: 'jobs', data: {}, maxAttempts: 3 }),
              receiptHandle: '',
              approximateReceiveCount: '1',
            },
          ]),
        delete: () => Promise.resolve(),
        changeVisibility: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      const queue = new SqsQueue(
        createRuntime(),
        {
          queues: { jobs: 'https://sqs.us-east-1.amazonaws.com/123456/jobs' },
          deadLetterQueues: { jobs: 'https://sqs.local/dead' },
          client: transport,
        },
        {
          error: (msg: string) => {
            logged = msg;
          },
          warn: (msg: string) => {
            logged = msg;
          },
        },
      );
      await queue.connect();

      const jobs = await queue.reserve('jobs', 1, 1000000);
      expect(jobs).toHaveLength(0);
      expect(logged).toContain('no ReceiptHandle');
    });
  });

  describe('the header channel (M90i / X34-1)', () => {
    /** Builds an SQS queue whose one message carries `headers` verbatim. */
    function queueDelivering(headers: unknown, log?: (m: string) => void) {
      const envelope: Record<string, unknown> = {
        v: 1,
        id: 'j1',
        name: 'jobs',
        data: {},
        maxAttempts: 3,
      };
      if (headers !== undefined) {
        envelope.headers = headers;
      }
      const transport: ISqsTransport = {
        send: () => Promise.resolve(),
        receive: () =>
          Promise.resolve([
            {
              body: JSON.stringify(envelope),
              receiptHandle: 'handle-j1',
              approximateReceiveCount: '1',
            },
          ]),
        delete: () => Promise.resolve(),
        changeVisibility: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      return new SqsQueue(
        createRuntime(),
        {
          queues: { jobs: 'https://sqs.us-east-1.amazonaws.com/123456/jobs' },
          deadLetterQueues: { jobs: 'https://sqs.local/dead' },
          client: transport,
        },
        log === undefined ? undefined : { error: log, warn: log },
      );
    }

    it('delivers a well-formed header map', async () => {
      const queue = queueDelivering({ traceparent: 'tp', 'x-tenant': 't1' });
      await queue.connect();
      const [job] = await queue.reserve('jobs', 1, 1000000);
      expect(job?.headers).toEqual({ traceparent: 'tp', 'x-tenant': 't1' });
    });

    it('leaves the member absent when the envelope carried none', async () => {
      const queue = queueDelivering(undefined);
      await queue.connect();
      const [job] = await queue.reserve('jobs', 1, 1000000);
      expect(job).toBeDefined();
      expect('headers' in (job as object)).toBe(false);
    });

    for (const [label, value] of [
      ['a non-object', 'not-a-map'],
      ['null', null],
      ['an array', ['traceparent', 'tp']],
      ['a map with a non-string value', { traceparent: 'tp', depth: 3 }],
    ] as const) {
      it(`DROPS ${label} and still runs the job`, async () => {
        // Losing the work in order to protect the record of it is the inversion
        // this package rejects elsewhere: the job runs, untraced, and the drop
        // is reported.
        let logged = '';
        const queue = queueDelivering(value, (m) => {
          logged = m;
        });
        await queue.connect();

        const [job] = await queue.reserve('jobs', 1, 1000000);
        expect(job).toBeDefined();
        expect('headers' in (job as object)).toBe(false);
        expect(logged).toContain('malformed headers dropped');
        expect(logged).toContain('j1');
      });
    }

    it('drops a malformed map silently when no logger is configured', async () => {
      const queue = queueDelivering('not-a-map');
      await queue.connect();
      const [job] = await queue.reserve('jobs', 1, 1000000);
      expect(job).toBeDefined();
      expect('headers' in (job as object)).toBe(false);
    });

    it('round-trips an enqueued header map through the envelope', async () => {
      const transport = new FakeSqsTransport();
      const queue = new SqsQueue(createRuntime(), {
        queues: { jobs: 'https://sqs.us-east-1.amazonaws.com/123456/jobs' },
        deadLetterQueues: { jobs: 'https://sqs.local/dead' },
        client: transport,
      });
      await queue.connect();
      await queue.enqueue({
        id: 'j1',
        name: 'jobs',
        data: {},
        attempts: 0,
        maxAttempts: 3,
        availableAtMs: 0,
        headers: { traceparent: 'tp' },
      });

      // The map is on the WIRE, not merely in memory. The send is asserted
      // first so neither of these can pass for a message that never left.
      expect(transport.sent).toHaveLength(1);
      expect(JSON.parse(transport.sent[0]!.body).headers).toEqual({ traceparent: 'tp' });
    });

    it('writes NO headers key for a job that carried none', async () => {
      const transport = new FakeSqsTransport();
      const queue = new SqsQueue(createRuntime(), {
        queues: { jobs: 'https://sqs.us-east-1.amazonaws.com/123456/jobs' },
        deadLetterQueues: { jobs: 'https://sqs.local/dead' },
        client: transport,
      });
      await queue.connect();
      await queue.enqueue({
        id: 'j1',
        name: 'jobs',
        data: {},
        attempts: 0,
        maxAttempts: 3,
        availableAtMs: 0,
      });

      // `?? '{}'` here would be a vacuity hole: `'headers' in {}` is already
      // false, so the assertion would pass for a message that was never sent.
      expect(transport.sent).toHaveLength(1);
      expect('headers' in JSON.parse(transport.sent[0]!.body)).toBe(false);
    });
  });

  describe('findReceiptEntry expired', () => {
    it('removes and returns undefined for expired receipt', async () => {
      let deletedReceipt = '';
      const transport: ISqsTransport = {
        send: () => Promise.resolve(),
        receive: () =>
          Promise.resolve([
            {
              body: JSON.stringify({ v: 1, id: 'j1', name: 'jobs', data: {}, maxAttempts: 3 }),
              receiptHandle: 'handle-j1',
              approximateReceiveCount: '1',
            },
          ]),
        delete: (_q, receipt) => {
          deletedReceipt = receipt;
          return Promise.resolve();
        },
        changeVisibility: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      // Runtime with a now() that makes the receipt expired immediately
      const runtime: IRuntimeServices = {
        platform: () => 'node' as ReturnType<IRuntimeServices['platform']>,
        uuid: () => 'uuid-1',
        now: () => 1000000,
        setTimeout: (_fn: () => void) => 1 as unknown as ReturnType<typeof setTimeout>,
        clearTimeout: () => {},
        setInterval: () => 1 as unknown as ReturnType<typeof setInterval>,
        clearInterval: () => {},
        randomBytes: () => new Uint8Array(16),
        subtle: undefined,
        hostname: 'test',
        version: '0.1.0',
        hrtime: () => 0,
        fs: undefined,
        env: {},
        exit: () => {},
      } as unknown as IRuntimeServices;
      const queue = new SqsQueue(runtime, {
        queues: { jobs: 'https://sqs.us-east-1.amazonaws.com/123456/jobs' },
        deadLetterQueues: { jobs: 'https://sqs.local/dead' },
        client: transport,
      });
      await queue.connect();

      // Reserve with a nowMs that is 1s BEFORE the runtime's now()
      const jobs = await queue.reserve('jobs', 1, 999900);
      expect(jobs).toHaveLength(1);

      // Now ack with an expired handle — the entry was stored with claimExpiresAtMs
      // = 999900 + 30*1000 = 1029900, but runtime.now() = 1000000 < 1029900
      // so the receipt is NOT expired. Let's advance time past expiry.
      (runtime as unknown as { now: () => number }).now = () => 2000000;

      // The entry should now be expired — ack rejects without deleting
      await expect(queue.ack('jobs', jobs[0].id, jobs[0].claimToken ?? jobs[0].id)).rejects.toThrow(
        'queue job claim is stale',
      );
      expect(deletedReceipt).toBe(''); // not deleted because entry expired
    });
  });
});

// Guarded real-import: exercises the lazy-load path through loadSqsModule.
// The SDK module is pinned in deno.lock so the import resolves; connect()
// sets #ready to true. Disconnect afterwards to clean up.
describe('SqsQueue — lazy SDK load', () => {
  it('connect without an injected client exercises the loadSqsModule() path', async () => {
    const runtime = createRuntime();
    const queue = new SqsQueue(runtime, {
      queues: { jobs: 'https://sqs.us-east-1.amazonaws.com/123456/jobs' },
      deadLetterQueues: { jobs: 'https://sqs.local/dead' },
    });

    // The SDK module is cached in deno.lock, so connect() resolves (loadSqsModule
    // is exercised) and the queue becomes ready. Disconnect to clean up.
    await queue.connect();
    expect(queue.isReady()).toBe(true);
    await queue.disconnect();
    expect(queue.isReady()).toBe(false);
  });
});

// loadSqsModule exported
describe('loadSqsModule (exported)', () => {
  it('is exported as a function', async () => {
    const mod = await import('../../src/adapters/sqs-queue.ts');
    expect(typeof mod.loadSqsModule).toBe('function');
  });

  it('the REAL SDK module adapts to a port carrying every member the code calls', async () => {
    const { loadSqsModule, adaptSqsModule } = await import('../../src/adapters/sqs-queue.ts');

    // Loads `npm:` for real (pinned in deno.lock), then adapts it. Asserting the
    // adapted PORT rather than just reaching the import line is what catches SDK
    // drift: a renamed constructor throws here, and a member the adapter forgot
    // to build is caught by name. A bare `try { await load() } catch {}` covered
    // the line while asserting nothing and could not fail.
    const mod = await loadSqsModule();
    const port = adaptSqsModule(mod, { region: 'us-east-1' }) as unknown as Record<string, unknown>;

    for (const member of ['send', 'receive', 'delete', 'changeVisibility', 'close']) {
      expect(typeof port[member]).toBe('function');
    }
  });
});

// adaptSqsModule coverage
describe('adaptSqsModule', () => {
  it('creates transport from SDK module', async () => {
    const { adaptSqsModule } = await import('../../src/adapters/sqs-queue.ts');

    const fakeClient = {
      send: async (_cmd: unknown) => {
        await Promise.resolve();
        return {
          Messages: [{ Body: 'test', ReceiptHandle: 'handle-1', Attributes: {} }],
        };
      },
      destroy: async () => {
        await Promise.resolve();
      },
    };

    const mod = {
      SQSClient: class {
        send = fakeClient.send;
        destroy = fakeClient.destroy;
      },
      SendMessageCommand: class {
        constructor(public input: Record<string, unknown>) {}
      },
      ReceiveMessageCommand: class {
        constructor(public input: Record<string, unknown>) {}
      },
      DeleteMessageCommand: class {
        constructor(public input: Record<string, unknown>) {}
      },
      ChangeMessageVisibilityCommand: class {
        constructor(public input: Record<string, unknown>) {}
      },
    };

    const transport = adaptSqsModule(
      mod as unknown as import('../../src/adapters/sqs-queue.ts').SqsSdkModule,
      { region: 'us-east-1', endpoint: 'http://localhost:9324' },
    );

    await transport.send('http://localhost:9324/queue', 'hello');
    const messages = await transport.receive('http://localhost:9324/queue', 10, 30);
    expect(messages.length).toBe(1);
    await transport.delete('http://localhost:9324/queue', 'handle-1');
    await transport.changeVisibility('http://localhost:9324/queue', 'handle-1', 60);
    await transport.close();
  });

  it('passes credentials to client config', async () => {
    const { adaptSqsModule } = await import('../../src/adapters/sqs-queue.ts');

    let capturedConfig: Record<string, unknown> = {};
    const fakeClient = {
      send: (_cmd: unknown) => ({ Messages: [] }),
      destroy: async () => {},
    };
    const mod = {
      SQSClient: class {
        constructor(config: Record<string, unknown>) {
          capturedConfig = config;
        }
        send = fakeClient.send;
        destroy = fakeClient.destroy;
      },
      SendMessageCommand: class {
        constructor(public input: Record<string, unknown>) {}
      },
      ReceiveMessageCommand: class {
        constructor(public input: Record<string, unknown>) {}
      },
      DeleteMessageCommand: class {
        constructor(public input: Record<string, unknown>) {}
      },
      ChangeMessageVisibilityCommand: class {
        constructor(public input: Record<string, unknown>) {}
      },
    };

    adaptSqsModule(mod as unknown as import('../../src/adapters/sqs-queue.ts').SqsSdkModule, {
      region: 'eu-west-1',
      credentials: { accessKeyId: 'k', secretAccessKey: 's' },
      endpoint: 'http://localhost:9324',
    });

    expect(capturedConfig.region).toBe('eu-west-1');
    expect(capturedConfig.credentials).toEqual({ accessKeyId: 'k', secretAccessKey: 's' });
    expect(capturedConfig.endpoint).toBe('http://localhost:9324');
  });

  it('receive defaults to empty array when Messages is missing', async () => {
    const { adaptSqsModule } = await import('../../src/adapters/sqs-queue.ts');

    const fakeClient = {
      send: (_cmd: unknown) => ({}),
      destroy: async () => {},
    };
    const mod = {
      SQSClient: class {
        send = fakeClient.send;
        destroy = fakeClient.destroy;
      },
      SendMessageCommand: class {
        constructor(public input: Record<string, unknown>) {}
      },
      ReceiveMessageCommand: class {
        constructor(public input: Record<string, unknown>) {}
      },
      DeleteMessageCommand: class {
        constructor(public input: Record<string, unknown>) {}
      },
      ChangeMessageVisibilityCommand: class {
        constructor(public input: Record<string, unknown>) {}
      },
    };

    const transport = adaptSqsModule(
      mod as unknown as import('../../src/adapters/sqs-queue.ts').SqsSdkModule,
      { region: 'us-east-1' },
    );

    const messages = await transport.receive('http://localhost:9324/queue', 10, 30);
    expect(messages.length).toBe(0);
    await transport.close();
  });

  it('receive handles messages with missing Body and ReceiptHandle', async () => {
    const { adaptSqsModule } = await import('../../src/adapters/sqs-queue.ts');

    const fakeClient = {
      send: (_cmd: unknown) => ({
        Messages: [{}],
      }),
      destroy: async () => {},
    };
    const mod = {
      SQSClient: class {
        send = fakeClient.send;
        destroy = fakeClient.destroy;
      },
      SendMessageCommand: class {
        constructor(public input: Record<string, unknown>) {}
      },
      ReceiveMessageCommand: class {
        constructor(public input: Record<string, unknown>) {}
      },
      DeleteMessageCommand: class {
        constructor(public input: Record<string, unknown>) {}
      },
      ChangeMessageVisibilityCommand: class {
        constructor(public input: Record<string, unknown>) {}
      },
    };

    const transport = adaptSqsModule(
      mod as unknown as import('../../src/adapters/sqs-queue.ts').SqsSdkModule,
      { region: 'us-east-1' },
    );

    const messages = await transport.receive('http://localhost:9324/queue', 10, 30);
    expect(messages.length).toBe(1);
    expect(messages[0].body).toBe('');
    expect(messages[0].receiptHandle).toBe('');
    await transport.close();
  });
});

// A2: C1 — class-level lazy SQS config
describe('C1: class-level lazy SQS config', () => {
  it('adaptSqsModule forwards region, endpoint, and credentials to SQSClient', async () => {
    const { adaptSqsModule } = await import('../../src/adapters/sqs-queue.ts');
    let capturedConfig: Record<string, unknown> | undefined;
    const mod = {
      SQSClient: class {
        constructor(cfg: Record<string, unknown>) {
          capturedConfig = cfg;
        }
        send = () => Promise.resolve({});
        destroy = () => Promise.resolve();
      },
      SendMessageCommand: class {},
      ReceiveMessageCommand: class {},
      DeleteMessageCommand: class {},
      ChangeMessageVisibilityCommand: class {},
    };
    adaptSqsModule(mod as unknown as import('../../src/adapters/sqs-queue.ts').SqsSdkModule, {
      region: 'us-west-2',
      credentials: { accessKeyId: 'AKIA', secretAccessKey: 'secret' },
      endpoint: 'http://elasticmq:9324',
    });
    expect(capturedConfig).not.toBeUndefined();
    expect(capturedConfig!.region).toBe('us-west-2');
    expect(capturedConfig!.endpoint).toBe('http://elasticmq:9324');
    expect(capturedConfig!.credentials).toEqual({ accessKeyId: 'AKIA', secretAccessKey: 'secret' });
  });
});

// A2: C2 — maxAttempts preserved
describe('C2: maxAttempts preserved', () => {
  it('reserve returns StoredJob with maxAttempts from envelope (ne 3)', async () => {
    const transport: import('../../src/adapters/sqs-queue.ts').ISqsTransport = {
      send: () => Promise.resolve(),
      receive: () =>
        Promise.resolve([
          {
            body: JSON.stringify({
              v: 1,
              id: 'job-1',
              name: 'jobs',
              data: { x: 1 },
              maxAttempts: 5,
            }),
            receiptHandle: 'handle-1',
            approximateReceiveCount: '1',
          },
        ]),
      delete: () => Promise.resolve(),
      changeVisibility: () => Promise.resolve(),
      close: () => Promise.resolve(),
    };
    const queue = new SqsQueue(createRuntime(), {
      queues: { jobs: 'http://localhost:9324/jobs' },
      deadLetterQueues: { jobs: 'https://sqs.local/dead' },
      client: transport,
    });
    await queue.connect();

    const jobs = await queue.reserve<{ x: number }>('jobs', 10, 1000000);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].maxAttempts).toBe(5);
  });
});

// A2: C10 — DLQ receives original body (not '')
describe('C10: DLQ receives original body', () => {
  it('deadLetter forwards original envelope body to DLQ', async () => {
    const sentAll: Array<{ queueUrl: string; body: string }> = [];
    const originalBody = JSON.stringify({
      v: 1,
      id: 'job-dlq',
      name: 'jobs',
      data: { important: true },
      maxAttempts: 3,
    });
    const transport: import('../../src/adapters/sqs-queue.ts').ISqsTransport = {
      send: (q, b) => {
        sentAll.push({ queueUrl: q, body: b });
        return Promise.resolve();
      },
      receive: () =>
        Promise.resolve([
          {
            body: originalBody,
            receiptHandle: 'receipt-handle-1',
            approximateReceiveCount: '3',
          },
        ]),
      delete: () => Promise.resolve(),
      changeVisibility: () => Promise.resolve(),
      close: () => Promise.resolve(),
    };
    const queue = new SqsQueue(createRuntime(), {
      queues: { jobs: 'http://localhost:9324/jobs' },
      deadLetterQueues: { jobs: 'http://localhost:9324/jobs-dlq' },
      client: transport,
    });
    await queue.connect();

    const jobs = await queue.reserve<{ important: boolean }>('jobs', 10, 1000000);
    expect(jobs).toHaveLength(1);
    await queue.deadLetter('jobs', jobs[0].id, 1000000, jobs[0].claimToken ?? jobs[0].id);

    const dlqSend = sentAll.find((s) => s.queueUrl === 'http://localhost:9324/jobs-dlq');
    expect(dlqSend).not.toBeUndefined();
    expect(dlqSend!.body).toBe(originalBody);
    expect(dlqSend!.body).not.toBe('');
  });
});

describe('SqsQueue stable identity and current receipt', () => {
  it('exposes stable envelope id on first reserve and keeps it on redelivery', async () => {
    const originalBody = JSON.stringify({
      v: 1,
      id: 'job-stable-1',
      name: 'jobs',
      data: { important: true },
      maxAttempts: 3,
    });

    let callCount = 0;
    const transport: ISqsTransport = {
      send: () => Promise.resolve(),
      receive: () => {
        callCount++;
        const receiptHandle = callCount === 1 ? 'receipt-A' : 'receipt-B';
        return Promise.resolve([
          {
            body: originalBody,
            receiptHandle,
            approximateReceiveCount: String(callCount),
          },
        ]);
      },
      delete: () => Promise.resolve(),
      changeVisibility: () => Promise.resolve(),
      close: () => Promise.resolve(),
    };

    const queue = new SqsQueue(createRuntime(), {
      queues: { jobs: 'http://localhost:9324/jobs' },
      deadLetterQueues: { jobs: 'https://sqs.local/dead' },
      client: transport,
    });
    await queue.connect();

    // First reserve — uses receipt A
    const jobs1 = await queue.reserve<{ important: boolean }>('jobs', 10, 1000000);
    expect(jobs1).toHaveLength(1);
    expect(jobs1[0].id).toBe('job-stable-1');

    // Second reserve (redelivery) — uses receipt B, but ID remains stable
    const jobs2 = await queue.reserve<{ important: boolean }>('jobs', 10, 1000000);
    expect(jobs2).toHaveLength(1);
    expect(jobs2[0].id).toBe('job-stable-1');
  });

  it('ack uses current receipt handle after redelivery, never the original', async () => {
    const originalBody = JSON.stringify({
      v: 1,
      id: 'job-stable-1',
      name: 'jobs',
      data: {},
      maxAttempts: 3,
    });

    let callCount = 0;
    const deletedReceipts: string[] = [];
    const transport: ISqsTransport = {
      send: () => Promise.resolve(),
      receive: () => {
        callCount++;
        const receiptHandle = callCount === 1 ? 'receipt-A' : 'receipt-B';
        return Promise.resolve([
          {
            body: originalBody,
            receiptHandle,
            approximateReceiveCount: String(callCount),
          },
        ]);
      },
      delete: (_q, receiptHandle) => {
        deletedReceipts.push(receiptHandle);
        return Promise.resolve();
      },
      changeVisibility: () => Promise.resolve(),
      close: () => Promise.resolve(),
    };

    const queue = new SqsQueue(createRuntime(), {
      queues: { jobs: 'http://localhost:9324/jobs' },
      deadLetterQueues: { jobs: 'https://sqs.local/dead' },
      client: transport,
    });
    await queue.connect();

    // First reserve (receipt A)
    const jobs1 = await queue.reserve('jobs', 10, 1000000);
    expect(jobs1[0].id).toBe('job-stable-1');
    const claimTokenA = jobs1[0].claimToken!;

    // Redelivery (receipt B) — overwrites the stored receipt
    const jobs2 = await queue.reserve('jobs', 10, 1000000);
    const claimTokenB = jobs2[0].claimToken!;

    // Ack uses receipt B (current), NOT receipt A
    await queue.ack('jobs', 'job-stable-1', claimTokenB);

    expect(deletedReceipts).toContain('receipt-B');
    expect(deletedReceipts).not.toContain('receipt-A');

    // Stale ack with claimToken A must reject (entry was overwritten)
    await expect(queue.ack('jobs', 'job-stable-1', claimTokenA)).rejects.toThrow(
      'queue job claim is stale',
    );
    expect(deletedReceipts).toHaveLength(1); // still only receipt-B
  });

  it('requeue uses current receipt handle after redelivery', async () => {
    const originalBody = JSON.stringify({
      v: 1,
      id: 'job-stable-1',
      name: 'jobs',
      data: {},
      maxAttempts: 3,
    });

    let callCount = 0;
    const visibilityReceipts: string[] = [];
    const transport: ISqsTransport = {
      send: () => Promise.resolve(),
      receive: () => {
        callCount++;
        const receiptHandle = callCount === 1 ? 'receipt-A' : 'receipt-B';
        return Promise.resolve([
          {
            body: originalBody,
            receiptHandle,
            approximateReceiveCount: String(callCount),
          },
        ]);
      },
      delete: () => Promise.resolve(),
      changeVisibility: (_q, receiptHandle) => {
        visibilityReceipts.push(receiptHandle);
        return Promise.resolve();
      },
      close: () => Promise.resolve(),
    };

    const queue = new SqsQueue(createRuntime(), {
      queues: { jobs: 'http://localhost:9324/jobs' },
      deadLetterQueues: { jobs: 'https://sqs.local/dead' },
      client: transport,
    });
    await queue.connect();

    // First reserve (receipt A)
    const jobs1 = await queue.reserve('jobs', 10, 1000000);
    const claimTokenA = jobs1[0].claimToken!;

    // Redelivery (receipt B)
    const jobs2 = await queue.reserve('jobs', 10, 1000000);
    const claimTokenB = jobs2[0].claimToken!;

    // Requeue uses receipt B
    await queue.requeue('jobs', 'job-stable-1', 2000000, 2, claimTokenB);

    expect(visibilityReceipts).toContain('receipt-B');
    expect(visibilityReceipts).not.toContain('receipt-A');

    // Stale requeue with claimToken A must reject
    await expect(queue.requeue('jobs', 'job-stable-1', 2000000, 2, claimTokenA)).rejects.toThrow(
      'queue job claim is stale',
    );
    expect(visibilityReceipts).toHaveLength(1); // still only receipt-B
  });

  it('deadLetter uses current receipt and original body after redelivery', async () => {
    const originalBody = JSON.stringify({
      v: 1,
      id: 'job-stable-1',
      name: 'jobs',
      data: { important: true },
      maxAttempts: 3,
    });

    let callCount = 0;
    const sentAll: Array<{ queueUrl: string; body: string }> = [];
    const deletedReceipts: string[] = [];
    const transport: ISqsTransport = {
      send: (q, b) => {
        sentAll.push({ queueUrl: q, body: b });
        return Promise.resolve();
      },
      receive: () => {
        callCount++;
        const receiptHandle = callCount === 1 ? 'receipt-A' : 'receipt-B';
        return Promise.resolve([
          {
            body: originalBody,
            receiptHandle,
            approximateReceiveCount: String(callCount),
          },
        ]);
      },
      delete: (_q, receiptHandle) => {
        deletedReceipts.push(receiptHandle);
        return Promise.resolve();
      },
      changeVisibility: () => Promise.resolve(),
      close: () => Promise.resolve(),
    };

    const queue = new SqsQueue(createRuntime(), {
      queues: { jobs: 'http://localhost:9324/jobs' },
      deadLetterQueues: { jobs: 'http://localhost:9324/jobs-dlq' },
      client: transport,
    });
    await queue.connect();

    // First reserve (receipt A)
    await queue.reserve('jobs', 10, 1000000);

    // Redelivery (receipt B)
    const jobs = await queue.reserve<{ important: boolean }>('jobs', 10, 1000000);

    // DeadLetter uses receipt B and forwards original body
    await queue.deadLetter('jobs', jobs[0].id, 1000000, jobs[0].claimToken ?? jobs[0].id);

    const dlqSend = sentAll.find((s) => s.queueUrl === 'http://localhost:9324/jobs-dlq');
    expect(dlqSend).not.toBeUndefined();
    expect(dlqSend!.body).toBe(originalBody);

    // Delete uses current receipt B, never A
    expect(deletedReceipts).toContain('receipt-B');
    expect(deletedReceipts).not.toContain('receipt-A');
  });
});

// Finding 4: Stale claim overlap tests
describe('SqsQueue — Finding 4: stale claim overlap prevention', () => {
  it('stale ack on receipt A does not delete receipt B', async () => {
    // Simulates: worker A holds receipt A, worker B gets receipt B for same job,
    // worker A's stale ack must not delete receipt B.
    const originalBody = JSON.stringify({
      v: 1,
      id: 'job-stable-1',
      name: 'jobs',
      data: {},
      maxAttempts: 3,
    });

    const deletedReceipts: string[] = [];
    const transport: ISqsTransport = {
      send: () => Promise.resolve(),
      receive: () =>
        Promise.resolve([
          {
            body: originalBody,
            receiptHandle: 'receipt-B',
            approximateReceiveCount: '2',
          },
        ]),
      delete: (_q, receiptHandle) => {
        deletedReceipts.push(receiptHandle);
        return Promise.resolve();
      },
      changeVisibility: () => Promise.resolve(),
      close: () => Promise.resolve(),
    };

    const queue = new SqsQueue(createRuntime(), {
      queues: { jobs: 'http://localhost:9324/jobs' },
      deadLetterQueues: { jobs: 'https://sqs.local/dead' },
      client: transport,
    });
    await queue.connect();

    // Reserve B (simulates B arriving after A's claim expired)
    const jobs = await queue.reserve('jobs', 1, 1000000);
    expect(jobs.length).toBe(1);
    const claimTokenB = jobs[0].claimToken!;

    // Stale ack with receipt A's claim token (not B's)
    await expect(queue.ack('jobs', 'job-stable-1', 'stale-claim-token-A')).rejects.toThrow(
      'queue job claim is stale',
    );

    // Receipt B should NOT have been deleted
    expect(deletedReceipts).not.toContain('receipt-B');
    expect(deletedReceipts).not.toContain('stale-claim-token-A');

    // B can still settle itself
    await queue.ack('jobs', 'job-stable-1', claimTokenB);
    expect(deletedReceipts).toContain('receipt-B');
  });

  it('stale requeue on receipt A does not affect receipt B', async () => {
    const originalBody = JSON.stringify({
      v: 1,
      id: 'job-stable-1',
      name: 'jobs',
      data: {},
      maxAttempts: 3,
    });

    const visibilityReceipts: string[] = [];
    const transport: ISqsTransport = {
      send: () => Promise.resolve(),
      receive: () =>
        Promise.resolve([
          {
            body: originalBody,
            receiptHandle: 'receipt-B',
            approximateReceiveCount: '2',
          },
        ]),
      delete: () => Promise.resolve(),
      changeVisibility: (_q, _r, _s) => {
        visibilityReceipts.push('receipt-B');
        return Promise.resolve();
      },
      close: () => Promise.resolve(),
    };

    const queue = new SqsQueue(createRuntime(), {
      queues: { jobs: 'http://localhost:9324/jobs' },
      deadLetterQueues: { jobs: 'https://sqs.local/dead' },
      client: transport,
    });
    await queue.connect();

    const jobs = await queue.reserve('jobs', 1, 1000000);
    const claimTokenB = jobs[0].claimToken!;

    // Stale requeue with A's claim token
    await expect(
      queue.requeue('jobs', 'job-stable-1', 2000000, 2, 'stale-claim-token-A'),
    ).rejects.toThrow('queue job claim is stale');

    // Receipt B should NOT have been touched
    expect(visibilityReceipts).not.toContain('receipt-B');

    // B can still requeue itself
    await queue.requeue('jobs', 'job-stable-1', 2000000, 2, claimTokenB);
    expect(visibilityReceipts).toContain('receipt-B');
  });

  it('stale deadLetter on receipt A does not affect receipt B', async () => {
    const originalBody = JSON.stringify({
      v: 1,
      id: 'job-stable-1',
      name: 'jobs',
      data: {},
      maxAttempts: 3,
    });

    const deletedReceipts: string[] = [];
    const transport: ISqsTransport = {
      send: () => Promise.resolve(),
      receive: () =>
        Promise.resolve([
          {
            body: originalBody,
            receiptHandle: 'receipt-B',
            approximateReceiveCount: '3',
          },
        ]),
      delete: (_q, receiptHandle) => {
        deletedReceipts.push(receiptHandle);
        return Promise.resolve();
      },
      changeVisibility: () => Promise.resolve(),
      close: () => Promise.resolve(),
    };

    const queue = new SqsQueue(createRuntime(), {
      queues: { jobs: 'http://localhost:9324/jobs' },
      deadLetterQueues: { jobs: 'http://localhost:9324/jobs-dlq' },
      client: transport,
    });
    await queue.connect();

    const jobs = await queue.reserve('jobs', 1, 1000000);
    const claimTokenB = jobs[0].claimToken!;

    // Stale deadLetter with A's claim token
    await expect(
      queue.deadLetter('jobs', 'job-stable-1', 1000000, 'stale-claim-token-A'),
    ).rejects.toThrow('queue job claim is stale');

    // Receipt B should NOT have been deleted
    expect(deletedReceipts).not.toContain('receipt-B');

    // B can still deadLetter itself
    await queue.deadLetter('jobs', 'job-stable-1', 1000000, claimTokenB);
    expect(deletedReceipts).toContain('receipt-B');
  });
});

// B4 — SQS envelope validation
describe('SqsQueue — B4 envelope validation', () => {
  function baseTransport(override?: Partial<ISqsTransport>): ISqsTransport {
    return {
      send: () => Promise.resolve(),
      receive: () => Promise.resolve([]),
      delete: () => Promise.resolve(),
      changeVisibility: () => Promise.resolve(),
      close: () => Promise.resolve(),
      ...override,
    };
  }

  it('skips empty JSON object and still processes valid message after', async () => {
    const transport = baseTransport({
      receive: () =>
        Promise.resolve([
          { body: '{}', receiptHandle: 'h-bad', approximateReceiveCount: '1' },
          {
            body: JSON.stringify({
              v: 1,
              id: 'good',
              name: 'jobs',
              data: { ok: true },
              maxAttempts: 3,
            }),
            receiptHandle: 'h-good',
            approximateReceiveCount: '1',
          },
        ]),
    });
    const queue = new SqsQueue(createRuntime(), {
      queues: { jobs: 'http://localhost/jobs' },
      deadLetterQueues: { jobs: 'https://sqs.local/dead' },
      client: transport,
    });
    await queue.connect();

    const jobs = await queue.reserve<{ ok: boolean }>('jobs', 10, 1000000);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].id).toBe('good');
  });

  it('skips wrong version and reports diagnostic', async () => {
    let diagnostic = '';
    const transport = baseTransport({
      receive: () =>
        Promise.resolve([
          {
            body: JSON.stringify({ v: 99, id: 'bad-v', name: 'jobs', data: {}, maxAttempts: 3 }),
            receiptHandle: 'h-1',
            approximateReceiveCount: '1',
          },
        ]),
    });
    const queue = new SqsQueue(
      createRuntime(),
      {
        queues: { jobs: 'http://localhost/jobs' },
        deadLetterQueues: { jobs: 'https://sqs.local/dead' },
        client: transport,
      },
      {
        error: (msg: string) => {
          diagnostic = msg;
        },
        warn: (msg: string) => {
          diagnostic = msg;
        },
      },
    );
    await queue.connect();

    const jobs = await queue.reserve('jobs', 10, 1000000);
    expect(jobs).toHaveLength(0);
    await queue.disconnect(); // Drains detached unreadable retirement and its diagnostic.
    expect(diagnostic).toContain('invalid envelope');
  });

  it('skips missing/non-string id', async () => {
    const transport = baseTransport({
      receive: () =>
        Promise.resolve([
          {
            body: JSON.stringify({ v: 1, id: 123, name: 'jobs', data: {}, maxAttempts: 3 }),
            receiptHandle: 'h-1',
            approximateReceiveCount: '1',
          },
        ]),
    });
    const queue = new SqsQueue(createRuntime(), {
      queues: { jobs: 'http://localhost/jobs' },
      deadLetterQueues: { jobs: 'https://sqs.local/dead' },
      client: transport,
    });
    await queue.connect();

    const jobs = await queue.reserve('jobs', 10, 1000000);
    expect(jobs).toHaveLength(0);
  });

  it('skips mismatched name (cross-routed)', async () => {
    const transport = baseTransport({
      receive: () =>
        Promise.resolve([
          {
            body: JSON.stringify({ v: 1, id: 'j1', name: 'other-queue', data: {}, maxAttempts: 3 }),
            receiptHandle: 'h-1',
            approximateReceiveCount: '1',
          },
        ]),
    });
    const queue = new SqsQueue(createRuntime(), {
      queues: { jobs: 'http://localhost/jobs' },
      deadLetterQueues: { jobs: 'https://sqs.local/dead' },
      client: transport,
    });
    await queue.connect();

    const jobs = await queue.reserve('jobs', 10, 1000000);
    expect(jobs).toHaveLength(0);
  });

  it('skips invalid maxAttempts (NaN)', async () => {
    const transport = baseTransport({
      receive: () =>
        Promise.resolve([
          {
            body: JSON.stringify({ v: 1, id: 'j1', name: 'jobs', data: {}, maxAttempts: NaN }),
            receiptHandle: 'h-1',
            approximateReceiveCount: '1',
          },
        ]),
    });
    const queue = new SqsQueue(createRuntime(), {
      queues: { jobs: 'http://localhost/jobs' },
      deadLetterQueues: { jobs: 'https://sqs.local/dead' },
      client: transport,
    });
    await queue.connect();

    const jobs = await queue.reserve('jobs', 10, 1000000);
    expect(jobs).toHaveLength(0);
  });

  it('skips invalid ApproximateReceiveCount (NaN)', async () => {
    const transport = baseTransport({
      receive: () =>
        Promise.resolve([
          {
            body: JSON.stringify({ v: 1, id: 'j1', name: 'jobs', data: {}, maxAttempts: 3 }),
            receiptHandle: 'h-1',
            approximateReceiveCount: 'not-a-number',
          },
        ]),
    });
    const queue = new SqsQueue(
      createRuntime(),
      {
        queues: { jobs: 'http://localhost/jobs' },
        deadLetterQueues: { jobs: 'https://sqs.local/dead' },
        client: transport,
      },
      {
        error: () => {},
        warn: () => {},
      },
    );
    await queue.connect();

    const jobs = await queue.reserve('jobs', 10, 1000000);
    expect(jobs).toHaveLength(0);
  });

  it('skips malformed JSON and processes valid message immediately after', async () => {
    const transport = baseTransport({
      receive: () =>
        Promise.resolve([
          { body: 'NOT-JSON{{{', receiptHandle: 'h-bad', approximateReceiveCount: '1' },
          {
            body: JSON.stringify({
              v: 1,
              id: 'j1',
              name: 'jobs',
              data: { ok: true },
              maxAttempts: 3,
            }),
            receiptHandle: 'h-good',
            approximateReceiveCount: '1',
          },
        ]),
    });
    const queue = new SqsQueue(createRuntime(), {
      queues: { jobs: 'http://localhost/jobs' },
      deadLetterQueues: { jobs: 'https://sqs.local/dead' },
      client: transport,
    });
    await queue.connect();

    const jobs = await queue.reserve<{ ok: boolean }>('jobs', 10, 1000000);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].id).toBe('j1');
  });
});

it('skips malformed envelopes and stale settlements safely without a logger', async () => {
  const messages: Awaited<ReturnType<ISqsTransport['receive']>> = [
    { body: '{', receiptHandle: 'bad-json', approximateReceiveCount: undefined },
    { body: 'null', receiptHandle: 'null', approximateReceiveCount: undefined },
    { body: '[]', receiptHandle: 'array', approximateReceiveCount: undefined },
    {
      body: JSON.stringify({ v: 1, id: '', name: 'jobs', data: {} }),
      receiptHandle: 'empty',
      approximateReceiveCount: undefined,
    },
    {
      body: JSON.stringify({ v: 1, id: 'valid', name: 'jobs', data: {}, maxAttempts: 3 }),
      receiptHandle: 'live',
      approximateReceiveCount: undefined,
    },
    {
      body: JSON.stringify({ v: 1, id: 'bad-count', name: 'jobs', data: {}, maxAttempts: 3 }),
      receiptHandle: 'bad-count',
      approximateReceiveCount: '1.5',
    },
  ];
  let deletions = 0;
  const transport: ISqsTransport = {
    send: () => Promise.resolve(),
    receive: () => Promise.resolve(messages),
    delete: () => {
      deletions++;
      return Promise.resolve();
    },
    changeVisibility: () => Promise.resolve(),
    close: () => Promise.resolve(),
  };
  const queue = new SqsQueue(createRuntime(), {
    queues: { jobs: 'url' },
    deadLetterQueues: { jobs: 'https://sqs.local/dead' },
    client: transport,
  });
  await queue.connect();
  await queue.connect();
  const jobs = await queue.reserve('jobs', 10, 1_000_000);
  expect(jobs).toHaveLength(1);
  expect(jobs[0]!.id).toBe('valid');
  expect(jobs[0]!.maxAttempts).toBe(3);
  for (const id of ['missing', 'valid']) {
    await expect(queue.ack('jobs', id, 'stale')).rejects.toThrow('queue job claim is stale');
    await expect(queue.requeue('jobs', id, 1_000_000, 1, 'stale')).rejects.toThrow(
      'queue job claim is stale',
    );
    await expect(queue.deadLetter('jobs', id, 1_000_000, 'stale')).rejects.toThrow(
      'queue job claim is stale',
    );
  }
  expect(deletions).toBe(5);
  await queue.disconnect();
  await queue.disconnect();
});

describe('loadSqsModule — the guarded import (M113d §3.1)', () => {
  it('rejects with OptionalDependencyUnavailableError when the SDK is absent', async () => {
    const { loadSqsModule } = await import('../../src/adapters/sqs-queue.ts');
    vi.doMock('@aws-sdk/client-sqs', () => {
      throw new Error('Cannot find package');
    });
    try {
      let caught: unknown;
      try {
        await loadSqsModule();
      } catch (error) {
        caught = error;
      }
      const loadError = caught as Error & { dependency: string; cause: unknown };
      expect(loadError.name).toBe('OptionalDependencyUnavailableError');
      expect(loadError.dependency).toBe('@aws-sdk/client-sqs');
      expect(loadError.cause).toBeInstanceOf(Error);
    } finally {
      vi.doUnmock('@aws-sdk/client-sqs');
    }
  });
});
