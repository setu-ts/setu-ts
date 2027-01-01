/**
 * `sendStaticFile` — the one static-file responder `static-plugin` and
 * `react-router-plugin` both serve through.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';

import type { IFileSystem, IRequestContext, StatResult } from '../../../src/index.ts';
import { sendStaticFile } from '../../../src/index.ts';

const MTIME = new Date('2026-01-01T00:00:00.000Z');

/** What the fake response recorded. */
type Captured = {
  status: number;
  headers: Headers;
  body: Uint8Array | undefined;
  streamed: boolean;
};

function makeCtx(
  method: string,
  headers: Record<string, string> = {},
): { ctx: IRequestContext; captured: Captured } {
  const captured: Captured = {
    status: 0,
    headers: new Headers(),
    body: undefined,
    streamed: false,
  };
  const response = {
    status(s: number) {
      captured.status = s;
      return response;
    },
    header(k: string, v: string) {
      captured.headers.set(k, v);
      return response;
    },
    appendHeader(k: string, v: string) {
      captured.headers.append(k, v);
      return response;
    },
    send(body?: Uint8Array) {
      captured.body = body;
      return captured;
    },
    stream() {
      captured.streamed = true;
      return captured;
    },
  };
  const ctx = { request: { method, path: '/app.js', headers: new Headers(headers) }, response };
  return { ctx: ctx as unknown as IRequestContext, captured };
}

/** A fake filesystem over path → bytes, recording stream opens with their range. */
function makeFs(
  files: Record<string, Uint8Array>,
  opened: Array<{ path: string; start?: number; end?: number }>,
  withStream = true,
): IFileSystem {
  const fs: IFileSystem = {
    readFile: (p) => {
      const bytes = files[p];
      return bytes === undefined
        ? Promise.reject(new Error(`ENOENT ${p}`))
        : Promise.resolve(bytes);
    },
    writeFile: () => Promise.resolve(),
    stat: (p): Promise<StatResult> => {
      const bytes = files[p];
      if (bytes === undefined) return Promise.reject(new Error(`ENOENT ${p}`));
      return Promise.resolve({
        isFile: true,
        isDirectory: false,
        size: bytes.length,
        mtime: MTIME,
      });
    },
    readdir: () => Promise.resolve([]),
    mkdir: () => Promise.resolve(),
    rm: () => Promise.resolve(),
  };
  if (withStream) {
    fs.readStream = (path, range) => {
      opened.push({ path, ...range });
      return Promise.resolve(new ReadableStream<Uint8Array>());
    };
  }
  return fs;
}

const BYTES = new TextEncoder().encode('0123456789abcdefghij');
const PATH = '/srv/app.js';

async function send(
  method: string,
  headers: Record<string, string>,
  files: Record<string, Uint8Array> = { [PATH]: BYTES },
  extra: Partial<Parameters<typeof sendStaticFile>[1]> = {},
  opened: Array<{ path: string; start?: number; end?: number }> = [],
): Promise<Captured> {
  const fs = makeFs(files, opened);
  const stat = await fs.stat(PATH);
  const { ctx, captured } = makeCtx(method, headers);
  await sendStaticFile(ctx, { fs, path: PATH, stat, requestPath: '/app.js', ...extra });
  return captured;
}

