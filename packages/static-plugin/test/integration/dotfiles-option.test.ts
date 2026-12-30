/**
 * The `dotfiles` option on a real kernel and the real runtime filesystem: which
 * paths answer as missing by default, and the same paths with the option on.
 *
 * @module
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { createRuntimeServices, RuntimePlugin } from '@setu-ts/runtime';

import { StaticFilesService, StaticPlugin } from '../../src/index.ts';
import type { StaticPluginOptions } from '../../src/index.ts';

const HIDDEN = ['.env', '.git/config', 'docs/.note', '.well-known/.env', 'docs/.well-known/x'];
const SERVED = ['robots.txt', 'a.b/c.txt', '.well-known/security.txt'];

let root: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'static-dotfiles-'));
  for (const path of [...HIDDEN, ...SERVED, 'index.html', '.site/index.html']) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), `file ${path}`);
  }
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

async function get(
  options: Omit<StaticPluginOptions, 'root'>,
  path: string,
  method: 'GET' | 'HEAD' = 'GET',
  headers: Record<string, string> = {},
) {
  const app = createApplication({ plugins: [RuntimePlugin(), StaticPlugin({ root, ...options })] });
  await app.start();
  try {
    return await app.inject({ method, url: path, headers });
  } finally {
    await app.stop();
  }
}

describe('static-plugin dotfiles option', () => {
  it.each(HIDDEN)('answers %s as missing by default, and serves it when on', async (path) => {
    for (const urlPrefix of ['/', '/files']) {
      const url = `${urlPrefix === '/' ? '' : urlPrefix}/${path}`;
      const missing = await get({ urlPrefix }, `${url}-none`);
      const hidden = await get({ urlPrefix }, url);
      expect(hidden.statusCode).toBe(404);
      expect(hidden.body).toBe(missing.body);
      expect((await get({ urlPrefix }, url, 'HEAD')).statusCode).toBe(404);
      expect((await get({ urlPrefix, dotfiles: true }, url)).body).toBe(`file ${path}`);
    }
  });

  it.each(SERVED)('serves %s by default', async (path) => {
    expect((await get({}, `/${path}`)).body).toBe(`file ${path}`);
  });

  it('sends no compressed copy of a hidden file, and still sends one of a served file', async () => {
    await writeFile(join(root, '.env.br'), 'compressed .env');
    await writeFile(join(root, 'robots.txt.br'), 'compressed robots.txt');
    const br = { 'accept-encoding': 'br' };
    expect((await get({}, '/.env', 'GET', br)).statusCode).toBe(404);
    expect((await get({}, '/.env.br')).statusCode).toBe(404);
    const served = await get({}, '/robots.txt', 'GET', br);
    expect(served.headers.get('content-encoding')).toBe('br');
    expect(
      (await get({ dotfiles: true }, '/.env', 'GET', br)).headers.get('content-encoding'),
    ).toBe('br');
  });

  it('answers a percent-encoded dot and a hidden folder as missing', async () => {
    expect((await get({}, '/%2eenv')).statusCode).toBe(404);
    expect((await get({}, '/.site')).statusCode).toBe(404);
    // With dotfiles on, the hidden folder's index serves at its slashed form;
    // the bare form redirects to it like any other folder.
    expect((await get({ dotfiles: true }, '/.site/')).body).toBe('file .site/index.html');
    const bare = await get({ dotfiles: true }, '/.site');
    expect(bare.statusCode).toBe(301);
    expect(bare.headers.get('location')).toBe('/.site/');
  });

  it('answers a hidden path with the fallback, as it does a missing one', async () => {
    const page = await get({ fallback: 'index.html' }, '/.env', 'GET', { accept: 'text/html' });
    expect(page.body).toBe('file index.html');
  });

  it('applies to the service as to the routes', async () => {
    const service = new StaticFilesService({ root, fs: createRuntimeServices().fs! });
    const app = createApplication({ plugins: [RuntimePlugin()] });
    app.router.get('/*', (ctx) => service.serve(ctx));
    await app.start();
    try {
      expect((await app.inject({ method: 'GET', url: '/.env' })).statusCode).toBe(404);
      expect((await app.inject({ method: 'GET', url: '/robots.txt' })).statusCode).toBe(200);
    } finally {
      await app.stop();
    }
  });
});
