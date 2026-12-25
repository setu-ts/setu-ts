/**
 * Spans leave a real workerd isolate with the request that made them, and a
 * collector that is down costs one log line rather than uncaught errors.
 *
 * Guarded: skipped off CI when the `wrangler` binary cannot run, failed on CI.
 *
 * @module
 */
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { createServer as createHttpServer, type Server } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = join(here, '..', 'fixtures', 'worker-flush');
const wrangler = join(here, '..', '..', 'node_modules', '.bin', 'wrangler');
const hasWrangler = spawnSync(wrangler, ['--version'], { encoding: 'utf8' }).status === 0;
const skip = !hasWrangler && process.env['CI'] !== 'true';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A local port nothing listens on. */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

describe.skipIf(skip)('exporting spans from workerd', () => {
  let dev: ChildProcess | undefined;
  let collector: Server | undefined;
  let output = '';

  afterEach(async () => {
    if (dev?.pid !== undefined) {
      const exited = new Promise((resolve) => dev!.once('exit', resolve));
      try {
        process.kill(-dev.pid, 'SIGTERM');
        await exited;
      } catch {
        // Already gone.
      }
    }
    collector?.closeAllConnections();
    await new Promise<void>((resolve) =>
      collector === undefined ? resolve() : collector.close(() => resolve()),
    );
    dev = collector = undefined;
    output = '';
  });

  /** Waits until `ready` holds, or fails with what wrangler printed. */
  async function until(ready: () => boolean, ms: number): Promise<void> {
    for (let waited = 0; !ready(); waited += 50) {
      if (waited > ms) throw new Error(`not in ${ms} ms; wrangler dev:\n${output.slice(-3000)}`);
      await sleep(50);
    }
  }

  async function serve(processor: string, collectorPort: number): Promise<string> {
    const port = await freePort();
    dev = spawn(
      wrangler,
      [
        'dev',
        ...['--ip', '127.0.0.1', '--port', String(port)],
        ...['--var', `ENDPOINT:http://127.0.0.1:${collectorPort}/v1/traces`],
        ...['--var', `PROCESSOR:${processor}`],
      ],
      { cwd: fixture, detached: true, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    dev.stdout?.on('data', (chunk: Buffer) => (output += chunk.toString()));
    dev.stderr?.on('data', (chunk: Buffer) => (output += chunk.toString()));
    await until(() => output.includes('Ready on'), 90_000);
    return `http://127.0.0.1:${port}/x`;
  }

  it.each(['simple', 'batch'])(
    'delivers the span of one request (%s)',
    async (processor) => {
      const bodies: string[] = [];
      collector = createHttpServer((request, response) => {
        let body = '';
        request.on('data', (chunk) => (body += chunk));
        request.on('end', () => {
          bodies.push(body);
          response.end('{}');
        });
      });
      await new Promise<void>((resolve) => collector!.listen(0, '127.0.0.1', resolve));
      const url = await serve(processor, (collector.address() as AddressInfo).port);
      const response = await fetch(url);
      expect([response.status, await response.text()]).toEqual([200, 'ok']);
      await until(() => bodies.length > 0, 10_000);
      expect(bodies.join()).toContain('GET /x');
    },
    180_000,
  );

  it('answers with the collector down, and writes one warning and no uncaught error', async () => {
    const url = await serve('batch', await freePort());
    for (let i = 0; i < 3; i++) expect((await fetch(url)).status).toBe(200);
    await until(() => output.includes('could not be exported'), 60_000);
    await sleep(500);
    expect(output.match(/could not be exported/g)).toHaveLength(1);
    expect(output).not.toMatch(/uncaught/i);
  }, 180_000);
});
