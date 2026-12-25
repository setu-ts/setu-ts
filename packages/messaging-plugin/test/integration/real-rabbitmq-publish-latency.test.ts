/**
 * Publishing to a real RabbitMQ across a network with a 5 ms round trip: the
 * rate is the application's, not one message per round trip. And what happens
 * when the exchange is deleted under a running application.
 * Guarded by `RABBITMQ_URL`.
 *
 * @module
 */
import { connect, createServer } from 'node:net';
import type { AddressInfo, Server, Socket } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RabbitMqBroker } from '../../src/brokers/rabbitmq-broker.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

const url = process.env['RABBITMQ_URL'];
const ONE_WAY_MS = 2.5;

let relay: Server | undefined;
const sockets = new Set<Socket>();

afterEach(async () => {
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  const closing = relay;
  relay = undefined;
  if (closing !== undefined) await new Promise<void>((resolve) => closing.close(() => resolve()));
});

/** Forwards to `target`, holding every chunk for `ONE_WAY_MS` in each direction. */
async function slowly(target: URL): Promise<string> {
  const listening = createServer((near) => {
    const far = connect(Number(target.port || 5672), target.hostname);
    for (const [from, to] of [
      [near, far],
      [far, near],
    ] as const) {
      sockets.add(from);
      from.setNoDelay(true);
      from.on('data', (chunk) => setTimeout(() => to.writable && to.write(chunk), ONE_WAY_MS));
      from.on('error', () => to.destroy());
      from.on('close', () => to.destroy());
    }
  });
  relay = listening;
  await new Promise<void>((resolve) => listening.listen(0, '127.0.0.1', resolve));
  const through = new URL(target);
  through.hostname = '127.0.0.1';
  through.port = String((listening.address() as AddressInfo).port);
  return through.href;
}

async function broker(at: string, exchangeName: string): Promise<RabbitMqBroker> {
  const made = new RabbitMqBroker(createFakeRuntime(), new JsonSerializer(), {
    url: at,
    exchangeName,
  });
  await made.connect();
  return made;
}

describe('publishing to real RabbitMQ', { skip: url === undefined }, () => {
  it('delivers a thousand messages a second across a 5 ms round trip', async () => {
    const exchange = `latency-${crypto.randomUUID()}`;
    const at = await slowly(new URL(url!));
    const consumer = await broker(at, exchange);
    const publisher = await broker(at, exchange);
    try {
      let delivered = 0;
      await consumer.subscribe('t', () => void delivered++);
      const seconds = 3;
      const publishing: Promise<void>[] = [];
      const started = performance.now();
      for (let elapsed = 0; elapsed < seconds * 1000; elapsed = performance.now() - started) {
        while (publishing.length < elapsed) publishing.push(publisher.publish('t', { n: 1 }));
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      const inTime = delivered / seconds;
      await Promise.all(publishing);
      expect(inTime).toBeGreaterThan(900);
    } finally {
      await publisher.disconnect();
      await consumer.disconnect();
    }
  }, 30_000);

  it('recovers when its exchange is deleted: the next publishes declare it again', async () => {
    const exchange = `deleted-${crypto.randomUUID()}`;
    const publisher = await broker(url!, exchange);
    try {
      await publisher.publish('t', 1);
      const amqplib = await import('amqplib');
      const admin = await amqplib.connect(url!);
      await (await admin.createChannel()).deleteExchange(exchange);
      await admin.close();

      await expect(publisher.publish('t', 2)).rejects.toThrow();
      await vi.waitFor(() => publisher.publish('t', 3), { timeout: 10_000 });
    } finally {
      await publisher.disconnect();
    }
  }, 20_000);
});
