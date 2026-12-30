import { beforeEach, describe, expect, it } from 'vitest';
import { createStaticHandler, normalizePrefix } from '../../src/handler/static-handler.ts';
import type { RouteHandler } from '@setu-ts/common';

describe('normalizePrefix', () => {
  it('should normalize default prefix', () => {
    expect(normalizePrefix('/')).toBe('/');
  });

  it('should normalize prefix without leading slash', () => {
    expect(normalizePrefix('assets')).toBe('/assets');
  });

  it('should normalize prefix with trailing slash', () => {
    expect(normalizePrefix('/assets/')).toBe('/assets');
  });

  it('should normalize prefix with multiple slashes', () => {
    expect(normalizePrefix('///assets///')).toBe('/assets');
  });
});

describe('createStaticHandler', () => {
  let fs: ReturnType<typeof createFakeFs>;
  let ctx: ReturnType<typeof createFakeCtx>;

  function createFakeFs() {
    return {
      files: new Map<string, Uint8Array>(),
      dirs: new Set<string>(),
      stats: new Map<
        string,
        { isFile: boolean; isDirectory: boolean; size: number; mtime?: Date }
      >(),
      realPath: (path: string) => Promise.resolve(path),
      readFile: (path: string) => {
        const data = fs.files.get(path);
        if (!data) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        return Promise.resolve(data);
      },
      stat: (path: string) => {
        const stat = fs.stats.get(path);
        if (!stat) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        return Promise.resolve(stat);
      },
      writeFile: (path: string, data: Uint8Array) => {
        fs.files.set(path, data);
        fs.stats.set(path, { isFile: true, isDirectory: false, size: data.length });
        return Promise.resolve();
      },
      mkdir: (path: string) => {
        fs.dirs.add(path);
        fs.stats.set(path, { isFile: false, isDirectory: true, size: 0 });
        return Promise.resolve();
      },
      readdir: (path: string) => {
        const entries: string[] = [];
        for (const [key] of fs.stats) {
          if (key.startsWith(path + '/')) {
            entries.push(key.slice(path.length + 1).split('/')[0]);
          }
        }
        return Promise.resolve(entries);
      },
      rm: () => Promise.resolve(),
    };
  }

  function createFakeCtx(method = 'GET', headers: Record<string, string> = {}) {
    return {
      id: 'test-id',
      services: { get: () => {} },
      params: {},
      query: new URLSearchParams(),
      state: new Map<string, unknown>(),
      startTime: [0, 0] as [number, number],
      signal: new AbortController().signal,
      request: {
        path: '/',
        method,
        headers: new Headers(headers),
        url: 'http://localhost/',
        json: () => Promise.resolve({}),
        text: () => Promise.resolve(''),
        bytes: () => Promise.resolve(new Uint8Array()),
      },
      response: {
        _status: 200,
        _headers: new Map<string, string>(),
        _body: null as Uint8Array | ReadableStream<Uint8Array> | null,
        status(code: number) {
          this._status = code;
          return this;
        },
        header(name: string, value: string) {
          this._headers.set(name, value);
          return this;
        },
        appendHeader(name: string, value: string) {
          const existing = this._headers.get(name);
          this._headers.set(name, existing === undefined ? value : `${existing}, ${value}`);
          return this;
        },
        send(body?: Uint8Array | ReadableStream<Uint8Array>) {
          this._body = body ?? new Uint8Array();
          return this;
        },
        json(body: unknown) {
          this._headers.set('Content-Type', 'application/json');
          this._body = new TextEncoder().encode(JSON.stringify(body));
          return this;
        },
        stream(body: ReadableStream<Uint8Array>) {
          this._body = body;
          return this;
        },
        snapshot() {
          return { headers: new Headers([...this._headers]) };
        },
        getSnapshot() {
          return {
            status: this._status,
            headers: Object.fromEntries(this._headers),
            body: this._body,
          };
        },
      },
    };
  }

  beforeEach(() => {
    fs = createFakeFs();
    ctx = createFakeCtx();
  });

  it('should return 200 with body for a valid file', async () => {
    const content = new TextEncoder().encode('hello world');
    await fs.writeFile('/root/test.txt', content);

    const handler = createStaticHandler({
      fs,
      root: '/root',
      urlPrefix: '/',
      index: 'index.html',
    }) as RouteHandler;

    ctx.request.path = '/test.txt';
    const result = await handler(ctx as never);

    expect(result).toBeDefined();
    expect(ctx.response._status).toBe(200);
    expect(ctx.response._headers.get('Content-Type')).toBe('text/plain; charset=utf-8');
  });

  it('should return 404 for a missing file', async () => {
    const handler = createStaticHandler({
      fs,
      root: '/root',
      urlPrefix: '/',
      index: 'index.html',
    }) as RouteHandler;

    ctx.request.path = '/missing.txt';
    await handler(ctx as never);

    expect(ctx.response._status).toBe(404);
    expect(JSON.parse(new TextDecoder().decode(ctx.response._body as Uint8Array))).toEqual({
      error: 'Not Found',
    });
  });

  it('should return 404 for path traversal', async () => {
    await fs.writeFile('/root/test.txt', new TextEncoder().encode('hello'));

    const handler = createStaticHandler({
      fs,
      root: '/root',
      urlPrefix: '/',
      index: 'index.html',
    }) as RouteHandler;

    ctx.request.path = '/../etc/passwd';
    await handler(ctx as never);

    expect(ctx.response._status).toBe(404);
    expect(JSON.parse(new TextDecoder().decode(ctx.response._body as Uint8Array))).toEqual({
      error: 'Not Found',
    });
  });

  it('should return 416 for an unsatisfiable range', async () => {
    const content = new TextEncoder().encode('hello world');
    await fs.writeFile('/root/test.txt', content);

    const handler = createStaticHandler({
      fs,
      root: '/root',
      urlPrefix: '/',
      index: 'index.html',
    }) as RouteHandler;

    ctx.request.path = '/test.txt';
    ctx.request.headers.set('Range', 'bytes=1000-2000');
    const result = await handler(ctx as never);

    expect(result).toBeDefined();
    expect(ctx.response._status).toBe(416);
    expect(ctx.response._headers.get('Content-Range')).toContain('*/11');
  });

  it('should stream a range when the file exceeds maxBufferBytes', async () => {
    const largeContent = new Uint8Array(Array.from({ length: 2_000_000 }, (_, i) => i % 256));
    await fs.writeFile('/root/large.bin', largeContent);

    const handler = createStaticHandler({
      fs: {
        ...fs,
        readStream: async (path: string, options?: { start?: number; end?: number }) => {
          await Promise.resolve();
          const data = fs.files.get(path)!;
          const start = options?.start ?? 0;
          const end = options?.end !== undefined ? options.end : data.length - 1;
          const slice = data.subarray(start, end + 1);
          return new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.enqueue(slice);
              controller.close();
            },
          });
        },
      },
      root: '/root',
      urlPrefix: '/',
      index: 'index.html',
      maxBufferBytes: 1_048_576,
    }) as RouteHandler;

    ctx.request.path = '/large.bin';
    ctx.request.headers.set('Range', 'bytes=0-99');
    const result = await handler(ctx as never);

    expect(result).toBeDefined();
    expect(ctx.response._status).toBe(206);
    expect(ctx.response._headers.get('Content-Range')).toBe('bytes 0-99/2000000');
    expect(ctx.response._headers.get('Content-Length')).toBe('100');
  });

  it('should return HEAD with empty body but same headers', async () => {
    const content = new TextEncoder().encode('hello world');
    await fs.writeFile('/root/test.txt', content);

    const handler = createStaticHandler({
      fs,
      root: '/root',
      urlPrefix: '/',
      index: 'index.html',
    }) as RouteHandler;

    ctx.request.path = '/test.txt';
    ctx.request.method = 'HEAD';
    const result = await handler(ctx as never);

    expect(result).toBeDefined();
    expect(ctx.response._status).toBe(200);
    expect(ctx.response._body).toEqual(new Uint8Array());
    expect(ctx.response._headers.get('Content-Length')).toBe('11');
  });

  it('should send no ETag and not honour a size-only tag when the stat has no mtime', async () => {
    const content = new TextEncoder().encode('hello world');
    await fs.writeFile('/root/test.txt', content);

    const handler = createStaticHandler({
      fs,
      root: '/root',
      urlPrefix: '/',
      index: 'index.html',
    }) as RouteHandler;

    ctx.request.path = '/test.txt';
    // The fake fs sets no mtime: a size-only tag could match a different
    // same-size version, so none is sent and a guessed one is not honoured.
    ctx.request.headers.set('If-None-Match', 'W/"11"');
    const result = await handler(ctx as never);

    expect(result).toBeDefined();
    expect(ctx.response._status).toBe(200);
    expect(ctx.response._headers.has('ETag')).toBe(false);
  });

  it('should return 200 when range header is multi-range (comma)', async () => {
    const content = new TextEncoder().encode('hello world');
    await fs.writeFile('/root/test.txt', content);

    const handler = createStaticHandler({
      fs,
      root: '/root',
      urlPrefix: '/',
      index: 'index.html',
    }) as RouteHandler;

    ctx.request.path = '/test.txt';
    ctx.request.headers.set('Range', 'bytes=0-4, 6-10');
    const result = await handler(ctx as never);

    expect(result).toBeDefined();
    expect(ctx.response._status).toBe(200);
  });

  it('should return 206 for a valid range request', async () => {
    const content = new TextEncoder().encode('hello world');
    await fs.writeFile('/root/test.txt', content);

    const handler = createStaticHandler({
      fs,
      root: '/root',
      urlPrefix: '/',
      index: 'index.html',
    }) as RouteHandler;

    ctx.request.path = '/test.txt';
    ctx.request.headers.set('Range', 'bytes=0-4');
    const result = await handler(ctx as never);

    expect(result).toBeDefined();
    expect(ctx.response._status).toBe(206);
    expect(ctx.response._headers.get('Content-Range')).toContain('0-4');
    expect(ctx.response._headers.get('Accept-Ranges')).toBe('bytes');
  });

  it.each([
    ['200', {}, 200],
    ['206', { Range: 'bytes=0-4' }, 206],
    ['416', { Range: 'bytes=1000-2000' }, 416],
    ['304', { 'If-None-Match': 'W/"11-0"' }, 304],
  ] as const)(
    'keeps a Vary: Origin set earlier in the chain beside Accept-Encoding on the %s path',
    async (_label, headers, status) => {
      await fs.writeFile('/root/test.txt', new TextEncoder().encode('hello world'));
      // Validators need an mtime; this one makes the ETag "11-0".
      fs.stats.set('/root/test.txt', {
        isFile: true,
        isDirectory: false,
        size: 11,
        mtime: new Date(0),
      });
      const handler = createStaticHandler({
        fs,
        root: '/root',
        urlPrefix: '/',
        index: 'index.html',
      }) as RouteHandler;

      ctx.request.path = '/test.txt';
      for (const [name, value] of Object.entries(headers)) ctx.request.headers.set(name, value);
      // What CORS (priority 125) leaves on the response before the handler runs.
      ctx.response._headers.set('Vary', 'Origin');
      await handler(ctx as never);

      expect(ctx.response._status).toBe(status);
      expect(ctx.response._headers.get('Vary')).toBe('Origin, Accept-Encoding');
    },
  );

  it('should return 400 for an invalid URI encoding', async () => {
    const handler = createStaticHandler({
      fs,
      root: '/root',
      urlPrefix: '/',
      index: 'index.html',
    }) as RouteHandler;

    // Invalid UTF-8 sequence that decodeURIComponent will reject
    ctx.request.path = '/%FF';
    await handler(ctx as never);

    expect(ctx.response._status).toBe(400);
    expect(JSON.parse(new TextDecoder().decode(ctx.response._body as Uint8Array))).toEqual({
      error: 'Bad Request',
    });
  });

  it('should serve fallback when file is missing and Accept includes text/html', async () => {
    const indexContent = new TextEncoder().encode('<html>fallback</html>');
    await fs.writeFile('/root/index.html', indexContent);

    const handler = createStaticHandler({
      fs,
      root: '/root',
      urlPrefix: '/',
      index: 'index.html',
      fallback: 'index.html',
    }) as RouteHandler;

    ctx.response._headers.set('Vary', 'Origin');
    ctx.request.path = '/missing.html';
    ctx.request.headers.set('Accept', 'text/html');
    const result = await handler(ctx as never);

    expect(result).toBeDefined();
    expect(ctx.response._status).toBe(200);
    expect(ctx.response._headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    expect(ctx.response._headers.get('Vary')).toBe('Origin, Accept, Accept-Encoding');
  });

  it('should not serve fallback for missing file without text/html Accept', async () => {
    const handler = createStaticHandler({
      fs,
      root: '/root',
      urlPrefix: '/',
      index: 'index.html',
      fallback: 'index.html',
    }) as RouteHandler;

    ctx.response._headers.set('Vary', 'Origin');
    ctx.request.path = '/missing.html';
    ctx.request.headers.set('Accept', 'application/json');
    await handler(ctx as never);

    expect(ctx.response._status).toBe(404);
    expect(JSON.parse(new TextDecoder().decode(ctx.response._body as Uint8Array))).toEqual({
      error: 'Not Found',
    });
    expect(ctx.response._headers.get('Vary')).toBe('Origin, Accept');
  });

  it.each([
    ['q=0', 'text/html;q=0'],
    ['an invalid q', 'text/html;q=invalid'],
    ['q above 1', 'text/html;q=1.5'],
  ])('should not serve fallback for missing file with %s', async (_name, accept) => {
    await fs.writeFile('/root/index.html', new TextEncoder().encode('<html>fallback</html>'));
    const handler = createStaticHandler({
      fs,
      root: '/root',
      urlPrefix: '/',
      index: 'index.html',
      fallback: 'index.html',
    }) as RouteHandler;

    ctx.request.path = '/missing.html';
    ctx.request.headers.set('Accept', accept);
    await handler(ctx as never);

    expect(ctx.response._status).toBe(404);
    expect(JSON.parse(new TextDecoder().decode(ctx.response._body as Uint8Array))).toEqual({
      error: 'Not Found',
    });
  });

  it('should serve fallback for HEAD request with text/html Accept', async () => {
    const indexContent = new TextEncoder().encode('<html>fallback</html>');
    await fs.writeFile('/root/index.html', indexContent);

    const handler = createStaticHandler({
      fs,
      root: '/root',
      urlPrefix: '/',
      index: 'index.html',
      fallback: 'index.html',
    }) as RouteHandler;

    ctx.request.path = '/missing.html';
    ctx.request.method = 'HEAD';
    ctx.request.headers.set('Accept', 'text/html');
    const result = await handler(ctx as never);

    expect(result).toBeDefined();
    expect(ctx.response._status).toBe(200);
    expect(ctx.response._body).toEqual(new Uint8Array());
  });

  it('should handle realPath throwing for non-existent root', async () => {
    const handler = createStaticHandler({
      fs: {
        ...fs,
        realPath: () => Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })),
      },
      root: '/root',
      urlPrefix: '/',
      index: 'index.html',
    }) as RouteHandler;

    ctx.request.path = '/test.txt';
    await handler(ctx as never);

    expect(ctx.response._status).toBe(404);
    expect(JSON.parse(new TextDecoder().decode(ctx.response._body as Uint8Array))).toEqual({
      error: 'Not Found',
    });
  });

  it('should return 200 with ETag and Last-Modified when mtime is present', async () => {
    const content = new TextEncoder().encode('hello world');
    await fs.writeFile('/root/test.txt', content);
    // Update the stat to include mtime
    fs.stats.set('/root/test.txt', {
      isFile: true,
      isDirectory: false,
      size: 11,
      mtime: new Date('2024-01-01T00:00:00.000Z'),
    });

    const handler = createStaticHandler({
      fs,
      root: '/root',
      urlPrefix: '/',
      index: 'index.html',
    }) as RouteHandler;

    ctx.request.path = '/test.txt';
    const result = await handler(ctx as never);

    expect(result).toBeDefined();
    expect(ctx.response._status).toBe(200);
    expect(ctx.response._headers.get('ETag')).toBe('"11-1704067200000"');
    expect(ctx.response._headers.get('Last-Modified')).toBe('Mon, 01 Jan 2024 00:00:00 GMT');
  });

  it('should return 200 without ETag when etag is disabled', async () => {
    const content = new TextEncoder().encode('hello world');
    await fs.writeFile('/root/test.txt', content);

    const handler = createStaticHandler({
      fs,
      root: '/root',
      urlPrefix: '/',
      index: 'index.html',
      etag: false,
    }) as RouteHandler;

    ctx.request.path = '/test.txt';
    ctx.request.headers.set('If-None-Match', 'W/"11"');
    const result = await handler(ctx as never);

    expect(result).toBeDefined();
    expect(ctx.response._headers.get('ETag')).toBeUndefined();
  });

  it('should return 200 without handling Range when ranges is disabled', async () => {
    const content = new TextEncoder().encode('hello world');
    await fs.writeFile('/root/test.txt', content);

    const handler = createStaticHandler({
      fs,
      root: '/root',
      urlPrefix: '/',
      index: 'index.html',
      ranges: false,
    }) as RouteHandler;

    ctx.request.path = '/test.txt';
    ctx.request.headers.set('Range', 'bytes=0-4');
    const result = await handler(ctx as never);

    expect(result).toBeDefined();
    expect(ctx.response._status).toBe(200);
    // Range is ignored, full file is served
    expect(ctx.response._headers.get('Content-Range')).toBeUndefined();
    expect(ctx.response._headers.get('Content-Length')).toBe('11');
  });

  it('should ignore Range header when ranges is disabled', async () => {
    const content = new TextEncoder().encode('hello world');
    await fs.writeFile('/root/test.txt', content);

    const handler = createStaticHandler({
      fs,
      root: '/root',
      urlPrefix: '/',
      index: 'index.html',
      ranges: false,
    }) as RouteHandler;

    ctx.request.path = '/test.txt';
    ctx.request.headers.set('Range', 'bytes=0-4');
    const result = await handler(ctx as never);

    expect(result).toBeDefined();
    expect(ctx.response._status).toBe(200);
    expect(ctx.response._headers.get('Content-Range')).toBeUndefined();
  });

  it('should return 304 for sidecar ETag match', async () => {
    const content = new TextEncoder().encode('hello world');
    const sidecarContent = new TextEncoder().encode('compressed');
    await fs.writeFile('/root/test.txt', content);
    await fs.writeFile('/root/test.txt.br', sidecarContent);

    // Set stats for both files
    fs.stats.set('/root/test.txt', {
      isFile: true,
      isDirectory: false,
      size: 11,
      mtime: new Date(0),
    });
    fs.stats.set('/root/test.txt.br', {
      isFile: true,
      isDirectory: false,
      size: 10,
      mtime: new Date(0),
    });

    const handler = createStaticHandler({
      fs,
      root: '/root',
      urlPrefix: '/',
      index: 'index.html',
    }) as RouteHandler;

    ctx.request.path = '/test.txt';
    ctx.request.headers.set('Accept-Encoding', 'br');
    ctx.request.headers.set('If-None-Match', 'W/"10-0"');
    const result = await handler(ctx as never);

    expect(result).toBeDefined();
    expect(ctx.response._status).toBe(304);
    expect(ctx.response._headers.get('Content-Encoding')).toBe('br');
    expect(ctx.response._headers.get('Vary')).toBe('Accept-Encoding');
  });

  it('should use the selected gzip sidecar validator and content-coding token', async () => {
    await fs.writeFile('/root/test.txt', new TextEncoder().encode('hello world'));
    await fs.writeFile('/root/test.txt.gz', new TextEncoder().encode('compressed'));
    fs.stats.set('/root/test.txt', {
      isFile: true,
      isDirectory: false,
      size: 11,
      mtime: new Date(0),
    });
    fs.stats.set('/root/test.txt.gz', {
      isFile: true,
      isDirectory: false,
      size: 10,
      mtime: new Date(0),
    });

    const handler = createStaticHandler({
      fs,
      root: '/root',
      urlPrefix: '/',
      index: 'index.html',
    }) as RouteHandler;

    ctx.request.path = '/test.txt';
    ctx.request.headers.set('Accept-Encoding', 'gzip');
    ctx.request.headers.set('If-None-Match', 'W/"11-0"');
    await handler(ctx as never);

    expect(ctx.response._status).toBe(200);
    expect(ctx.response._headers.get('Content-Encoding')).toBe('gzip');
  });

  it('should match weak and comma-separated sidecar validators', async () => {
    await fs.writeFile('/root/test.txt', new TextEncoder().encode('hello world'));
    await fs.writeFile('/root/test.txt.gz', new TextEncoder().encode('compressed'));
    fs.stats.set('/root/test.txt', {
      isFile: true,
      isDirectory: false,
      size: 11,
      mtime: new Date(0),
    });
    fs.stats.set('/root/test.txt.gz', {
      isFile: true,
      isDirectory: false,
      size: 10,
      mtime: new Date(0),
    });

    const handler = createStaticHandler({
      fs,
      root: '/root',
      urlPrefix: '/',
      index: 'index.html',
    }) as RouteHandler;

    ctx.request.path = '/test.txt';
    ctx.request.headers.set('Accept-Encoding', 'gzip');
    ctx.request.headers.set('If-None-Match', '"stale", W/"10-0"');
    await handler(ctx as never);

    expect(ctx.response._status).toBe(304);
    expect(ctx.response._headers.get('Content-Encoding')).toBe('gzip');
  });

  it('should serve full file when If-Range does not match ETag', async () => {
    const content = new TextEncoder().encode('hello world');
    await fs.writeFile('/root/test.txt', content);
    fs.stats.set('/root/test.txt', {
      isFile: true,
      isDirectory: false,
      size: 11,
      mtime: new Date(0),
    });

    const handler = createStaticHandler({
      fs,
      root: '/root',
      urlPrefix: '/',
      index: 'index.html',
    }) as RouteHandler;

    ctx.request.path = '/test.txt';
    ctx.request.headers.set('Range', 'bytes=0-4');
    ctx.request.headers.set('If-Range', '"different"');
    const result = await handler(ctx as never);

    expect(result).toBeDefined();
    expect(ctx.response._status).toBe(200);
    expect(ctx.response._headers.get('Content-Range')).toBeUndefined();
  });

  it.each([
    ['the current strong ETag', '"11-0"', 206],
    ['the current Last-Modified with etag and compression off', new Date(0).toUTCString(), 200],
    ['the current Last-Modified with compression on', new Date(0).toUTCString(), 200],
    ['the current Last-Modified with etag on', new Date(0).toUTCString(), 200],
    ['an older date with etag and compression off', 'Wed, 31 Dec 1969 00:00:00 GMT', 200],
  ] as const)('should answer a range with If-Range holding %s', async (label, ifRange, status) => {
    await fs.writeFile('/root/test.txt', new TextEncoder().encode('hello world'));
    fs.stats.set('/root/test.txt', {
      isFile: true,
      isDirectory: false,
      size: 11,
      mtime: new Date(0),
    });
    const handler = createStaticHandler({
      fs,
      root: '/root',
      urlPrefix: '/',
      index: 'index.html',
      ...(label.includes('etag and compression off') ? { etag: false, compressed: false } : {}),
      ...(label.includes('compression on') ? { etag: false } : {}),
      ...(label.includes('etag on') ? { compressed: false } : {}),
    }) as RouteHandler;
    ctx.request.path = '/test.txt';
    ctx.request.headers.set('Range', 'bytes=0-4');
    ctx.request.headers.set('If-Range', ifRange);
    await handler(ctx as never);
    expect(ctx.response._status).toBe(status);
  });

  it('should serve file with contentEncoding and Vary header', async () => {
    const content = new TextEncoder().encode('hello world');
    const sidecarContent = new TextEncoder().encode('compressed');
    await fs.writeFile('/root/test.txt', content);
    await fs.writeFile('/root/test.txt.br', sidecarContent);

    fs.stats.set('/root/test.txt', {
      isFile: true,
      isDirectory: false,
      size: 11,
      mtime: new Date(0),
    });
    fs.stats.set('/root/test.txt.br', {
      isFile: true,
      isDirectory: false,
      size: 10,
      mtime: new Date(0),
    });

    const handler = createStaticHandler({
      fs,
      root: '/root',
      urlPrefix: '/',
      index: 'index.html',
    }) as RouteHandler;

    ctx.request.path = '/test.txt';
    ctx.request.headers.set('Accept-Encoding', 'br');
    const result = await handler(ctx as never);

    expect(result).toBeDefined();
    expect(ctx.response._status).toBe(200);
    expect(ctx.response._headers.get('Content-Encoding')).toBe('br');
    expect(ctx.response._headers.get('Vary')).toBe('Accept-Encoding');
    expect(ctx.response._headers.get('Content-Type')).toBe('text/plain; charset=utf-8');
  });

  it('should ignore a Range on HEAD for a large file and send the full headers', async () => {
    const largeContent = new Uint8Array(Array.from({ length: 2_000_000 }, (_, i) => i % 256));
    await fs.writeFile('/root/large.bin', largeContent);

    const handler = createStaticHandler({
      fs: {
        ...fs,
        readStream: async (path: string, options?: { start?: number; end?: number }) => {
          await Promise.resolve();
          const data = fs.files.get(path)!;
          const start = options?.start ?? 0;
          const end = options?.end !== undefined ? options.end : data.length - 1;
          const slice = data.subarray(start, end + 1);
          return new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.enqueue(slice);
              controller.close();
            },
          });
        },
      },
      root: '/root',
      urlPrefix: '/',
      index: 'index.html',
      maxBufferBytes: 1_048_576,
    }) as RouteHandler;

    ctx.request.path = '/large.bin';
    ctx.request.method = 'HEAD';
    ctx.request.headers.set('Range', 'bytes=0-99');
    const result = await handler(ctx as never);

    expect(result).toBeDefined();
    // RFC 9110 §14.2: Range is defined for GET only.
    expect(ctx.response._status).toBe(200);
    expect(ctx.response._headers.get('Content-Length')).toBe('2000000');
    expect(ctx.response._headers.get('Content-Range')).toBeUndefined();
  });

  it('should reject prefix-adjacent paths for non-default prefix', async () => {
    const content = new TextEncoder().encode('hello');
    await fs.writeFile('/root/test.txt', content);
    fs.stats.set('/root/test.txt', { isFile: true, isDirectory: false, size: 5 });

    const handler = createStaticHandler({
      fs,
      root: '/root',
      urlPrefix: '/assets',
      index: 'index.html',
    }) as RouteHandler;

    // /assetstest.txt should NOT match /assets prefix
    ctx.request.path = '/assetstest.txt';
    await handler(ctx as never);

    expect(ctx.response._status).toBe(404);
    expect(JSON.parse(new TextDecoder().decode(ctx.response._body as Uint8Array))).toEqual({
      error: 'Not Found',
    });
  });

  it('should serve file under exact prefix match', async () => {
    const content = new TextEncoder().encode('hello');
    await fs.writeFile('/root/test.txt', content);
    fs.stats.set('/root/test.txt', { isFile: true, isDirectory: false, size: 5 });

    const handler = createStaticHandler({
      fs,
      root: '/root',
      urlPrefix: '/assets',
      index: 'index.html',
    }) as RouteHandler;

    ctx.request.path = '/assets/test.txt';
    const result = await handler(ctx as never);

    expect(result).toBeDefined();
    expect(ctx.response._status).toBe(200);
  });

  it('should pass a leading-slash path to the cacheControl callback', async () => {
    const content = new TextEncoder().encode('hello world');
    await fs.writeFile('/root/test.txt', content);

    const received: string[] = [];
    const handler = createStaticHandler({
      fs,
      root: '/root',
      urlPrefix: '/',
      index: 'index.html',
      cacheControl: (path) => {
        received.push(path);
        return 'public, max-age=60';
      },
    }) as RouteHandler;

    ctx.request.path = '/test.txt';
    await handler(ctx as never);

    expect(ctx.response._status).toBe(200);
    expect(received).toEqual(['/test.txt']);
  });

  it('should pass the FULL request path INCLUDING the urlPrefix to the cacheControl callback', async () => {
    const content = new TextEncoder().encode('console.log(1)');
    await fs.writeFile('/root/app.js', content);

    const received: string[] = [];
    const handler = createStaticHandler({
      fs,
      root: '/root',
      urlPrefix: '/assets',
      index: 'index.html',
      cacheControl: (path) => {
        received.push(path);
        return 'public, max-age=60';
      },
    }) as RouteHandler;

    ctx.request.path = '/assets/app.js';
    await handler(ctx as never);

    expect(ctx.response._status).toBe(200);
    // The documented contract: the callback receives the leading-slash path
    // WITH the prefix — `/assets/app.js`, not the stripped `/app.js`.
    expect(received).toEqual(['/assets/app.js']);
  });

  it('should pass a leading-slash path to the cacheControl callback for directory index and fallback', async () => {
    const indexContent = new TextEncoder().encode('<html>index</html>');
    await fs.writeFile('/root/index.html', indexContent);

    const received: string[] = [];
    const handler = createStaticHandler({
      fs,
      root: '/root',
      urlPrefix: '/',
      index: 'index.html',
      fallback: 'index.html',
      cacheControl: (path) => {
        received.push(path);
        return 'public, max-age=60';
      },
    }) as RouteHandler;

    // Directory root serving the index file.
    fs.stats.set('/root', { isFile: false, isDirectory: true, size: 0 });
    ctx.request.path = '/';
    await handler(ctx as never);
    expect(ctx.response._status).toBe(200);
    expect(received).toEqual(['/index.html']);

    // Fallback for a missing path.
    ctx.request.path = '/missing.html';
    ctx.request.headers.set('Accept', 'text/html');
    await handler(ctx as never);
    expect(ctx.response._status).toBe(200);
    expect(received).toEqual(['/index.html', '/index.html']);
  });

  it('should give a content-hashed name the same must-revalidate default as any file', async () => {
    const content = new TextEncoder().encode('console.log(1)');
    await fs.writeFile('/root/entry.client-A9acsx54.js', content);

    const handler = createStaticHandler({
      fs,
      root: '/root',
      urlPrefix: '/',
      index: 'index.html',
    }) as RouteHandler;

    // Measured real Vite hash from apps/full-stack/build/client/assets/. The
    // default no longer reads the name: a long-lived policy is the caller's to
    // give through `cacheControl`, never guessed from a hash-shaped suffix.
    ctx.request.path = '/entry.client-A9acsx54.js';
    await handler(ctx as never);

    expect(ctx.response._status).toBe(200);
    expect(ctx.response._headers.get('Cache-Control')).toBe('public, max-age=0, must-revalidate');
  });

  it('should include Vary: Accept-Encoding on all 200 responses', async () => {
    const content = new TextEncoder().encode('hello world');
    await fs.writeFile('/root/test.txt', content);

    const handler = createStaticHandler({
      fs,
      root: '/root',
      urlPrefix: '/',
      index: 'index.html',
    }) as RouteHandler;

    ctx.request.path = '/test.txt';
    const result = await handler(ctx as never);

    expect(result).toBeDefined();
    expect(ctx.response._status).toBe(200);
    expect(ctx.response._headers.get('Vary')).toBe('Accept-Encoding');
  });

  it('should include Vary: Accept-Encoding on 304 responses', async () => {
    const content = new TextEncoder().encode('hello world');
    await fs.writeFile('/root/test.txt', content);
    fs.stats.set('/root/test.txt', {
      isFile: true,
      isDirectory: false,
      size: 11,
      mtime: new Date(0),
    });

    const handler = createStaticHandler({
      fs,
      root: '/root',
      urlPrefix: '/',
      index: 'index.html',
    }) as RouteHandler;

    ctx.request.path = '/test.txt';
    ctx.request.headers.set('If-None-Match', 'W/"11-0"');
    const result = await handler(ctx as never);

    expect(result).toBeDefined();
    expect(ctx.response._status).toBe(304);
    expect(ctx.response._headers.get('Vary')).toBe('Accept-Encoding');
  });
});
