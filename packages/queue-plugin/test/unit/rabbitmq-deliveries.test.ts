import { Buffer } from 'node:buffer';
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { RabbitMqQueue } from '../../src/adapters/rabbitmq-queue.ts';
import { FakeAmqpQueueChannel, createFakeAmqpConnection } from '../fixtures/fake-amqplib-client.ts';
import { FakeRuntimeServices } from '../fixtures/fake-runtime.ts';
import { STORED_JOB_BODY_ROWS } from '../fixtures/store-tables.ts';

const name = 'email';
const ready = 'he.queue.email.ready';
const dead = 'he.queue.email.dead';
const job = {
  name,
  id: 'job',
  data: { example: true },
  attempts: 0,
  maxAttempts: 3,
  availableAtMs: 0,
  headers: { trace: 'job' },
  timeoutMs: 1000,
  priority: 3,
};

async function setup(options: Parameters<typeof createFakeAmqpConnection>[0] = {}) {
  const client = createFakeAmqpConnection(options);
  const runtime = new FakeRuntimeServices(0);
  const reportWarning = vi.fn();
  const queue = new RabbitMqQueue(runtime, { client, reportWarning });
  await queue.connect();
  await queue.prepareConsumer(name);
  return { client, queue, runtime, reportWarning };
}

