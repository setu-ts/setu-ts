import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { BackendUnavailableError } from '@setu-ts/common';
import { RabbitMqQueue } from '../../src/adapters/rabbitmq-queue.ts';
import { RabbitMqQueueRefusedError } from '../../src/errors.ts';
import { QueueService } from '../../src/services/queue-service.ts';
import { FakeAmqpBroker, FakeAmqpQueueChannel } from '../fixtures/fake-amqplib-client.ts';
import { FakeRuntimeServices } from '../fixtures/fake-runtime.ts';

const job = (name: string) => ({
  id: 'j',
  name,
  data: {},
  attempts: 1,
  maxAttempts: 3,
  availableAtMs: 0,
});

/** amqplib's error for a declaration the broker answered with a channel close. */
const refusal = (code: number, classId = 50) =>
  Object.assign(new Error('Operation failed: QueueDeclare'), { code, classId, methodId: 10 });

/** A connection whose channels share `answer`, asked for each declaration. */
async function connected(answer: (queue: string) => Promise<void>, publishTimeoutMs = 1000) {
  const runtime = new FakeRuntimeServices(0);
  const channels: FakeAmqpQueueChannel[] = [];
  const broker = new FakeAmqpBroker();
  const open = () => {
    const channel = new FakeAmqpQueueChannel({}, broker);
    const assertQueue = channel.assertQueue.bind(channel);
    channel.assertQueue = async (queue, options) => {
      const declared = await assertQueue(queue, options);
      await answer(queue);
      return declared;
    };
    channels.push(channel);
    return Promise.resolve(channel);
  };
  const confirm = async () => Object.assign(await open(), { confirmMode: true });
  const queue = new RabbitMqQueue(runtime, {
    client: { createChannel: open, createConfirmChannel: confirm, close: () => Promise.resolve() },
    publishTimeoutMs,
  });
  await queue.connect();
  onTestFinished(() => queue.disconnect());
  const declared = () =>
    channels.flatMap(({ calls }) =>
      calls.filter(({ method }) => method === 'assertQueue').map(({ args }) => args[0]),
    );
  return { queue, runtime, channels, declared };
}

describe('declaring the RabbitMQ queues of a job name', () => {
  it.each([
    [
      406,
      'ready',
      /"he\.queue\.old\.ready" \(406\).*x-max-priority 9.*delete it once it is empty.*make classic the default/,
    ],
    [403, 'dead', /"he\.queue\.old\.dead" \(403\).*permission/],
  ])('names the queue of a %i on .%s', async (code, suffix, message) => {
    const cause = refusal(code);
    const { queue, channels } = await connected((name) =>
      name === `he.queue.old.${suffix}` ? Promise.reject(cause) : Promise.resolve(),
    );
    for (const attempt of [queue.prepareConsumer('old'), queue.enqueue(job('old'))]) {
      const error: unknown = await attempt.catch((failure: unknown) => failure);
      expect(error).toBeInstanceOf(RabbitMqQueueRefusedError);
      expect(error).toMatchObject({ code, queue: `he.queue.old.${suffix}`, cause });
      expect((error as Error).message).toMatch(message);
    }
    // The publishing channel took no part, so another name still works.
    await queue.enqueue(job('new'));
    expect(channels[1].calls.map(({ method }) => method)).toEqual(['publish']);
  });

  it.each([
    ['a code of another method', refusal(406, 60)],
    ['another code', refusal(405)],
    ['a closed connection', new Error('Connection closed')],
    ['a rejection with nothing', undefined],
  ])('calls %s an outage', async (_title, cause) => {
    const { queue } = await connected(() => Promise.reject(cause));
    await expect(queue.prepareConsumer('email')).rejects.toBeInstanceOf(BackendUnavailableError);
    await expect(queue.enqueue(job('email'))).rejects.toBeInstanceOf(BackendUnavailableError);
  });

  it('does not wait for the declaring channel to close', async () => {
    // amqplib never settles a close whose answer the connection's end swallowed.
    const { queue, channels } = await connected(() => {
      channels.at(-1)!.close = () => new Promise(() => {});
      return Promise.resolve();
    });
    await expect(queue.reserve('email', 1, 0)).resolves.toEqual([]);
    expect(channels.length).toBeGreaterThan(1);
  });

  it('bounds a preparation RabbitMQ never answers', async () => {
    const { queue, runtime } = await connected(() => new Promise(() => {}), 50);
    const failed = queue.prepareConsumer('email').catch((error: unknown) => error);
    await runtime.advanceMs(50);
    expect(await failed).toMatchObject({
      name: 'BackendUnavailableError',
      cause: { message: 'RabbitMQ did not answer within 50 ms (publishTimeoutMs)' },
    });
  });

  it('refuses a name that does not fit without asking RabbitMQ', async () => {
    const { queue, declared } = await connected(() => Promise.resolve());
    await expect(queue.prepareConsumer('x'.repeat(255))).rejects.toBeInstanceOf(RangeError);
    expect(declared()).toEqual([]);
  });

  it('shares one declaration between callers, and asks again after a failure', async () => {
    let fail = true;
    const { queue, declared } = await connected(() =>
      fail ? Promise.reject(new Error('flap')) : Promise.resolve(),
    );
    const outcomes = await Promise.allSettled([
      queue.enqueue(job('email')),
      queue.enqueue(job('email')),
    ]);
    expect(outcomes.map(({ status }) => status)).toEqual(['rejected', 'rejected']);
    expect(declared()).toHaveLength(1);
    fail = false;
    await Promise.all([queue.enqueue(job('email')), queue.prepareConsumer('email')]);
    await queue.enqueue(job('email'));
    expect(declared().filter((queue) => !String(queue).match(/\.delay\.\d+$/))).toHaveLength(4);
    expect(declared().filter((queue) => String(queue).match(/\.delay\.\d+$/))).toHaveLength(28);
  });

  it('needs a connection', async () => {
    const queue = new RabbitMqQueue(new FakeRuntimeServices(0));
    await expect(queue.prepareConsumer('email')).rejects.toBeInstanceOf(BackendUnavailableError);
  });
});

