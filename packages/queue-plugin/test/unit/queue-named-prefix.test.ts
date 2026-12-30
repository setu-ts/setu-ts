/**
 * The store prefix of a queue instance: the defaults when no name and no
 * prefix are given, the derived `queue@<name>:` / `he.queue@<name>:` of a
 * named instance, a given prefix used as written, and the refusal of a name
 * whose derived prefix breaks the Redis or RabbitMQ limit at the
 * `QueuePlugin(...)` call.
 */
import type { IPluginContext, IQueue } from '@setu-ts/common';
import { describe, expect, it } from 'vitest';
import type { QueuePluginOptions } from '../../src/interfaces/index.ts';
import { QueuePlugin } from '../../src/plugin/queue-plugin.ts';
import { createFakeAmqpConnection } from '../fixtures/fake-amqplib-client.ts';
import { FakeEvalRedisClient } from '../fixtures/fake-ioredis-client.ts';
import { FakeRuntimeServices } from '../fixtures/fake-runtime.ts';

/** A plugin context that records the registered services and the close hooks. */
function pluginContext(): {
  ctx: IPluginContext;
  registered: Map<string, IQueue>;
  close: (() => void | Promise<void>)[];
} {
  const registered = new Map<string, IQueue>();
  const close: (() => void | Promise<void>)[] = [];
  const ctx = {
    runtime: new FakeRuntimeServices(0),
    services: {
      has: (): boolean => false,
      register: (token: string, value: unknown): void => {
        registered.set(token, value as IQueue);
      },
    },
    health: { register: (): void => {} },
    lifecycle: {
      onBootstrap: (): void => {},
      onInit: (): void => {},
      onClose: (fn: () => void | Promise<void>): void => {
        close.push(fn);
      },
      onStopping: (): void => {},
    },
  } as unknown as IPluginContext;
  return { ctx, registered, close };
}

/** Registers a Redis-backed plugin, adds one job, and answers every key it touched. */
async function redisKeys(
  options: { name?: string; keyPrefix?: string },
  job = 'work',
): Promise<Set<string>> {
  const client = new FakeEvalRedisClient();
  const { ctx, registered, close } = pluginContext();
  await QueuePlugin({
    adapter: 'redis',
    client,
    ...(options.name === undefined ? {} : { name: options.name }),
    ...(options.keyPrefix === undefined ? {} : { keyPrefix: options.keyPrefix }),
  }).register(ctx);
  const token = options.name === undefined ? 'queue' : `queue.${options.name}`;
  await registered.get(token)!.add(job, {});
  for (const fn of close) await fn();
  const keys = new Set(
    client.calls
      .filter((call) => !['connect', 'quit'].includes(call.method))
      .map((call) => call.args[0] as string),
  );
  for (const [, count, ...args] of client.evals) {
    for (const key of args.slice(0, Number(count))) keys.add(String(key));
  }
  return keys;
}

/** Registers a RabbitMQ-backed plugin, adds one job, and answers the queue names it declared. */
async function rabbitQueueNames(
  options: { name?: string; prefix?: string },
  job = 'work',
): Promise<string[]> {
  const connection = createFakeAmqpConnection();
  const { ctx, registered, close } = pluginContext();
  await QueuePlugin({
    adapter: 'rabbitmq',
    client: connection,
    ...(options.name === undefined ? {} : { name: options.name }),
    ...(options.prefix === undefined ? {} : { prefix: options.prefix }),
  }).register(ctx);
  const token = options.name === undefined ? 'queue' : `queue.${options.name}`;
  await registered.get(token)!.add(job, {});
  for (const fn of close) await fn();
  return connection.calls
    .filter((call) => call.method === 'assertQueue')
    .map((call) => call.args[0] as string)
    .sort();
}

