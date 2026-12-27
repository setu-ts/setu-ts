import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createConnection, createServer } from 'node:net';
import type { Socket } from 'node:net';
import { connect } from 'amqplib';
import type { Channel, ConfirmChannel } from 'amqplib';
import { describe, expect, it, vi } from 'vitest';
import { createNodeRuntimeServices } from '@setu-ts/runtime';
import type { IAmqpQueueConnection } from '../../src/interfaces/index.ts';
import { RabbitMqQueue } from '../../src/adapters/rabbitmq-queue.ts';
import { QueueService } from '../../src/services/queue-service.ts';

const url = process.env['RABBITMQ_URL'];
const job = (name: string, id: string, priority?: number) => ({
  name,
  id,
  attempts: 0,
  maxAttempts: 3,
  availableAtMs: 0,
  data: null,
  ...(priority === undefined ? {} : { priority }),
});

async function usingBroker(
  run: (
    queue: RabbitMqQueue,
    channel: Channel,
    prefix: string,
    createdQueues: ReadonlySet<string>,
  ) => Promise<void>,
): Promise<void> {
  const prefix = `queue-delay-test.${crypto.randomUUID()}`;
  const connection = await connect(url!, { noDelay: true });
  const createdQueues = new Set<string>();
  const createdExchanges = new Set<string>();
  const track = (channel: Channel): Channel => {
    const assertQueue = channel.assertQueue.bind(channel);
    const assertExchange = channel.assertExchange.bind(channel);
    channel.assertQueue = async (name, options) => {
      const reply = await assertQueue(name, options);
      createdQueues.add(reply.queue);
      return reply;
    };
    channel.assertExchange = async (name, type, options) => {
      const reply = await assertExchange(name, type, options);
      if (name !== undefined) createdExchanges.add(name);
      return reply;
    };
    return channel;
  };
  const client = {
    createChannel: async () => track(await connection.createChannel()),
    createConfirmChannel: () => connection.createConfirmChannel(),
    close: () => connection.close(),
    on: connection.on.bind(connection),
    off: connection.off.bind(connection),
  } as unknown as IAmqpQueueConnection;
  const queue = new RabbitMqQueue(createNodeRuntimeServices(), { client, prefix });
  try {
    const channel = track(await connection.createChannel());
    await queue.connect();
    await run(queue, channel, prefix, createdQueues);
  } finally {
    try {
      await queue.disconnect();
    } finally {
      await connection.close().catch(() => {});
      const cleanup = await connect(url!);
      try {
        const clean = await cleanup.createChannel();
        for (const name of createdQueues) await clean.deleteQueue(name);
        for (const name of createdExchanges) await clean.deleteExchange(name);
      } finally {
        await cleanup.close();
      }
    }
  }
}