describe('a processor registered while the application runs', () => {
  it('starts once RabbitMQ answers again', async () => {
    let down = true;
    const { queue, runtime } = await connected(() =>
      down ? Promise.reject(new Error('flap')) : Promise.resolve(),
    );
    const logger = { error: vi.fn() };
    const service = new QueueService(queue, runtime, { logger, pollIntervalMs: 100 });
    await service.connect();
    onTestFinished(() => service.disconnect());
    const ran = vi.fn();
    service.process('email', ran);
    await runtime.advanceMs(500);
    expect(logger.error).toHaveBeenCalledTimes(1);
    down = false;
    await queue.enqueue(job('email'));
    await vi.waitFor(async () => {
      await runtime.advanceMs(3000);
      expect(ran).toHaveBeenCalledTimes(1);
    });
  });
});

describe('preparing RabbitMQ delay levels', () => {
  it.each([403, 406])(
    'refuses to prepare a processor when a delay level answers %i',
    async (code) => {
      const cause = refusal(code);
      const level = 'he.queue.delay.0';
      const { queue, declared } = await connected((name) =>
        name === level ? Promise.reject(cause) : Promise.resolve(),
      );
      await queue.enqueue(job('producer'));
      expect(declared()).not.toContain(level);
      await expect(queue.prepareConsumer('worker')).rejects.toMatchObject({
        name: 'RabbitMqQueueRefusedError',
        queue: level,
        code,
        cause,
      });
    },
  );

  it('gives a refused retry its requested attempt when the shared level cannot be declared', async () => {
    const cause = refusal(406);
    const level = 'he.queue.delay.0';
    const { queue } = await connected((name) =>
      name === level ? Promise.reject(cause) : Promise.resolve(),
    );
    await queue.enqueue(job('worker'));
    const [first] = await queue.reserve('worker', 1, 0);
    await expect(
      queue.requeue('worker', first.id, 100, 2, first.claimToken, 100),
    ).rejects.toMatchObject({
      name: 'RabbitMqQueueRefusedError',
      queue: level,
      code: 406,
      cause,
    });
    const [retry] = await queue.reserve('worker', 1, 0);
    expect(retry).toMatchObject({ id: first.id, attempts: 2 });
    await queue.ack('worker', retry.id, retry.claimToken);
  });

  it('goes on from the last level when one bound is too short for all of them', async () => {
    const { queue, runtime, declared } = await connected(
      (name) =>
        new Promise((resolve) =>
          /\.delay\.\d+$/.test(name) ? void runtime.setTimeout(resolve, 100) : resolve(),
        ),
      1000,
    );
    let ready = false;
    const preparing = queue.prepareConsumer('worker').then(() => (ready = true));
    for (let i = 0; i < 100 && !ready; i++) {
      await runtime.advanceMs(100);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(ready).toBe(true);
    await preparing;
    const levels = declared().filter((name) => /\.delay\.\d+$/.test(String(name)));
    expect(new Set(levels).size).toBe(28);
    // More than one bound went by, and each try repeated at most one level.
    expect(runtime.hrtime()).toBeGreaterThan(2000);
    expect(levels.length).toBeLessThan(35);
  });

  it('fails when a whole bound passes without another level', async () => {
    const { queue, runtime } = await connected(
      (name) => (name === 'he.queue.delay.3' ? new Promise(() => {}) : Promise.resolve()),
      1000,
    );
    const failed = queue.prepareConsumer('worker').catch((error: unknown) => error);
    let error: unknown;
    void failed.then((reason) => (error = reason));
    await vi.waitFor(async () => {
      await runtime.advanceMs(1000);
      expect(error).toMatchObject({
        name: 'BackendUnavailableError',
        cause: { message: 'RabbitMQ did not answer within 1000 ms (publishTimeoutMs)' },
      });
    });
  });

  it('shares all delay levels across concurrent preparations and a delayed add', async () => {
    const { queue, declared } = await connected(() => Promise.resolve());
    await Promise.all([queue.prepareConsumer('first'), queue.prepareConsumer('second')]);
    const levels = () => declared().filter((name) => /\.delay\.\d+$/.test(String(name)));
    expect(levels()).toHaveLength(28);
    await queue.enqueue(job('third'), 500);
    expect(levels()).toHaveLength(28);
  });
});
