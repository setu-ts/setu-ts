import { tempDir } from '../../../../test/node-helpers.ts';
import * as nodeFsSync from 'node:fs';
import * as nodeFs from 'node:fs/promises';
/**
 * Real-file tests for the static-asset handler — serve real files from disk and
 * assert content-type, caching, missing-file 404, lexical `..` rejection, and
 * (via a real `IFileSystem.realPath`) symlink-safe containment: a symlink inside
 * the assets root pointing OUTSIDE it is not served.
 *
 * The injected `IFileSystem` here wraps `Deno` I/O (test-only); the handler
 * reads and canonicalizes exclusively through that interface.
 *
 * @module
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { IFileSystem, RouteHandler } from '@setu-ts/common';
import { createStaticAssetHandler } from '../../src/assets/static-assets.ts';

describe('static-assets — real files', () => {
  let tmpDir: string;
  let assetsDir: string;

  beforeEach(async () => {
    tmpDir = await tempDir({ prefix: 'rr-plugin-static-test-' });
    assetsDir = `${tmpDir}/assets`;
    await nodeFs.mkdir(assetsDir);

    // Write real files.
    await nodeFs.writeFile(`${assetsDir}/app.js`, 'console.log(1)');
    await nodeFs.writeFile(`${assetsDir}/style.css`, 'body {}');
  });

  afterEach(() => {
    try {
      nodeFsSync.rmSync(tmpDir, { recursive: true });
    } catch {
      // ignore cleanup errors.
    }
  });

  function buildMockResponse(): {
    status: number;
    headers: Map<string, string>;
    setCookies: string[];
    sentBody: Uint8Array | null;
    result: { __handlerResult: true };
  } {
    return {
      status: 200,
      headers: new Map(),
      setCookies: [],
      sentBody: null,
      result: { __handlerResult: true },
    };
  }

  function buildMockCtx(
    path: string,
    mockResp: ReturnType<typeof buildMockResponse>,
    requestHeaders?: Headers,
  ): Parameters<RouteHandler>[0] {
    const controller = new AbortController();
    return {
      id: 'r1',
      request: {
        method: 'GET' as const,
        url: `http://localhost${path}`,
        path,
        headers: requestHeaders ?? new Headers(),
        json: () => ({}),
        text: () => '',
        bytes: () => new Uint8Array(),
      },
      response: {
        status(c: number) {
          mockResp.status = c;
          return this;
        },
        header(n: string, v: string) {
          if (n.toLowerCase() === 'set-cookie') {
            // Not used.
          } else {
            mockResp.headers.set(n, v);
          }
          return this;
        },
        appendHeader(n: string, v: string) {
          if (n === 'Set-Cookie') mockResp.setCookies.push(v);
          return this;
        },
        send(b?: Uint8Array | undefined) {
          mockResp.sentBody = b ?? null;
          return mockResp.result;
        },
        json(_b: unknown) {
          return mockResp.result;
        },
        text(_b: string) {
          return mockResp.result;
        },
        redirect(_u: string) {
          return mockResp.result;
        },
        stream(_s: ReadableStream) {
          return mockResp.result;
        },
        snapshot() {
          return { streaming: false, body: null };
        },
      } as never,
      services: {} as never,
      params: {},
      query: {},
      state: new Map(),
      startTime: 0,
      signal: controller.signal,
    } as never;
  }

  // Real filesystem-backed IFileSystem: reads and canonicalizes via Deno.
  // Both throw for missing paths, which the handler maps to 404.
  function makeRealFs(): IFileSystem {
    return {
      readFile: (p: string) => nodeFs.readFile(p),
      realPath: (p: string) => nodeFs.realpath(p),
      stat: (p: string) =>
        nodeFs.stat(p).then((st) => ({
          isFile: st.isFile(),
          isDirectory: st.isDirectory(),
          size: st.size,
          mtime: new Date(st.mtimeMs),
        })),
    } as unknown as IFileSystem;
  }

  it('serves a real .js file from disk with the correct content-type', async () => {
    const fs = makeRealFs();

    const handler = createStaticAssetHandler({
      fs,
      assetsDir,
      assetUrlPrefix: '/assets/',
    });

    const mockResp = buildMockResponse();
    const ctx = buildMockCtx('/assets/app.js', mockResp);

    await handler(ctx);

    expect(mockResp.status).toBe(200);
    expect(mockResp.headers.get('Content-Type')).toBe('text/javascript; charset=utf-8');
    expect(mockResp.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
    expect(mockResp.sentBody).not.toBeNull();
  });

  it('returns 404 for a missing real file (fs.readFile rejects)', async () => {
    const fs = makeRealFs();

    const handler = createStaticAssetHandler({
      fs,
      assetsDir,
      assetUrlPrefix: '/assets/',
    });

    const mockResp = buildMockResponse();
    const ctx = buildMockCtx('/assets/nonexistent.txt', mockResp);

    await handler(ctx);

    expect(mockResp.status).toBe(404);
  });

  it('returns 404 for a path containing .. traversal', async () => {
    const fs = makeRealFs();

    const handler = createStaticAssetHandler({
      fs,
      assetsDir,
      assetUrlPrefix: '/assets/',
    });

    const mockResp = buildMockResponse();
    const ctx = buildMockCtx('/assets/../etc/passwd', mockResp);

    await handler(ctx);

    expect(mockResp.status).toBe(404);
  });

  it('returns 200 for a .css file served via real filesystem', async () => {
    const fs = makeRealFs();

    const handler = createStaticAssetHandler({
      fs,
      assetsDir,
      assetUrlPrefix: '/assets/',
    });

    const mockResp = buildMockResponse();
    const ctx = buildMockCtx('/assets/style.css', mockResp);

    await handler(ctx);

    expect(mockResp.status).toBe(200);
    expect(mockResp.headers.get('Content-Type')).toBe('text/css; charset=utf-8');
  });

  it('serves a file with no extension as application/octet-stream', async () => {
    // Write a file with no dot in its name.
    await nodeFs.writeFile(`${assetsDir}/Makefile`, 'all: build');

    const fs = makeRealFs();

    const handler = createStaticAssetHandler({
      fs,
      assetsDir,
      assetUrlPrefix: '/assets/',
    });

    const mockResp = buildMockResponse();
    const ctx = buildMockCtx('/assets/Makefile', mockResp);

    await handler(ctx);

    expect(mockResp.status).toBe(200);
    expect(mockResp.headers.get('Content-Type')).toBe('application/octet-stream');
  });

  it('serves the same handler twice — second request reuses the cached canonical root', async () => {
    const fs = makeRealFs();
    const handler = createStaticAssetHandler({
      fs,
      assetsDir,
      assetUrlPrefix: '/assets/',
    });

    const first = buildMockResponse();
    await handler(buildMockCtx('/assets/app.js', first));
    expect(first.status).toBe(200);

    // Second request through the SAME handler: exercises the cached-realBase path.
    const second = buildMockResponse();
    await handler(buildMockCtx('/assets/style.css', second));
    expect(second.status).toBe(200);
    expect(second.headers.get('Content-Type')).toBe('text/css; charset=utf-8');
  });

  it('returns 404 for a symlink inside assets that points to a file OUTSIDE (realPath containment)', async () => {
    // A secret file outside the assets root, and a symlink inside it that
    // targets that secret. Lexical `..` checks cannot catch this; realPath can.
    const outsideDir = `${tmpDir}/outside`;
    await nodeFs.mkdir(outsideDir);
    await nodeFs.writeFile(`${outsideDir}/secret.txt`, 'leaked');
    await nodeFs.symlink(`${outsideDir}/secret.txt`, `${assetsDir}/leaked.txt`);

    const fs = makeRealFs();
    const handler = createStaticAssetHandler({
      fs,
      assetsDir,
      assetUrlPrefix: '/assets/',
    });

    const mockResp = buildMockResponse();
    const ctx = buildMockCtx('/assets/leaked.txt', mockResp);

    await handler(ctx);

    // Containment check resolves the symlink target outside assetsDir → 404,
    // and the secret is never read/sent.
    expect(mockResp.status).toBe(404);
    expect(mockResp.sentBody).toBeNull();
  });

  it('answers a real 304 to a conditional request and 200 with body otherwise', async () => {
    const fs = makeRealFs();
    const handler = createStaticAssetHandler({
      fs,
      assetsDir,
      assetUrlPrefix: '/assets/',
    });

    // First request: 200 with the real file's validators.
    const first = buildMockResponse();
    await handler(buildMockCtx('/assets/app.js', first));
    expect(first.status).toBe(200);
    const etag = first.headers.get('ETag');
    expect(etag).toBeDefined();
    expect(etag!.startsWith('"')).toBe(true); // strong: the real fs reports mtime
    expect(first.headers.get('Last-Modified')).toBeDefined();

    // Conditional request with the file's own ETag: a real 304, no body.
    const conditional = buildMockResponse();
    const headers = new Headers();
    headers.set('If-None-Match', etag!);
    await handler(buildMockCtx('/assets/app.js', conditional, headers));
    expect(conditional.status).toBe(304);
    expect(conditional.sentBody).toBeNull();
    expect(conditional.headers.get('ETag')).toBe(etag);

    // A non-matching validator: 200 with the body.
    const stale = buildMockResponse();
    const staleHeaders = new Headers();
    staleHeaders.set('If-None-Match', '"0-0"');
    await handler(buildMockCtx('/assets/app.js', stale, staleHeaders));
    expect(stale.status).toBe(200);
    expect(stale.sentBody).not.toBeNull();
  });
});
