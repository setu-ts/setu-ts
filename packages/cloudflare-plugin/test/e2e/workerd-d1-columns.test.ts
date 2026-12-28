/**
 * The column check of a tenant store on real workerd, with the store in module
 * scope: a request that ends while its column read is running must not affect
 * the requests after it.
 *
 * Guarded like the other workerd e2e suites: skipped off CI when the `wrangler`
 * binary cannot run, failed on CI.
 *
 * @module
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = join(here, 'fixtures', 'workerd-d1-columns');
const wrangler = join(here, '..', '..', 'node_modules', '.bin', 'wrangler');

const onCi = process.env['CI'] === 'true';
const hasWrangler = spawnSync(wrangler, ['--version'], { encoding: 'utf8' }).status === 0;
const skip = !hasWrangler && !onCi;

const CASE_TIMEOUT_MS = 120_000;

let dev: ChildProcess | undefined;
let output = '';
let port = 0;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => {
        if (typeof address === 'object' && address !== null) resolve(address.port);
        else reject(new Error('no port'));
      });
    });
  });
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** One request: its status and body, or a failure when it gets no answer. */
async function get(path: string): Promise<{ status: number; body: string }> {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    signal: AbortSignal.timeout(10_000),
  });
  return { status: response.status, body: await response.text() };
}

const ROWS = { status: 200, body: JSON.stringify([{ id: 'one', org: 'a' }]) };

describe.skipIf(skip)('the configured-column check on workerd', () => {
  beforeAll(async () => {
    port = await freePort();
    dev = spawn(wrangler, ['dev', '--ip', '127.0.0.1', '--port', String(port)], {
      cwd: fixture,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env },
    });
    dev.stdout?.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    dev.stderr?.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    const deadline = Date.now() + 90_000;
    while (!output.includes('Ready on')) {
      if (Date.now() > deadline) throw new Error(`wrangler dev:\n${output.slice(-3000)}`);
      await sleep(100);
    }
    expect((await get('/setup')).status).toBe(200);
  }, CASE_TIMEOUT_MS);

  afterAll(() => {
    if (dev?.pid !== undefined) {
      try {
        process.kill(-dev.pid, 'SIGTERM');
      } catch {
        // Already gone.
      }
    }
  });

  it(
    'a request that ends while its column read runs does not affect a later one',
    async () => {
      expect((await get('/early')).status).toBe(504);
      expect(await get('/reads')).toEqual({ status: 200, body: '1' });
      for (let i = 0; i < 3; i++) expect(await get('/notes')).toEqual(ROWS);
      expect(await get('/reads')).toEqual({ status: 200, body: '2' });
    },
    CASE_TIMEOUT_MS,
  );

  it(
    'requests that overlap on a cold table each read for themselves, and later ones read no columns',
    async () => {
      const path = '/notes?table=burst_notes';
      const replies = await Promise.all(Array.from({ length: 8 }, () => get(path)));
      expect(replies).toEqual(Array(8).fill(ROWS));
      const cold = Number((await get('/reads?table=burst_notes')).body);
      expect(cold).toBeGreaterThan(1);
      expect(cold).toBeLessThanOrEqual(8);
      expect(await get(path)).toEqual(ROWS);
      expect(Number((await get('/reads?table=burst_notes')).body)).toBe(cold);
    },
    CASE_TIMEOUT_MS,
  );
});
