import { describe, expect, it, vi } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { CAPABILITIES } from '@setu-ts/common';
import type { IIngressBehavior, IQueue, ProcessOptions } from '@setu-ts/common';
import { refusedValues } from '../../../common/test/fixtures/odd-values.ts';
import { MemoryQueue, QueuePlugin, RedisQueue } from '../../src/index.ts';
import { RabbitMqQueue } from '../../src/adapters/rabbitmq-queue.ts';
import { SnsPublisher } from '../../src/index.ts';
import { SqsQueue } from '../../src/adapters/sqs-queue.ts';
import type {
  ISnsTransport,
  QueuePluginOptions,
  QueueProcessorDefinition,
  RedisQueueOptions,
  SnsPublisherOptions,
  SqsQueueOptions,
} from '../../src/index.ts';
import type { RabbitMqQueueOptions } from '../../src/interfaces/index.ts';
import type { MemoryQueueOptions } from '../../src/interfaces/index.ts';
import type { QueueAdapter } from '../../src/adapters/queue-adapter.ts';
import { QueueService } from '../../src/services/queue-service.ts';
import { TracedQueue } from '../../src/tracing/traced-queue.ts';
import { createFakeAmqpConnection } from '../fixtures/fake-amqplib-client.ts';
import { FakeRedisClient } from '../fixtures/fake-ioredis-client.ts';
import { FakeRuntimeServices } from '../fixtures/fake-runtime.ts';
import { FakeSqsTransport } from '../fixtures/fake-sqs-transport.ts';
import { fakeTelemetry } from '../fixtures/fake-telemetry.ts';

type Case =
  | { kind: Parameters<typeof refusedValues>[0]; accept: readonly string[]; control: unknown }
  | { skip: string };

/** Runs a build that may refuse at once or later, as one promise. */
function attempt(build: () => unknown): Promise<unknown> {
  return new Promise((resolve) => resolve(build()));
}

/** Both ways to give one option must answer alike; a refusal by either is this answer. */
async function sameOutcome(builds: readonly (() => unknown)[]): Promise<void> {
  const answers = await Promise.allSettled(builds.map(attempt));
  expect(new Set(answers.map((answer) => answer.status)).size).toBe(1);
  for (const answer of answers) if (answer.status === 'rejected') throw answer.reason;
}

function cases<T>(
  name: string,
  table: Record<keyof Required<T>, Case>,
  build: (key: string, value: unknown) => unknown,
): void {
  describe(name, () => {
    for (const [key, row] of Object.entries<Case>(table)) {
      if ('skip' in row) continue;
      it(`${key} accepts its declared values`, async () => {
        for (const input of refusedValues(row.kind, row.accept)) {
          await expect(
            attempt(() => build(key, input.make())),
            input.label,
          ).rejects.toThrow(key);
        }
        await expect(attempt(() => build(key, row.control))).resolves.not.toThrow();
      });
    }
  });
}

const optional = ['undefined'];
const wholeFromOne: Case = { kind: 'number', accept: ['undefined'], control: 5 };
const RESOLVED = 'Has a resolver with its own test: ';

const runtime = new FakeRuntimeServices();
const queues = { jobs: 'https://sqs.local/1/jobs' };
const sns: ISnsTransport = {
  publish: () => Promise.resolve('id'),
  close: () => Promise.resolve(),
};

