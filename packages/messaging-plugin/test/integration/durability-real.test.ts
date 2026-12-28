import { run as runProcess } from '../../../../test/node-helpers.ts';
/**
 * Real-broker proof that messages survive a RabbitMQ restart.
 *
 * Before 0.9.0 the broker published TRANSIENT messages into durable
 * consumer-group queues: measured against RabbitMQ 4.3.5, 5 messages waiting
 * in a group queue → 0 after `docker restart`, the queue itself surviving
 * empty. No fake can show this — a fake has no disk — so this suite restarts
 * the real broker once and asserts both sides of the option in that one
 * restart: persistent publishes survive, and the `persistentMessages: false`
 * control does not. The control is what proves the restart actually tested
 * durability; without it a restart that silently did nothing would pass.
 *
 * Guarded with `ignore:` on `RABBITMQ_URL` (never an early return, which would
 * report a skipped suite as passed). CI sets it, and `test/apps-gate.test.ts`
 * pins the guard. The variable also places this file in the serial phase of
 * `scripts/test-partition.ts`, so the restart cannot race another suite.
 */
import { describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { CAPABILITIES } from '@setu-ts/common';
import type { IMessageBroker, IPlugin, IRuntimeServices } from '@setu-ts/common';
import { MessagingPlugin } from '../../src/index.ts';

const rabbitUrl = process.env['RABBITMQ_URL'];

async function docker(args: string[]): Promise<string> {
  const out = await runProcess('docker', { args });
  if (!out.success) {
    throw new Error(`docker ${args.join(' ')} failed: ${new TextDecoder().decode(out.stderr)}`);
  }
  return new TextDecoder().decode(out.stdout);
}

async function containerIdForPort(port: number): Promise<string> {
  const shard = process.env['SETU_CI_SHARD'];
  const filters = shard
    ? ['--filter', `label=setu.ci.shard=${shard}`, '--filter', `label=setu.ci.port.${port}=1`]
    : ['--filter', `publish=${port}`];
  const ids = (await docker(['ps', '-q', ...filters])).trim();
  if (ids === '') {
    throw new Error(`no container publishing port ${port}`);
  }
  return ids.split('\n')[0]!;
}

/** The scoped net grant covers 127.0.0.1, not every address `localhost` resolves to. */
const toIpv4 = (url: string): string => url.replace(/localhost/, '127.0.0.1');

function runtimePlugin(): IPlugin {
  const runtime = {
    platform: () => 'node',
    hrtime: () => performance.now(),
    now: () => Date.now(),
    uuid: () => crypto.randomUUID(),
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (h: unknown) => clearTimeout(h as number),
    setInterval: (fn: () => void, ms: number) => setInterval(fn, ms),
    clearInterval: (h: unknown) => clearInterval(h as number),
  } as IRuntimeServices;
  return {
    name: 'real-timers-runtime',
    version: '1.0.0',
    provides: [CAPABILITIES.RUNTIME],
    register(ctx) {
      ctx.services.register(CAPABILITIES.RUNTIME, runtime);
    },
  };
}

type Amqp = typeof import('amqplib');

/** Counts the messages waiting in each queue through a fresh connection. */
async function depths(amqp: Amqp, url: string, queues: string[]): Promise<number[]> {
  const connection = await amqp.connect(url);
  try {
    const channel = await connection.createChannel();
    const counts: number[] = [];
    for (const queue of queues) {
      counts.push((await channel.checkQueue(queue)).messageCount);
    }
    return counts;
  } finally {
    await connection.close();
  }
}

/** Waits until the broker accepts an AMQP connection again. */
async function waitForBroker(amqp: Amqp, url: string): Promise<void> {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    try {
      const connection = await amqp.connect(url);
      await connection.close();
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  throw new Error('RabbitMQ did not accept connections within 90 s of the restart');
}

/** Publishes `count` messages into a consumer-less durable group queue. */
async function fillGroupQueue(
  url: string,
  persistentMessages: boolean,
  topic: string,
  queue: string,
  count: number,
): Promise<void> {
  const app = createApplication({
    plugins: [
      runtimePlugin(),
      MessagingPlugin({ broker: 'rabbitmq', url, tracing: false, persistentMessages }),
    ],
  });
  await app.start();
  try {
    const broker = app.services.get<IMessageBroker>(CAPABILITIES.MESSAGING);
    // Subscribing declares the durable group queue and binds it; unsubscribing
    // leaves the queue in place with nothing consuming it.
    const subscription = await broker.subscribe(topic, () => {}, { queue });
    await subscription.unsubscribe();
    for (let i = 0; i < count; i++) {
      // Each publish now resolves only once RabbitMQ has accepted the message.
      await broker.publish(topic, { i });
    }
  } finally {
    await app.stop();
  }
}

describe('REAL RabbitMQ message durability', () => {
  it(
    'persistent messages survive a broker restart; the transient control does not',
    {
      skip: rabbitUrl === undefined,
    },
    async () => {
      const url = toIpv4(rabbitUrl!);
      const amqp = await import('amqplib');
      const port = new URL(url).port === '' ? 5672 : Number(new URL(url).port);
      const containerId = await containerIdForPort(port);

      const run = crypto.randomUUID().slice(0, 8);
      const persistentQueue = `durability-persistent-${run}`;
      const transientQueue = `durability-transient-${run}`;
      await fillGroupQueue(url, true, `durability.persistent.${run}`, persistentQueue, 5);
      await fillGroupQueue(url, false, `durability.transient.${run}`, transientQueue, 5);

      try {
        expect(await depths(amqp, url, [persistentQueue, transientQueue])).toEqual([5, 5]);

        await docker(['restart', containerId]);
        await waitForBroker(amqp, url);

        // Both queues are durable, so both survive; only persistent messages do.
        expect(await depths(amqp, url, [persistentQueue, transientQueue])).toEqual([5, 0]);
      } finally {
        const connection = await amqp.connect(url);
        const channel = await connection.createChannel();
        await channel.deleteQueue(persistentQueue);
        await channel.deleteQueue(transientQueue);
        await connection.close();
      }
    },
  );
});
