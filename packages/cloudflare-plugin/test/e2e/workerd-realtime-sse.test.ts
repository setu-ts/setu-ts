/**
 * SSE channels on real workerd: the two Workers of `fixtures/workerd-realtime`
 * share one hub, as in `workerd-realtime-rooms.test.ts`.
 *
 * Every client here is an ordinary HTTP response, so each stream, publish and
 * close is a request of its own, which is what a shared socket cannot survive.
 *
 * Guarded like the rooms test: skipped off CI when the `wrangler` binary cannot
 * run, failed on CI.
 *
 * @module
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = join(here, 'fixtures', 'workerd-realtime');
const wrangler = join(here, '..', '..', 'node_modules', '.bin', 'wrangler');
const skip =
  process.env['CI'] !== 'true' &&
  spawnSync(wrangler, ['--version'], { encoding: 'utf8' }).status !== 0;

const CASE_TIMEOUT_MS = 120_000;

let dev: ChildProcess | undefined;
let state = '';
let output = '';
let port = 0;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits until `check` holds, or fails after `ms`. */
async function until(
  check: () => boolean | Promise<boolean>,
  ms: number,
  what: string,
): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

/** Requests a front-Worker path, bounded, so a hung publish fails the case. */
async function text(path: string, init?: RequestInit): Promise<string> {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    ...init,
    signal: AbortSignal.timeout(10_000),
  });
  return response.text();
}

const publish = (worker: 'a' | 'b', body: string): Promise<string> =>
  text(`/${worker}/events/publish`, { method: 'POST', body });

const hubSockets = async (): Promise<number> => Number(await text('/hub-count'));

interface Stream {
  /** The `data` of every message received, in order. */
  readonly got: string[];
  readonly ended: () => boolean;
  readonly leave: () => void;
}

const open = new Set<Stream>();

/** Opens a stream and waits until the server has joined it to the channel. */
async function stream(worker: 'a' | 'b', id: string): Promise<Stream> {
  const control = new AbortController();
  const response = await fetch(`http://127.0.0.1:${port}/${worker}/events?id=${id}`, {
    signal: control.signal,
  });
  const got: string[] = [];
  let ended = false;
  let joined = false;
  const opened: Stream = { got, ended: () => ended, leave: () => control.abort() };
  open.add(opened);
  void (async () => {
    const decoder = new TextDecoder();
    let buffered = '';
    try {
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        buffered += decoder.decode(chunk, { stream: true });
        const frames = buffered.split('\n\n');
        buffered = frames.pop() ?? '';
        for (const frame of frames) {
          if (frame === ': joined') joined = true;
          else if (frame.startsWith('data: ')) got.push(frame.slice('data: '.length));
        }
      }
    } catch {
      // The client left.
    }
    ended = true;
  })();
  await until(() => joined, 10_000, `stream ${id}`);
  return opened;
}

