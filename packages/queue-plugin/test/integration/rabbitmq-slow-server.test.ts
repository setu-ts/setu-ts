import { once } from 'node:events';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { describe, expect, it, onTestFinished } from 'vitest';
import { RabbitMqQueue } from '../../src/adapters/rabbitmq-queue.ts';
import { FakeRuntimeServices } from '../fixtures/fake-runtime.ts';

/** The start of an answer that announces 16,384 bytes, for an AMQP frame and for a TLS record. */
const unfinished = {
  amqp: Buffer.from([1, 0, 0, 0, 0, 0x40, 0]),
  amqps: Buffer.from([22, 3, 3, 0x40, 0]),
};

describe('a RabbitMQ server that keeps sending and never finishes the handshake', () => {
  it.each(['amqp', 'amqps'] as const)('has its %s socket ended at the limit', async (protocol) => {
    const accepted = Promise.withResolvers<Socket>();
    const server = createServer((socket) => {
      socket.on('error', () => {});
      socket.resume(); // A socket nobody reads never reports its close.
      socket.write(unfinished[protocol]);
      const sending = setInterval(() => socket.write(Buffer.from([0])), 5);
      socket.on('close', () => clearInterval(sending));
      accepted.resolve(socket);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    onTestFinished(() => void server.close());

    const runtime = new FakeRuntimeServices(0);
    const { port } = server.address() as AddressInfo;
    const queue = new RabbitMqQueue(runtime, { url: `${protocol}://127.0.0.1:${port}` });
    const refused = queue.connect().then(
      () => undefined,
      (error: unknown) => error,
    );
    const socket = await accepted.promise;
    onTestFinished(() => void socket.destroy());
    await runtime.advanceMs(9_999);
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    expect(socket.closed).toBe(false);

    const closed = once(socket, 'close', { signal: AbortSignal.timeout(2_000) });
    await runtime.advanceMs(1);
    expect(await refused).toEqual(
      new Error('RabbitMQ did not complete the connection within 10000 ms'),
    );
    await closed;
    await queue.disconnect();
  });
});
