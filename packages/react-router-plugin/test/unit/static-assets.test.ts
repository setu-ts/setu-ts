/**
 * Tests for the static asset handler.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { createStaticFileRoute } from '@setu-ts/common';
import type { IFileSystem, RouteHandler } from '@setu-ts/common';
import {
  createPublicFileHandler,
  createStaticAssetHandler,
} from '../../src/assets/static-assets.ts';
import { statFromRead } from '../fixtures/stat-from-read.ts';

describe('static-assets', () => {
  function routeFilesystem(fs: IFileSystem): IFileSystem {
    let wrapped: IFileSystem | undefined;
    createStaticFileRoute({
      fs,
      create(filesystem) {
        wrapped = filesystem;
        return () => Promise.resolve(undefined);
      },
      missing: () => undefined,
      notFound: (ctx) => ctx.response.status(404).send(),
      malformed: (ctx) => ctx.response.status(400).send(),
    });
    return wrapped!;
  }

  function primed(source: ReadableStream<Uint8Array>): Promise<ReadableStream<Uint8Array>> {
    return routeFilesystem({ readStream: () => Promise.resolve(source) } as unknown as IFileSystem)
      .readStream!('/file');
  }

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

  it('stats the file once, after containment, before reading it', async () => {
    // The validators come from that one stat. A file rewritten in place while
    // it is served is a deployment concern (replace build folders atomically),
    // not something a second stat could catch for a streamed file.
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
    expect(order).toEqual(['stat', 'readFile']);
  });

  it('returns 200 with correct Content-Type for .js file', async () => {
    const fileMap: Record<string, Uint8Array> = {};
    fileMap['/assets/app.js'] = new TextEncoder().encode('console.log(1)');
    const fs = statFromRead({
      readFile: (p: string) =>
        fileMap[p] ??
        (() => {
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        })(),
    } as unknown as IFileSystem);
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
    expect(mockResp.headers.get('Content-Type')).toBe('text/javascript; charset=utf-8');
    expect(mockResp.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
    expect(mockResp.sentBody).not.toBeNull();
  });

  it('sets Cache-Control immutable on successful CSS asset response', async () => {
    const fileMap: Record<string, Uint8Array> = {};
    fileMap['/assets/style.css'] = new TextEncoder().encode('body {}');
    const fs = statFromRead({
      readFile: (p: string) =>
        fileMap[p] ??
        (() => {
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        })(),
    } as unknown as IFileSystem);
    const handler = createStaticAssetHandler({
      fs,
      assetsDir: '/assets',
      assetUrlPrefix: '/assets/',
    });
    const mockResp = buildMockResponse();
    const ctx = buildMockCtx('/assets/style.css', mockResp);

    await handler(ctx);

    expect(mockResp.headers.get('Content-Type')).toBe('text/css; charset=utf-8');
    expect(mockResp.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
  });

  it('returns correct Content-Type per extension', async () => {
    const testCases: [string, string][] = [
      ['/assets/index.html', 'text/html; charset=utf-8'],
      ['/assets/data.json', 'application/json; charset=utf-8'],
      ['/assets/logo.svg', 'image/svg+xml'],
      ['/assets/font.woff2', 'font/woff2'],
      ['/assets/image.png', 'image/png'],
      ['/assets/unknown.xyz', 'application/octet-stream'],
    ];

    for (const [urlPath, expectedType] of testCases) {
      const fileMap: Record<string, Uint8Array> = {};
      const filePath = urlPath.replace('http://localhost', '');
      fileMap[filePath] = new TextEncoder().encode('test');
      const fs = statFromRead({
        readFile: (p: string) =>
          fileMap[p] ??
          (() => {
            throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
          })(),
      } as unknown as IFileSystem);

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
    const fs = statFromRead({
      readFile: () => {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
    } as unknown as IFileSystem);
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

  it('returns 500 when a file cannot be read', async () => {
    // A permission error, or a file removed between the stat and the read.
    const fs = {
      stat: () => Promise.resolve({ isFile: true, isDirectory: false, size: 5 }),
      readFile: () => Promise.reject(new Error('EACCES')),
    } as unknown as IFileSystem;
    const asset = createStaticAssetHandler({
      fs,
      assetsDir: '/assets',
      assetUrlPrefix: '/assets/',
    });
    const assetResp = buildMockResponse();
    await asset(buildMockCtx('/assets/locked.js', assetResp));
    expect(assetResp.status).toBe(500);

    const publicFile = createPublicFileHandler({ fs, assetsDir: '/client' });
    const publicResp = buildMockResponse();
    await publicFile(buildMockCtx('/locked.txt', publicResp));
    expect(publicResp.status).toBe(500);
  });

  it('lets an error that is not a read failure propagate, such as a throwing cacheControl', async () => {
    const fs = {
      stat: () => Promise.resolve({ isFile: true, isDirectory: false, size: 2 }),
      readFile: () => Promise.resolve(new Uint8Array(2)),
    } as unknown as IFileSystem;
    const publicFile = createPublicFileHandler({
      fs,
      assetsDir: '/client',
      cacheControl: () => {
        throw new Error('policy bug');
      },
    });
    await expect(publicFile(buildMockCtx('/a.txt', buildMockResponse()))).rejects.toThrow(
      'policy bug',
    );
  });

  it('treats a stream that fails to open as a miss, for a file above 1 MiB', async () => {
    const fs = {
      stat: () => Promise.resolve({ isFile: true, isDirectory: false, size: 2 * 1024 * 1024 }),
      readFile: () => Promise.reject(new Error('readFile must not be called')),
      readStream: () => Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })),
    } as unknown as IFileSystem;
    const asset = createStaticAssetHandler({
      fs,
      assetsDir: '/assets',
      assetUrlPrefix: '/assets/',
    });
    const assetResp = buildMockResponse();
    await asset(buildMockCtx('/assets/model.onnx', assetResp));
    expect(assetResp.status).toBe(404);
    const publicFile = createPublicFileHandler({ fs, assetsDir: '/client' });
    expect(await publicFile(buildMockCtx('/model.onnx', buildMockResponse()))).toBeUndefined();
  });

  it('calls the cache policy on the public file options', async () => {
    class Options {
      readonly assetsDir = '/client';
      readonly fs = {
        stat: () => Promise.resolve({ isFile: true, isDirectory: false, size: 2 }),
        readFile: () => Promise.resolve(new Uint8Array([1, 2])),
      } as unknown as IFileSystem;
      readonly #policy = 'no-cache';
      cacheControl(): Promise<string> {
        return Promise.resolve(this.#policy);
      }
    }
    const response = buildMockResponse();
    await createPublicFileHandler(new Options())(buildMockCtx('/robots.txt', response));
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-cache');
  });

  it('forwards filesystem methods with their receiver and preserves missing paths', async () => {
    const calls: string[] = [];
    class Fs {
      readonly #log = calls;
      readFile(): Promise<Uint8Array> {
        return Promise.reject(new Error('EIO'));
      }
      readStream(): Promise<ReadableStream<Uint8Array>> {
        return Promise.reject(new Error('EIO'));
      }
      realPath(path: string): Promise<string> {
        this.#log.push(`realPath ${path}`);
        return Promise.resolve(path);
      }
      writeFile(path: string): Promise<void> {
        this.#log.push(`writeFile ${path}`);
        return Promise.resolve();
      }
      stat(path: string): Promise<{ isFile: boolean; isDirectory: boolean; size: number }> {
        this.#log.push(`stat ${path}`);
        return Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
      }
      readdir(path: string): Promise<readonly string[]> {
        this.#log.push(`readdir ${path}`);
        return Promise.resolve([]);
      }
      mkdir(path: string): Promise<void> {
        this.#log.push(`mkdir ${path}`);
        return Promise.resolve();
      }
      rm(path: string): Promise<void> {
        this.#log.push(`rm ${path}`);
        return Promise.resolve();
      }
    }
    const fs = routeFilesystem(new Fs() as unknown as IFileSystem);
    await expect(fs.readFile('/a')).rejects.toThrow('Static file operation failed.');
    await expect(fs.readStream!('/a')).rejects.toThrow('Static file operation failed.');
    // An unreachable path keeps its code, so a handler still reads it as missing.
    await expect(fs.stat('/s')).rejects.toMatchObject({
      code: 'ENOENT',
      message: 'Static file operation failed.',
    });
    await fs.realPath!('/r');
    await fs.writeFile('/w', new Uint8Array());
    await fs.readdir('/d');
    await fs.mkdir('/m');
    await fs.rm('/x');
    expect(calls).toEqual([
      'stat /s',
      'realPath /r',
      'writeFile /w',
      'readdir /d',
      'mkdir /m',
      'rm /x',
    ]);
    expect(
      routeFilesystem({ stat: () => Promise.reject(new Error('x')) } as unknown as IFileSystem)
        .realPath,
    ).toBeUndefined();
  });

  it('returns 500 when opening a large file fails', async () => {
    // On Node and Bun the stream shows a failed open at its first read.
    const fs = {
      stat: () => Promise.resolve({ isFile: true, isDirectory: false, size: 2 * 1024 * 1024 }),
      readFile: () => Promise.reject(new Error('readFile must not be called')),
      readStream: () =>
        Promise.resolve(
          new ReadableStream<Uint8Array>({
            pull: () => Promise.reject(new Error('EACCES')),
          }),
        ),
    } as unknown as IFileSystem;
    const asset = createStaticAssetHandler({
      fs,
      assetsDir: '/assets',
      assetUrlPrefix: '/assets/',
    });
    const assetResp = buildMockResponse();
    await asset(buildMockCtx('/assets/model.onnx', assetResp));
    expect(assetResp.status).toBe(500);
    expect(assetResp.headers.has('ETag')).toBe(false);
    const publicFile = createPublicFileHandler({ fs, assetsDir: '/client' });
    const publicResp = buildMockResponse();
    await publicFile(buildMockCtx('/model.onnx', publicResp));
    expect(publicResp.status).toBe(500);
  });

  it('replays every chunk after the first read, and forwards cancel to the source', async () => {
    const chunks = [new Uint8Array([1]), new Uint8Array([2, 3])];
    let index = 0;
    const whole = await primed(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          const chunk = chunks[index++];
          if (chunk === undefined) controller.close();
          else controller.enqueue(chunk);
        },
      }),
    );
    const seen: number[] = [];
    for await (const chunk of whole as unknown as AsyncIterable<Uint8Array>) seen.push(...chunk);
    expect(seen).toEqual([1, 2, 3]);

    const empty = await primed(new ReadableStream<Uint8Array>({ start: (c) => c.close() }));
    expect((await empty.getReader().read()).done).toBe(true);

    let cancelled: unknown;
    const source = new ReadableStream<Uint8Array>({
      pull: (controller) => controller.enqueue(new Uint8Array([9])),
      cancel: (reason) => {
        cancelled = reason;
      },
    });
    await (await primed(source)).cancel('client left');
    expect(cancelled).toBe('client left');
  });

  it('serves from a frozen filesystem', async () => {
    const fs = Object.freeze({
      stat: () => Promise.resolve({ isFile: true, isDirectory: false, size: 2 }),
      readFile: () => Promise.resolve(new Uint8Array([104, 105])),
      realPath: (path: string) => Promise.resolve(path),
    }) as unknown as IFileSystem;
    const asset = createStaticAssetHandler({
      fs,
      assetsDir: '/assets',
      assetUrlPrefix: '/assets/',
    });
    const resp = buildMockResponse();
    await asset(buildMockCtx('/assets/a.js', resp));
    expect(resp.status).toBe(200);
    expect(Array.from(resp.sentBody ?? [])).toEqual([104, 105]);
  });

  it('streams a file above 1 MiB instead of reading it whole, on both handlers', async () => {
    const calls: string[] = [];
    const fs = {
      stat: () => Promise.resolve({ isFile: true, isDirectory: false, size: 2 * 1024 * 1024 }),
      readFile: () => {
        calls.push('readFile');
        return Promise.resolve(new Uint8Array(2 * 1024 * 1024));
      },
      readStream: () => {
        calls.push('readStream');
        return Promise.resolve(new ReadableStream<Uint8Array>({ start: (c) => c.close() }));
      },
    } as unknown as IFileSystem;
    const asset = createStaticAssetHandler({
      fs,
      assetsDir: '/assets',
      assetUrlPrefix: '/assets/',
    });
    await asset(buildMockCtx('/assets/model.onnx', buildMockResponse()));
    const publicFile = createPublicFileHandler({ fs, assetsDir: '/client' });
    expect(await publicFile(buildMockCtx('/model.onnx', buildMockResponse()))).toBeDefined();
    expect(calls).toEqual(['readStream', 'readStream']);
  });

  it('is a valid function (structural check)', () => {
    const fs = statFromRead({
      readFile: () => Promise.resolve(new Uint8Array()),
    } as unknown as IFileSystem);
    const handler = createStaticAssetHandler({
      fs,
      assetsDir: '/a',
      assetUrlPrefix: '/a/',
    });
    expect(typeof handler).toBe('function');
  });

  it('returns 400 on malformed decoded path', async () => {
    const fs = statFromRead({
      readFile: () => Promise.resolve(new TextEncoder().encode('ok')),
    } as unknown as IFileSystem);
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
    const fs = statFromRead({
      readFile: () => Promise.resolve(new TextEncoder().encode('ok')),
    } as unknown as IFileSystem);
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
    const fs = statFromRead({
      readFile: () => Promise.resolve(new TextEncoder().encode('ok')),
    } as unknown as IFileSystem);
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
    const fs = statFromRead({
      readFile: () => Promise.resolve(new TextEncoder().encode('ok')),
    } as unknown as IFileSystem);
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
    const fs = statFromRead({
      readFile: (p: string) =>
        fileMap[p] ??
        (() => {
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        })(),
    } as unknown as IFileSystem);
    const handler = createStaticAssetHandler({
      fs,
      assetsDir: '/assets',
      assetUrlPrefix: '/assets/',
    });
    const mockResp = buildMockResponse();
    const ctx = buildMockCtx('/assets/test.html', mockResp);

    await handler(ctx);

    expect(mockResp.status).toBe(200);
    expect(mockResp.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
  });

  describe('validators and 304', () => {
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
              : Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })),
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
      expect(statCalls).toEqual(['/assets/app-abc123.js']);
    });

    it('returns 500 when stat fails', async () => {
      // The stat decides the length and whether to stream, so without one the
      // file is not served; the same as a file that cannot be read.
      const fs = {
        stat: () => Promise.reject(new Error('stat failed')),
        readFile: () => Promise.resolve(new TextEncoder().encode('console.log(1)')),
      } as unknown as IFileSystem;
      const handler = createStaticAssetHandler({
        fs,
        assetsDir: '/assets',
        assetUrlPrefix: '/assets/',
      });
      const mockResp = buildMockResponse();
      await handler(buildMockCtx('/assets/app-abc123.js', mockResp));
      expect(mockResp.status).toBe(500);
      expect(mockResp.headers.get('ETag')).toBeUndefined();
      const publicFile = createPublicFileHandler({ fs, assetsDir: '/client' });
      const publicResp = buildMockResponse();
      await publicFile(buildMockCtx('/robots.txt', publicResp));
      expect(publicResp.status).toBe(500);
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
            p === '/root/robots.txt'
              ? Promise.resolve(bytes)
              : Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })),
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