describe('sendStaticFile', () => {
  it('should answer 200 with validators, length, ranges and Vary', async () => {
    const c = await send('GET', {});
    expect(c.status).toBe(200);
    expect(c.body?.length).toBe(20);
    expect(c.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(c.headers.get('content-length')).toBe('20');
    expect(c.headers.get('accept-ranges')).toBe('bytes');
    expect(c.headers.get('etag')).toBe(`"20-${MTIME.getTime()}"`);
    expect(c.headers.get('last-modified')).toBe(MTIME.toUTCString());
    expect(c.headers.get('vary')).toBe('Accept-Encoding');
    expect(c.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');
  });

  it('should answer 304 to a matching If-None-Match', async () => {
    const c = await send('GET', { 'If-None-Match': `"20-${MTIME.getTime()}"` });
    expect(c.status).toBe(304);
    expect(c.body).toBeUndefined();
    expect(c.headers.get('etag')).toBe(`"20-${MTIME.getTime()}"`);
  });

  it('should answer a single range with 206 and Content-Range', async () => {
    const c = await send('GET', { Range: 'bytes=0-9' });
    expect(c.status).toBe(206);
    expect(c.headers.get('content-range')).toBe('bytes 0-9/20');
    expect(new TextDecoder().decode(c.body)).toBe('0123456789');
  });

  it('should answer 416 to an unsatisfiable range', async () => {
    const c = await send('GET', { Range: 'bytes=50-60' });
    expect(c.status).toBe(416);
    expect(c.headers.get('content-range')).toBe('bytes */20');
    expect(c.headers.get('cache-control')).toBe('no-store');
  });

  it('should choose the brotli sidecar and keep the original content type', async () => {
    const br = new Uint8Array([9, 9, 9]);
    const c = await send('GET', { 'Accept-Encoding': 'br' }, { [PATH]: BYTES, [`${PATH}.br`]: br });
    expect(c.status).toBe(200);
    expect(c.headers.get('content-encoding')).toBe('br');
    expect(c.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(c.body).toEqual(br);
  });

  it('should answer 304 with the sidecar encoding when the sidecar validator matches', async () => {
    const br = new Uint8Array([9, 9, 9]);
    const c = await send(
      'GET',
      { 'Accept-Encoding': 'br', 'If-None-Match': `"3-${MTIME.getTime()}"` },
      { [PATH]: BYTES, [`${PATH}.br`]: br },
    );
    expect(c.status).toBe(304);
    expect(c.headers.get('content-encoding')).toBe('br');
  });

  it('should ignore a sidecar the containment check refuses, and serve the original', async () => {
    const seen: string[] = [];
    const c = await send(
      'GET',
      { 'Accept-Encoding': 'br' },
      { [PATH]: BYTES, [`${PATH}.br`]: new Uint8Array([9]) },
      {
        contains: (p) => {
          seen.push(p);
          return Promise.resolve(false);
        },
      },
    );
    expect(seen).toEqual([`${PATH}.br`]);
    expect(c.headers.get('content-encoding')).toBeNull();
    expect(c.body?.length).toBe(20);
  });

  it('should serve a sidecar the containment check accepts', async () => {
    const c = await send(
      'GET',
      { 'Accept-Encoding': 'br' },
      { [PATH]: BYTES, [`${PATH}.br`]: new Uint8Array([9]) },
      { contains: () => Promise.resolve(true) },
    );
    expect(c.headers.get('content-encoding')).toBe('br');
  });

  it('should stream above maxBufferBytes and open no stream for HEAD', async () => {
    const opened: Array<{ path: string; start?: number; end?: number }> = [];
    const get = await send('GET', {}, undefined, { maxBufferBytes: 4 }, opened);
    expect(get.streamed).toBe(true);
    expect(opened).toEqual([{ path: PATH }]);

    const head = await send('HEAD', {}, undefined, { maxBufferBytes: 4 }, opened);
    expect(head.streamed).toBe(false);
    expect(head.body).toBeUndefined();
    expect(head.headers.get('content-length')).toBe('20');
    expect(opened).toHaveLength(1);
  });

  it('should stream a range above maxBufferBytes with its inclusive offsets', async () => {
    const opened: Array<{ path: string; start?: number; end?: number }> = [];
    const c = await send('GET', { Range: 'bytes=2-5' }, undefined, { maxBufferBytes: 4 }, opened);
    expect(c.status).toBe(206);
    expect(c.streamed).toBe(true);
    expect(opened).toEqual([{ path: PATH, start: 2, end: 5 }]);
  });

  it('should honour a fixed cacheControl and a per-path callback', async () => {
    expect(
      (await send('GET', {}, undefined, { cacheControl: 'no-cache' })).headers.get('cache-control'),
    ).toBe('no-cache');
    const paths: string[] = [];
    const c = await send('GET', {}, undefined, {
      cacheControl: (p) => {
        paths.push(p);
        return 'public, max-age=60';
      },
    });
    expect(paths).toEqual(['/app.js']);
    expect(c.headers.get('cache-control')).toBe('public, max-age=60');
  });

  it('should send no validators, ranges or sidecars when each is switched off', async () => {
    const c = await send(
      'GET',
      { 'If-None-Match': `"20-${MTIME.getTime()}"`, Range: 'bytes=0-1', 'Accept-Encoding': 'br' },
      { [PATH]: BYTES, [`${PATH}.br`]: new Uint8Array([9]) },
      { etag: false, ranges: false, compressed: false },
    );
    expect(c.status).toBe(200);
    expect(c.headers.get('etag')).toBeNull();
    expect(c.headers.get('accept-ranges')).toBeNull();
    expect(c.headers.get('content-encoding')).toBeNull();
    expect(c.body?.length).toBe(20);
  });

  it('should answer a range on the sidecar with its encoding and no ETag when etag is off', async () => {
    const br = new TextEncoder().encode('compressed');
    const c = await send(
      'GET',
      { Range: 'bytes=0-3', 'Accept-Encoding': 'br' },
      { [PATH]: BYTES, [`${PATH}.br`]: br },
      { etag: false },
    );
    expect(c.status).toBe(206);
    expect(c.headers.get('content-encoding')).toBe('br');
    expect(c.headers.get('etag')).toBeNull();
    expect(new TextDecoder().decode(c.body)).toBe('comp');
  });

  it('should send no Last-Modified when the runtime gives no mtime', async () => {
    const fs = makeFs({ [PATH]: BYTES }, []);
    const stat: StatResult = { isFile: true, isDirectory: false, size: BYTES.length };
    for (const headers of [{}, { Range: 'bytes=0-1' }, { Range: 'bytes=99-' }]) {
      const { ctx, captured } = makeCtx('GET', headers);
      await sendStaticFile(ctx, { fs, path: PATH, stat, requestPath: '/app.js', etag: false });
      expect(captured.headers.get('last-modified')).toBeNull();
    }
  });

  it.each([
    ['a plain GET', {}, 200],
    ['a matching size-only If-None-Match', { 'If-None-Match': 'W/"20"' }, 200],
    [
      'an If-Modified-Since in the future',
      { 'If-Modified-Since': 'Fri, 01 Jan 2100 00:00:00 GMT' },
      200,
    ],
    ['a Range', { Range: 'bytes=0-3' }, 206],
    ['a Range with an If-Range nothing can match', { Range: 'bytes=0-3', 'If-Range': '"20"' }, 200],
    [
      'a brotli sidecar with a size-only If-None-Match',
      { 'Accept-Encoding': 'br', 'If-None-Match': 'W/"4"' },
      200,
    ],
    ['If-None-Match: * (the file exists)', { 'If-None-Match': '*' }, 304],
    [
      'If-None-Match: * on a brotli sidecar',
      { 'Accept-Encoding': 'br', 'If-None-Match': '*' },
      304,
    ],
  ] as const)(
    'should send no validator without an mtime, with etag on (only * is 304): %s',
    async (_label, headers, status) => {
      const base = makeFs({ [PATH]: BYTES, [`${PATH}.br`]: new TextEncoder().encode('comp') }, []);
      // The same files, but the runtime reports no mtime for any of them.
      const fs: IFileSystem = {
        ...base,
        stat: async (path) => {
          const full = await base.stat(path);
          return { isFile: full.isFile, isDirectory: full.isDirectory, size: full.size };
        },
      };
      const stat = await fs.stat(PATH);
      const { ctx, captured } = makeCtx('GET', headers);
      await sendStaticFile(ctx, { fs, path: PATH, stat, requestPath: '/app.js' });
      expect(captured.status).toBe(status);
      expect(captured.headers.get('etag')).toBeNull();
      expect(captured.headers.get('last-modified')).toBeNull();
    },
  );

  it.each([
    ['etag and compression off', { etag: false, compressed: false }, 200],
    ['etag off, compression on', { etag: false }, 200],
    ['etag on, compression off', { compressed: false }, 200],
  ] as const)('should never resume from an If-Range date (%s)', async (_label, extra, status) => {
    const c = await send(
      'GET',
      { Range: 'bytes=0-3', 'If-Range': MTIME.toUTCString() },
      undefined,
      extra,
    );
    expect(c.status).toBe(status);
  });

  it('should ignore a Range on HEAD and answer the full file headers with no body', async () => {
    const opened: Array<{ path: string; start?: number; end?: number }> = [];
    for (const range of ['bytes=0-3', 'bytes=999-']) {
      const c = await send('HEAD', { Range: range }, undefined, {}, opened);
      expect(c.status).toBe(200);
      expect(c.headers.get('content-length')).toBe('20');
      expect(c.headers.get('content-range')).toBeNull();
      expect(c.body ?? null).toBeNull();
    }
    expect(opened).toEqual([]);
  });

  it('should reject a maxBufferBytes that is not finite and non-negative', async () => {
    for (const maxBufferBytes of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      await expect(send('GET', {}, undefined, { maxBufferBytes })).rejects.toThrow(RangeError);
    }
  });
});

it.each(['etag', 'ranges', 'compressed'])('rejects when %s is not a boolean', async (key) => {
  await expect(send('GET', {}, undefined, { [key]: 'false' })).rejects.toThrow(
    new RegExp(`'${key}'.*boolean`),
  );
});

it('serves a sidecar only when contains returns exactly true', async () => {
  const br = new Uint8Array([9, 9, 9]);
  const headers = { 'Accept-Encoding': 'br' };
  const files = { [PATH]: BYTES, [`${PATH}.br`]: br };
  const rejected = await send('GET', headers, files, {
    contains: () => Promise.resolve('true' as unknown as boolean),
  });
  const accepted = await send('GET', headers, files, { contains: () => Promise.resolve(true) });
  expect(rejected.body).toEqual(BYTES);
  expect(accepted.body).toEqual(br);
});

describe('sendStaticFile preconditions (RFC 9110 §13.2.2)', () => {
  const TAG = `"20-${MTIME.getTime()}"`;
  const older = new Date(MTIME.getTime() - 1000).toUTCString();
  const equal = MTIME.toUTCString();
  const newer = new Date(MTIME.getTime() + 1000).toUTCString();

  it('passes a matching strong If-Match and serves the file', async () => {
    expect((await send('GET', { 'If-Match': TAG })).status).toBe(200);
  });

  it('answers 412 with no body and the current tag when If-Match lists no equal strong tag', async () => {
    const c = await send('GET', { 'If-Match': '"999-1"' });
    expect(c.status).toBe(412);
    expect(c.body).toBeUndefined();
    expect(c.headers.get('etag')).toBe(TAG);
    expect(c.headers.get('cache-control')).toBe('no-store');
  });

  it('answers 412 when the only If-Match tag offered is weak', async () => {
    expect((await send('GET', { 'If-Match': `W/${TAG}` })).status).toBe(412);
  });

  it('passes If-Match: * for an existing file', async () => {
    expect((await send('GET', { 'If-Match': '*' })).status).toBe(200);
  });

  it('evaluates If-Match before If-None-Match: a failing If-Match is 412, not 304', async () => {
    expect((await send('GET', { 'If-Match': '"999-1"', 'If-None-Match': TAG })).status).toBe(412);
  });

  it('evaluates If-Match before Range: a failing If-Match is 412, not 206', async () => {
    expect((await send('GET', { 'If-Match': '"999-1"', Range: 'bytes=0-3' })).status).toBe(412);
  });

  it('answers 412 when If-Unmodified-Since names a date older than the file', async () => {
    const c = await send('GET', { 'If-Unmodified-Since': older });
    expect(c.status).toBe(412);
    expect(c.body).toBeUndefined();
    expect(c.headers.get('etag')).toBe(TAG);
  });

  it('serves when If-Unmodified-Since is the file age or newer', async () => {
    expect((await send('GET', { 'If-Unmodified-Since': equal })).status).toBe(200);
    expect((await send('GET', { 'If-Unmodified-Since': newer })).status).toBe(200);
  });

  it('ignores If-Unmodified-Since when If-Match is present', async () => {
    // If-Match passes; the older If-Unmodified-Since would fail on its own.
    expect((await send('GET', { 'If-Match': TAG, 'If-Unmodified-Since': older })).status).toBe(200);
  });

  it('ignores a malformed If-Unmodified-Since', async () => {
    expect((await send('GET', { 'If-Unmodified-Since': MTIME.toISOString() })).status).toBe(200);
  });

  it('answers 412 on HEAD with no body', async () => {
    const c = await send('HEAD', { 'If-Match': '"999-1"' });
    expect(c.status).toBe(412);
    expect(c.body).toBeUndefined();
    expect(c.headers.get('etag')).toBe(TAG);
  });

  it('answers 412 against the selected sidecar representation', async () => {
    const br = new Uint8Array([9, 9, 9]);
    const c = await send(
      'GET',
      { 'Accept-Encoding': 'br', 'If-Match': TAG },
      { [PATH]: BYTES, [`${PATH}.br`]: br },
    );
    // The sidecar's tag differs from the original's, so the original tag fails
    // and the failure carries the sidecar's tag.
    expect(c.status).toBe(412);
    expect(c.headers.get('etag')).toBe(`"3-${MTIME.getTime()}"`);
  });

  it('answers 412 without validators when the file has no mtime', async () => {
    const base = makeFs({ [PATH]: BYTES }, []);
    // A stat without an mtime yields a weak tag, which no If-Match list can
    // satisfy (RFC 9110 §13.1.1), so any tag answers 412.
    const fs: IFileSystem = {
      ...base,
      stat: async (path) => {
        const full = await base.stat(path);
        return { isFile: full.isFile, isDirectory: full.isDirectory, size: full.size };
      },
    };
    const stat = await fs.stat(PATH);
    const { ctx, captured } = makeCtx('GET', { 'If-Match': '"20"' });
    await sendStaticFile(ctx, { fs, path: PATH, stat, requestPath: '/app.js' });
    expect(captured.status).toBe(412);
    expect(captured.headers.get('etag')).toBeNull();
    expect(captured.headers.get('last-modified')).toBeNull();
  });

  it('answers 412 without validators when ETags are off', async () => {
    const c = await send('GET', { 'If-Match': '"999-1"' }, undefined, { etag: false });
    expect(c.status).toBe(412);
    expect(c.headers.get('etag')).toBeNull();
    expect(c.headers.get('last-modified')).toBeNull();
  });
});