cases<QueuePluginOptions>(
  'QueuePlugin options',
  {
    adapter: { kind: 'oneOf', accept: optional, control: 'memory' },
    name: {
      kind: 'text',
      // Text that is no capability name is refused by the token's own check.
      accept: optional,
      control: 'background',
    },
    url: { kind: 'text', accept: optional, control: 'redis://localhost:6379' },
    client: { skip: 'See "a given client".' },
    defaultMaxAttempts: wholeFromOne,
    pollIntervalMs: { kind: 'timerMs', accept: optional, control: 5 },
    drainTimeoutMs: { kind: 'timerMs', accept: ['undefined', 'zero'], control: 0 },
    health: { kind: 'object', accept: optional, control: { probeCacheMs: 0 } },
    results: { kind: 'object', accept: ['undefined', 'false'], control: false },
    retryDelayMs: {
      kind: 'number',
      accept: ['undefined', 'function'],
      control: () => 5,
    },
    keyPrefix: { skip: `${RESOLVED}redis-key-prefix.test.ts` },
    visibilityTimeoutMs: { skip: `${RESOLVED}redis-lease.test.ts` },
    commandTimeoutMs: { skip: `${RESOLVED}queue-plugin-redis-options.test.ts` },
    deadLetterTtlMs: { kind: 'number', accept: optional, control: 30 * 86_400_000 },
    prefix: { skip: 'See the RabbitMQ options.' },
    persistentMessages: { skip: 'See the RabbitMQ options.' },
    publishTimeoutMs: { skip: 'See the RabbitMQ options.' },
    sqs: { skip: 'See the SQS options.' },
    processors: { skip: 'See "lists".' },
    behaviors: { skip: 'See "lists".' },
    diagnostics: { skip: 'queue-diagnostics-options.test.ts has its values.' },
  },
  (key, value) =>
    QueuePlugin(
      key === 'adapter' ? { adapter: value as never } : { adapter: 'redis', [key]: value },
    ),
);

cases<RedisQueueOptions>(
  'RedisQueue options',
  {
    url: { kind: 'text', accept: optional, control: 'redis://localhost:6379' },
    client: { skip: 'See "a given client".' },
    keyPrefix: { skip: `${RESOLVED}redis-key-prefix.test.ts` },
    visibilityTimeoutMs: { skip: `${RESOLVED}redis-lease.test.ts` },
    commandTimeoutMs: { skip: `${RESOLVED}queue-plugin-redis-options.test.ts` },
    deadLetterTtlMs: { kind: 'number', accept: optional, control: 30 * 86_400_000 },
    results: { kind: 'object', accept: ['undefined', 'false'], control: { maxBytes: 1 } },
    connectionErrorReporter: { kind: 'object', accept: optional, control: { report: () => {} } },
    reportWarning: { kind: 'func', accept: optional, control: () => {} },
  },
  (key, value) => new RedisQueue({ [key]: value }),
);

cases<RabbitMqQueueOptions>(
  'RabbitMqQueue options',
  {
    url: { kind: 'text', accept: optional, control: 'amqp://localhost:5672' },
    client: { skip: 'See "a given client".' },
    prefix: { kind: 'text', accept: optional, control: 'shop' },
    persistentMessages: { kind: 'boolean', accept: optional, control: false },
    publishTimeoutMs: { kind: 'number', accept: optional, control: 0 },
    reportWarning: { kind: 'func', accept: optional, control: () => {} },
  },
  (key, value) => {
    // One check for both ways to give the option.
    const direct = () => new RabbitMqQueue(runtime, { [key]: value });
    const viaPlugin = () => QueuePlugin({ adapter: 'rabbitmq', [key]: value });
    return sameOutcome(key === 'reportWarning' ? [direct] : [direct, viaPlugin]);
  },
);

cases<MemoryQueueOptions>(
  'MemoryQueue options',
  {
    now: { kind: 'func', accept: optional, control: () => 0 },
    results: { kind: 'object', accept: ['undefined', 'false'], control: { maxRecords: 1 } },
  },
  (key, value) => new MemoryQueue({ [key]: value }),
);

cases<SqsQueueOptions>(
  'SQS options',
  {
    queues: { kind: 'record', accept: [], control: queues },
    deadLetterQueues: {
      kind: 'record',
      // Its value is text, so it is taken as a queue URL.
      accept: ['undefined'],
      control: { jobs: false, other: undefined },
    },
    requestTimeoutMs: { skip: `${RESOLVED}sqs-request-bound.test.ts` },
    waitTimeSeconds: { kind: 'number', accept: optional, control: 0 },
    visibilityTimeoutSeconds: { kind: 'number', accept: optional, control: 30 },
    region: { kind: 'text', accept: optional, control: 'eu-west-1' },
    endpoint: { kind: 'text', accept: optional, control: 'http://localhost:9324' },
    credentials: {
      kind: 'object',
      accept: ['undefined', 'function'],
      control: { accessKeyId: 'a', secretAccessKey: 'b' },
    },
    client: { skip: 'See "a given client".' },
  },
  (key, value) => {
    const sqs = { queues, [key]: value } as SqsQueueOptions;
    return sameOutcome([
      () => new SqsQueue(runtime, sqs),
      () => QueuePlugin({ adapter: 'sqs', sqs }),
    ]);
  },
);

