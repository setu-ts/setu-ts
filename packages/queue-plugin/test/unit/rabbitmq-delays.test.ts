import { describe, expect, it, vi } from 'vitest';
import {
  declareDelayLevels,
  declareDelivery,
  delayedRoute,
  encodeRabbitMqJobName,
  MAX_RABBITMQ_DELAY_MS,
  readyBinding,
} from '../../src/adapters/rabbitmq-delays.ts';
import { RabbitMqQueue } from '../../src/adapters/rabbitmq-queue.ts';
import { FakeAmqpQueueChannel, createFakeAmqpConnection } from '../fixtures/fake-amqplib-client.ts';
import { FakeRuntimeServices } from '../fixtures/fake-runtime.ts';

const prefix = 'he.queue';
const job = (name = 'email', availableAtMs = 0) => ({
  name,
  availableAtMs,
  id: 'j',
  data: 1,
  attempts: 0,
  maxAttempts: 3,
});

describe('RabbitMQ delay routing', () => {
  it.each([
    [1, 0, '1'],
    [100, 0, '1'],
    [101, 1, '10'],
    [300, 1, '11'],
    [500, 2, '101'],
    [800, 3, '1000'],
    [MAX_RABBITMQ_DELAY_MS, 27, '1'.repeat(28)],
  ] as const)('routes a wait of %i ms through level %i', (wait, level, bits) => {
    const route = delayedRoute(prefix, 'a.b', wait);
    expect(route).toEqual({
      exchange: `${prefix}.delay.${level}`,
      key: [...bits.padStart(28, '0'), 'a%2eb'].join('.'),
    });
  });

  it.each([
    ['#', '%23'],
    ['*', '%2a'],
    ['a.b', 'a%2eb'],
    ['x.a.b', 'x%2ea%2eb'],
    ['a%2eb', 'a%252eb'],
    ['sp ace', 'sp ace'],
  ])('encodes %s as a literal and distinct topic word', (name, encoded) => {
    expect(encodeRabbitMqJobName(name)).toBe(encoded);
    expect(readyBinding(name)).toBe('*.'.repeat(28) + encoded);
  });

  it('tests the exact bit at every level and binds onward including level zero', async () => {
    const channel = new FakeAmqpQueueChannel();
    await declareDelayLevels(channel, prefix);
    for (let l = 0; l < 28; l++) {
      const here = `${prefix}.delay.${l}`;
      const lower = `${prefix}.delay.${l === 0 ? 'deliver' : l - 1}`;
      const queue = channel.calls.find(
        ({ method, args }) => method === 'assertQueue' && args[0] === here,
      );
      expect(queue?.args[1]).toEqual({
        durable: true,
        arguments: {
          'x-queue-type': 'quorum',
          'x-message-ttl': 100 * 2 ** l,
          'x-dead-letter-exchange': lower,
          'x-dead-letter-strategy': 'at-least-once',
          'x-overflow': 'reject-publish',
        },
      });
      const forOne = channel.calls.find(
        ({ method, args }) => method === 'bindQueue' && args[1] === here,
      );
      const forZero = channel.calls.find(
        ({ method, args }) => method === 'bindExchange' && args[1] === here,
      );
      expect(forOne?.args).toEqual([here, here, '*.'.repeat(27 - l) + '1.#']);
      expect(forZero?.args).toEqual([lower, here, '*.'.repeat(27 - l) + '0.#']);
      for (let bit = 0; bit < 28; bit++) {
        const { key } = delayedRoute(prefix, '#', 100 * 2 ** bit);
        const match = (pattern: string) =>
          new RegExp(
            '^' +
              pattern
                .split('.')
                .map((word) => (word === '*' ? '[^.]+\\.' : word === '#' ? '.*$' : word + '\\.'))
                .join(''),
          ).test(key);
        expect(match(forOne!.args[2] as string)).toBe(bit === l);
        expect(match(forZero!.args[2] as string)).toBe(bit !== l);
      }
    }
  });

  it('declares no levels for a zero wait and shares the declarations across delayed publishes', async () => {
    const client = createFakeAmqpConnection();
    const queue = new RabbitMqQueue(new FakeRuntimeServices(1000), { client });
    await queue.connect();
    try {
      await queue.enqueue(job('email', 2000), 0);
      expect(client.publisher.calls[0]?.args.slice(0, 2)).toEqual(['', 'he.queue.email.ready']);
      expect(client.broker.queues.size).toBe(3);
      await Promise.all([queue.enqueue(job(), 1), queue.enqueue(job(), 700)]);
      expect(client.broker.queues.size).toBe(31);
      expect(
        client.calls.filter(
          ({ method, args }) => method === 'assertExchange' && args[0] === 'he.queue.delay.deliver',
        ),
      ).toHaveLength(1);
      expect(
        client.calls.filter(
          ({ method, args }) => method === 'assertQueue' && args[0] === 'he.queue.delay.0',
        ),
      ).toHaveLength(1);
    } finally {
      await queue.disconnect();
    }
  });

  it.each([
    [null, TypeError],
    ['1', TypeError],
    [-1, RangeError],
    [1.1, RangeError],
    [NaN, RangeError],
    [Infinity, RangeError],
    [MAX_RABBITMQ_DELAY_MS + 1, RangeError],
  ] as const)('refuses a wait of %s before publishing', async (wait, error) => {
    const client = createFakeAmqpConnection();
    const queue = new RabbitMqQueue(new FakeRuntimeServices(), { client });
    await queue.connect();
    try {
      await expect(queue.enqueue(job(), wait as number)).rejects.toBeInstanceOf(error);
      expect(client.publisher.calls).toEqual([]);
    } finally {
      await queue.disconnect();
    }
  });

  it('uses the timestamp when no wait is supplied and caps an oversized retry', async () => {
    const runtime = new FakeRuntimeServices(1000);
    const client = createFakeAmqpConnection();
    const queue = new RabbitMqQueue(runtime, { client });
    await queue.connect();
    try {
      await queue.enqueue(job('email', 1000), undefined);
      const [reserved] = await queue.reserve('email', 1, 1000);
      await queue.requeue(
        'email',
        reserved.id,
        0,
        2,
        reserved.claimToken,
        MAX_RABBITMQ_DELAY_MS + 1,
      );
      const max = delayedRoute(prefix, 'email', MAX_RABBITMQ_DELAY_MS);
      expect(client.publisher.calls.at(-1)?.args.slice(0, 2)).toEqual([max.exchange, max.key]);
    } finally {
      await queue.disconnect();
    }
  });

  it('counts UTF-8 bytes after escaping the topic characters', () => {
    const queue = new RabbitMqQueue(new FakeRuntimeServices());
    expect(queue.jobNameProblem('é'.repeat(99) + 'a')).toBeNull();
    expect(queue.jobNameProblem('é'.repeat(100))).toContain('199 UTF-8 bytes');
    expect(queue.jobNameProblem('%'.repeat(67))).toContain('199 UTF-8 bytes');
  });
});

