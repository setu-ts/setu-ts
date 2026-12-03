/**
 * Public files and hashed assets served through `sendStaticFile` on a real
 * kernel and the real runtime filesystem: validators and 304, ranges,
 * precompressed sidecars, `HEAD`, the `publicFiles.cacheControl` option, and
 * a symlinked sidecar that leaves the build root.
 *
 * @module
 */

import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

import { ReactRouterPlugin } from '../../src/plugin/react-router-plugin.ts';
import { createFakeLoadContextFactory } from '../fixtures/fake-handler.ts';

const MODEL = new Uint8Array(2048).map((_, i) => i % 251);

let root: string;
let outside: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'rr-public-cache-'));
  outside = await mkdtemp(join(tmpdir(), 'rr-public-outside-'));
  await mkdir(join(root, 'client/assets'), { recursive: true });
  await mkdir(join(root, 'client/models'), { recursive: true });
  await writeFile(join(root, 'client/models/ocr.wasm'), MODEL);
  await writeFile(join(root, 'client/models/ocr.wasm.br'), new Uint8Array([1, 2, 3]));
  await writeFile(join(root, 'client/assets/app-abc123.js'), 'console.log(1)');
  await writeFile(join(root, 'client/robots.txt'), 'User-agent: *');
  // A sidecar whose real path leaves the build root.
  await writeFile(join(outside, 'secret.br'), 'outside the root');
  await symlink(join(outside, 'secret.br'), join(root, 'client/robots.txt.br'));
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

async function makeApp(
  publicFiles?: boolean | { cacheControl: string | ((requestPath: string) => string) },
) {
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      ReactRouterPlugin({
        serverBuildPath: './build/server/index.js',
        assetsDir: join(root, 'client/assets'),
        ...(publicFiles === undefined ? {} : { publicFiles }),
        loadRequestHandler: () =>
          Promise.resolve({
            handler: () => Promise.resolve(new Response('<html>ssr</html>')),
            createLoadContext: createFakeLoadContextFactory(),
          }),
      }),
    ],
  });
  await app.start();
  return app;
}

describe('public files and assets through sendStaticFile', () => {
  it('should send validators, then answer 304 to the ETag on a revisit', async () => {
    const app = await makeApp();
    const first = await app.inject({ method: 'GET', url: '/models/ocr.wasm' });
    expect(first.statusCode).toBe(200);
    expect(first.headers.get('content-type')).toBe('application/wasm');
    expect(first.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');
    const etag = first.headers.get('etag');
    expect(etag).toMatch(/^"2048-\d+"$/);
    expect(first.headers.get('last-modified')).not.toBeNull();

    const again = await app.inject({
      method: 'GET',
      url: '/models/ocr.wasm',
      headers: { 'if-none-match': String(etag) },
    });
    expect(again.statusCode).toBe(304);
    expect(again.body).toBeNull();
    await app.stop();
  });

  it('should answer a range with 206', async () => {
    const app = await makeApp();
    const res = await app.inject({
      method: 'GET',
      url: '/models/ocr.wasm',
      headers: { range: 'bytes=0-9' },
    });
    expect(res.statusCode).toBe(206);
    expect(res.headers.get('content-range')).toBe('bytes 0-9/2048');
    expect(res.headers.get('content-length')).toBe('10');
    await app.stop();
  });

  it('should serve the brotli sidecar under Accept-Encoding: br', async () => {
    const app = await makeApp();
    const res = await app.inject({
      method: 'GET',
      url: '/models/ocr.wasm',
      headers: { 'accept-encoding': 'br' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers.get('content-encoding')).toBe('br');
    expect(res.headers.get('content-type')).toBe('application/wasm');
    expect(res.headers.get('vary')).toContain('Accept-Encoding');
    await app.stop();
  });

  it('should not serve a symlinked sidecar whose real path leaves the build root', async () => {
    const app = await makeApp();
    const res = await app.inject({
      method: 'GET',
      url: '/robots.txt',
      headers: { 'accept-encoding': 'br' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers.get('content-encoding')).toBeNull();
    expect(res.body).toBe('User-agent: *');
    await app.stop();
  });

  it('should answer HEAD on a public file with its headers and no body', async () => {
    const app = await makeApp();
    const res = await app.inject({ method: 'HEAD', url: '/robots.txt' });
    expect(res.statusCode).toBe(200);
    expect(res.headers.get('content-length')).toBe('13');
    expect(res.headers.get('etag')).not.toBeNull();
    expect(res.body).toBeNull();
    await app.stop();
  });

  it('should answer HEAD on a hashed asset through the GET asset route', async () => {
    const app = await makeApp();
    const res = await app.inject({ method: 'HEAD', url: '/assets/app-abc123.js' });
    expect(res.statusCode).toBe(200);
    expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(res.body).toBeNull();
    await app.stop();
  });

  it('should apply publicFiles.cacheControl to public files only', async () => {
    const app = await makeApp({ cacheControl: 'public, max-age=86400' });
    const file = await app.inject({ method: 'GET', url: '/models/ocr.wasm' });
    expect(file.headers.get('cache-control')).toBe('public, max-age=86400');
    const asset = await app.inject({ method: 'GET', url: '/assets/app-abc123.js' });
    expect(asset.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    await app.stop();
  });

  it('should apply a publicFiles.cacheControl function per request path', async () => {
    const app = await makeApp({
      cacheControl: (path) => (path.endsWith('.wasm') ? 'public, max-age=60' : 'no-cache'),
    });
    const wasm = await app.inject({ method: 'GET', url: '/models/ocr.wasm' });
    expect(wasm.headers.get('cache-control')).toBe('public, max-age=60');
    const robots = await app.inject({ method: 'GET', url: '/robots.txt' });
    expect(robots.headers.get('cache-control')).toBe('no-cache');
    await app.stop();
  });

  it('should fall through to SSR for a directory', async () => {
    const app = await makeApp();
    const res = await app.fetch(new Request('http://localhost/models'));
    expect(await res.text()).toBe('<html>ssr</html>');
    await app.stop();
  });
});
