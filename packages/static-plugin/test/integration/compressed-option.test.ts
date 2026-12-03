/**
 * `compressed: false` turns sidecar negotiation off for every file the plugin
 * serves: the requested file, a directory's index and the fallback alike.
 *
 * @module
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

import { StaticPlugin } from '../../src/index.ts';

let root: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'static-compressed-'));
  await mkdir(join(root, 'docs'));
  for (const file of ['page.txt', 'docs/index.html', 'app.html']) {
    await writeFile(join(root, file), `plain ${file}`);
    await writeFile(join(root, `${file}.br`), `brotli ${file}`);
  }
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe.each([true, false])('StaticPlugin with compressed: %s', (compressed) => {
  it.each([
    ['the requested file', '/page.txt', 'page.txt'],
    ['a directory index', '/docs/', 'docs/index.html'],
    ['the fallback', '/missing', 'app.html'],
  ])('negotiates %s only when compression is on', async (_label, url, file) => {
    const app = createApplication({
      plugins: [RuntimePlugin(), StaticPlugin({ root, fallback: 'app.html', compressed })],
    });
    await app.start();
    try {
      const res = await app.inject({
        method: 'GET',
        url,
        headers: { 'accept-encoding': 'br', accept: 'text/html' },
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers.get('content-encoding')).toBe(compressed ? 'br' : null);
      expect(res.body).toBe(`${compressed ? 'brotli' : 'plain'} ${file}`);
    } finally {
      await app.stop();
    }
  });
});
