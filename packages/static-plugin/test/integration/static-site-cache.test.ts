/**
 * The static-site example serves its content-hashed build assets with a
 * year-long cache and everything else with revalidation, through the
 * `cacheControl` callback in its own config. This boots the example's real
 * `createApp` and checks the headers its smoke check asserts.
 *
 * @module
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import type { IKernelApplication } from '@setu-ts/kernel';
import { createApp } from '../../../../apps/static-site/setu.config.ts';

const HASHED_ASSET = '/assets/app-a1b2c3d4.js';
const IMMUTABLE = 'public, max-age=31536000, immutable';
const MUST_REVALIDATE = 'public, max-age=0, must-revalidate';

describe('static-site example cache policy', () => {
  let app: IKernelApplication;
  let previousCwd: string;

  beforeAll(async () => {
    // The example serves `./public` relative to its own directory.
    previousCwd = process.cwd();
    process.chdir(fileURLToPath(new URL('../../../../apps/static-site/', import.meta.url)));
    app = createApp({ maxBufferBytes: 4 });
    await app.start();
  });

  afterAll(async () => {
    await app.stop();
    process.chdir(previousCwd);
  });

  const get = (path: string, init?: RequestInit): Promise<Response> =>
    app.fetch(new Request(`http://localhost${path}`, init));

  it('marks a content-hashed asset immutable', async () => {
    expect((await get(HASHED_ASSET)).headers.get('cache-control')).toBe(IMMUTABLE);
  });

  it('serves the brotli sidecar under the original type and cache policy', async () => {
    const brotli = await get(HASHED_ASSET, { headers: { 'accept-encoding': 'br' } });
    expect(brotli.headers.get('content-encoding')).toBe('br');
    expect(brotli.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(brotli.headers.get('cache-control')).toBe(IMMUTABLE);
  });

  it('honours an explicit br;q=0 over a wildcard', async () => {
    const refused = await get(HASHED_ASSET, { headers: { 'accept-encoding': 'br;q=0, *' } });
    expect(refused.headers.get('content-encoding')).toBeNull();
  });

  it('revalidates a non-hashed file', async () => {
    expect((await get('/index.html')).headers.get('cache-control')).toBe(MUST_REVALIDATE);
  });
});