describe.skipIf(url === undefined)('RabbitMQ shared delays', () => {
  it(
    'delivers short delays and retries while a long wait is pending',
    { timeout: 20_000 },
    async () => {
      await usingBroker(async (queue, channel, prefix) => {
        const name = 'email';
        const ready = `${prefix}.${name}.ready`;
        await queue.enqueue(job(name, 'long'), 30_000);
        await queue.enqueue(job(name, 'retry', 9), 0);
        const [retry] = await queue.reserve(name, 1, 0);
        await queue.enqueue(job(name, 'short'), 500);
        await queue.requeue(name, retry.id, 0, 2, retry.claimToken, 300);
        await vi.waitFor(
          async () => {
            expect((await channel.checkQueue(ready)).messageCount).toBe(2);
          },
          { timeout: 4_000, interval: 20 },
        );
        const jobs = await queue.reserve(name, 2, 0);
        expect(jobs.map(({ id }) => id)).toEqual(['retry', 'short']);
        expect(jobs[0]).toMatchObject({ priority: 9, attempts: 2 });
        await Promise.all(jobs.map(({ id, claimToken }) => queue.ack(name, id, claimToken)));
      });
    },
  );

  it('routes sixty varied waits to six distinct ready queues', { timeout: 20_000 }, async () => {
    const names = ['#', '*', 'a.b', 'x.a.b', 'a%2eb', 'sp ace'];
    await usingBroker(async (queue, channel, prefix) => {
      for (const name of names) await queue.prepareConsumer(name);
      const waits = names.flatMap((name) =>
        Array.from({ length: 10 }, (_, i) => ({
          name,
          id: `${name}-${i}`,
          wait: 1 + Math.floor(Math.random() * 1300),
        })),
      );
      await Promise.all(waits.map(({ name, id, wait }) => queue.enqueue(job(name, id), wait)));
      await vi.waitFor(
        async () => {
          const counts = [];
          for (const name of names)
            counts.push((await channel.checkQueue(`${prefix}.${name}.ready`)).messageCount);
          expect(counts).toEqual(names.map(() => 10));
        },
        { timeout: 6_000, interval: 40 },
      );
      for (const name of names) {
        const jobs = await queue.reserve(name, 20, 0);
        expect(jobs.map(({ id }) => id).sort()).toEqual(
          waits
            .filter((wait) => wait.name === name)
            .map(({ id }) => id)
            .sort(),
        );
        await Promise.all(jobs.map(({ id, claimToken }) => queue.ack(name, id, claimToken)));
      }
    });
  });

  it(
    'routes an absent ready queue to the alternate without blocking another name',
    { timeout: 20_000 },
    async () => {
      await usingBroker(async (queue, channel, prefix) => {
        await queue.prepareConsumer('missing');
        await queue.enqueue(job('present', 'prime'), 30_000);
        await channel.deleteQueue(`${prefix}.missing.ready`);
        await Promise.all(
          Array.from({ length: 100 }, (_, i) => queue.enqueue(job('missing', String(i)), 400)),
        );
        await queue.enqueue(job('present', 'due'), 400);
        await vi.waitFor(
          async () => {
            expect((await channel.checkQueue(`${prefix}.present.ready`)).messageCount).toBe(1);
            expect((await channel.checkQueue(`${prefix}.delay.undeliverable`)).messageCount).toBe(
              100,
            );
          },
          { timeout: 5_000, interval: 20 },
        );
      });
    },
  );

  it(
    'two thousand varied delays use the same physical queues as the first delay',
    { timeout: 20_000 },
    async () => {
      await usingBroker(async (queue, channel, prefix, queues) => {
        await queue.enqueue(job('email', 'one'), 30_000);
        const one = [...queues].sort();
        expect(one).toHaveLength(31);
        for (let batch = 0; batch < 20; batch++) {
          await Promise.all(
            Array.from({ length: 100 }, (_, i) =>
              queue.enqueue(
                job('email', `${batch}:${i}`),
                30_000 + Math.floor(Math.random() * 30_000),
              ),
            ),
          );
        }
        expect([...queues].sort()).toEqual(one);
        for (let level = 0; level < 28; level++) {
          expect(await channel.checkQueue(`${prefix}.delay.${level}`)).toMatchObject({
            queue: `${prefix}.delay.${level}`,
          });
        }
      });
    },
  );

  it(
    'reports a real exchange declaration refusal as a topology error',
    { timeout: 10_000 },
    async () => {
      await usingBroker(async (queue, channel, prefix) => {
        const name = `${prefix}.delay.deliver`;
        await channel.assertExchange(name, 'fanout', { durable: true });
        await expect(queue.prepareConsumer('email')).rejects.toMatchObject({
          name: 'RabbitMqQueueRefusedError',
          queue: name,
          code: 406,
        });
        expect(queue.isReady()).toBe(true);
        await channel.deleteExchange(name);
        await expect(queue.prepareConsumer('email')).resolves.toBeUndefined();
      });
    },
  );

  it.each(['ready queue', 'level queue', 'level exchange', 'delivery exchange on bind'] as const)(
    'redeclares a deleted %s after RabbitMQ reports the missing route',
    { timeout: 15_000 },
    async (resource) => {
      await usingBroker(async (queue, channel, prefix) => {
        await queue.enqueue(job('email', 'prime'), 30_000);
        const ready = `${prefix}.email.ready`;
        const level = `${prefix}.delay.1`;
        const name = resource === 'delivery exchange on bind' ? 'new' : 'email';
        const wait = resource === 'ready queue' ? 0 : 200;
        if (resource === 'ready queue') await channel.deleteQueue(ready);
        else if (resource === 'level queue') await channel.deleteQueue(level);
        else if (resource === 'level exchange') await channel.deleteExchange(level);
        else await channel.deleteExchange(`${prefix}.delay.deliver`);

        await expect(queue.enqueue(job(name, 'first'), wait)).rejects.toThrow();
        await expect(queue.enqueue(job(name, 'recovered'), wait)).resolves.toBeUndefined();
        await vi.waitFor(
          async () => {
            expect((await channel.checkQueue(`${prefix}.${name}.ready`)).messageCount).toBe(1);
          },
          { timeout: 5_000 },
        );
        const [delivered] = await queue.reserve(name, 1, 0);
        expect(delivered.id).toBe('recovered');
        await queue.ack(name, delivered.id, delivered.claimToken);
      });
    },
  );

  it(
    'repairs a level exchange after an asynchronous 404 on a plain publisher',
    { timeout: 15_000 },
    async () => {
      await usingBroker(async (producer, observer, prefix) => {
        await producer.enqueue(job('email', 'prime'), 30_000);
        const source = await connect(url!);
        const client = {
          createChannel: () => source.createChannel(),
          close: () => source.close(),
        } as unknown as IAmqpQueueConnection;
        const warning = vi.fn();
        const queue = new RabbitMqQueue(createNodeRuntimeServices(), {
          client,
          prefix,
          reportWarning: warning,
        });
        try {
          await queue.connect();
          await queue.enqueue(job('email', 'early'), 200);
          const ready = `${prefix}.email.ready`;
          await vi.waitFor(async () =>
            expect((await observer.checkQueue(ready)).messageCount).toBe(1),
          );
          const [early] = await queue.reserve('email', 1, 0);
          await queue.ack('email', early.id, early.claimToken);
          await observer.deleteExchange(`${prefix}.delay.1`);
          await expect(queue.enqueue(job('email', 'missing'), 200)).resolves.toBeUndefined();
          await vi.waitFor(() =>
            expect(warning).toHaveBeenCalledWith(expect.stringContaining('404')),
          );
          await queue.enqueue(job('email', 'recovered'), 200);
          await vi.waitFor(async () =>
            expect((await observer.checkQueue(ready)).messageCount).toBe(1),
          );
          const [delivered] = await queue.reserve('email', 1, 0);
          expect(delivered.id).toBe('recovered');
          await queue.ack('email', delivered.id, delivered.claimToken);
        } finally {
          await queue.disconnect();
          await source.close();
        }
      });
    },
  );

  it(
    'delivers both a shared delay and an old per-name delay after app restart',
    { timeout: 20_000 },
    async () => {
      await usingBroker(async (queue, channel, prefix) => {
        const name = 'email';
        const ready = `${prefix}.${name}.ready`;
        const legacy = `${prefix}.${name}.delay`;
        await queue.enqueue(job(name, 'current'), 500);
        await channel.assertQueue(legacy, {
          durable: true,
          deadLetterExchange: '',
          deadLetterRoutingKey: ready,
        });
        channel.sendToQueue(legacy, Buffer.from(JSON.stringify(job(name, 'legacy'))), {
          expiration: '500',
          persistent: true,
        });
        await queue.disconnect();
        await vi.waitFor(
          async () => {
            expect((await channel.checkQueue(ready)).messageCount).toBe(2);
          },
          { timeout: 5_000, interval: 20 },
        );
        await queue.connect();
        const jobs = await queue.reserve(name, 2, 0);
        expect(jobs.map(({ id }) => id).sort()).toEqual(['current', 'legacy']);
        await Promise.all(jobs.map(({ id, claimToken }) => queue.ack(name, id, claimToken)));
      });
    },
  );
});

