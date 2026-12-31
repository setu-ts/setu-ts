import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = join(here, 'fixtures', 'workerd-messaging');
const wrangler = join(here, '..', '..', 'node_modules', '.bin', 'wrangler');
const scratch = join(here, '..', '..', '..', '..', '.tmp');
const host = '127.0.0.1';
const hasWrangler =
  spawnSync(wrangler, ['--version'], { encoding: 'utf8', timeout: 5000 }).status === 0;
const skip = !hasWrangler && process.env['CI'] !== 'true';

let dev: ChildProcess | undefined;
let stopped: Promise<unknown> | undefined;
let directory: string | undefined;
let port: number;
let output = '';

async function freePort(): Promise<number> {
  const server = createServer();
  const listening = once(server, 'listening');
  server.listen(0, host);
  await listening;
  const address = server.address();
  const closed = once(server, 'close');
  server.close();
  await closed;
  if (address === null || typeof address === 'string') throw new Error('no TCP address');
  return address.port;
}

function fetchWorker(path: string): Promise<Response> {
  return fetch(`http://${host}:${port}/${path}`, { signal: AbortSignal.timeout(10_000) });
}

async function read(path: string): Promise<string> {
  const response = await fetchWorker(path);
  const body = await response.text();
  expect(response.status, `${body}\n${output.slice(-6000)}`).toBe(200);
  return body;
}

async function queueReply(group: string, value: string): Promise<string> {
  expect(await read(`enqueue/${group}/${value}`)).toBe('queued');
  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline) {
    const response = await fetchWorker(`result/${group}/${value}`);
    const body = await response.text();
    if (response.status === 200) return body;
    expect(response.status, body).toBe(404);
    await delay(50);
  }
  throw new Error(`queue reply timed out for ${value}\n${output.slice(-3000)}`);
}

async function scheduledReply(group: string, value: string): Promise<string> {
  expect(
    await read(`cdn-cgi/local/scheduled?cron=${encodeURIComponent(`${group}/${value}`)}`),
  ).toBe('ok');
  return read(`result/${group}/${value}`);
}

const entryPoints = [
  ['HTTP', (group: string, value: string) => read(`call/${group}/${value}`)],
  ['queue', queueReply],
  ['scheduled', scheduledReply],
] as const;

describe.skipIf(skip)('broker reply inboxes on workerd', () => {
  beforeAll(async () => {
    await mkdir(scratch, { recursive: true });
    directory = await mkdtemp(join(scratch, 'workerd-messaging-'));
    port = await freePort();
    dev = spawn(
      wrangler,
      ['dev', '--ip', host, '--port', String(port), '--persist-to', directory],
      {
        cwd: fixture,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          WRANGLER_LOG_PATH: join(directory, 'wrangler.log'),
          WRANGLER_REGISTRY_PATH: join(directory, 'registry'),
          WRANGLER_SEND_METRICS: 'false',
        },
      },
    );
    stopped = new Promise((resolve) => dev?.once('close', resolve));
    dev.on('error', (error) => {
      output += String(error);
    });
    for (const stream of [dev.stdout, dev.stderr]) {
      stream?.on('data', (chunk: Buffer) => {
        output += chunk.toString();
      });
    }

    const deadline = Date.now() + 25_000;
    while (Date.now() < deadline && dev.exitCode === null) {
      const ready = await fetchWorker('ready').catch(() => undefined);
      if ((await ready?.text()) === 'ready') return;
      await delay(50);
    }
    throw new Error(`workerd did not start:\n${output}`);
  }, 35_000);

  afterAll(async () => {
    if (dev?.pid !== undefined && dev.exitCode === null) {
      try {
        process.kill(-dev.pid, 'SIGTERM');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    }
    await stopped;
    if (directory !== undefined) await rm(directory, { recursive: true, force: true });
  });

  it('answers two separate HTTP calls in sequence', async () => {
    expect(await read('call/pair/first')).toBe('first');
    expect(await read('call/pair/second')).toBe('second');
  }, 15_000);

  describe.each(entryPoints)('%s', (name, reply) => {
    it('answers five invocations in sequence', async () => {
      for (let index = 0; index < 5; index++) {
        const group = `${name}-sequence`;
        const value = `${group}-${index}`;
        expect(await reply(group, value)).toBe(value);
      }
    }, 35_000);

    it('answers five invocations submitted together', async () => {
      const group = `${name}-parallel`;
      const values = Array.from({ length: 5 }, (_, index) => `${group}-${index}`);
      const replies = await Promise.allSettled(values.map((value) => reply(group, value)));
      expect(replies).toEqual(values.map((value) => ({ status: 'fulfilled', value })));
    }, 20_000);
  });

  it('answers after an HTTP handler returns while still waiting for its reply', async () => {
    expect(await read('early')).toBe('sent');
    expect(await read('after-early/unused/next')).toBe('next');
  }, 15_000);

  it('disconnects a waiting call from another HTTP invocation', async () => {
    const pending = read('wait');
    void pending.catch(() => undefined);
    try {
      await expect.poll(() => read('waiting'), { timeout: 4000 }).toBe('true');
      expect(await read('disconnect')).toBe('disconnected');
    } finally {
      expect(await pending).toBe(
        'Error: The Cloudflare message broker disconnected before a reply was received.',
      );
    }
  }, 15_000);
});
