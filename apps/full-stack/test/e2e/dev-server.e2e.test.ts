/** Which addresses and host names the development server answers. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { connect, createServer } from 'node:net';
import { networkInterfaces } from 'node:os';
import { describe, it } from 'node:test';

const root = new URL('../../', import.meta.url);

async function freePorts(count: number): Promise<number[]> {
  const servers = Array.from({ length: count }, () => createServer());
  const ports: number[] = [];
  for (const server of servers) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('No TCP port');
    ports.push(address.port);
  }
  for (const server of servers) {
    server.close();
    await once(server, 'close');
  }
  return ports;
}

/** Sends one request as written; `fetch` cannot set `Host`. Resolves the status or error code. */
function status(address: string, port: number, target: string, host: string): Promise<string> {
  return new Promise((resolve) => {
    const socket = connect(port, address);
    let answer = '';
    socket.setTimeout(30_000, () => socket.destroy(new Error('no answer')));
    socket.on('error', (error) => resolve('code' in error ? String(error.code) : error.message));
    socket.on('data', (chunk) => {
      answer += chunk.toString('latin1');
      if (!answer.includes('\r\n')) return;
      resolve(answer.split(' ')[1] ?? '');
      socket.destroy();
    });
    socket.on('close', () => resolve('closed'));
    socket.write(`GET ${target} HTTP/1.1\r\nHost: ${host}\r\n\r\n`);
  });
}

/** Runs `dev.ts` until `use` settles, then stops it and waits for its exit. */
async function withDevServer(
  env: Readonly<Record<string, string>>,
  use: (port: number) => Promise<void>,
): Promise<void> {
  const [port, vitePort] = await freePorts(2);
  const child = spawn(process.execPath, ['--import', 'tsx', 'dev.ts'], {
    cwd: root,
    env: { ...process.env, PORT: String(port), VITE_PORT: String(vitePort), ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
  const exited = once(child, 'exit');
  try {
    await new Promise<void>((resolve, reject) => {
      child.stdout.on('data', (chunk: Buffer) => {
        output += chunk.toString();
        if (output.includes('Listening on http://localhost:')) resolve();
      });
      void exited.then(() => reject(new Error(`dev.ts exited early:\n${output}`)));
    });
    await use(port!);
  } finally {
    child.kill('SIGTERM');
    await exited;
  }
}

const ownAddress = Object.values(networkInterfaces())
  .flat()
  .find((entry) => entry?.family === 'IPv4' && !entry.internal)?.address;

describe('the development server', () => {
  it('answers localhost and IP addresses, and refuses other host names', async () => {
    await withDevServer({ DEV_HOST: '' }, async (port) => {
      const targets = ['/__vite/app/root.tsx', '/login', '/health'];
      for (const target of targets) {
        for (const host of [
          `localhost:${port}`,
          'LOCALHOST',
          'app.localhost',
          '127.0.0.1',
          '[::1]',
        ])
          assert.equal(await status('127.0.0.1', port, target, host), '200', `${target} ${host}`);
        for (const host of [
          'app.example.test',
          `app.example.test:${port}`,
          '127.0.0.1.example.test',
          'localhost.example.test',
          'localhost.',
        ])
          assert.equal(await status('127.0.0.1', port, target, host), '403', `${target} ${host}`);
      }
      // The target's own host decides, not the header beside it.
      const absolute = 'http://app.example.test/__vite/app/root.tsx';
      assert.equal(await status('127.0.0.1', port, absolute, 'localhost'), '403');
      if (ownAddress !== undefined)
        assert.equal(await status(ownAddress, port, '/login', ownAddress), 'ECONNREFUSED');
    });
  });

  it('opens to the network with DEV_HOST, still checking host names', async () => {
    const env = {
      DEV_HOST: '0.0.0.0',
      // Vite adds these names to server.allowedHosts.
      __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS: 'web,.example.test',
    };
    await withDevServer(env, async (port) => {
      for (const address of ['127.0.0.1', ...(ownAddress === undefined ? [] : [ownAddress])]) {
        for (const host of [address, 'web', 'example.test', 'app.example.test'])
          assert.equal(await status(address, port, '/login', host), '200', `${address} ${host}`);
        for (const host of ['web.example.org', 'notexample.test'])
          assert.equal(await status(address, port, '/login', host), '403', `${address} ${host}`);
      }
    });
  });
});
