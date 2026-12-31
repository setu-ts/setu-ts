/**
 * `redirectTargetFor` builds the folder-redirect target from the request line:
 * the path as requested (still percent-encoded), one trailing slash, the query
 * kept exactly, leading slashes collapsed, and a backslash or control character
 * refused so the value can never name another host.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import type { IFileSystem, IRequestContext } from '@setu-ts/common';
import { redirectTargetFor, createStaticHandler } from '../../src/handler/static-handler.ts';

describe('redirectTargetFor', () => {
  it.each([
    ['/guide', 'http://localhost/guide', '/guide/'],
    ['/guide', 'http://localhost/guide?a=1&b=%2F', '/guide/?a=1&b=%2F'],
    ['/guide', 'http://localhost/guide?', '/guide/?'],
    ['/a%20b', 'http://localhost/a%20b', '/a%20b/'],
    ['/docs', 'http://localhost/docs?x=1', '/docs/?x=1'],
    // Leading slashes collapse to one, so the target never starts with '//'.
    ['//guide', 'http://localhost//guide', '/guide/'],
    ['///guide', 'http://localhost///guide', '/guide/'],
  ])('%s → %s', (path, url, expected) => {
    expect(redirectTargetFor(path, url)).toBe(expected);
  });

  it('never redirects the root', () => {
    expect(redirectTargetFor('/', 'http://localhost/')).toBeUndefined();
    expect(redirectTargetFor('//', 'http://localhost//')).toBeUndefined();
  });

  it('refuses an empty path', () => {
    expect(redirectTargetFor('', 'http://localhost')).toBeUndefined();
  });

  it('refuses a backslash a browser may read as another host', () => {
    expect(redirectTargetFor('/\\evil', 'http://localhost/\\evil')).toBeUndefined();
    expect(redirectTargetFor('/a\\b', 'http://localhost/a\\b')).toBeUndefined();
  });

  it('refuses a control character', () => {
    expect(redirectTargetFor('/guide\u0000', 'http://localhost/guide')).toBeUndefined();
    expect(redirectTargetFor('/guide\r\n', 'http://localhost/guide')).toBeUndefined();
    expect(redirectTargetFor('/guide\u0085', 'http://localhost/guide')).toBeUndefined();
  });
});

describe('the folder redirect answers GET and HEAD only', () => {
  function harness(method: string): {
    handler: ReturnType<typeof createStaticHandler>;
    ctx: IRequestContext;
    redirected: () => { url: string; status: number } | undefined;
    status: () => number;
  } {
    const enoent = (): Error => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    const fs: IFileSystem = {
      stat: (path: string) => {
        if (path === '/root/guide') {
          return Promise.resolve({ isFile: false, isDirectory: true, size: 0 });
        }
        if (path === '/root/guide/index.html') {
          return Promise.resolve({ isFile: true, isDirectory: false, size: 5, mtime: new Date(0) });
        }
        return Promise.reject(enoent());
      },
      readFile: () => Promise.resolve(new Uint8Array(5)),
      writeFile: () => Promise.resolve(),
      readdir: () => Promise.resolve([]),
      mkdir: () => Promise.resolve(),
      rm: () => Promise.resolve(),
    };
    let redirected: { url: string; status: number } | undefined;
    let status = 0;
    const response = {
      status(s: number) {
        status = s;
        return response;
      },
      header() {
        return response;
      },
      appendHeader() {
        return response;
      },
      send() {
        return { __handlerResult: true };
      },
      stream() {
        return { __handlerResult: true };
      },
      redirect(url: string, s: number) {
        redirected = { url, status: s };
        return { __handlerResult: true };
      },
    };
    const ctx = {
      request: { method, path: '/guide', url: 'http://localhost/guide', headers: new Headers() },
      response,
      services: { has: () => false },
    };
    const handler = createStaticHandler({ fs, root: '/root', urlPrefix: '/', index: 'index.html' });
    return {
      handler,
      ctx: ctx as unknown as IRequestContext,
      redirected: () => redirected,
      status: () => status,
    };
  }

  it.each(['GET', 'HEAD'])('redirects a bare folder on %s', async (method) => {
    const h = harness(method);
    await h.handler(h.ctx);
    expect(h.redirected()).toEqual({ url: '/guide/', status: 301 });
  });

  it('serves the index without a redirect on another method', async () => {
    const h = harness('POST');
    await h.handler(h.ctx);
    expect(h.redirected()).toBeUndefined();
    expect(h.status()).toBe(200);
  });
});