describe('RabbitMQ delay topology recovery', () => {
  it.each([
    [
      'exchange',
      'assertExchange',
      declareDelivery,
      'he.queue.delay.alternate',
      /delete it when the delay queues are empty/i,
    ],
    [
      'binding',
      'bindQueue',
      declareDelivery,
      'he.queue.delay.undeliverable',
      /check the bound resources and their permissions/i,
    ],
    [
      'delay queue',
      'assertQueue',
      declareDelayLevels,
      'he.queue.delay.0',
      /delete it when the delay queues are empty/i,
    ],
  ] as const)(
    'gives actionable advice for a refused %s',
    async (kind, method, declare, resource, advice) => {
      const channel = new FakeAmqpQueueChannel();
      const cause = Object.assign(new Error('broker refused the resource'), {
        code: 406,
        classId: kind === 'exchange' ? 40 : 50,
      });
      vi.spyOn(channel, method).mockRejectedValueOnce(cause);
      const refusal = declare(channel, prefix);
      await expect(refusal).rejects.toMatchObject({
        name: 'RabbitMqQueueRefusedError',
        queue: resource,
        code: 406,
        cause,
        message: expect.stringMatching(advice),
      });
      await expect(refusal).rejects.not.toThrow(/make classic/i);
    },
  );

  it('reports an undeliverable transition once even when its warning callback throws', async () => {
    const runtime = new FakeRuntimeServices(0);
    const client = createFakeAmqpConnection();
    const warning = vi.fn(() => {
      throw new Error('reporter failed');
    });
    const queue = new RabbitMqQueue(runtime, { client, reportWarning: warning });
    await queue.connect();
    try {
      await queue.enqueue(job(), 200);
      const observer = await client.createChannel();
      const dead = 'he.queue.delay.undeliverable';
      observer.publish('', dead, Buffer.from('undeliverable'));
      await runtime.advanceMs(59_999);
      await queue.enqueue(job(), 200);
      expect(warning).not.toHaveBeenCalled();
      await runtime.advanceMs(1);
      await queue.enqueue(job(), 200);
      await vi.waitFor(() =>
        expect(warning).toHaveBeenCalledExactlyOnceWith(
          'RabbitMQ delay queue "he.queue.delay.undeliverable" has 1 undeliverable jobs',
        ),
      );
      await runtime.advanceMs(60_000);
      await queue.enqueue(job(), 200);
      expect(warning).toHaveBeenCalledOnce();
      const saved = await observer.get(dead);
      observer.ack(saved);
      await runtime.advanceMs(60_000);
      await queue.enqueue(job(), 200);
      observer.publish('', dead, Buffer.from('new undeliverable'));
      await runtime.advanceMs(60_000);
      await queue.enqueue(job(), 200);
      await vi.waitFor(() => expect(warning).toHaveBeenCalledTimes(2));
      await observer.close();
    } finally {
      await queue.disconnect();
    }
  });
});