cases<SnsPublisherOptions>(
  'SnsPublisher options',
  {
    topicArn: { kind: 'text', accept: [], control: 'arn:aws:sns:eu-west-1:1:jobs' },
    requestTimeoutMs: { skip: `${RESOLVED}sqs-request-bound.test.ts` },
    runtime: { kind: 'object', accept: optional, control: runtime },
    telemetry: { kind: 'object', accept: optional, control: undefined },
    region: { kind: 'text', accept: optional, control: 'eu-west-1' },
    endpoint: { kind: 'text', accept: optional, control: 'http://localhost:4566' },
    credentials: { kind: 'object', accept: ['undefined', 'function'], control: () => ({}) },
    client: { skip: 'See "a given client".' },
  },
  (key, value) =>
    new SnsPublisher({ topicArn: 'arn:aws:sns:eu-west-1:1:jobs', [key]: value } as never),
);

describe('option ranges', () => {
  it('takes only a whole number of attempts from 1 to 1000000', () => {
    for (const value of [0, -1, 1.5, 1_000_001, Number.MAX_SAFE_INTEGER]) {
      expect(() => QueuePlugin({ defaultMaxAttempts: value }), String(value)).toThrow(RangeError);
      expect(() => QueuePlugin({ defaultMaxAttempts: value }), String(value)).toThrow(
        /at most 1000000/,
      );
    }
    expect(() => QueuePlugin({ defaultMaxAttempts: 1 })).not.toThrow();
    expect(() => QueuePlugin({ defaultMaxAttempts: 1_000_000 })).not.toThrow();
  });

  it('takes a dead-letter retention from one millisecond to the span of a date', () => {
    for (const value of [0, 0.5, -1, 8_640_000_000_000_001]) {
      expect(() => new RedisQueue({ deadLetterTtlMs: value }), String(value)).toThrow(RangeError);
    }
    expect(() => new RedisQueue({ deadLetterTtlMs: 1.5 })).not.toThrow();
  });

  it('refuses options that are no object', () => {
    for (const input of refusedValues('object', ['undefined'])) {
      const value = input.make() as never;
      expect(() => QueuePlugin(value), input.label).toThrow("'options'");
      expect(() => new RedisQueue(value), input.label).toThrow("'options'");
      expect(() => new RabbitMqQueue(runtime, value), input.label).toThrow("'options'");
      expect(() => new MemoryQueue(value), input.label).toThrow("'options'");
      expect(() => new SqsQueue(runtime, value), input.label).toThrow("'sqs'");
      expect(() => new SnsPublisher(value), input.label).toThrow("'options'");
    }
  });

  it('refuses a queue map entry that is no URL', () => {
    for (const url of ['', ' ', null, 5, true]) {
      expect(() => new SqsQueue(runtime, { queues: { jobs: url as never } })).toThrow(
        'SQS queues["jobs"] is not a queue URL',
      );
      expect(
        () => new SqsQueue(runtime, { queues, deadLetterQueues: { jobs: url as never } }),
      ).toThrow('SQS deadLetterQueues["jobs"] is not a queue URL or false');
    }
  });
});

