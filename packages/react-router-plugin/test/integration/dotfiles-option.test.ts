/**
 * The `dotfiles` option on a real kernel and the real runtime filesystem, for
 * the client-build root and the asset route.
 *
 * @module
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

import { ReactRouterPlugin } from '../../src/plugin/react-router-plugin.ts';
import { createFakeLoadContextFactory } from '../fixtures/fake-handler.ts';

const PAGE = '<html>page</html>';
const HIDDEN = ['.env', '.vite/manifest.json', 'docs/.note', '.well-known/.env'];
const SERVED = ['robots.txt', 'a.b/c.txt', '.well-known/security.txt'];

let root: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'rr-dotfiles-'));
  for (const path of [...HIDDEN, ...SERVED, 'assets/.env', 'assets/app.js']) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), `file ${path}`);
  }
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

async function get(
  url: string,
  options: { readonly dotfiles?: boolean; readonly basename?: string } = {},
) {
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      ReactRouterPlugin({
        serverBuildPath: './build/server/index.js',
        assetsDir: join(root, 'assets'),
        ...options,
        loadRequestHandler: () =>
          Promise.resolve({
            handler: () => Promise.resolve(new Response(PAGE)),
            createLoadContext: createFakeLoadContextFactory(),
          }),
      }),
    ],
  });
  await app.start();
  try {
    // A page streams, which `inject()` does not read.
    const response = await app.fetch(new Request(`http://localhost${url}`));
    return { status: response.status, body: await response.text() };
  } finally {
    await app.stop();
  }
}

describe('react-router-plugin dotfiles option', () => {
  it.each(HIDDEN)('leaves %s to the pages by default, and serves it when on', async (path) => {
    expect((await get(`/${path}`)).body).toBe(PAGE);
    expect((await get(`/${path}`, { dotfiles: true })).body).toBe(`file ${path}`);
  });

  it.each(SERVED)('serves %s by default', async (path) => {
    expect((await get(`/${path}`)).body).toBe(`file ${path}`);
  });

  it('applies to an encoded dot and below a basename', async () => {
    expect((await get('/%2eenv')).body).toBe(PAGE);
    expect((await get('/app/.env', { basename: '/app' })).body).toBe(PAGE);
    expect((await get('/app/.env', { basename: '/app', dotfiles: true })).body).toBe('file .env');
  });

  it('applies to the asset route', async () => {
    expect((await get('/assets/.env')).status).toBe(404);
    expect((await get('/assets/app.js')).body).toBe('file assets/app.js');
    expect((await get('/assets/.env', { dotfiles: true })).body).toBe('file assets/.env');
  });
});