describe('RabbitMQ plain publisher returns', () => {
  it.each([0, 100])(
    'reports a plain publish returned after add resolves and repairs its route (%i ms)',
    async (wait) => {
      const runtime = new FakeRuntimeServices(0);
      const client = createFakeAmqpConnection({ withoutConfirmChannel: true });
      const reportWarning = vi.fn();
      const queue = new RabbitMqQueue(runtime, { client, reportWarning });
      await queue.connect();
      try {
        const name = 'x%2eb.*';
        const ready = `he.queue.${name}.ready`;
        const target = wait === 0 ? ready : 'he.queue.delay.0';
        await queue.enqueue(job(name), wait);
        client.broker.queues.delete(target);
        await expect(queue.enqueue(job(name), wait)).resolves.toBeUndefined();
        expect(reportWarning).toHaveBeenCalledWith('RabbitMQ returned the mandatory publish');
        await queue.enqueue(job(name), wait);
        expect(client.consumer.getReadyBuffer(target)).toHaveLength(1);
        expect(client.consumer.calls.filter(({ method }) => method === 'publish')).toEqual([]);
      } finally {
        await queue.disconnect();
      }
    },
  );

  it('reports other returned messages without changing a known route', async () => {
    const client = createFakeAmqpConnection({ withoutConfirmChannel: true });
    const reportWarning = vi.fn();
    const queue = new RabbitMqQueue(new FakeRuntimeServices(0), { client, reportWarning });
    await queue.connect();
    try {
      await queue.enqueue(job(), 0);
      for (const fields of [
        undefined,
        { routingKey: 4 },
        { exchange: '', routingKey: 'other.ready' },
        { exchange: '', routingKey: 'he.queue.email.dead' },
        { exchange: 'foreign', routingKey: 'unknown' },
        { exchange: 'he.queue.delay.0', routingKey: '%' },
      ])
        client.publisher.emit('return', { fields });
      await queue.enqueue(job(), 0);
      expect(
        client.calls.filter(
          ({ method, args }) => method === 'assertQueue' && args[0] === 'he.queue.email.ready',
        ),
      ).toHaveLength(1);
      expect(
        reportWarning.mock.calls.filter(
          ([message]) => message === 'RabbitMQ returned the mandatory publish',
        ),
      ).toHaveLength(6);
    } finally {
      await queue.disconnect();
    }
  });
});