describe('RabbitMQ stored deliveries', () => {
  it.each(STORED_JOB_BODY_ROWS)('reads $label using the stored job rules', async (row) => {
    const { client, queue } = await setup();
    try {
      await queue.prepareConsumer(row.name);
      const physical = `he.queue.${row.name}.ready`;
      if (typeof row.raw !== 'string') {
        // AMQP transports bytes. Other input types can only reach the parser
        // after conversion to text.
        expect(row.expect).toBeNull();
        return;
      }
      client.publisher.publish('', physical, Buffer.from(row.raw));
      const jobs = await queue.reserve(row.name, 1, 0);
      const expected = row.label === 'another id' ? { id: 'j1' } : row.expect;
      if (expected === null || (!('data' in expected) && row.label !== 'another id')) {
        expect(jobs).toEqual([]);
        expect(
          client.consumer
            .getReadyBuffer(`he.queue.${row.name}.dead`)
            .map(({ content }) => content.toString()),
        ).toEqual([row.raw]);
      } else {
        expect(jobs).toMatchObject([expected]);
        await queue.ack(row.name, jobs[0]!.id, jobs[0]!.claimToken);
      }
    } finally {
      await queue.disconnect();
    }
  });

  it('copies a lost delivery with a higher attempt, and hands an exhausted delivery to the caller', async () => {
    const { client, queue } = await setup();
    const worker = await client.createChannel();
    try {
      await queue.enqueue(job);
      await queue.enqueue({ ...job, id: 'once', maxAttempts: 1 });
      await worker.get(ready);
      await worker.get(ready);
      await worker.close();
      const jobs = await queue.reserve(name, 2, 0);
      expect(jobs.map(({ id, attempts }) => [id, attempts])).toEqual([
        ['once', 2],
        ['job', 2],
      ]);
      expect(jobs[1]).toMatchObject({
        headers: job.headers,
        priority: 3,
        timeoutMs: 1000,
        maxAttempts: 3,
      });
      const copies = client.publisher.calls.filter(({ method }) => method === 'publish');
      expect(copies).toHaveLength(3);
      expect(client.consumer.calls.filter(({ method }) => method === 'ack')).toHaveLength(1);
      for (const delivery of jobs) await queue.ack(name, delivery.id, delivery.claimToken);
    } finally {
      await worker.close();
      await queue.disconnect();
    }
  });

  it('stops at a returned redelivery copy and keeps the deliveries it already reserved', async () => {
    const { client, queue } = await setup();
    const worker = await client.createChannel();
    try {
      await queue.enqueue({ ...job, priority: 0 });
      await worker.get(ready);
      await worker.close();
      await queue.enqueue({ ...job, id: 'first', priority: 9 });
      await queue.enqueue({ ...job, id: 'last', priority: 0 });
      vi.spyOn(client.publisher, 'publish').mockImplementationOnce(
        (_exchange, _key, _body, options, cb) => {
          client.publisher.emit('return', { properties: options });
          cb?.(null);
          return true;
        },
      );
      const jobs = await queue.reserve(name, 3, 0);
      expect(jobs.map(({ id }) => id)).toEqual(['first']);
      expect(client.consumer.calls.filter(({ method }) => method === 'nack')).toHaveLength(1);
      expect(client.consumer.calls.filter(({ method }) => method === 'get')).toHaveLength(2);
      const remaining = await queue.reserve(name, 2, 0);
      expect(remaining.map(({ id }) => id)).toEqual(['last', 'job']);
      for (const delivery of [...jobs, ...remaining])
        await queue.ack(name, delivery.id, delivery.claimToken);
    } finally {
      await queue.disconnect();
    }
  });

  it('does not spend a reserve slot on unreadable bodies and limits each scan to one hundred reads', async () => {
    const { client, queue } = await setup();
    try {
      for (let i = 0; i < 100; i++) client.publisher.publish('', ready, Buffer.from('unreadable'));
      await queue.enqueue({ ...job, priority: 0 });
      expect(await queue.reserve(name, 1, 0)).toEqual([]);
      expect(client.consumer.getReadyBuffer(dead)).toHaveLength(100);
      const [delivery] = await queue.reserve(name, 1, 0);
      expect(delivery?.id).toBe(job.id);
      await queue.ack(name, delivery.id, delivery.claimToken);
    } finally {
      await queue.disconnect();
    }
  });

  it('republishes held work on shutdown without spending an attempt', async () => {
    const { client, queue } = await setup();
    await queue.enqueue(job);
    expect(await queue.reserve(name, 1, 0)).toHaveLength(1);
    await queue.disconnect();
    const next = new RabbitMqQueue(new FakeRuntimeServices(0), { client });
    await next.connect();
    try {
      const [delivery] = await next.reserve(name, 1, 0);
      expect(delivery).toMatchObject({ id: job.id, attempts: 0 });
      await next.ack(name, delivery.id, delivery.claimToken);
    } finally {
      await next.disconnect();
    }
  });

  it('keeps the mandatory return matched to its own confirm', async () => {
    const { client, queue } = await setup({ withholdConfirms: true });
    try {
      await queue.prepareConsumer('missing');
      client.broker.queues.delete('he.queue.missing.ready');
      const success = queue.enqueue(job);
      const failure = expect(queue.enqueue({ ...job, name: 'missing' })).rejects.toMatchObject({
        name: 'BackendUnavailableError',
        cause: { message: expect.stringContaining('returned the mandatory publish') },
      });
      await vi.waitFor(() => expect(client.publisher.calls).toHaveLength(2));
      client.publisher.releaseConfirms();
      await Promise.all([success, failure]);
      expect(client.consumer.getReadyBuffer(ready)).toHaveLength(1);
    } finally {
      await queue.disconnect();
    }
  });

  it('learns the size limit on its publisher, preserving the consumer and classifying other confirms', async () => {
    const { client, queue, reportWarning } = await setup({ withholdConfirms: true });
    const issuer = client.publisher;
    try {
      const large = expect(queue.enqueue({ ...job, data: 'x'.repeat(500) })).rejects.toMatchObject({
        code: 'MESSAGE_TOO_LARGE',
        message: expect.stringContaining('400 bytes'),
      });
      const neighbour = expect(queue.enqueue(job)).rejects.toMatchObject({
        name: 'BackendOutcomeUnknownError',
        cause: { message: 'RabbitMQ refused another job' },
      });
      await vi.waitFor(() => expect(issuer.calls).toHaveLength(2));
      issuer.emit(
        'error',
        Object.assign(new Error('message size 600 is larger than configured max size 400'), {
          code: 406,
        }),
      );
      issuer.emitClose();
      await Promise.all([large, neighbour]);
      expect(queue.isReady()).toBe(true);
      expect(await queue.isHealthy!()).toBe(true);
      expect(client.consumer.calls.some(({ method }) => method === 'close')).toBe(false);
      await expect(queue.enqueue({ ...job, data: 'x'.repeat(500) })).rejects.toBeInstanceOf(
        RangeError,
      );
      expect(issuer.calls).toHaveLength(2);
      expect(reportWarning).toHaveBeenCalledTimes(1);
      expect(reportWarning).toHaveBeenCalledWith(expect.stringContaining('(406)'));
    } finally {
      await queue.disconnect();
    }
  });

  it.each(['assertExchange', 'bindQueue', 'bindExchange', 'nack', 'checkQueue', 'on'] as const)(
    'refuses an injected channel without %s',
    async (method) => {
      const channel = new FakeAmqpQueueChannel();
      Object.defineProperty(channel, method, { value: undefined });
      const queue = new RabbitMqQueue(new FakeRuntimeServices(), {
        client: {
          createChannel: () => Promise.resolve(channel),
          close: () => Promise.resolve(),
        },
      });
      await expect(queue.connect()).rejects.toThrow(`must provide ${method}()`);
      expect(queue.isReady()).toBe(false);
    },
  );
});