describe('a given client', () => {
  const partial = { close: () => Promise.resolve() } as never;

  it('is refused when it lacks a method, by the plugin and by the class', () => {
    const redis = 'Injected Redis client does not match the required structural shape';
    const amqp = 'Injected AMQP client does not match the required structural shape';
    for (const client of [null, 5, partial] as never[]) {
      expect(() => QueuePlugin({ adapter: 'redis', client })).toThrow(redis);
      expect(() => new RedisQueue({ client })).toThrow(redis);
      expect(() => QueuePlugin({ adapter: 'rabbitmq', client })).toThrow(amqp);
      expect(() => new RabbitMqQueue(runtime, { client })).toThrow(amqp);
      expect(() => new SqsQueue(runtime, { queues, client })).toThrow('sqs.client');
      expect(() => new SnsPublisher({ topicArn: 'arn', client })).toThrow("'client");
    }
  });

  it('is accepted when it has them', () => {
    expect(() => new RedisQueue({ client: new FakeRedisClient() })).not.toThrow();
    expect(
      () => new RabbitMqQueue(runtime, { client: createFakeAmqpConnection() as never }),
    ).not.toThrow();
    expect(() => new SqsQueue(runtime, { queues, client: new FakeSqsTransport() })).not.toThrow();
    expect(() => new SnsPublisher({ topicArn: 'arn', client: sns })).not.toThrow();
  });
});

const processor = (): Promise<void> => Promise.resolve();
const behavior: IIngressBehavior = { handle: (_ctx, next) => next() };

describe('lists', () => {
  it('takes a list for processors and behaviors', () => {
    for (const key of ['processors', 'behaviors']) {
      for (const value of [null, {}, 'jobs', 1, new Set()]) {
        expect(() => QueuePlugin({ [key]: value })).toThrow(`'${key}' must be a list`);
      }
      expect(() => QueuePlugin({ [key]: [] })).not.toThrow();
    }
  });

  const wrong: [string, unknown][] = [
    ['processors[1]', undefined],
    ['processors[1]', null],
    ['processors[1].name', { name: ' ', processor }],
    ['processors[1].name', { processor }],
    ['processors[1].processor', { name: 'jobs' }],
    ['processors[1].options', { name: 'jobs', processor, options: null }],
    ['processors[1].options.concurrency', { name: 'jobs', processor, options: { concurrency: 0 } }],
    ['processors[1].options.timeoutMs', { name: 'jobs', processor, options: { timeoutMs: 0 } }],
    ['processors[1].options.limiter', { name: 'jobs', processor, options: { limiter: null } }],
    ['processors[1].options.onFailed', { name: 'jobs', processor, options: { onFailed: 1 } }],
  ];
  it.each(wrong)('names a wrong entry: %s', (message, entry) => {
    const good: QueueProcessorDefinition = { name: 'first', processor };
    expect(() => QueuePlugin({ processors: [good, entry as never] })).toThrow(message);
  });

  it.each(wrong)('names a wrong entry a factory returned: %s', async (message, entry) => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        QueuePlugin({ processors: [{ name: 'first', processor }, () => entry as never] }),
      ],
    });
    await expect(app.start()).rejects.toThrow(message);
  });

  it('names a wrong behavior, declared or returned by a factory', async () => {
    for (const entry of [undefined, null, {}, { handle: 1 }] as never[]) {
      expect(() => QueuePlugin({ behaviors: [behavior, entry] })).toThrow('behaviors[1]');
      const app = createApplication({
        plugins: [RuntimePlugin(), QueuePlugin({ behaviors: [behavior, () => entry] })],
      });
      await expect(app.start()).rejects.toThrow('behaviors[1]');
    }
  });

  it('takes a function with a handle method that a factory returned, and refuses one without', async () => {
    const start = async (made: unknown): Promise<void> => {
      const app = createApplication({
        plugins: [RuntimePlugin(), QueuePlugin({ behaviors: [() => made as never] })],
      });
      await app.start();
      await app.stop();
    };
    await expect(start(Object.assign((): void => {}, behavior))).resolves.toBeUndefined();
    await expect(start(() => undefined)).rejects.toThrow("'behaviors[0].handle'");
  });
});

/** An adapter that records what is stored. */
function recording(): { adapter: QueueAdapter; stored: unknown[] } {
  const adapter = new MemoryQueue();
  const stored: unknown[] = [];
  vi.spyOn(adapter, 'enqueue').mockImplementation((job) => {
    stored.push(job);
    return Promise.resolve();
  });
  vi.spyOn(adapter, 'storeRecurring').mockImplementation((job) => {
    stored.push(job);
    return Promise.resolve();
  });
  return { adapter, stored };
}

