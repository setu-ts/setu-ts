import { beforeEach, describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { StaticPlugin } from '../../src/index.ts';
import { CAPABILITIES, ERROR_RESPONDER_STATE_KEY } from '@setu-ts/common';
import type { ErrorResponderTarget, ErrorResponseInit } from '@setu-ts/common';
import type { IStaticFiles } from '../../src/index.ts';
import { StaticFilesService } from '../../src/services/static-files-service.ts';
import { rm, writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';

describe('StaticPlugin integration', () => {
  let app: ReturnType<typeof createApplication>;

  beforeEach(() => {
    app = createApplication({
      plugins: [
        RuntimePlugin(),
        StaticPlugin({ root: new URL('../../test/fixtures', import.meta.url).pathname }),
      ],
    });
  });

  it('should serve a static file with 200', async () => {
    await app.start({ port: 0 });

    const response = await app.fetch(new Request('http://localhost/test.txt'));
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('text/plain; charset=utf-8');

    await app.stop();
  });

  it('should return 404 for missing file', async () => {
    await app.start({ port: 0 });

    const response = await app.fetch(new Request('http://localhost/missing.txt'));
    expect(response.status).toBe(404);

    await app.stop();
  });

  it('refuses a missing file with the configured error body', async () => {
    const problems = createApplication({
      plugins: [
        RuntimePlugin(),
        // Stands in for the exceptions package's error handler.
        {
          name: 'problem-details',
          version: '1.0.0',
          register(ctx) {
            ctx.middleware.add(
              async (request, next) => {
                request.state.set(ERROR_RESPONDER_STATE_KEY, {
                  respond: (target: ErrorResponderTarget, init: ErrorResponseInit) => {
                    target.response
                      .status(init.status)
                      .header('content-type', 'application/problem+json')
                      .send(new TextEncoder().encode(JSON.stringify({ title: init.title })));
                  },
                });
                await next();
              },
              { priority: 1 },
            );
          },
        },
        StaticPlugin({ root: new URL('../../test/fixtures', import.meta.url).pathname }),
      ],
    });
    problems.router.get('/by-hand/*', (ctx) =>
      ctx.services.get<IStaticFiles>(CAPABILITIES.STATIC_FILES).serve(ctx),
    );
    await problems.start({ port: 0 });
    try {
      for (const prefix of ['', '/by-hand']) {
        const response = await problems.fetch(new Request(`http://localhost${prefix}/missing.txt`));
        expect([response.status, response.headers.get('content-type')]).toEqual([
          404,
          'application/problem+json',
        ]);
        expect(await response.json()).toEqual({ title: 'Not Found' });
      }
    } finally {
      await problems.stop();
    }
  });

  it('should serve HEAD with empty body', async () => {
    await app.start({ port: 0 });

    const response = await app.fetch(new Request('http://localhost/test.txt', { method: 'HEAD' }));
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Length')).toBeDefined();

    const body = await response.text();
    expect(body).toBe('');

    await app.stop();
  });

  it('should support conditional requests with ETag', async () => {
    await app.start({ port: 0 });

    // First request
    const response1 = await app.fetch(new Request('http://localhost/test.txt'));
    expect(response1.status).toBe(200);
    const etag = response1.headers.get('ETag');
    expect(etag).toBeDefined();

    // Second request with If-None-Match
    const response2 = await app.fetch(
      new Request('http://localhost/test.txt', {
        headers: { 'If-None-Match': etag! },
      }),
    );
    expect(response2.status).toBe(304);
    expect(response2.headers.get('ETag')).toBe(etag);
    expect(response2.headers.get('Cache-Control')).toBeDefined();

    await app.stop();
  });

  it('answers If-Modified-Since only for an HTTP-date, ignoring an ISO date (RFC 9110 §13.1.3)', async () => {
    await app.start({ port: 0 });

    const first = await app.fetch(new Request('http://localhost/test.txt'));
    const lastModified = first.headers.get('Last-Modified');
    expect(lastModified).not.toBeNull();
    const since = new Date(Date.parse(lastModified!) + 60_000);

    const http = await app.fetch(
      new Request('http://localhost/test.txt', {
        headers: { 'If-Modified-Since': since.toUTCString() },
      }),
    );
    // ETag present, no If-None-Match: If-Modified-Since decides.
    expect(http.status).toBe(304);

    const iso = await app.fetch(
      new Request('http://localhost/test.txt', {
        headers: { 'If-Modified-Since': since.toISOString() },
      }),
    );
    expect(iso.status).toBe(200);

    await app.stop();
  });

  it('should evaluate If-None-Match against the selected compressed representation', async () => {
    const fixturePath = new URL('../../test/fixtures/test.txt.gz', import.meta.url).pathname;
    await writeFile(fixturePath, gzipSync('hello world'));

    try {
      await app.start({ port: 0 });
      const plain = await app.fetch(new Request('http://localhost/test.txt'));
      const plainEtag = plain.headers.get('ETag');
      expect(plain.status).toBe(200);
      expect(plainEtag).toBeDefined();

      const compressed = await app.fetch(
        new Request('http://localhost/test.txt', {
          headers: {
            'Accept-Encoding': 'gzip',
            'If-None-Match': plainEtag!,
          },
        }),
      );
      expect(compressed.status).toBe(200);
      expect(compressed.headers.get('Content-Encoding')).toBe('gzip');
    } finally {
      await app.stop();
      await rm(fixturePath, { force: true });
    }
  });

  it('should support Range requests', async () => {
    await app.start({ port: 0 });

    const response = await app.fetch(
      new Request('http://localhost/test.txt', {
        headers: { Range: 'bytes=0-4' },
      }),
    );
    expect(response.status).toBe(206);
    expect(response.headers.get('Content-Range')).toContain('0-4');
    expect(response.headers.get('Accept-Ranges')).toBe('bytes');

    await app.stop();
  });

  it('should serve SPA fallback', async () => {
    const appWithFallback = createApplication({
      plugins: [
        RuntimePlugin(),
        StaticPlugin({
          root: new URL('../../test/fixtures', import.meta.url).pathname,
          fallback: 'index.html',
        }),
      ],
    });

    await appWithFallback.start({ port: 0 });

    const response = await appWithFallback.fetch(
      new Request('http://localhost/nonexistent', {
        headers: { Accept: 'text/html' },
      }),
    );
    expect(response.status).toBe(200);

    await appWithFallback.stop();
  });

  it('should resolve service through capability token', async () => {
    await app.start({ port: 0 });

    const service = app.services.get<StaticFilesService>(CAPABILITIES.STATIC_FILES);
    expect(service).toBeDefined();
    expect(service).toBeInstanceOf(StaticFilesService);
    expect(typeof service.serve).toBe('function');

    await app.stop();
  });

  it('should include Vary: Accept-Encoding on responses', async () => {
    await app.start({ port: 0 });

    const response = await app.fetch(new Request('http://localhost/test.txt'));
    expect(response.status).toBe(200);
    expect(response.headers.get('Vary')).toBe('Accept-Encoding');

    await app.stop();
  });

  it('should serve directory index', async () => {
    const appWithIndex = createApplication({
      plugins: [
        RuntimePlugin(),
        StaticPlugin({
          root: new URL('../../test/fixtures', import.meta.url).pathname,
          index: 'index.html',
        }),
      ],
    });

    await appWithIndex.start({ port: 0 });

    const response = await appWithIndex.fetch(new Request('http://localhost/'));
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('text/html; charset=utf-8');

    await appWithIndex.stop();
  });
});