describe('RabbitMQ delivery settlement', () => {
  it('takes 150 jobs in one reserve when there are no copies or unreadable bodies', async () => {
    const { queue } = await setup();
    try {
      await Promise.all(
        Array.from({ length: 150 }, (_, i) => queue.enqueue({ ...job, id: String(i) })),
      );
      const deliveries = await queue.reserve(name, 150, 0);
      expect(deliveries.map(({ id }) => id)).toEqual(
        Array.from({ length: 150 }, (_, i) => String(i)),
      );
      for (const delivery of deliveries) await queue.ack(name, delivery.id, delivery.claimToken);
    } finally {
      await queue.disconnect();
    }
  });

  it('claims a get that answers after the publish deadline', async () => {
    const { client, queue, runtime } = await setup();
    await queue.enqueue(job);
    const answer = Promise.withResolvers<void>();
    const get = client.consumer.get.bind(client.consumer);
    vi.spyOn(client.consumer, 'get').mockImplementationOnce(async (target, options) => {
      const message = await get(target, options);
      await answer.promise;
      return message;
    });
    try {
      const poll = queue.reserve(name, 1, 0);
      const delivered = expect(poll).resolves.toMatchObject([{ id: job.id }]);
      await vi.waitFor(() => expect(client.consumer.get).toHaveBeenCalledOnce());
      await runtime.advanceMs(15_001);
      answer.resolve();
      await delivered;
      const [delivery] = await poll;
      await queue.ack(name, delivery.id, delivery.claimToken);
    } finally {
      answer.resolve();
      await queue.disconnect();
    }
  });

  it('builds retries, dead letters and give-backs from the stored body without claim tokens', async () => {
    const { client, queue } = await setup();
    try {
      await queue.enqueue({ ...job, claimToken: 'do not store' });
      const [first] = await queue.reserve<{ example: boolean }>(name, 1, 0);
      first.data.example = false;
      first.attempts = 77;
      await queue.requeue(name, first.id, 1200, 2, first.claimToken, 0);
      const [message] = client.consumer.getReadyBuffer(ready);
      expect(JSON.parse(message!.content.toString())).toEqual({
        ...job,
        availableAtMs: 1200,
        attempts: 2,
      });
      const [second] = await queue.reserve<{ example: boolean }>(name, 1, 0);
      second.data.example = false;
      second.attempts = 88;
      await queue.deadLetter(name, second.id, 0, second.claimToken);
      const [deadMessage] = client.consumer.getReadyBuffer(dead);
      expect(JSON.parse(deadMessage!.content.toString())).toEqual({
        ...job,
        availableAtMs: 1200,
        attempts: 2,
      });

      // A body written earlier can carry a stale claim token. A fresh copy strips it.
      client.publisher.publish(
        '',
        ready,
        Buffer.from(JSON.stringify({ ...job, claimToken: 'old' })),
      );
      const [held] = await queue.reserve<{ example: boolean }>(name, 1, 0);
      held.data.example = false;
      held.attempts = 99;
      await queue.disconnect();
      const [returned] = client.consumer.getReadyBuffer(ready);
      expect(JSON.parse(returned!.content.toString())).toEqual(job);
    } finally {
      await queue.disconnect();
    }
  });

  it('takes nacked copies and warns once a minute, also when a copy succeeds in between', async () => {
    const { client, queue, reportWarning } = await setup();
    const giveLost = async (id: string) => {
      await queue.enqueue({ ...job, id });
      const worker = await client.createChannel();
      await worker.get(ready);
      await worker.close();
    };
    try {
      for (const refused of [true, true, false, true]) {
        await giveLost(String(client.channels.length));
        if (refused)
          vi.spyOn(client.publisher, 'publish').mockImplementationOnce(
            (_e, _k, _b, _o, confirm) => {
              confirm?.(new Error('message nacked'));
              return true;
            },
          );
        const [delivery] = await queue.reserve(name, 1, 0);
        expect(delivery.attempts).toBe(2);
        await queue.ack(name, delivery.id, delivery.claimToken);
      }
      expect(reportWarning).toHaveBeenCalledTimes(1);
      expect(reportWarning).toHaveBeenCalledWith(expect.stringContaining('message nacked'));
      expect(client.consumer.calls.filter(({ method }) => method === 'nack')).toHaveLength(0);
    } finally {
      await queue.disconnect();
    }
  });

  it('leaves an unreadable message held if the dead queue rejects it so the next poll can take the following job', async () => {
    const { client, queue, reportWarning } = await setup();
    try {
      client.publisher.publish('', ready, Buffer.from('unreadable'));
      await queue.enqueue({ ...job, priority: 0 });
      vi.spyOn(client.publisher, 'publish').mockImplementationOnce((_e, _k, _b, _o, confirm) => {
        confirm?.(new Error('message nacked'));
        return true;
      });
      expect(await queue.reserve(name, 1, 0)).toEqual([]);
      expect(await queue.reserve(name, 1, 0)).toMatchObject([{ id: job.id }]);
      expect(client.consumer.getReadyBuffer(dead)).toEqual([]);
      expect(reportWarning).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining('stays unacknowledged until the channel closes'),
      );
    } finally {
      await queue.disconnect();
    }
  });

  it('refuses an ack once a retry owns its delivery', async () => {
    const { client, queue } = await setup();
    try {
      await queue.enqueue(job);
      const [delivery] = await queue.reserve(name, 1, 0);
      const release = Promise.withResolvers<void>();
      const publish = client.publisher.publish.bind(client.publisher);
      vi.spyOn(client.publisher, 'publish').mockImplementationOnce(
        (exchange, key, body, options, confirm) => {
          void release.promise.then(() => publish(exchange, key, body, options, confirm));
          return true;
        },
      );
      const settling = queue.requeue(name, delivery.id, 0, 2, delivery.claimToken, 0);
      try {
        await expect(queue.ack(name, delivery.id, delivery.claimToken)).rejects.toMatchObject({
          name: 'StaleClaimError',
        });
      } finally {
        release.resolve();
        await settling;
      }
      expect(client.consumer.calls.filter(({ method }) => method === 'ack')).toHaveLength(1);
    } finally {
      await queue.disconnect();
    }
  });

  it.each([true, false])(
    'only gives back an unsettled claim when stop wins the race (%s)',
    async (stopFirst) => {
      const { client, queue } = await setup();
      await queue.enqueue(job);
      const [delivery] = await queue.reserve(name, 1, 0);
      try {
        if (stopFirst) {
          const stopping = queue.disconnect();
          try {
            await expect(queue.ack(name, delivery.id, delivery.claimToken)).rejects.toMatchObject({
              name: 'StaleClaimError',
            });
          } finally {
            await stopping;
          }
        } else {
          await queue.ack(name, delivery.id, delivery.claimToken);
          await queue.disconnect();
        }
        expect(client.consumer.getReadyBuffer(ready)).toHaveLength(stopFirst ? 1 : 0);
        expect(client.consumer.calls.filter(({ method }) => method === 'ack')).toHaveLength(1);
      } finally {
        await queue.disconnect();
      }
    },
  );
});

