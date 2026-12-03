/**
 * Tests for the static asset handler.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { IFileSystem, RouteHandler } from '@setu-ts/common';
import {
  createPublicFileHandler,
  createStaticAssetHandler,
} from '../../src/assets/static-assets.ts';

describe('static-assets', () => {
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
            // Not used — Set-Cookie goes through appendHeader.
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

  it('stats the file before reading it, both after containment', async () => {
    // The reader stats, reads, then stats again (M143l §3.10): the validators
    // come from the stat, and are trusted only when the file did not change
    // across the read. A failed stat does NOT skip the read.
    const order: string[] = [];
    const fs = {
      stat: (_p: string) => {
        order.push('stat');
        return Promise.resolve({
          isFile: true,
          isDirectory: false,
          size: 16,
          mtime: new Date(0),
        });
      },
      readFile: (_p: string) => {
        order.push('readFile');
        return Promise.resolve(new TextEncoder().encode('console.log(1)'));
      },
    } as unknown as IFileSystem;
    const handler = createStaticAssetHandler({
      fs,
      assetsDir: '/assets',
      assetUrlPrefix: '/assets/',
    });
    const mockResp = buildMockResponse();
    const ctx = buildMockCtx('/assets/app.js', mockResp);
    await handler(ctx);
    expect(order).toEqual(['stat', 'readFile', 'stat']);
  });

  it('returns 200 with correct Content-Type for .js file', async () => {
    const fileMap: Record<string, Uint8Array> = {};
    fileMap['/assets/app.js'] = new TextEncoder().encode('console.log(1)');
    const fs = {
      readFile: (p: string) =>
        fileMap[p] ??
        (() => {
          throw new Error('ENOENT');
        })(),
    } as unknown as IFileSystem;
    const handler = createStaticAssetHandler({
      fs,
      assetsDir: '/assets',
      assetUrlPrefix: '/assets/',
    });
    const mockResp = buildMockResponse();
    const ctx = buildMockCtx('/assets/app.js', mockResp);
    const result = await handler(ctx);

    expect(result).toEqual(mockResp.result);
    expect(mockResp.status).toBe(200);
    expect(mockResp.headers.get('Content-Type')).toBe('text/javascript');
    expect(mockResp.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
    expect(mockResp.sentBody).not.toBeNull();
  });

  it('sets Cache-Control immutable on successful CSS asset response', async () => {
    const fileMap: Record<string, Uint8Array> = {};
    fileMap['/assets/style.css'] = new TextEncoder().encode('body {}');
    const fs = {
      readFile: (p: string) =>
        fileMap[p] ??
        (() => {
          throw new Error('ENOENT');
        })(),
    } as unknown as IFileSystem;
    const handler = createStaticAssetHandler({
      fs,
      assetsDir: '/assets',
      assetUrlPrefix: '/assets/',
    });
    const mockResp = buildMockResponse();
    const ctx = buildMockCtx('/assets/style.css', mockResp);

    await handler(ctx);

    expect(mockResp.headers.get('Content-Type')).toBe('text/css');
    expect(mockResp.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
  });

  it('returns correct Content-Type per extension', async () => {
    const testCases: [string, string][] = [
      ['/assets/index.html', 'text/html'],
      ['/assets/data.json', 'application/json'],
      ['/assets/logo.svg', 'image/svg+xml'],
      ['/assets/font.woff2', 'font/woff2'],
      ['/assets/image.png', 'image/png'],
      ['/assets/unknown.xyz', 'application/octet-stream'],
    ];

    for (const [urlPath, expectedType] of testCases) {
      const fileMap: Record<string, Uint8Array> = {};
      const filePath = urlPath.replace('http://localhost', '');
      fileMap[filePath] = new TextEncoder().encode('test');
      const fs = {
        readFile: (p: string) =>
          fileMap[p] ??
          (() => {
            throw new Error('ENOENT');
          })(),
      } as unknown as IFileSystem;

      const handler = createStaticAssetHandler({
        fs,
        assetsDir: '/assets',
        assetUrlPrefix: '/assets/',
      });
      const mockResp = buildMockResponse();
      const ctx = buildMockCtx(urlPath, mockResp);

      await handler(ctx);

      expect(mockResp.headers.get('Content-Type'), `contentType for ${urlPath}`).toBe(expectedType);
    }
  });

  it('returns 404 when file is missing (readFile rejects)', async () => {
    const fs = {
      readFile: () => {
        throw new Error('ENOENT');
      },
    } as unknown as IFileSystem;
    const handler = createStaticAssetHandler({
      fs,
      assetsDir: '/assets',
      assetUrlPrefix: '/assets/',
    });
    const mockResp = buildMockResponse();
    const ctx = buildMockCtx('/assets/missing.txt', mockResp);

    await handler(ctx);

    expect(mockResp.status).toBe(404);
  });

  it('is a valid function (structural check)', () => {
    const fs = { readFile: () => Promise.resolve(new Uint8Array()) } as unknown as IFileSystem;
    const handler = createStaticAssetHandler({
      fs,
      assetsDir: '/a',
      assetUrlPrefix: '/a/',
    });
    expect(typeof handler).toBe('function');
  });

  it('returns 400 on malformed decoded path', async () => {
    const fs = {
      readFile: () => Promise.resolve(new TextEncoder().encode('ok')),
    } as unknown as IFileSystem;
    const handler = createStaticAssetHandler({
      fs,
      assetsDir: '/assets',
      assetUrlPrefix: '/assets/',
    });
    const mockResp = buildMockResponse();
    // Path with invalid URI encoding
    const ctx = buildMockCtx('/assets/%ZZbroken', mockResp);

    await handler(ctx);

    expect(mockResp.status).toBe(400);
  });

  it('returns 404 for empty relative path after stripping prefix', async () => {
    const fs = {
      readFile: () => Promise.resolve(new TextEncoder().encode('ok')),
    } as unknown as IFileSystem;
    const handler = createStaticAssetHandler({
      fs,
      assetsDir: '/assets',
      assetUrlPrefix: '/assets/',
    });
    const mockResp = buildMockResponse();
    const ctx = buildMockCtx('/assets/', mockResp);

    await handler(ctx);

    expect(mockResp.status).toBe(404);
  });

  it('returns 404 for path containing .. traversal (string check)', async () => {
    const fs = {
      readFile: () => Promise.resolve(new TextEncoder().encode('ok')),
    } as unknown as IFileSystem;
    const handler = createStaticAssetHandler({
      fs,
      assetsDir: '/assets',
      assetUrlPrefix: '/assets/',
    });
    const mockResp = buildMockResponse();
    const ctx = buildMockCtx('/assets/../../etc/passwd', mockResp);

    await handler(ctx);

    expect(mockResp.status).toBe(404);
  });

  it('returns 404 for path with multiple .. traversal (string containment check)', async () => {
    const fs = {
      readFile: () => Promise.resolve(new TextEncoder().encode('ok')),
    } as unknown as IFileSystem;
    const handler = createStaticAssetHandler({
      fs,
      assetsDir: '/assets',
      assetUrlPrefix: '/assets/',
    });
    const mockResp = buildMockResponse();
    // Requests containing `..` are rejected by the traversal guard before any
    // filesystem read — this verifies that early-exit path.
    const ctx = buildMockCtx('/assets/../../../etc/hostname', mockResp);

    await handler(ctx);

    expect(mockResp.status).toBe(404);
  });

  it('serves known file when fs returns content', async () => {
    const fileMap: Record<string, Uint8Array> = {};
    fileMap['/assets/test.html'] = new TextEncoder().encode('<html></html>');
    const fs = {
      readFile: (p: string) =>
        fileMap[p] ??
        (() => {
          throw new Error('ENOENT');
        })(),
    } as unknown as IFileSystem;
    const handler = createStaticAssetHandler({
      fs,
      assetsDir: '/assets',
      assetUrlPrefix: '/assets/',
    });
    const mockResp = buildMockResponse();
    const ctx = buildMockCtx('/assets/test.html', mockResp);

    await handler(ctx);

    expect(mockResp.status).toBe(200);
    expect(mockResp.headers.get('Content-Type')).toBe('text/html');
  });

  describe('validators and 304 (M143l §3.10)', () => {
    function buildStatFs(
      bytes: Uint8Array,
      stat: { size: number; mtime?: Date },
    ): { fs: IFileSystem; statCalls: string[] } {
      const statCalls: string[] = [];
      return {
        fs: {
          readFile: (p: string) =>
            p === '/assets/app-abc123.js'
              ? Promise.resolve(bytes)
              : Promise.reject(new Error('ENOENT')),
          stat: (p: string) => {
            statCalls.push(p);
            return Promise.resolve({
              isFile: true,
              isDirectory: false,
              size: stat.size,
              ...(stat.mtime === undefined ? {} : { mtime: stat.mtime }),
            });
          },
        } as unknown as IFileSystem,
        statCalls,
      };
    }

    it('a hashed asset sets ETag and Last-Modified (strong, with mtime) and keeps immutable', async () => {
      const mtime = new Date('Sun, 01 Nov 2026 00:00:00 GMT');
      const { fs, statCalls } = buildStatFs(new TextEncoder().encode('console.log(1)'), {
        size: 14,
        mtime,
      });
      const handler = createStaticAssetHandler({
        fs,
        assetsDir: '/assets',
        assetUrlPrefix: '/assets/',
      });
      const mockResp = buildMockResponse();
      const ctx = buildMockCtx('/assets/app-abc123.js', mockResp);

      await handler(ctx);

      expect(mockResp.status).toBe(200);
      expect(mockResp.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
      expect(mockResp.headers.get('ETag')).toBe('"14-1793491200000"');
      expect(mockResp.headers.get('Last-Modified')).toBe(mtime.toUTCString());
      expect(statCalls).toEqual(['/assets/app-abc123.js', '/assets/app-abc123.js']);
    });

    it('a failed stat serves the file 200 with no validators', async () => {
      // The fake fs's `stat` throws (a minimal fs without `stat`): the file
      // is still served, with no ETag and no Last-Modified, since there is no
      // stat to build a validator from.
      const bytes = new TextEncoder().encode('console.log(1)');
      const fs = {
        stat: () => Promise.reject(new Error('stat failed')),
        readFile: () => Promise.resolve(bytes),
      } as unknown as IFileSystem;
      const handler = createStaticAssetHandler({
        fs,
        assetsDir: '/assets',
        assetUrlPrefix: '/assets/',
      });
      const mockResp = buildMockResponse();
      const ctx = buildMockCtx('/assets/app-abc123.js', mockResp);

      await handler(ctx);

      expect(mockResp.status).toBe(200);
      expect(mockResp.headers.get('ETag')).toBeUndefined();
      expect(mockResp.headers.get('Last-Modified')).toBeUndefined();

      // A different file served the same way also carries no validator.
      const longer = new TextEncoder().encode('console.log(1) — a longer file');
      const fs2 = {
        stat: () => Promise.reject(new Error('stat failed')),
        readFile: () => Promise.resolve(longer),
      } as unknown as IFileSystem;
      const handler2 = createStaticAssetHandler({
        fs: fs2,
        assetsDir: '/assets',
        assetUrlPrefix: '/assets/',
      });
      const mockResp2 = buildMockResponse();
      await handler2(buildMockCtx('/assets/app-abc123.js', mockResp2));

      expect(mockResp2.status).toBe(200);
      expect(mockResp2.headers.get('ETag')).toBeUndefined();
    });

    it('a stat whose size disagrees with the bytes read sends no validators (file rewritten in between)', async () => {
      const bytes = new TextEncoder().encode('console.log(2) // rewritten');
      const fs = {
        stat: () =>
          Promise.resolve({ isFile: true, isDirectory: false, size: 14, mtime: new Date(0) }),
        readFile: () => Promise.resolve(bytes),
      } as unknown as IFileSystem;
      const handler = createStaticAssetHandler({
        fs,
        assetsDir: '/assets',
        assetUrlPrefix: '/assets/',
      });
      const mockResp = buildMockResponse();
      await handler(buildMockCtx('/assets/app-abc123.js', mockResp));
      expect(mockResp.status).toBe(200);
      expect(mockResp.headers.get('ETag')).toBeUndefined();
      expect(mockResp.headers.get('Last-Modified')).toBeUndefined();
    });

    it('a same-size rewrite during the read (a new mtime on the second stat) sends no validators and no 304', async () => {
      const bytes = new TextEncoder().encode('console.log(1)');
      let calls = 0;
      const fs = {
        stat: () => {
          calls += 1;
          return Promise.resolve({
            isFile: true,
            isDirectory: false,
            size: bytes.length,
            mtime: new Date(calls === 1 ? 1_000 : 2_000),
          });
        },
        readFile: () => Promise.resolve(bytes),
      } as unknown as IFileSystem;
      const handler = createStaticAssetHandler({
        fs,
        assetsDir: '/assets',
        assetUrlPrefix: '/assets/',
      });
      const mockResp = buildMockResponse();
      // The validator the FIRST stat would have produced: still a 200.
      const ctx = buildMockCtx(
        '/assets/app-abc123.js',
        mockResp,
        new Headers({ 'If-None-Match': `"${bytes.length}-1000"` }),
      );
      await handler(ctx);
      expect(mockResp.status).toBe(200);
      expect(mockResp.headers.get('ETag')).toBeUndefined();
      expect(mockResp.headers.get('Last-Modified')).toBeUndefined();
    });

    it.each([
      ['the second stat fails', (call: number) => (call === 1 ? 'ok' : 'throw')],
      ['the size changes while the mtime stays', (call: number) => (call === 1 ? 'ok' : 'grown')],
    ] as const)('sends no validators when %s', async (_label, second) => {
      const bytes = new TextEncoder().encode('console.log(1)');
      let calls = 0;
      const fs = {
        stat: () => {
          calls += 1;
          const mode = second(calls);
          if (mode === 'throw') return Promise.reject(new Error('gone'));
          return Promise.resolve({
            isFile: true,
            isDirectory: false,
            size: mode === 'grown' ? bytes.length + 1 : bytes.length,
            mtime: new Date(1_000),
          });
        },
        readFile: () => Promise.resolve(bytes),
      } as unknown as IFileSystem;
      const handler = createStaticAssetHandler({
        fs,
        assetsDir: '/assets',
        assetUrlPrefix: '/assets/',
      });
      const mockResp = buildMockResponse();
      await handler(buildMockCtx('/assets/app-abc123.js', mockResp));
      expect(mockResp.status).toBe(200);
      expect(mockResp.headers.get('ETag')).toBeUndefined();
      expect(mockResp.headers.get('Last-Modified')).toBeUndefined();
    });

    it('a hashed asset without mtime sends no validators', async () => {
      const { fs } = buildStatFs(new TextEncoder().encode('console.log(1)'), { size: 14 });
      const handler = createStaticAssetHandler({
        fs,
        assetsDir: '/assets',
        assetUrlPrefix: '/assets/',
      });
      const mockResp = buildMockResponse();
      const ctx = buildMockCtx('/assets/app-abc123.js', mockResp);

      await handler(ctx);

      expect(mockResp.status).toBe(200);
      expect(mockResp.headers.get('ETag')).toBeUndefined();
      expect(mockResp.headers.get('Last-Modified')).toBeUndefined();
    });

    it('a matching If-None-Match answers 304 with validators, no body', async () => {
      const mtime = new Date('Sun, 01 Nov 2026 00:00:00 GMT');
      const { fs } = buildStatFs(new TextEncoder().encode('console.log(1)'), {
        size: 14,
        mtime,
      });
      const handler = createStaticAssetHandler({
        fs,
        assetsDir: '/assets',
        assetUrlPrefix: '/assets/',
      });
      const mockResp = buildMockResponse();
      const headers = new Headers();
      headers.set('If-None-Match', '"14-1793491200000"');
      const ctx = buildMockCtx('/assets/app-abc123.js', mockResp, headers);

      await handler(ctx);

      expect(mockResp.status).toBe(304);
      expect(mockResp.sentBody).toBeNull();
      expect(mockResp.headers.get('ETag')).toBe('"14-1793491200000"');
      expect(mockResp.headers.get('Last-Modified')).toBe(mtime.toUTCString());
      expect(mockResp.headers.has('Cache-Control')).toBe(true);
    });

    it('a matching If-Modified-Since (no If-None-Match) answers 304', async () => {
      const mtime = new Date('Sun, 01 Nov 2026 00:00:00 GMT');
      const { fs } = buildStatFs(new TextEncoder().encode('console.log(1)'), {
        size: 14,
        mtime,
      });
      const handler = createStaticAssetHandler({
        fs,
        assetsDir: '/assets',
        assetUrlPrefix: '/assets/',
      });
      const mockResp = buildMockResponse();
      const headers = new Headers();
      headers.set('If-Modified-Since', 'Sun, 01 Nov 2026 00:00:00 GMT');
      const ctx = buildMockCtx('/assets/app-abc123.js', mockResp, headers);

      await handler(ctx);

      expect(mockResp.status).toBe(304);
      expect(mockResp.sentBody).toBeNull();
      expect(mockResp.headers.get('ETag')).toBe('"14-1793491200000"');
    });

    it('an ISO If-Modified-Since is not an HTTP-date and is ignored (RFC 9110 §13.1.3)', async () => {
      const mtime = new Date('Sun, 01 Nov 2026 00:00:00 GMT');
      const { fs } = buildStatFs(new TextEncoder().encode('console.log(1)'), {
        size: 14,
        mtime,
      });
      const handler = createStaticAssetHandler({
        fs,
        assetsDir: '/assets',
        assetUrlPrefix: '/assets/',
      });
      const mockResp = buildMockResponse();
      const headers = new Headers();
      headers.set('If-Modified-Since', '2026-11-01T00:00:00Z');
      const ctx = buildMockCtx('/assets/app-abc123.js', mockResp, headers);

      await handler(ctx);

      expect(mockResp.status).toBe(200);
      expect(mockResp.sentBody).not.toBeNull();
    });

    it('a non-matching If-None-Match answers 200 with the body', async () => {
      const { fs } = buildStatFs(new TextEncoder().encode('console.log(1)'), {
        size: 14,
        mtime: new Date('Sun, 01 Nov 2026 00:00:00 GMT'),
      });
      const handler = createStaticAssetHandler({
        fs,
        assetsDir: '/assets',
        assetUrlPrefix: '/assets/',
      });
      const mockResp = buildMockResponse();
      const headers = new Headers();
      headers.set('If-None-Match', '"13-1793491200000"');
      const ctx = buildMockCtx('/assets/app-abc123.js', mockResp, headers);

      await handler(ctx);

      expect(mockResp.status).toBe(200);
      expect(mockResp.sentBody).not.toBeNull();
    });

    it('If-None-Match wins over a stale If-Modified-Since (weak comparison)', async () => {
      const mtime = new Date('Sun, 01 Nov 2026 00:00:00 GMT');
      const { fs } = buildStatFs(new TextEncoder().encode('console.log(1)'), {
        size: 14,
        mtime,
      });
      const handler = createStaticAssetHandler({
        fs,
        assetsDir: '/assets',
        assetUrlPrefix: '/assets/',
      });
      const mockResp = buildMockResponse();
      const headers = new Headers();
      // A stale IMS alone would 304; the matching INM must decide the outcome.
      headers.set('If-None-Match', 'W/"14-1793491200000"');
      headers.set('If-Modified-Since', 'Wed, 01 Jan 2020 00:00:00 GMT');
      const ctx = buildMockCtx('/assets/app-abc123.js', mockResp, headers);

      await handler(ctx);

      expect(mockResp.status).toBe(304);
      expect(mockResp.sentBody).toBeNull();
    });

    describe('public files (createPublicFileHandler)', () => {
      function buildPublicFs(bytes: Uint8Array, stat: { size: number; mtime?: Date }): IFileSystem {
        return {
          readFile: (p: string) =>
            p === '/root/robots.txt' ? Promise.resolve(bytes) : Promise.reject(new Error('ENOENT')),
          stat: (_p: string) =>
            Promise.resolve({
              isFile: true,
              isDirectory: false,
              size: stat.size,
              ...(stat.mtime === undefined ? {} : { mtime: stat.mtime }),
            }),
        } as unknown as IFileSystem;
      }

      it('a public file sets ETag and Last-Modified with must-revalidate', async () => {
        const mtime = new Date('Sun, 01 Nov 2026 00:00:00 GMT');
        const fs = buildPublicFs(new TextEncoder().encode('User-agent: *'), {
          size: 13,
          mtime,
        });
        const handler = createPublicFileHandler({ fs, assetsDir: '/root' });
        const mockResp = buildMockResponse();
        const ctx = buildMockCtx('/robots.txt', mockResp);

        const result = await handler(ctx);

        expect(result).toEqual(mockResp.result);
        expect(mockResp.status).toBe(200);
        expect(mockResp.headers.get('Cache-Control')).toBe('public, max-age=0, must-revalidate');
        expect(mockResp.headers.get('ETag')).toBe('"13-1793491200000"');
        expect(mockResp.headers.get('Last-Modified')).toBe(mtime.toUTCString());
      });

      it('a matching If-None-Match answers 304 with validators and no body', async () => {
        const mtime = new Date('Sun, 01 Nov 2026 00:00:00 GMT');
        const fs = buildPublicFs(new TextEncoder().encode('User-agent: *'), {
          size: 13,
          mtime,
        });
        const handler = createPublicFileHandler({ fs, assetsDir: '/root' });
        const mockResp = buildMockResponse();
        const headers = new Headers();
        headers.set('If-None-Match', '"13-1793491200000"');
        const ctx = buildMockCtx('/robots.txt', mockResp, headers);

        const result = await handler(ctx);

        expect(result).toEqual(mockResp.result);
        expect(mockResp.status).toBe(304);
        expect(mockResp.sentBody).toBeNull();
        expect(mockResp.headers.get('Cache-Control')).toBe('public, max-age=0, must-revalidate');
        expect(mockResp.headers.get('ETag')).toBe('"13-1793491200000"');
        expect(mockResp.headers.get('Last-Modified')).toBe(mtime.toUTCString());
      });

      it('a matching If-Modified-Since answers 304; a non-matching request answers 200', async () => {
        const mtime = new Date('Sun, 01 Nov 2026 00:00:00 GMT');
        const fs = buildPublicFs(new TextEncoder().encode('User-agent: *'), {
          size: 13,
          mtime,
        });
        const handler = createPublicFileHandler({ fs, assetsDir: '/root' });

        const since = buildMockResponse();
        const sinceHeaders = new Headers();
        sinceHeaders.set('If-Modified-Since', 'Sun, 01 Nov 2026 00:00:00 GMT');
        await handler(buildMockCtx('/robots.txt', since, sinceHeaders));
        expect(since.status).toBe(304);
        expect(since.sentBody).toBeNull();

        const fresh = buildMockResponse();
        const freshHeaders = new Headers();
        freshHeaders.set('If-Modified-Since', 'Wed, 01 Jan 2020 00:00:00 GMT');
        await handler(buildMockCtx('/robots.txt', fresh, freshHeaders));
        expect(fresh.status).toBe(200);
        expect(fresh.sentBody).not.toBeNull();
      });

      it('a public file without mtime sends no validators', async () => {
        const fs = buildPublicFs(new TextEncoder().encode('User-agent: *'), { size: 13 });
        const handler = createPublicFileHandler({ fs, assetsDir: '/root' });
        const mockResp = buildMockResponse();
        const ctx = buildMockCtx('/robots.txt', mockResp);

        await handler(ctx);

        expect(mockResp.status).toBe(200);
        expect(mockResp.headers.get('ETag')).toBeUndefined();
        expect(mockResp.headers.get('Last-Modified')).toBeUndefined();
      });

      it('a miss still falls through (undefined) when the file is absent', async () => {
        const fs = buildPublicFs(new Uint8Array(), { size: 0 });
        const handler = createPublicFileHandler({ fs, assetsDir: '/root' });
        const mockResp = buildMockResponse();
        const ctx = buildMockCtx('/missing.txt', mockResp);

        const result = await handler(ctx);

        expect(result).toBeUndefined();
      });
    });
  });
});
