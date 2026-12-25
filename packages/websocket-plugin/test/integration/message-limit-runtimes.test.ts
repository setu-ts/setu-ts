/**
 * `maxMessageBytes` on each runtime's own server: a message over it closes the
 * connection with 1009, `0` lets a message past Bun's 16 MiB default through,
 * and only Deno, whose ceiling is fixed, warns about `0`.
 *
 * @module
 */
import { afterEach, describe, expect, it } from 'vitest';

import { RUNTIMES, startServer } from '../../../runtime/test/fixtures/child-server.ts';
import type { ChildServer } from '../../../runtime/test/fixtures/child-server.ts';

const FIXTURE = new URL('../fixtures/limit-server.ts', import.meta.url);

/** Sends one message and returns the reply, or the code the socket closed with. */
function exchange(port: number, bytes: number): Promise<string> {
  return new Promise((resolve) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    socket.onopen = () => socket.send(new Uint8Array(bytes));
    socket.onmessage = (event) => {
      resolve(`replied ${event.data}`);
      socket.close();
    };
    socket.onclose = (event) => resolve(`closed ${event.code}`);
  });
}

describe.each(RUNTIMES)('the message limit on $name', (runtime) => {
  let server: ChildServer | undefined;
  afterEach(() => void server?.child.kill());

  it('closes with 1009 over the default of 1 MiB', async () => {
    server = await startServer(runtime, FIXTURE);
    expect(await exchange(server.port, 1_048_576)).toBe('replied 1048576');
    expect(await exchange(server.port, 1_048_577)).toBe('closed 1009');
    // Node and Bun refuse it below the plugin, and report an abnormal close.
    const closed = runtime.name === 'deno' ? 1009 : 1006;
    await expect.poll(() => server!.lines).toContainEqual({ closed });
  }, 60_000);

  it('takes a 20 MiB message when the limit is 0', async () => {
    server = await startServer(runtime, FIXTURE, '0');
    expect(await exchange(server.port, 20 * 1024 * 1024)).toBe('replied 20971520');
    // The close line comes after the handshake, which is when Deno would warn.
    await expect.poll(() => server!.lines).toContainEqual({ closed: 1005 });
    const warned = server.lines.some((line) =>
      String(line['msg']).startsWith('WebSocket message limit'),
    );
    expect(warned).toBe(runtime.name === 'deno');
  }, 60_000);
});