describe('RabbitMQ attempt memory', () => {
  it('keeps only the newest one thousand oversized retry claims, including deliveries without message ids', async () => {
    const { client, queue } = await setup();
    const observer = await client.createChannel();
    const enqueueRaw = (id: string, priority: number) =>
      observer.publish(
        '',
        ready,
        Buffer.from(JSON.stringify({ ...job, id, attempts: 9, maxAttempts: 12 })),
        { priority },
      );
    const refuseRetry = (delivery: { id: string; attempts: number; claimToken?: string }) =>
      expect(
        queue.requeue(name, delivery.id, 0, delivery.attempts + 1, delivery.claimToken, 0),
      ).rejects.toMatchObject({ code: 'MESSAGE_TOO_LARGE' });
    try {
      client.publisher.emit(
        'error',
        Object.assign(new Error('message size 101 is larger than configured max size 100'), {
          code: 406,
        }),
      );
      client.publisher.emitClose();
      enqueueRaw('oldest', 0);
      const [first] = await queue.reserve(name, 1, 0);
      await refuseRetry(first);
      const [triedAgain] = await queue.reserve(name, 1, 0);
      expect(triedAgain.attempts).toBe(10);
      await refuseRetry(triedAgain);
      for (let i = 0; i < 1000; i++) enqueueRaw(String(i), 9);
      const others = await queue.reserve(name, 1000, 0);
      expect(others).toHaveLength(1000);
      for (const delivery of others) await refuseRetry(delivery);
      const again = await queue.reserve(name, 1000, 0);
      expect(again).toHaveLength(1000);
      for (const delivery of again) await queue.ack(name, delivery.id, delivery.claimToken);
      const [oldest] = await queue.reserve(name, 1, 0);
      expect(oldest).toMatchObject({ id: 'oldest', attempts: 10 });
      await queue.ack(name, oldest.id, oldest.claimToken);
    } finally {
      await observer.close();
      await queue.disconnect();
    }
  });

  it('closes a confirm channel without an off method and settles its pending jobs', async () => {
    const { client, queue } = await setup({ withholdConfirms: true });
    // An injected facade can omit the listener removal method.
    Object.defineProperty(client.publisher, 'off', { value: undefined });
    try {
      const pending = expect(queue.enqueue(job)).rejects.toMatchObject({
        name: 'BackendOutcomeUnknownError',
      });
      await vi.waitFor(() => expect(client.publisher.calls).toHaveLength(1));
      client.publisher.emitClose();
      await pending;
    } finally {
      await queue.disconnect();
    }
  });
});