async function crashWorker(prefix: string): Promise<number> {
  const modules = {
    common: new URL('../../../common/src/index.ts', import.meta.url).href,
    runtime: new URL('../../../runtime/src/index.ts', import.meta.url).href,
    adapter: new URL('../../src/adapters/rabbitmq-queue.ts', import.meta.url).href,
    service: new URL('../../src/services/queue-service.ts', import.meta.url).href,
  };
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
    import { registerHooks } from 'node:module';
    const modules = ${JSON.stringify(modules)};
    registerHooks({ resolve(specifier, context, next) {
      return next(specifier === '@setu-ts/common' ? modules.common : specifier, context);
    } });
    const { createNodeRuntimeServices } = await import(modules.runtime);
    const { RabbitMqQueue } = await import(modules.adapter);
    const { QueueService } = await import(modules.service);
    const runtime = createNodeRuntimeServices();
    const adapter = new RabbitMqQueue(runtime, {
      url: process.env.RABBITMQ_URL, prefix: process.argv[1],
    });
    const service = new QueueService(adapter, runtime, { pollIntervalMs: 10 });
    service.process('email', (job) => {
      process.send(job.attempts);
      return new Promise(() => {});
    });
    await service.connect();
  `,
      prefix,
    ],
    { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] },
  );
  const exited = once(child, 'exit', { signal: AbortSignal.timeout(6_000) });
  void exited.catch(() => {});
  try {
    const [attempt] = await Promise.race([
      once(child, 'message', { signal: AbortSignal.timeout(5_000) }),
      exited.then(() => {
        throw new Error('Worker exited before starting the job');
      }),
    ]);
    expect(typeof attempt).toBe('number');
    return attempt as number;
  } finally {
    child.kill('SIGKILL');
    await exited;
  }
}

async function openProxy(): Promise<{
  url: string;
  cut: () => void;
  resume: () => void;
  close: () => Promise<void>;
}> {
  const upstream = new URL(url!);
  const sockets = new Set<Socket>();
  const { hostname, port } = upstream;
  let suspended = false;
  const server = createServer((downstream) => {
    if (suspended) {
      downstream.destroy();
      return;
    }
    const target = createConnection(Number(port || 5672), hostname);
    for (const [socket, peer] of [
      [downstream, target],
      [target, downstream],
    ] as const) {
      sockets.add(socket);
      socket.on('error', () => peer.destroy());
      socket.on('close', () => {
        sockets.delete(socket);
        peer.destroy();
      });
      socket.pipe(peer);
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening', { signal: AbortSignal.timeout(5_000) });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('No TCP proxy address');
  upstream.hostname = '127.0.0.1';
  upstream.port = String(address.port);
  upstream.searchParams.set('heartbeat', '0');
  const cut = () => {
    suspended = true;
    for (const socket of sockets) socket.destroy();
  };
  return {
    url: upstream.href,
    cut,
    resume: () => {
      suspended = false;
    },
    close: async () => {
      cut();
      server.close();
      await once(server, 'close', { signal: AbortSignal.timeout(5_000) });
    },
  };
}

describe.skipIf(url === undefined)('RabbitMQ lost deliveries and publisher faults', () => {
  it.each([3, 1])(
    'runs a killed worker up to its %i attempts and then invokes onFailed',
    { timeout: 30_000 },
    async (maxAttempts) => {
      await usingBroker(async (queue, channel, prefix) => {
        const name = 'email';
        await queue.enqueue({ ...job(name, 'kill'), maxAttempts });
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
          expect(await crashWorker(prefix)).toBe(attempt);
        }
        const service = new QueueService(queue, createNodeRuntimeServices(), {
          pollIntervalMs: 20,
        });
        const ran = vi.fn();
        const failed = vi.fn();
        service.process(name, ran, { onFailed: failed });
        await service.connect();
        try {
          await vi.waitFor(
            async () => {
              expect((await channel.checkQueue(`${prefix}.email.dead`)).messageCount).toBe(1);
            },
            { timeout: 5_000, interval: 20 },
          );
          expect(ran).not.toHaveBeenCalled();
          expect(failed).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ id: 'kill', attempts: maxAttempts + 1 }),
            expect.objectContaining({ message: 'attempt budget exhausted' }),
          );
        } finally {
          await service.disconnect();
        }
      });
    },
  );

  it(
    'recovers five in-flight jobs after the TCP connection is cut',
    { timeout: 20_000 },
    async () => {
      await usingBroker(async (queue, channel, prefix) => {
        const name = 'email';
        await queue.prepareConsumer(name);
        const proxy = await openProxy();
        const runtime = createNodeRuntimeServices();
        const worker = new RabbitMqQueue(runtime, { url: proxy.url, prefix });
        const service = new QueueService(worker, runtime, { pollIntervalMs: 20 });
        const first = Promise.withResolvers<void>();
        const attempts: number[] = [];
        service.process(
          name,
          (delivery) => {
            attempts.push(delivery.attempts);
            return delivery.attempts === 1 ? first.promise : undefined;
          },
          { concurrency: 5 },
        );
        try {
          await service.connect();
          await Promise.all(
            Array.from({ length: 5 }, (_, i) => queue.enqueue(job(name, String(i)))),
          );
          await vi.waitFor(() => expect(attempts).toEqual([1, 1, 1, 1, 1]), { timeout: 5_000 });
          proxy.cut();
          await vi.waitFor(() => expect(worker.isReady()).toBe(false), { timeout: 5_000 });
          proxy.resume();
          first.resolve();
          await vi.waitFor(() => expect(attempts).toEqual([1, 1, 1, 1, 1, 2, 2, 2, 2, 2]), {
            timeout: 6_000,
          });
          expect((await channel.checkQueue(`${prefix}.email.dead`)).messageCount).toBe(0);
        } finally {
          first.resolve();
          await service.disconnect();
          await proxy.close();
        }
      });
    },
  );

  it('returns a refused copy to the front and stops the reserve', { timeout: 15_000 }, async () => {
    await usingBroker(async (queue, channel, prefix) => {
      const ready = `${prefix}.email.ready`;
      await queue.enqueue(job('email', 'copy'));
      const source = await connect(url!);
      let refuse = true;
      const client = {
        createChannel: () => source.createChannel(),
        createConfirmChannel: async () => {
          const publisher = await source.createConfirmChannel();
          const publish = publisher.publish.bind(publisher);
          publisher.publish = (exchange, key, content, options, callback) =>
            publish(exchange, refuse ? `${prefix}.no-route` : key, content, options, callback);
          return publisher;
        },
        close: () => source.close(),
      } as unknown as IAmqpQueueConnection;
      const consumer = new RabbitMqQueue(createNodeRuntimeServices(), { client, prefix });
      try {
        const lost = await source.createChannel();
        expect(await lost.get(ready)).not.toBe(false);
        await lost.close();
        await consumer.connect();
        expect(await consumer.reserve('email', 2, 0)).toEqual([]);
        await vi.waitFor(
          async () => {
            expect((await channel.checkQueue(ready)).messageCount).toBe(1);
          },
          { timeout: 5000 },
        );
        refuse = false;
        const [recovered] = await consumer.reserve('email', 2, 0);
        expect(recovered).toMatchObject({ id: 'copy', attempts: 2 });
        await consumer.ack('email', recovered.id, recovered.claimToken);
      } finally {
        await consumer.disconnect();
        await source.close();
      }
    });
  });

  it(
    'keeps the job if its connection is cut after confirming the copy and before ack',
    { timeout: 15_000 },
    async () => {
      await usingBroker(async (queue, channel, prefix) => {
        const ready = `${prefix}.email.ready`;
        await queue.enqueue(job('email', 'survivor'));
        const broker = await connect(url!);
        const lost = await broker.createChannel();
        expect(await lost.get(ready)).not.toBe(false);
        await broker.close();
        const proxy = await openProxy();
        const proxied = await connect(proxy.url);
        proxied.on('error', () => {});
        let firstChannel = true;
        const client = {
          createChannel: async () => {
            const consumer = await proxied.createChannel();
            if (firstChannel) {
              firstChannel = false;
              consumer.ack = () => {
                proxy.cut();
                throw new Error('Connection cut before ack');
              };
            }
            return consumer;
          },
          createConfirmChannel: () => proxied.createConfirmChannel(),
          close: () => proxied.close(),
        } as unknown as IAmqpQueueConnection;
        const worker = new RabbitMqQueue(createNodeRuntimeServices(), { client, prefix });
        try {
          await worker.connect();
          await expect(worker.reserve('email', 2, 0)).rejects.toThrow('Connection cut before ack');
          await vi.waitFor(
            async () => {
              expect((await channel.checkQueue(ready)).messageCount).toBeGreaterThanOrEqual(1);
            },
            { timeout: 5_000 },
          );
          const deliveries = await queue.reserve('email', 2, 0);
          expect(deliveries.length).toBeGreaterThanOrEqual(1);
          for (const delivery of deliveries) {
            expect(delivery).toMatchObject({ id: 'survivor', attempts: 2 });
            await queue.ack('email', delivery.id, delivery.claimToken);
          }
        } finally {
          await worker.disconnect();
          await proxied.close().catch(() => {});
          await proxy.close();
        }
      });
    },
  );

  it(
    'dispatches a redelivery whose updated body exceeds the broker limit',
    { timeout: 20_000 },
    async () => {
      await usingBroker(async (queue, _channel, prefix) => {
        const limit = 16 * 1024 * 1024;
        const body = { ...job('email', 'size'), attempts: 9, maxAttempts: 12, data: '' };
        body.data = 'x'.repeat(limit - Buffer.byteLength(JSON.stringify(body)));
        await queue.enqueue(body);
        const broker = await connect(url!);
        try {
          const lost = await broker.createChannel();
          expect(await lost.get(`${prefix}.email.ready`)).not.toBe(false);
          await lost.close();
        } finally {
          await broker.close();
        }
        const reportWarning = vi.fn();
        const worker = new RabbitMqQueue(createNodeRuntimeServices(), {
          url: url!,
          prefix,
          reportWarning,
        });
        await worker.connect();
        try {
          const [delivery] = await worker.reserve('email', 1, 0);
          expect(delivery).toMatchObject({ id: 'size', attempts: 10 });
          expect(
            reportWarning.mock.calls.filter(([message]) =>
              String(message).includes('could not copy'),
            ),
          ).toHaveLength(1);
          await worker.ack('email', delivery.id, delivery.claimToken);
        } finally {
          await worker.disconnect();
        }
      });
    },
  );

  it.each([false, true])(
    'spends attempts 9 through 12 and notifies onFailed once when an oversized retry cannot be stored (dead refused %s)',
    { timeout: 20_000 },
    async (refuseDead) => {
      await usingBroker(async (producer, observer, prefix) => {
        const name = 'email';
        const limit = 16 * 1024 * 1024;
        const body = { ...job(name, 'large-retry'), attempts: 9, maxAttempts: 12, data: '' };
        body.data = 'x'.repeat(limit - Buffer.byteLength(JSON.stringify(body)) - 1);
        if (refuseDead) body.data = 'x'.repeat(500);
        await producer.enqueue(body);

        const source = await connect(url!);
        const client = {
          createChannel: () => source.createChannel(),
          createConfirmChannel: async () => {
            const channel = await source.createConfirmChannel();
            if (!refuseDead) return channel;
            const publish = channel.publish.bind(channel);
            const loweredLimit = 400;
            channel.publish = (exchange, key, content, options, confirm) => {
              if (content.length <= loweredLimit)
                return publish(exchange, key, content, options, confirm);
              // Inject the reply of a server with a lower limit on this
              // publisher. Delivery, nack and reserve still use the broker.
              queueMicrotask(() => {
                channel.emit(
                  'error',
                  Object.assign(
                    new Error(
                      `message size ${content.length} is larger than configured max size ${loweredLimit}`,
                    ),
                    { code: 406 },
                  ),
                );
                void channel.close();
              });
              return true;
            };
            return channel;
          },
          close: () => source.close(),
        } as unknown as IAmqpQueueConnection;
        const runtime = createNodeRuntimeServices();
        const reportWarning = vi.fn();
        const worker = new RabbitMqQueue(runtime, { client, prefix, reportWarning });
        const service = new QueueService(worker, runtime, { pollIntervalMs: 20, retryDelayMs: 0 });
        const ran: number[] = [];
        const failed = vi.fn();
        const marker = vi.fn();
        service.process(
          name,
          (delivery) => {
            if (delivery.id === 'marker') return marker();
            ran.push(delivery.attempts);
            throw new Error('handler rejected the job');
          },
          { onFailed: failed },
        );
        try {
          await service.connect();
          await vi.waitFor(
            async () => {
              expect(failed).toHaveBeenCalledOnce();
              if (refuseDead)
                expect(reportWarning).toHaveBeenCalledWith(
                  expect.stringMatching(/could not dead-letter job "large-retry".*400 bytes/),
                );
              else expect((await observer.checkQueue(`${prefix}.email.dead`)).messageCount).toBe(1);
            },
            { timeout: 5_000 },
          );
          await producer.enqueue(job(name, 'marker'));
          await vi.waitFor(() => expect(marker).toHaveBeenCalledOnce(), { timeout: 2_000 });
          expect(ran).toEqual([9, 10, 11, 12]);
          expect(failed).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ id: 'large-retry', attempts: 12 }),
            expect.any(Error),
          );
          expect((await observer.checkQueue(`${prefix}.email.ready`)).messageCount).toBe(0);
          if (refuseDead) {
            expect((await observer.checkQueue(`${prefix}.email.dead`)).messageCount).toBe(0);
            expect(
              reportWarning.mock.calls.filter(([msg]) =>
                String(msg).includes('could not dead-letter'),
              ),
            ).toHaveLength(1);
          }
        } finally {
          await service.disconnect();
          await source.close();
        }
      });
    },
  );

  it(
    'runs a lost delivery when a full ready queue nacks its copy',
    { timeout: 15_000 },
    async () => {
      await usingBroker(async (producer, observer, prefix) => {
        const name = 'full';
        const ready = `${prefix}.${name}.ready`;
        const settings = {
          durable: true,
          maxPriority: 9,
          maxLength: 2,
          arguments: { 'x-overflow': 'reject-publish' },
        };
        await producer.prepareConsumer('email');
        await observer.assertQueue(ready, settings);
        for (const id of ['lost', 'waiting'])
          observer.sendToQueue(ready, Buffer.from(JSON.stringify(job(name, id))));
        const readyIsFull = () =>
          vi.waitFor(
            async () => {
              expect((await observer.checkQueue(ready)).messageCount).toBe(2);
            },
            { timeout: 5_000 },
          );
        await readyIsFull();
        const source = await connect(url!);
        const fill = await source.createConfirmChannel();
        const old = await source.createChannel();
        expect(await old.get(ready)).not.toBe(false);
        await old.close();
        await readyIsFull();
        let didFill = false;
        const client = {
          createChannel: async () => {
            const channel = await source.createChannel();
            const assertQueue = channel.assertQueue.bind(channel);
            const get = channel.get.bind(channel);
            channel.assertQueue = (target, options) =>
              assertQueue(target, target === ready ? settings : options);
            channel.get = async (target, options) => {
              const delivery = await get(target, options);
              if (!didFill && target === ready && delivery && delivery.fields.redelivered) {
                didFill = true;
                fill.sendToQueue(ready, Buffer.from(JSON.stringify(job(name, 'fills-the-slot'))));
                await fill.waitForConfirms();
              }
              return delivery;
            };
            return channel;
          },
          createConfirmChannel: () => source.createConfirmChannel(),
          close: () => source.close(),
        } as unknown as IAmqpQueueConnection;
        const reportWarning = vi.fn();
        const worker = new RabbitMqQueue(createNodeRuntimeServices(), {
          client,
          prefix,
          reportWarning,
        });
        try {
          await worker.connect();
          await observer.assertQueue(`${prefix}.${name}.dead`, { durable: true });
          const deliveries = await worker.reserve(name, 3, 0);
          expect(deliveries.map(({ id, attempts }) => [id, attempts])).toEqual([
            ['lost', 2],
            ['waiting', 0],
            ['fills-the-slot', 0],
          ]);
          expect(reportWarning).toHaveBeenCalledExactlyOnceWith(
            expect.stringContaining('message nacked'),
          );
          for (const delivery of deliveries)
            await worker.ack(name, delivery.id, delivery.claimToken);
        } finally {
          await worker.disconnect();
          await source.close();
        }
      });
    },
  );

  it(
    'classifies an oversized publish while a small publish is pending on the same broker',
    { timeout: 15_000 },
    async () => {
      await usingBroker(async (queue, _channel, _prefix) => {
        await queue.prepareConsumer('email');
        const small = queue.enqueue(job('email', 'small')).then(
          () => 'accepted',
          (error: unknown) => error,
        );
        await expect(
          queue.enqueue({ ...job('email', 'large'), data: 'x'.repeat(16 * 1024 * 1024) }),
        ).rejects.toMatchObject({ code: 'MESSAGE_TOO_LARGE' });
        const outcome = await small;
        if (outcome !== 'accepted') {
          expect(outcome).toMatchObject({
            name: 'BackendOutcomeUnknownError',
            cause: { message: 'RabbitMQ refused another job' },
          });
        }
      });
    },
  );

  it(
    'an oversized add closes only its publisher while five processors hold deliveries',
    { timeout: 20_000 },
    async () => {
      await usingBroker(async (queue, channel, prefix) => {
        const name = 'email';
        const service = new QueueService(queue, createNodeRuntimeServices(), {
          pollIntervalMs: 20,
        });
        const finish = Promise.withResolvers<void>();
        const seen: string[] = [];
        service.process(
          name,
          (delivery) => {
            seen.push(delivery.id);
            return finish.promise;
          },
          { concurrency: 5 },
        );
        await service.connect();
        try {
          await Promise.all(
            Array.from({ length: 5 }, (_, i) => queue.enqueue(job(name, String(i)))),
          );
          await vi.waitFor(() => expect(seen).toHaveLength(5), { timeout: 5_000 });
          await queue.prepareConsumer('probe');
          await expect(service.add('probe', 'x'.repeat(16 * 1024 * 1024))).rejects.toMatchObject({
            code: 'MESSAGE_TOO_LARGE',
            message: expect.stringContaining('16777216 bytes'),
          });
          expect(queue.isReady()).toBe(true);
          finish.resolve();
          await service.drain();
          expect(seen.sort()).toEqual(['0', '1', '2', '3', '4']);
          expect((await channel.checkQueue(`${prefix}.email.ready`)).messageCount).toBe(0);
          expect((await channel.checkQueue(`${prefix}.email.dead`)).messageCount).toBe(0);
        } finally {
          finish.resolve();
          await service.disconnect();
        }
      });
    },
  );

  it(
    'publishes straight after a refused oversized job without losing the connection',
    { timeout: 30_000 },
    async () => {
      // The refusal arrives while the rest of the body is still being sent.
      for (let round = 0; round < 5; round++) {
        await usingBroker(async (queue) => {
          await Promise.all(
            Array.from({ length: 5 }, (_, i) => queue.enqueue(job('email', `${i}`))),
          );
          const held = await queue.reserve('email', 5, 0);
          expect(held).toHaveLength(5);
          await expect(
            queue.enqueue({ ...job('email', 'large'), data: 'x'.repeat(40 * 1024 * 1024) }),
          ).rejects.toMatchObject({ code: 'MESSAGE_TOO_LARGE' });
          for (let i = 0; i < 5; i++) await queue.enqueue(job('email', `after-${i}`));
          expect(queue.isReady()).toBe(true);
          for (const { id, claimToken } of held) await queue.ack('email', id, claimToken);
          const next = await queue.reserve('email', 10, 0);
          expect(next.map(({ attempts }) => attempts)).toEqual([0, 0, 0, 0, 0]);
        });
      }
    },
  );
});

async function withSettlementWorker(
  prefix: string,
  wrap: (publisher: ConfirmChannel) => void,
  run: (
    worker: RabbitMqQueue,
    consumer: () => Channel,
    warn: ReturnType<typeof vi.fn>,
  ) => Promise<void>,
  publishTimeoutMs = 5000,
): Promise<void> {
  const connection = await connect(url!, { noDelay: true });
  let consumer: Channel | undefined;
  const client = {
    createChannel: async () => {
      const channel = await connection.createChannel();
      consumer ??= channel;
      return channel;
    },
    createConfirmChannel: async () => {
      const channel = await connection.createConfirmChannel();
      wrap(channel);
      return channel;
    },
    close: () => connection.close(),
  } as unknown as IAmqpQueueConnection;
  const warn = vi.fn();
  const worker = new RabbitMqQueue(createNodeRuntimeServices(), {
    prefix,
    client,
    reportWarning: warn,
    publishTimeoutMs,
  });
  try {
    await run(worker, () => consumer!, warn);
  } finally {
    await worker.disconnect();
    await connection.close();
  }
}

function nackPublish(confirm: Parameters<ConfirmChannel['publish']>[4]): boolean {
  queueMicrotask(() => confirm?.(new Error('message nacked'), {}));
  return true;
}

describe.skipIf(url === undefined)('RabbitMQ settlement recovery with a worker', () => {
  it('refuses worker preparation when the broker rejects an existing delay level', async () => {
    await usingBroker(async (queue, observer, prefix) => {
      await queue.enqueue(job('producer', 'job'));
      const level = `${prefix}.delay.0`;
      await observer.assertQueue(level, {
        durable: true,
        arguments: { 'x-queue-type': 'classic' },
      });
      const service = new QueueService(queue, createNodeRuntimeServices());
      await expect(service.prepare('worker')).rejects.toMatchObject({
        name: 'RabbitMqQueueRefusedError',
        queue: level,
        code: 406,
      });
    });
  });

  it.each(['retry', 'retry and copy', 'first two publishes'] as const)(
    'ends within the attempt budget when the broker refuses %s',
    { timeout: 15000 },
    async (refusals) => {
      await usingBroker(async (producer, observer, prefix) => {
        const name = 'settlement';
        await producer.enqueue(job(name, 'job'));
        await producer.prepareConsumer(name);
        if (refusals === 'first two publishes') {
          const lost = await observer.get(`${prefix}.${name}.ready`);
          if (lost === false) throw new Error('Job was not ready');
          observer.nack(lost, false, true);
        }
        let publishes = 0;
        await withSettlementWorker(
          prefix,
          (channel) => {
            const publish = channel.publish.bind(channel);
            channel.publish = (exchange, key, body, options, confirm) => {
              publishes++;
              const reject =
                !key.endsWith('.dead') &&
                ((refusals === 'first two publishes' && publishes <= 2) ||
                  (refusals === 'retry' && exchange !== '') ||
                  refusals === 'retry and copy');
              return reject ? nackPublish(confirm) : publish(exchange, key, body, options, confirm);
            };
          },
          async (worker) => {
            const service = new QueueService(worker, createNodeRuntimeServices(), {
              pollIntervalMs: 20,
              retryDelayMs: 100,
            });
            const attempts: number[] = [];
            const failed = vi.fn();
            service.process(
              name,
              (delivery) => {
                attempts.push(delivery.attempts);
                if (!(refusals === 'first two publishes' && delivery.attempts === 3))
                  throw new Error('processor failed');
              },
              { onFailed: failed },
            );
            try {
              await service.connect();
              if (refusals === 'first two publishes') {
                await vi.waitFor(() => expect(attempts).toEqual([2, 3]), { timeout: 5000 });
                await service.drain();
                expect(failed).not.toHaveBeenCalled();
                expect(publishes).toBe(3);
              } else {
                await vi.waitFor(
                  async () => {
                    expect((await observer.checkQueue(`${prefix}.${name}.dead`)).messageCount).toBe(
                      1,
                    );
                  },
                  { timeout: 5000 },
                );
                expect(failed).toHaveBeenCalledExactlyOnceWith(
                  expect.objectContaining({ attempts: 3 }),
                  expect.any(Error),
                );
              }
              expect(attempts).toEqual(refusals === 'first two publishes' ? [2, 3] : [1, 2, 3]);
            } finally {
              await service.disconnect();
            }
          },
        );
      });
    },
  );

  it.each([1, 2])(
    'holds a refused dead letter at attempt %i and dead-letters the redelivery without another run',
    { timeout: 15000 },
    async (lastAttempt) => {
      await usingBroker(async (producer, observer, prefix) => {
        const name = 'terminal';
        const ready = `${prefix}.${name}.ready`;
        const dead = `${prefix}.${name}.dead`;
        await producer.enqueue({
          ...job(name, 'terminal'),
          attempts: lastAttempt - 1,
          maxAttempts: lastAttempt,
        });
        await producer.prepareConsumer(name);
        if (lastAttempt === 2) {
          const lost = await observer.get(ready);
          if (lost === false) throw new Error('Job was not ready');
          observer.nack(lost, false, true);
        }
        let refuse = true;
        await withSettlementWorker(
          prefix,
          (channel) => {
            const publish = channel.publish.bind(channel);
            channel.publish = (exchange, key, body, options, confirm) =>
              refuse ? nackPublish(confirm) : publish(exchange, key, body, options, confirm);
          },
          async (worker, consumer, warn) => {
            const service = new QueueService(worker, createNodeRuntimeServices(), {
              pollIntervalMs: 20,
            });
            const attempts: number[] = [];
            const failed = vi.fn();
            service.process(
              name,
              (delivery) => {
                attempts.push(delivery.attempts);
                throw new Error('processor failed');
              },
              { onFailed: failed },
            );
            try {
              await service.connect();
              await vi.waitFor(
                () =>
                  expect(warn).toHaveBeenCalledWith(
                    expect.stringContaining('stays unacknowledged'),
                  ),
                { timeout: 5000 },
              );
              expect(attempts).toEqual([lastAttempt]);
              expect(failed).toHaveBeenCalledExactlyOnceWith(
                expect.objectContaining({ attempts: lastAttempt }),
                expect.any(Error),
              );
              expect((await observer.checkQueue(ready)).messageCount).toBe(0);
              refuse = false;
              await consumer().close();
              await vi.waitFor(
                async () => {
                  expect((await observer.checkQueue(dead)).messageCount).toBe(1);
                },
                { timeout: 5000 },
              );
              expect(attempts).toEqual([lastAttempt]);
              const retained = await observer.get(dead);
              if (retained === false) throw new Error('Dead letter was not stored');
              expect(JSON.parse(retained.content.toString())).toMatchObject({
                attempts: lastAttempt + 1,
              });
              observer.ack(retained);
            } finally {
              await service.disconnect();
            }
          },
        );
      });
    },
  );

  it.each(['retry', 'copy'] as const)(
    'does not send another %s when the broker withholds the confirm',
    { timeout: 20000 },
    async (operation) => {
      await usingBroker(async (producer, observer, prefix) => {
        const name = 'unknown';
        const ready = `${prefix}.${name}.ready`;
        await producer.enqueue(job(name, 'unknown'));
        await producer.prepareConsumer(name);
        if (operation === 'copy') {
          const lost = await observer.get(ready);
          if (lost === false) throw new Error('Job was not ready');
          observer.nack(lost, false, true);
        }
        let publishes = 0;
        await withSettlementWorker(
          prefix,
          (channel) => {
            const publish = channel.publish.bind(channel);
            channel.publish = (exchange, key, body, options) => {
              publishes++;
              return publish(exchange, key, body, options, () => {});
            };
          },
          async (worker) => {
            let settlementFailed = false;
            const service = new QueueService(worker, createNodeRuntimeServices(), {
              pollIntervalMs: 20,
              retryDelayMs: 26_214_400,
              logger: {
                error: (message) => {
                  if (message === 'queue job settlement failed') {
                    void service.drain();
                    settlementFailed = true;
                  }
                },
              },
            });
            const poll = vi.spyOn(worker, 'reserve');
            const runs: number[] = [];
            service.process(name, (delivery) => {
              runs.push(delivery.attempts);
              if (operation === 'retry') throw new Error('processor failed');
            });
            try {
              await service.connect();
              await vi.waitFor(
                () => {
                  if (operation === 'copy')
                    expect(poll.mock.calls.length).toBeGreaterThanOrEqual(5);
                  else expect(settlementFailed).toBe(true);
                },
                { timeout: 8000 },
              );
              await service.drain();
              const level = `${prefix}.delay.${operation === 'retry' ? 18 : 0}`;
              await vi.waitFor(
                async () => {
                  const live =
                    (await observer.checkQueue(ready)).messageCount +
                    (await observer.checkQueue(level)).messageCount;
                  expect(live).toBe(operation === 'retry' ? 2 : 0);
                },
                { timeout: 2000 },
              );
              expect(publishes).toBe(1);
              expect(runs).toEqual(operation === 'retry' ? [1] : [2, 2]);
            } finally {
              await service.disconnect();
            }
          },
          1500,
        );
      });
    },
  );
});
