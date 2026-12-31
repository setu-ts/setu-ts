/**
 * A folder named without its trailing slash answers 301 to the slashed form,
 * driven through a real kernel app over HTTP so the response steps `inject`
 * skips are exercised. The negative controls (dot folder, escape link, folder
 * without index) must not reveal themselves by a redirect.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { StaticPlugin } from '../../src/index.ts';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';

/** A free loopback port, released before the app binds it. */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('No TCP port');
  const port = address.port;
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return port;
}

/** One raw request over HTTP, reading the status and Location without following. */
function raw(
  port: number,
  path: string,
  method = 'GET',
): Promise<{ status: number; location: string | null; headers: IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method }, (res) => {
      res.resume();
      resolve({
        status: res.statusCode ?? 0,
        location: res.headers.location ?? null,
        headers: res.headers,
      });
    });
    req.on('error', reject);
    req.end();
  });
}

describe('folder redirect over HTTP — root mount', () => {
  let root: string;
  let outside: string;
  let app: ReturnType<typeof createApplication>;
  let port: number;

  beforeEach(async () => {
    root = join(tmpdir(), `static-redirect-${randomUUID()}`);
    outside = join(tmpdir(), `static-redirect-outside-${randomUUID()}`);
    await mkdir(join(root, 'guide'), { recursive: true });
    await mkdir(join(root, 'a b'), { recursive: true });
    await mkdir(join(root, 'empty'), { recursive: true });
    await mkdir(join(root, '.hidden'), { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(root, 'index.html'), '<html>root</html>');
    await writeFile(join(root, 'guide', 'index.html'), '<html>guide</html>');
    await writeFile(join(root, 'a b', 'index.html'), '<html>space</html>');
    await writeFile(join(root, '.hidden', 'index.html'), '<html>hidden</html>');
    await writeFile(join(outside, 'index.html'), '<html>outside</html>');
    await symlink(outside, join(root, 'escape'));

    app = createApplication({ plugins: [RuntimePlugin(), StaticPlugin({ root })] });
    port = await freePort();
    await app.start({ port, hostname: '127.0.0.1' });
  });

  afterEach(async () => {
    await app.stop().catch(() => {});
    await rm(root, { recursive: true, force: true }).catch(() => {});
    await rm(outside, { recursive: true, force: true }).catch(() => {});
  });

  it('redirects a folder without its slash, keeping the query exactly', async () => {
    const plain = await raw(port, '/guide');
    expect(plain.status).toBe(301);
    expect(plain.location).toBe('/guide/');
    expect(plain.headers['cache-control']).toBe('public, max-age=0, must-revalidate');

    const queried = await raw(port, '/guide?a=1&b=%2F');
    expect(queried.status).toBe(301);
    expect(queried.location).toBe('/guide/?a=1&b=%2F');
  });

  it('keeps an encoded name percent-encoded in the Location', async () => {
    const res = await raw(port, '/a%20b');
    expect(res.status).toBe(301);
    expect(res.location).toBe('/a%20b/');
  });

  it('never redirects the root or the slashed form', async () => {
    expect((await raw(port, '/')).status).toBe(200);
    const slashed = await raw(port, '/guide/');
    expect(slashed.status).toBe(200);
    expect(slashed.location).toBeNull();
  });

  it('redirects HEAD as well as GET', async () => {
    const res = await raw(port, '/guide', 'HEAD');
    expect(res.status).toBe(301);
    expect(res.location).toBe('/guide/');
  });

  it('does not redirect a folder without an index', async () => {
    const res = await raw(port, '/empty');
    expect(res.status).toBe(404);
    expect(res.location).toBeNull();
  });

  it('does not reveal a dot folder by a redirect', async () => {
    const res = await raw(port, '/.hidden');
    expect(res.status).toBe(404);
    expect(res.location).toBeNull();
  });

  it('does not reveal a link leaving the root by a redirect', async () => {
    const res = await raw(port, '/escape');
    expect(res.status).toBe(404);
    expect(res.location).toBeNull();
  });

  it('never answers a double-slash request with a double-slash Location', async () => {
    const res = await raw(port, '//guide');
    // The lexical containment check refuses the doubled leading slash before
    // any redirect; whatever the answer, it never names another host.
    expect(res.status).toBe(404);
    expect(res.location).toBeNull();
  });

  it('never answers an encoded backslash request with a host-like Location', async () => {
    const res = await raw(port, '/%5C%5Cevil');
    expect(res.status).toBe(404);
    expect(res.location).toBeNull();
  });
});

describe('folder redirect over HTTP — prefixed mount', () => {
  let root: string;
  let app: ReturnType<typeof createApplication>;
  let port: number;

  beforeEach(async () => {
    root = join(tmpdir(), `static-redirect-prefix-${randomUUID()}`);
    await mkdir(join(root, 'guide'), { recursive: true });
    await writeFile(join(root, 'index.html'), '<html>root</html>');
    await writeFile(join(root, 'guide', 'index.html'), '<html>guide</html>');
    app = createApplication({
      plugins: [RuntimePlugin(), StaticPlugin({ root, urlPrefix: '/docs' })],
    });
    port = await freePort();
    await app.start({ port, hostname: '127.0.0.1' });
  });

  afterEach(async () => {
    await app.stop().catch(() => {});
    await rm(root, { recursive: true, force: true }).catch(() => {});
  });

  it('redirects a folder under the prefix, keeping the prefix', async () => {
    const res = await raw(port, '/docs/guide');
    expect(res.status).toBe(301);
    expect(res.location).toBe('/docs/guide/');
  });

  it('redirects the mount path itself to its slashed form', async () => {
    const res = await raw(port, '/docs');
    expect(res.status).toBe(301);
    expect(res.location).toBe('/docs/');
  });

  it('serves the index for the slashed mount and folder', async () => {
    expect((await raw(port, '/docs/')).status).toBe(200);
    expect((await raw(port, '/docs/guide/')).status).toBe(200);
  });
});