describe('RabbitMQ channel refused before its frames are sent', () => {
  const tooLarge = () =>
    Object.assign(
      new Error(
        'PRECONDITION_FAILED - message size 20000 is larger than configured max size 10000',
      ),
      { code: 406 },
    );

  /** Gives the publisher the fields through which amqplib exposes its buffer. */
  function buffered(client: ReturnType<typeof createFakeAmqpConnection>) {
    const buffer = new EventEmitter();
    Object.assign(client.publisher, { ch: 2, connection: { channels: { 2: { buffer } } } });
    return buffer;
  }

  it('opens no channel until the buffer has ended, then publishes on a new one', async () => {
    const { client, queue } = await setup();
    try {
      const buffer = buffered(client);
      const open = vi.spyOn(client, 'createConfirmChannel');
      const probe = vi.spyOn(client, 'createChannel');
      client.publisher.emit('error', tooLarge());
      client.publisher.emitClose();
      const added = queue.enqueue(job);
      const healthy = queue.isHealthy!();
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(open).not.toHaveBeenCalled();
      expect(probe).not.toHaveBeenCalled();
      buffer.emit('end');
      await added;
      expect(await healthy).toBe(true);
      expect(open).toHaveBeenCalledOnce();
      expect(client.consumer.getReadyBuffer(ready)).toHaveLength(1);
      expect(client.listenerCount('close')).toBe(1);
    } finally {
      await queue.disconnect();
    }
  });

  it.each([
    ['the publisher', 0],
    ['the declaring channel', 1],
  ])('waits for both channels refused together when %s ends first', async (_label, firstToEnd) => {
    const { client, queue } = await setup();
    try {
      const refusal = Promise.withResolvers<never>();
      const declaring = new FakeAmqpQueueChannel({}, client.broker);
      const buffer = new EventEmitter();
      Object.assign(declaring, { ch: 3, connection: { channels: { 3: { buffer } } } });
      const asserted = vi.spyOn(declaring, 'assertQueue').mockImplementation(() => refusal.promise);
      vi.spyOn(client, 'createChannel').mockResolvedValueOnce(declaring);
      const declaration = queue.prepareConsumer('other');
      const refused = expect(declaration).rejects.toThrow();
      await vi.waitFor(() => expect(asserted).toHaveBeenCalled());

      const buffers = [buffered(client), buffer];
      client.publisher.emit('error', tooLarge());
      client.publisher.emitClose();
      declaring.emit('error', new Error('refused'));
      declaring.emitClose();
      refusal.reject(new Error('refused'));
      await refused;

      const open = vi.spyOn(client, 'createConfirmChannel');
      const added = queue.enqueue(job);
      buffers[firstToEnd]!.emit('end');
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(open).not.toHaveBeenCalled();
      buffers[1 - firstToEnd]!.emit('end');
      await added;
      expect(open).toHaveBeenCalledOnce();
    } finally {
      await queue.disconnect();
    }
  });

  it('ends the wait when the connection closes', async () => {
    const { client, queue } = await setup();
    try {
      buffered(client);
      client.publisher.emit('error', tooLarge());
      client.publisher.emitClose();
      let settled = false;
      const healthy = queue.isHealthy!().finally(() => (settled = true));
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(settled).toBe(false);
      client.emit('close');
      await healthy;
    } finally {
      await queue.disconnect();
    }
  });

  it.each([
    ['no channel number', {}],
    ['a number without a buffer', { ch: 2, connection: { channels: {} } }],
  ])('does not wait on a driver that exposes %s', async (_label, fields) => {
    const { client, queue } = await setup();
    try {
      Object.assign(client.publisher, fields);
      client.publisher.emit('error', tooLarge());
      client.publisher.emitClose();
      await queue.enqueue(job);
      expect(client.consumer.getReadyBuffer(ready)).toHaveLength(1);
    } finally {
      await queue.disconnect();
    }
  });
});