describe.skipIf(skip)('SSE channels on workerd across two Workers', () => {
  beforeAll(async () => {
    port = await new Promise<number>((resolve) => {
      const server = createServer();
      server.listen(0, '127.0.0.1', () => {
        const { port: free } = server.address() as { port: number };
        server.close(() => resolve(free));
      });
    });
    state = await mkdtemp(join(tmpdir(), 'setu-workerd-sse-'));
    const configs = ['front', 'worker-a', 'worker-b'].flatMap((name) => [
      '-c',
      `${name}/wrangler.toml`,
    ]);
    dev = spawn(
      wrangler,
      ['dev', ...configs, '--ip', '127.0.0.1', '--port', String(port), '--persist-to', state],
      { cwd: fixture, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env } },
    );
    for (const pipe of [dev.stdout, dev.stderr]) {
      pipe?.on('data', (chunk: Buffer) => {
        output += chunk.toString();
      });
    }
    await until(() => output.includes('Ready on'), 90_000, 'wrangler dev').catch(() => {
      throw new Error(`wrangler dev did not start:\n${output.slice(-3000)}`);
    });
  }, CASE_TIMEOUT_MS);

  afterEach(async () => {
    for (const each of open) each.leave();
    open.clear();
    await until(async () => (await hubSockets()) === 0, 20_000, 'the hub to hold no socket');
  }, CASE_TIMEOUT_MS);

  afterAll(async () => {
    if (dev?.pid !== undefined) {
      try {
        process.kill(-dev.pid, 'SIGTERM');
      } catch {
        // Already gone.
      }
    }
    await rm(state, { recursive: true, force: true });
  });

  it(
    'delivers publishes from many requests to every stream once, in both Workers',
    async () => {
      const streams = [
        await stream('a', 'a1'),
        await stream('a', 'a2'),
        await stream('b', 'b1'),
        await stream('b', 'b2'),
      ];
      await until(async () => (await hubSockets()) === 4, 5000, 'one hub socket per stream');

      const sent: string[] = [];
      for (let i = 0; i < 10; i++) {
        for (const worker of ['a', 'b'] as const) {
          sent.push(`${worker}-${i}`);
          await publish(worker, `${worker}-${i}`);
        }
      }
      await until(() => streams.every((s) => s.got.length >= sent.length), 10_000, 'every message');
      // Long enough for a second copy to arrive through the hub.
      await sleep(500);

      for (const s of streams) expect([...s.got].sort()).toEqual([...sent].sort());
    },
    CASE_TIMEOUT_MS,
  );

  it(
    'publishes from a Worker that holds no stream, one request after another',
    async () => {
      const listener = await stream('b', 'only');
      await until(async () => (await hubSockets()) === 1, 5000, 'the hub socket');

      for (let i = 0; i < 5; i++) await publish('a', `m${i}`);
      await until(() => listener.got.length >= 5, 10_000, 'every message');

      expect([...listener.got].sort()).toEqual(['m0', 'm1', 'm2', 'm3', 'm4']);
      // A publish opens no socket of its own.
      expect(await hubSockets()).toBe(1);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    'hears the hub again after its socket was dropped',
    async () => {
      const listener = await stream('b', 'dropped');
      await until(async () => (await hubSockets()) === 1, 5000, 'the hub socket');
      expect(await text('/hub-drop')).toBe('1');
      await until(async () => (await hubSockets()) === 1, 10_000, 'the socket to reopen');

      await publish('a', 'after the drop');
      await until(() => listener.got.includes('after the drop'), 10_000, 'the message');

      expect(listener.got).toEqual(['after the drop']);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "returns the hub's socket count when streams are closed from another request",
    async () => {
      const kept = await stream('a', 'kept');
      const closed = [await stream('a', 'c1'), await stream('a', 'c2'), await stream('a', 'c3')];
      await until(async () => (await hubSockets()) === 4, 5000, 'four hub sockets');

      for (const id of ['c1', 'c2', 'c3']) {
        await text(`/a/events/close?id=${id}`, { method: 'POST' });
      }
      await until(() => closed.every((s) => s.ended()), 5000, 'the closed streams to end');
      await until(async () => (await hubSockets()) === 1, 5000, 'their hub sockets to close');

      expect(await text('/a/events/count')).toBe('1');
      await publish('b', 'still here');
      await until(() => kept.got.includes('still here'), 5000, 'the open stream');
    },
    CASE_TIMEOUT_MS,
  );

  it(
    'leaves no hub socket behind for a stream closed while its link still opens',
    async () => {
      await Promise.all(
        Array.from({ length: 10 }, async (_, i) => {
          const s = await stream('a', `quick-${i}`);
          await text(`/a/events/close?id=quick-${i}`, { method: 'POST' });
          await until(() => s.ended(), 5000, 'the stream to end');
        }),
      );
      await until(async () => (await hubSockets()) === 0, 10_000, 'the hub to hold no socket');
    },
    CASE_TIMEOUT_MS,
  );

  it(
    'closes a hub socket that opens after its stream has ended',
    async () => {
      // The hub answers only once the stream, and the request that opened it, are gone.
      await text('/hub-hold?ms=1500');
      const s = await stream('a', 'held');
      await text('/a/events/close?id=held', { method: 'POST' });
      await until(() => s.ended(), 5000, 'the stream to end');
      expect(await hubSockets()).toBe(0);

      await sleep(3000);

      expect(await hubSockets()).toBe(0);
    },
    CASE_TIMEOUT_MS,
  );
});
