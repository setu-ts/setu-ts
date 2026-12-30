import { Buffer } from 'node:buffer';
import { once } from 'node:events';
import { connect } from 'node:net';
import { setTimeout } from 'node:timers/promises';

/** Reads a response over TCP, pausing after the first bytes. */
export async function readSlowResponse(
  port: number,
  startClose: () => Promise<void>,
  pauseMs: number,
): Promise<{ bodyBytes: number; closeMs: number }> {
  const socket = connect(port, '127.0.0.1');
  const chunks: Buffer[] = [];
  try {
    await once(socket, 'connect');
    socket.write('GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
    const first = await new Promise<Buffer>((resolve, reject) => {
      socket.once('data', resolve);
      socket.once('error', reject);
    });
    socket.pause();
    chunks.push(first);
    socket.on('data', (chunk: Buffer) => chunks.push(chunk));
    const closed = new Promise<void>((resolve) => {
      socket.once('error', () => socket.destroy());
      socket.once('close', () => resolve());
    });
    const started = performance.now();
    const stopping = startClose().then(() => performance.now() - started);
    await setTimeout(pauseMs);
    socket.resume();
    const [closeMs] = await Promise.all([stopping, closed]);
    const response = Buffer.concat(chunks);
    const headEnd = response.indexOf('\r\n\r\n');
    if (headEnd < 0) throw new Error('Expected HTTP response headers');
    return { bodyBytes: response.length - headEnd - 4, closeMs };
  } finally {
    socket.destroy();
  }
}