describe('RabbitMQ settlement refusals', () => {
  it.each(['nack', 'return'] as const)(
    'uses the requested attempt after a %s and spends the last allowed attempt',
    async (kind) => {
      const { client, queue } = await setup();
      try {
        await queue.enqueue({ ...job, attempts: 1, maxAttempts: 2 });
        const [first] = await queue.reserve(name, 1, 0);
        vi.spyOn(client.publisher, 'publish').mockImplementationOnce(
          (_e, _k, _b, options, confirm) => {
            if (kind === 'return') client.publisher.emit('return', { properties: options });
            confirm?.(kind === 'nack' ? new Error('message nacked') : null);
            return true;
          },
        );
        await expect(
          queue.requeue(name, job.id, 100, 2, first.claimToken, 100),
        ).rejects.toMatchObject({
          name: 'BackendUnavailableError',
        });
        const [last] = await queue.reserve(name, 1, 0);
        expect(last.attempts).toBe(2);
        await queue.deadLetter(name, job.id, 0, last.claimToken);
        expect(
          JSON.parse(client.consumer.getReadyBuffer(dead)[0]!.content.toString()),
        ).toMatchObject({ attempts: 2 });
      } finally {
        await queue.disconnect();
      }
    },
  );

  it('publishes a refused dead letter again after a minute, without running the job', async () => {
    const { client, queue, runtime, reportWarning } = await setup();
    try {
      await queue.enqueue({ ...job, maxAttempts: 1 });
      const [first] = await queue.reserve(name, 1, 0);
      let refuse = true;
      const send = client.publisher.publish.bind(client.publisher);
      const publish = vi.spyOn(client.publisher, 'publish').mockImplementation((...args) => {
        if (!refuse) return send(...args);
        args[4]?.(new Error('message nacked'));
        return true;
      });
      await expect(queue.deadLetter(name, first.id, 7, first.claimToken)).rejects.toThrow();
      await runtime.advanceMs(59_900);
      expect(await queue.reserve(name, 1, 0)).toEqual([]);
      expect(publish).toHaveBeenCalledTimes(1);
      await runtime.advanceMs(100);
      expect(await queue.reserve(name, 1, 0)).toEqual([]);
      await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(2));
      refuse = false;
      await vi.waitFor(async () => {
        await runtime.advanceMs(60_000);
        expect(await queue.reserve(name, 1, 0)).toEqual([]);
        expect(client.consumer.getReadyBuffer(dead)).toHaveLength(1);
      });
      expect(client.consumer.getReadyBuffer(dead)[0]!.options).toMatchObject({ timestamp: 7 });
      expect(client.consumer.calls.filter(({ method }) => method === 'ack')).toHaveLength(1);
      expect(reportWarning).toHaveBeenCalledTimes(1);
    } finally {
      await queue.disconnect();
    }
  });

  it('retries ten refused dead letters in one reserve', async () => {
    const { client, queue, runtime } = await setup();
    try {
      for (let i = 0; i < 12; i++) await queue.enqueue({ ...job, id: `job-${i}`, maxAttempts: 1 });
      const jobs = await queue.reserve(name, 12, 0);
      const send = client.publisher.publish.bind(client.publisher);
      const publish = vi.spyOn(client.publisher, 'publish').mockImplementation((...args) => {
        args[4]?.(new Error('message nacked'));
        return true;
      });
      for (const { id, claimToken } of jobs) {
        await expect(queue.deadLetter(name, id, 0, claimToken)).rejects.toThrow();
      }
      publish.mockImplementation(send);
      await runtime.advanceMs(60_000);
      await queue.reserve(name, 1, 0);
      await vi.waitFor(() => expect(client.consumer.getReadyBuffer(dead)).toHaveLength(10));
      await queue.reserve(name, 1, 0);
      await vi.waitFor(() => expect(client.consumer.getReadyBuffer(dead)).toHaveLength(12));
    } finally {
      await queue.disconnect();
    }
  });

  it('does not run a redelivered job whose channel closed during its copy', async () => {
    const { client, queue } = await setup();
    try {
      await queue.enqueue(job);
      client.consumer.nack(await client.consumer.get(ready));
      vi.spyOn(client.publisher, 'publish').mockImplementation(() => {
        client.consumer.emitClose();
        client.publisher.emitClose();
        return true;
      });
      expect(await queue.reserve(name, 1, 0)).toEqual([]);
      expect(client.consumer.getReadyBuffer(ready)).toHaveLength(1);
    } finally {
      await queue.disconnect();
    }
  });

  it('hands over no earlier job of a reserve whose channel closed', async () => {
    const { client, queue } = await setup();
    try {
      await queue.enqueue({ ...job, id: 'lost' });
      client.consumer.nack(await client.consumer.get(ready));
      await queue.enqueue({ ...job, id: 'fresh', priority: 9 });
      vi.spyOn(client.publisher, 'publish').mockImplementation(() => {
        client.consumer.emitClose();
        client.publisher.emitClose();
        return true;
      });
      expect(await queue.reserve(name, 2, 0)).toEqual([]);
    } finally {
      await queue.disconnect();
    }
  });

  it('does not run a redelivered job whose refused copy closed the only channel', async () => {
    const { client, queue } = await setup();
    try {
      await queue.enqueue(job);
      client.consumer.nack(await client.consumer.get(ready));
      vi.spyOn(client.publisher, 'publish').mockImplementation((...args) => {
        client.consumer.emitClose();
        args[4]?.(new Error('message nacked'));
        return true;
      });
      expect(await queue.reserve(name, 1, 0)).toEqual([]);
    } finally {
      await queue.disconnect();
    }
  });

  it('tries a dead letter that got no answer again every minute', async () => {
    const { client, queue, runtime, reportWarning } = await setup();
    try {
      await queue.enqueue({ ...job, maxAttempts: 1 });
      const [first] = await queue.reserve(name, 1, 0);
      const publish = vi
        .spyOn(client.publisher, 'publish')
        .mockImplementationOnce((...args) => {
          args[4]?.(new Error('message nacked'));
          return true;
        })
        .mockImplementationOnce(() => true);
      await expect(queue.deadLetter(name, first.id, 0, first.claimToken)).rejects.toThrow();
      await runtime.advanceMs(60_000);
      await queue.reserve(name, 1, 0);
      await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(2));
      await runtime.advanceMs(15_000);
      expect(client.consumer.getReadyBuffer(dead)).toEqual([]);
      await runtime.advanceMs(60_000);
      await queue.reserve(name, 1, 0);
      await vi.waitFor(() => expect(client.consumer.getReadyBuffer(dead)).toHaveLength(1));
      expect(reportWarning).toHaveBeenCalledTimes(1);
    } finally {
      await queue.disconnect();
    }
  });

  describe('a job nested more deeply than JSON.stringify can write', () => {
    const deep = `{"id":"deep","name":${JSON.stringify(name)},"attempts":0,"maxAttempts":3,"availableAtMs":0,"data":${'['.repeat(20_000)}${']'.repeat(20_000)}}`;
    const bytes = (client: ReturnType<typeof createFakeAmqpConnection>) =>
      client.consumer.getReadyBuffer(dead).map(({ content }) => content.toString() === deep);
    async function delivered() {
      const all = await setup();
      all.client.publisher.publish('', ready, Buffer.from(deep));
      const [first] = await all.queue.reserve(name, 1, 0);
      expect(first?.id).toBe('deep');
      return { ...all, first };
    }

    it('does not hold up its job name when RabbitMQ delivers it again', async () => {
      const { client, queue, runtime, reportWarning, first } = await delivered();
      try {
        await expect(
          queue.requeue(name, first.id, runtime.now(), 1, first.claimToken),
        ).rejects.toThrow('could not copy');
        // No priority, so the returned message is still in front of it.
        await queue.enqueue({ ...job, id: 'healthy', priority: 0 });
        const next = await queue.reserve(name, 1, 0);
        expect(next.map(({ id }) => id)).toEqual(['healthy']);
        expect(bytes(client)).toEqual([true]);
        expect(reportWarning).toHaveBeenLastCalledWith(expect.stringContaining('job "deep"'));
      } finally {
        await queue.disconnect();
      }
    });

    it('goes to the dead queue with its bytes unchanged', async () => {
      const { client, queue, first } = await delivered();
      try {
        await queue.deadLetter(name, first.id, 0, first.claimToken);
        expect(bytes(client)).toEqual([true]);
        expect(await queue.reserve(name, 1, 0)).toEqual([]);
      } finally {
        await queue.disconnect();
      }
    });

    it('is given back at a stop', async () => {
      const { client, queue } = await delivered();
      await queue.disconnect();
      expect(client.consumer.getReadyBuffer(ready)).toHaveLength(1);
    });
  });

  it('sends a dead letter that grows over the server limit with its bytes unchanged', async () => {
    const { client, queue } = await setup();
    try {
      client.publisher.emit(
        'error',
        Object.assign(new Error('message size 901 is larger than configured max size 900'), {
          code: 406,
        }),
      );
      client.publisher.emitClose();
      // Stored again, each 1e20 takes 21 characters.
      const raw = `{"id":"job","name":"email","attempts":0,"maxAttempts":3,"availableAtMs":0,"data":[${Array(50).fill('1e20').join(',')}]}`;
      (await client.createChannel()).publish('', ready, Buffer.from(raw));
      const [held] = await queue.reserve(name, 1, 0);
      await queue.deadLetter(name, held.id, 0, held.claimToken);
      expect(client.consumer.getReadyBuffer(dead).map(({ content }) => content.toString())).toEqual(
        [raw],
      );
    } finally {
      await queue.disconnect();
    }
  });

  it('reports a blocked job name again every minute', async () => {
    const { client, queue, runtime, reportWarning } = await setup();
    try {
      await queue.enqueue(job);
      client.consumer.nack(await client.consumer.get(ready));
      const publish = vi.spyOn(client.publisher, 'publish').mockImplementation(() => {
        throw new Error('no route');
      });
      const poll = async () => expect(await queue.reserve(name, 1, 0)).toEqual([]);
      await poll();
      await runtime.advanceMs(59_999);
      await poll();
      expect(reportWarning).toHaveBeenCalledTimes(1);
      await runtime.advanceMs(1);
      await poll();
      expect(reportWarning).toHaveBeenCalledTimes(2);
      publish.mockRestore();
      // A copy that works in between does not start the minute again.
      expect(await queue.reserve(name, 1, 0)).toHaveLength(1);
      await queue.enqueue({ ...job, id: 'next' });
      client.consumer.nack(await client.consumer.get(ready));
      vi.spyOn(client.publisher, 'publish').mockImplementation(() => {
        throw new Error('no route');
      });
      await poll();
      expect(reportWarning).toHaveBeenCalledTimes(2);
    } finally {
      await queue.disconnect();
    }
  });

  it('hands over an unconfirmed redelivery without waiting for the next one', async () => {
    const { client, queue, runtime } = await setup();
    try {
      for (const id of ['a', 'b']) await queue.enqueue({ ...job, id });
      const held = [await client.consumer.get(ready), await client.consumer.get(ready)];
      for (const message of held) client.consumer.nack(message);
      const publish = vi.spyOn(client.publisher, 'publish').mockImplementation(() => true);
      const reserving = queue.reserve(name, 2, 0);
      await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
      await runtime.advanceMs(15_000);
      expect(await reserving).toHaveLength(1);
      expect(publish).toHaveBeenCalledTimes(1);
      expect(client.consumer.getReadyBuffer(ready)).toHaveLength(1);
      // The give-back at the stop is answered again.
      publish.mockRestore();
    } finally {
      await queue.disconnect();
    }
  });

  it('lets an accepted give-back finish during a refused retry at stop', async () => {
    const { client, queue } = await setup();
    await queue.enqueue({ ...job, attempts: 1 });
    const [first] = await queue.reserve(name, 1, 0);
    const publish = client.publisher.publish.bind(client.publisher);
    const refused = Promise.withResolvers<void>();
    const send = vi
      .spyOn(client.publisher, 'publish')
      .mockImplementationOnce((_e, _k, _b, _o, confirm) => {
        void refused.promise.then(() => confirm?.(new Error('message nacked')));
        return true;
      });
    const retry = expect(
      queue.requeue(name, job.id, 100, 2, first.claimToken, 100),
    ).rejects.toThrow();
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    const stop = queue.disconnect();
    refused.resolve();
    await retry;
    await stop;
    expect(send).toHaveBeenCalledTimes(2);
    expect(JSON.parse(client.consumer.getReadyBuffer(ready)[0]!.content.toString())).toMatchObject({
      attempts: 2,
    });
    expect(client.consumer.calls.filter(({ method }) => method === 'ack')).toHaveLength(1);
    client.publisher.publish = publish;
  });

  it('leaves a failed dead letter held and only acknowledges the other delivery', async () => {
    const { client, queue, reportWarning } = await setup();
    try {
      await queue.enqueue({ ...job, maxAttempts: 1 });
      await queue.enqueue({ ...job, id: 'other' });
      const [first, other] = await queue.reserve(name, 2, 0);
      const publish = vi
        .spyOn(client.publisher, 'publish')
        .mockImplementationOnce((_e, _k, _b, _o, confirm) => {
          confirm?.(new Error('message nacked'));
          return true;
        });
      await expect(queue.deadLetter(name, first.id, 0, first.claimToken)).rejects.toThrow();
      expect(await queue.reserve(name, 1, 0)).toEqual([]);
      expect(reportWarning).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining('stays unacknowledged and is tried again every minute'),
      );
      await queue.ack(name, other.id, other.claimToken);
      await queue.disconnect();
      expect(publish).toHaveBeenCalledOnce();
      expect(client.consumer.calls.filter(({ method }) => method === 'nack')).toHaveLength(0);
      expect(client.consumer.getReadyBuffer(ready)).toHaveLength(1);
    } finally {
      await queue.disconnect();
    }
  });
});
