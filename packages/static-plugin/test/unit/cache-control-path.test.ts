/**
 * Pins the exact string the `cacheControl` callback receives, per R13's five
 * measured cases — through the REAL handler, not `resolveCacheControl` alone —
 * so the documented value and the delivered value are pinned together.
 *
 * C3/§3.6 kept the BEHAVIOUR (the full request path including `urlPrefix`) and
 * corrected the docs; negative control 5 makes the chosen side fail loudly: if
 * `callbackPath` ever strips the prefix again, the prefixed rows below fail.
 * The `never '/'` pin at the bottom is the corrected README sentence checked
 * rather than reviewed — a directory request delivers its resolved index path,
 * in every configuration, root mount included (R14).
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { createStaticHandler } from '../../src/handler/static-handler.ts';
import type { RouteHandler } from '@setu-ts/common';

const encoder = new TextEncoder();

interface Harness {
  readonly handler: RouteHandler;
  readonly received: string[];
}

function harness(urlPrefix: string): Harness {
  const received: string[] = [];

  const files = new Map<string, Uint8Array>([
    ['/root/app-A9acsx54.js', encoder.encode('JS')],
    ['/root/index.html', encoder.encode('<html></html>')],
  ]);
  const fs = {
    realPath: (path: string) => Promise.resolve(path),
    readFile: (path: string) => {
      const data = files.get(path);
      if (!data) return Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
      return Promise.resolve(data);
    },
    stat: (path: string) => {
      if (files.has(path)) {
        return Promise.resolve({
          isFile: true,
          isDirectory: false,
          size: files.get(path)?.length ?? 0,
        });
      }
      if (path === '/root' || path === '/root/assets') {
        return Promise.resolve({ isFile: false, isDirectory: true, size: 0 });
      }
      // A missing sidecar (.br/.gz) and a missing anything else: ENOENT.
      return Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    },
    writeFile: () => Promise.resolve(),
    mkdir: () => Promise.resolve(),
    readdir: () => Promise.resolve([]),
    rm: () => Promise.resolve(),
  };

  const handler = createStaticHandler({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    fs: fs as any,
    root: '/root',
    urlPrefix,
    index: 'index.html',
    cacheControl: (requestPath) => {
      received.push(requestPath);
      return 'public, max-age=60';
    },
  }) as RouteHandler;

  return { handler, received };
}

/** What a redirect recorded, when the handler answered with one. */
interface Redirect {
  readonly url: string;
  readonly status: number;
}

async function serve(h: Harness, requestPath: string): Promise<Redirect | undefined> {
  let redirect: Redirect | undefined;
  const ctx = {
    id: 'test-id',
    request: {
      path: requestPath,
      method: 'GET',
      headers: new Headers(),
      url: `http://localhost${requestPath}`,
    },
    response: {
      status() {
        return this;
      },
      header() {
        return this;
      },
      appendHeader() {
        return this;
      },
      send() {
        return { kind: 'sent' };
      },
      stream() {
        return { kind: 'streamed' };
      },
      redirect(url: string, status: number) {
        redirect = { url, status };
        return { kind: 'redirected' };
      },
    },
  };
  await h.handler(ctx as never);
  return redirect;
}

describe('the cacheControl callback receives the full request path (R13)', () => {
  it('prefixed mount: file, bare-prefix redirect, and slash-suffixed directory', async () => {
    const h = harness('/assets');

    await serve(h, '/assets/app-A9acsx54.js');
    expect(h.received.at(-1)).toBe('/assets/app-A9acsx54.js');

    // The bare mount redirects to its slashed form; the callback is not called.
    const before = h.received.length;
    const redirect = await serve(h, '/assets');
    expect(redirect).toEqual({ url: '/assets/', status: 301 });
    expect(h.received.length).toBe(before);

    await serve(h, '/assets/');
    expect(h.received.at(-1)).toBe('/assets/index.html');
  });

  it('root mount: the prefix is empty, so the request path is the whole story', async () => {
    const h = harness('/');

    await serve(h, '/app-A9acsx54.js');
    expect(h.received.at(-1)).toBe('/app-A9acsx54.js');

    await serve(h, '/');
    expect(h.received.at(-1)).toBe('/index.html');
  });

  it('for a directory root, never receives the literal "/" — the index is resolved (R14)', async () => {
    for (const urlPrefix of ['/assets', '/']) {
      const h = harness(urlPrefix);
      // The slashed directory request resolves the index; the bare mount
      // redirects (or, at root, serves the index) — neither hands the callback
      // a literal '/'.
      await serve(h, urlPrefix === '/' ? '/' : `${urlPrefix}/`);
      await serve(h, `${urlPrefix === '/' ? '' : urlPrefix}/app-A9acsx54.js`);
      expect(h.received.length).toBe(2);
      expect(h.received).not.toContain('/');
    }
  });

  it('the one exception: a root pointing at a FILE does deliver "/" — outside root\'s contract', async () => {
    // R14's guarantee is scoped to a directory `root`, which is what the option
    // documents. With a file, `stat(root).isFile` skips the directory branch
    // and `callbackPath('/')` is handed through verbatim. Pinned so the three
    // doc sites read as scoped rather than absolute, and so a later change that
    // makes this unreachable is a deliberate one.
    const received: string[] = [];
    const fs = {
      realPath: (path: string) => Promise.resolve(path),
      readFile: () => Promise.resolve(encoder.encode('<html></html>')),
      stat: (path: string) =>
        path === '/root/only.html'
          ? Promise.resolve({ isFile: true, isDirectory: false, size: 13 })
          : Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })),
      writeFile: () => Promise.resolve(),
      mkdir: () => Promise.resolve(),
      readdir: () => Promise.resolve([]),
      rm: () => Promise.resolve(),
    };
    const handler = createStaticHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      fs: fs as any,
      root: '/root/only.html',
      urlPrefix: '/',
      index: 'index.html',
      cacheControl: (requestPath) => {
        received.push(requestPath);
        return 'public, max-age=60';
      },
    }) as RouteHandler;

    await serve({ handler, received }, '/');
    expect(received).toEqual(['/']);
  });
});