const BAD_NAMES: readonly unknown[] = [undefined, null, '', ' \t', 'a\nb', 'a\u0000', 5, {}];

describe('job arguments', () => {
  it('refuses a name that cannot name a job, and stores nothing', async () => {
    const { adapter, stored } = recording();
    const queue = new QueueService(adapter, runtime);
    for (const name of BAD_NAMES as string[]) {
      await expect(queue.add(name, 1)).rejects.toThrow(TypeError);
      await expect(queue.addRecurring(name, 1, { cron: '* * * * *' })).rejects.toThrow(TypeError);
      expect(() => queue.process(name, processor)).toThrow(TypeError);
    }
    expect(stored).toEqual([]);
    await queue.add('Rebuild index 2', 1);
    expect(stored).toHaveLength(1);
  });

  it('refuses data JSON cannot write, and stores nothing', async () => {
    const { adapter, stored } = recording();
    const queue = new QueueService(adapter, runtime);
    for (const data of [undefined, () => 1, Symbol('x'), { toJSON: () => undefined }]) {
      await expect(queue.add('jobs', data)).rejects.toThrow('Use null for a job without data');
      await expect(queue.addRecurring('jobs', data, { cron: '* * * * *' })).rejects.toThrow(
        'Use null for a job without data',
      );
    }
    expect(stored).toEqual([]);
    // `toJSON` is told that it is written as `data`.
    const keyed = { toJSON: (key: string) => (key === 'data' ? 1 : undefined) };
    for (const data of [null, 0, '', false, [], new Date(0), keyed, Object.assign(() => 1, keyed)])
      await queue.add('jobs', data);
    expect(stored).toHaveLength(8);
  });

  it('refuses options and attempts that are out of range, and stores nothing', async () => {
    const { adapter, stored } = recording();
    const queue = new QueueService(adapter, runtime);
    for (const maxAttempts of [
      0,
      -1,
      1.5,
      NaN,
      Infinity,
      '3',
      null,
      1_000_001,
      Number.MAX_SAFE_INTEGER,
    ] as number[]) {
      await expect(queue.add('jobs', 1, { maxAttempts })).rejects.toThrow('options.maxAttempts');
    }
    await expect(queue.add('jobs', 1, null as never)).rejects.toThrow("'options'");
    await expect(queue.addRecurring('jobs', 1, undefined as never)).rejects.toThrow("'options'");
    expect(stored).toEqual([]);
    await queue.add('jobs', 1, { maxAttempts: 1 });
    await queue.add('jobs', 1, { maxAttempts: 1_000_000 });
    expect(stored).toMatchObject([{ maxAttempts: 1 }, { maxAttempts: 1_000_000 }]);
  });

  it('stores the options it checked', async () => {
    const { adapter, stored } = recording();
    let reads = 0;
    await new QueueService(adapter, runtime).add('jobs', 1, {
      get maxAttempts(): number {
        return reads++ === 0 ? 2 : NaN;
      },
    });
    expect(stored).toMatchObject([{ maxAttempts: 2 }]);
  });

  it.each([false, true])('checks the options of a job, traced: %s', async (traced) => {
    const { adapter, stored } = recording();
    const service = new QueueService(adapter, runtime);
    const queue = traced ? new TracedQueue(service, fakeTelemetry().service) : service;
    for (const { label, make } of refusedValues('object', optional)) {
      await expect(queue.add('jobs', 1, make() as never), label).rejects.toThrow("'options'");
    }
    for (const headers of [null, 'abc', 5, ['a'], new Headers(), { a: 1 }, { a: null }]) {
      await expect(queue.add('jobs', 1, { headers } as never)).rejects.toThrow("'options.headers");
    }
    await expect(
      queue.add('jobs', 1, { headers: { a: 'x', b: Promise.resolve() } } as never),
    ).rejects.toThrow("'options.headers.b' must be text; received a promise");
    expect(stored).toEqual([]);
    class Later {
      get delayMs(): number {
        return 60_000;
      }
      get maxAttempts(): number {
        return 7;
      }
      get priority(): number {
        return 2;
      }
      get timeoutMs(): number {
        return 500;
      }
    }
    await queue.add('jobs', 1, new Later());
    expect(stored).toMatchObject([
      { maxAttempts: 7, priority: 2, timeoutMs: 500, availableAtMs: runtime.now() + 60_000 },
    ]);
  });

  it('refuses null for a bound', () => {
    for (const options of [
      { health: { probeCacheMs: null } },
      { health: { probeTimeoutMs: null } },
      { results: { maxBytes: null } },
      { results: { retainCompletedMs: null } },
      { results: { retainFailedMs: null } },
      { results: { maxRecords: null } },
      { adapter: 'redis', commandTimeoutMs: null },
      { adapter: 'sqs', sqs: { queues, requestTimeoutMs: null } },
    ] as never[]) {
      expect(() => QueuePlugin(options), JSON.stringify(options)).toThrow(RangeError);
    }
  });

  const behaviors = [behavior];
  it.each([
    ['the plain queue', {}, false],
    ['a queue with behaviors', { behaviors }, false],
    ['a traced queue', {}, true],
  ] as const)(
    'checks a processor before anything wraps it: %s',
    async (_label, options, traced) => {
      const app = createApplication({ plugins: [RuntimePlugin(), QueuePlugin(options)] });
      await app.start();
      try {
        const service = app.services.get<IQueue>(CAPABILITIES.QUEUE);
        const queue = traced ? new TracedQueue(service, fakeTelemetry().service) : service;
        for (const value of [undefined, null, {}, 'run'] as never[]) {
          expect(() => queue.process('jobs', value)).toThrow("'processor' must be a function");
        }
        const table: Record<
          keyof Omit<Required<ProcessOptions>, 'timeoutMs' | 'limiter'>,
          unknown[]
        > = {
          concurrency: [0, 1.5, Infinity, '2', null],
          onFailed: [null, {}, 1],
          onCompleted: [null, {}, 1],
          onProgress: [null, {}, 1],
        };
        for (const [key, values] of Object.entries(table)) {
          for (const value of values) {
            expect(() => queue.process('jobs', processor, { [key]: value })).toThrow(
              `options.${key}`,
            );
          }
        }
        expect(() => queue.process('jobs', processor, null as never)).toThrow("'options'");
        expect(() => queue.process('jobs', processor, { concurrency: 2 })).not.toThrow();
      } finally {
        await app.stop();
      }
    },
  );

  it('checks a job published to SNS', async () => {
    const publish = vi.fn(sns.publish);
    const publisher = new SnsPublisher({ topicArn: 'arn', runtime, client: { ...sns, publish } });
    await publisher.connect();
    for (const id of [null, '', 5]) {
      await expect(publisher.publishJob('jobs', 1, { id: id as never })).rejects.toThrow(
        "'options.id'",
      );
    }
    await expect(publisher.publishJob('a\nb', 1, { id: '1' })).rejects.toThrow(TypeError);
    await expect(publisher.publishJob('jobs', undefined, { id: '1' })).rejects.toThrow("'data'");
    await expect(publisher.publishJob('jobs', 1, null as never)).rejects.toThrow("'options'");
    await expect(publisher.publishJob('jobs', 1, { id: '1', maxAttempts: 0 })).rejects.toThrow(
      RangeError,
    );
    await expect(
      publisher.publishJob('jobs', 1, { id: '1', headers: 'abc' as never }),
    ).rejects.toThrow("'options.headers'");
    expect(publish).not.toHaveBeenCalled();
    await publisher.publishJob('jobs', null, { id: '1' });
    expect(publish).toHaveBeenCalledOnce();
  });

  it('publishes the options it checked to SNS', async () => {
    const publish = vi.fn(sns.publish);
    const publisher = new SnsPublisher({ topicArn: 'arn', runtime, client: { ...sns, publish } });
    await publisher.connect();
    let reads = 0;
    await publisher.publishJob('jobs', 1, {
      id: '1',
      get headers(): Record<string, string> {
        return reads++ === 0 ? { a: 'first' } : { a: 'later' };
      },
    });
    expect(JSON.stringify(publish.mock.calls)).toContain('first');
    expect(JSON.stringify(publish.mock.calls)).not.toContain('later');
  });
});
