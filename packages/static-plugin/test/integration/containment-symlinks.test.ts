/**
 * Every file static-plugin serves stays inside `root`: a symlinked index, fallback
 * or precompressed sidecar whose real path leaves the root is not served, on the
 * real runtime filesystem. And `maxBufferBytes` must be finite.
 *
 * @module
 */

import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ERROR_RESPONDER_STATE_KEY } from '@setu-ts/common';
import type { IErrorResponder } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

import { createStaticHandler, StaticPlugin } from '../../src/index.ts';

let root: string;
let outside: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'static-contain-'));
  outside = await mkdtemp(join(tmpdir(), 'static-outside-'));
  await writeFile(join(outside, 'secret.html'), 'OUTSIDE THE ROOT');
  await mkdir(join(root, 'docs'));
  await symlink(join(outside, 'secret.html'), join(root, 'docs/index.html'));
  await symlink(join(outside, 'secret.html'), join(root, 'app.html'));
  await writeFile(join(root, 'page.txt'), 'inside');
  await symlink(join(outside, 'secret.html'), join(root, 'page.txt.br'));
  await mkdir(join(root, 'ok'));
  await writeFile(join(root, 'ok/index.html'), 'inside index');
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

async function app(fallback?: string) {
  const application = createApplication({
    plugins: [
      RuntimePlugin(),
      StaticPlugin({ root, ...(fallback === undefined ? {} : { fallback }) }),
    ],
  });
  await application.start();
  return application;
}

describe('static-plugin containment of second paths', () => {
  it('does not serve a symlinked index that leaves the root, and serves a contained one', async () => {
    const a = await app();
    try {
      const escaped = await a.inject({ method: 'GET', url: '/docs/' });
      expect(escaped.statusCode).toBe(404);
      expect(escaped.body ?? '').not.toContain('OUTSIDE');
      const inside = await a.inject({ method: 'GET', url: '/ok/' });
      expect(inside.body).toBe('inside index');
    } finally {
      await a.stop();
    }
  });

  it('does not serve a symlinked fallback that leaves the root', async () => {
    const a = await app('app.html');
    try {
      const res = await a.inject({
        method: 'GET',
        url: '/missing',
        headers: { accept: 'text/html' },
      });
      expect(res.statusCode).toBe(404);
      expect(res.body ?? '').not.toContain('OUTSIDE');
    } finally {
      await a.stop();
    }
  });

  it('serves the original when the negotiated sidecar leaves the root', async () => {
    const a = await app();
    try {
      const res = await a.inject({
        method: 'GET',
        url: '/page.txt',
        headers: { 'accept-encoding': 'br' },
      });
      expect(res.headers.get('content-encoding')).toBeNull();
      expect(res.body).toBe('inside');
    } finally {
      await a.stop();
    }
  });

  it('serves nothing from outside the root when the error responder throws', async () => {
    const a = createApplication({ plugins: [RuntimePlugin(), StaticPlugin({ root })] });
    a.middleware.add((ctx, next) => {
      ctx.state.set(ERROR_RESPONDER_STATE_KEY, {
        respond: (target, { status, title }) => {
          if (status === 404) throw new Error('the formatter failed');
          target.response.status(status).text(title);
        },
      } satisfies IErrorResponder);
      return next();
    });
    await a.start();
    try {
      for (const url of ['/app.html', '/docs/index.html']) {
        const res = await a.inject({ method: 'GET', url });
        expect(res.statusCode, url).toBe(500);
        expect(res.body ?? '', url).not.toContain('OUTSIDE');
      }
    } finally {
      await a.stop();
    }
  });

  it('answers 404 for a file whose real path cannot be resolved', async () => {
    const fs = {
      realPath: (path: string) =>
        path === root
          ? Promise.resolve(root)
          : Promise.reject(Object.assign(new Error('name too long'), { code: 'ENAMETOOLONG' })),
      stat: () => Promise.resolve({ isFile: true, isDirectory: false, size: 6 }),
      readFile: () => Promise.resolve(new TextEncoder().encode('SECRET')),
    };
    const a = createApplication({ plugins: [RuntimePlugin()] });
    a.router.get(
      '/*',
      createStaticHandler({ fs: fs as never, root, urlPrefix: '/', index: 'index.html' }),
    );
    await a.start();
    try {
      const res = await a.inject({ method: 'GET', url: '/deep.txt' });
      expect(res.statusCode).toBe(404);
      expect(res.body ?? '').not.toContain('SECRET');
    } finally {
      await a.stop();
    }
  });

  it('refuses a maxBufferBytes that is not a finite, non-negative number', () => {
    for (const maxBufferBytes of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      expect(() =>
        createStaticHandler({
          fs: {} as never,
          root,
          urlPrefix: '/',
          index: 'index.html',
          maxBufferBytes,
        }),
      ).toThrow(RangeError);
    }
  });
});