describe('the prefix a named queue uses', () => {
  for (const keyPrefix of [undefined, 'queue:'] as const) {
    const label = keyPrefix === undefined ? 'no name and no prefix' : 'a given queue: prefix';
    it(`Redis keeps every key under queue: for ${label}`, async () => {
      const keys = await redisKeys({ ...(keyPrefix === undefined ? {} : { keyPrefix }) });
      expect(keys.size).toBeGreaterThan(0);
      expect([...keys].every((key) => key.startsWith('queue:'))).toBe(true);
      expect(keys).toContain('queue:work:ready');
      expect(keys).toContain('queue:work:jobs');
    });
  }

  it('a named instance derives queue@<name>:', async () => {
    const keys = await redisKeys({ name: 'billing' });
    expect([...keys].every((key) => key.startsWith('queue@billing:'))).toBe(true);
    expect(keys).toContain('queue@billing:work:ready');
    expect(keys).toContain('queue@billing:work:jobs');
  });

  it('a name beside a given prefix uses the prefix as written', async () => {
    const keys = await redisKeys({ name: 'billing', keyPrefix: 'app-one:' });
    expect([...keys].every((key) => key.startsWith('app-one:'))).toBe(true);
    expect(keys).toContain('app-one:work:ready');
  });

  it('no name and no prefix keeps the he.queue queue names', async () => {
    expect(await rabbitQueueNames({})).toEqual([
      'he.queue.delay.undeliverable',
      'he.queue.work.dead',
      'he.queue.work.ready',
    ]);
  });

  it('a named instance derives he.queue@<name>:', async () => {
    expect(await rabbitQueueNames({ name: 'billing' })).toEqual([
      'he.queue@billing:.delay.undeliverable',
      'he.queue@billing:.work.dead',
      'he.queue@billing:.work.ready',
    ]);
  });

  it('a name beside a given prefix declares under the prefix as written', async () => {
    expect(await rabbitQueueNames({ name: 'billing', prefix: 'he.queue' })).toEqual([
      'he.queue.delay.undeliverable',
      'he.queue.work.dead',
      'he.queue.work.ready',
    ]);
  });
});

describe('names that hold a dot', () => {
  it('keeps the job b.x of the instance a apart from the job x of the instance a.b', async () => {
    const queues = new Set(await rabbitQueueNames({ name: 'a.b' }, 'x'));
    for (const queue of await rabbitQueueNames({ name: 'a' }, 'b.x')) {
      expect(queues).not.toContain(queue);
    }
    const keys = await redisKeys({ name: 'a.b' }, 'x');
    for (const key of await redisKeys({ name: 'a' }, 'b.x')) expect(keys).not.toContain(key);
  });
});

describe('a prefix that is no text', () => {
  it.each([null, 5, ''])('is refused with and without a name: %j', (value) => {
    for (const name of [{}, { name: 'billing' }]) {
      const redis = {
        adapter: 'redis',
        keyPrefix: value,
        ...name,
      } as unknown as QueuePluginOptions;
      const rabbit = {
        adapter: 'rabbitmq',
        prefix: value,
        ...name,
      } as unknown as QueuePluginOptions;
      expect(() => QueuePlugin(redis)).toThrow(/keyPrefix/);
      expect(() => QueuePlugin(rabbit)).toThrow(/prefix/);
    }
  });
});

describe('the length a name may have', () => {
  it('refuses a name whose derived Redis prefix breaks the 128-character limit at the call', () => {
    expect(() => QueuePlugin({ adapter: 'redis', name: 'a'.repeat(122) })).toThrow(
      /at most 128 characters/,
    );
    expect(() => QueuePlugin({ adapter: 'redis', name: 'a'.repeat(121) })).not.toThrow();
  });

  it('refuses a name whose derived RabbitMQ prefix leaves no room for delay resources at the call', () => {
    // he.queue@ + name + : + .delay.undeliverable must stay within 255 UTF-8 bytes.
    expect(() => QueuePlugin({ adapter: 'rabbitmq', name: 'a'.repeat(226) })).toThrow(
      /255 UTF-8 bytes/,
    );
    expect(() => QueuePlugin({ adapter: 'rabbitmq', name: 'a'.repeat(225) })).not.toThrow();
  });
});
