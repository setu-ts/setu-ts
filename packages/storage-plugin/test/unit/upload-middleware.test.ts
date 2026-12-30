/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Tests for {@linkcode createUploadMiddleware} and {@linkcode getUploadedFile}.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { parseFormBody } from '@setu-ts/common';
import type { IRequestContext } from '@setu-ts/common';
import {
  createUploadMiddleware,
  getUploadedFile,
  getUploadedFiles,
} from '../../src/middleware/upload-middleware.ts';
import type { UploadMiddlewareOptions } from '../../src/interfaces/index.ts';
/**
 * Wraps the fake request so it CARRIES the optional `formData` accessor —
 * the shape all three real producers have. Attaching it per-test keeps the
 * other tests in this file exercising the fallback arm unchanged.
 */
function attachAccessor(ctx: IRequestContext, contentType: string, body: Uint8Array): void {
  (ctx.request as { formData?: () => Promise<unknown> }).formData = () =>
    Promise.resolve(parseFormBody(body, contentType));
}
/** Creates a minimal fake context for middleware testing. */
function makeCtx(partial?: Partial<IRequestContext>): IRequestContext {
  const calls: Array<{ status: number; body: unknown }> = [];
  const response: any = {
    status(code: number) {
      this._lastStatus = code;
      return this;
    },
    _lastStatus: 200,
    json(body: unknown) {
      calls.push({ status: this._lastStatus, body });
      return {} as import('@setu-ts/common').HandlerResult;
    },
    send() {
      return {} as import('@setu-ts/common').HandlerResult;
    },
    header() {
      return this;
    },
  };
  return {
    id: 'test-1',
    request: {
      method: 'POST',
      url: 'http://localhost/upload',
      path: '/upload',
      headers: new Headers(),
      bytes(): Promise<Uint8Array> {
        return Promise.resolve(new Uint8Array());
      },
    } as unknown as {
      method: string;
      url: string;
      path: string;
      headers: Headers;
      bytes: () => Promise<Uint8Array>;
    },
    response,
    services: {
      has: () => false,
      get: () => null,
      register: () => {},
    } as any,
    params: {},
    query: {},
    state: new Map<string, unknown>(),
    startTime: performance.now(),
    signal: new AbortController().signal,
    ...partial,
  } as unknown as IRequestContext;
}
describe('createUploadMiddleware', () => {
  it('passes through non-multipart requests', async () => {
    const mw = createUploadMiddleware();
    const ctx = makeCtx();
    ctx.request.headers.set('content-type', 'application/json');
    let nextCalled = false;
    await mw(ctx, (): Promise<void> => {
      nextCalled = true;
      return Promise.resolve();
    });
    expect(nextCalled).toBe(true);
  });
  it('empty body passes through without storing uploads', async () => {
    const boundary = 'b';
    const ctx = makeCtx();
    ctx.request.headers.set('content-type', `multipart/form-data; boundary=${boundary}`);
    ctx.request.bytes = () => Promise.resolve(new Uint8Array());
    const mw = createUploadMiddleware();
    let nextCalled = false;
    await mw(ctx, (): Promise<void> => {
      nextCalled = true;
      return Promise.resolve();
    });
    expect(nextCalled).toBe(true);
    const uploads = ctx.state.get('storage-plugin:uploads') as
      import('../../src/interfaces/index.ts').UploadedFile[] | undefined;
    expect(uploads).toBeUndefined();
  });
  it('stores parsed file in ctx.state', async () => {
    const boundary = '----TestBoundary99';
    const encoder = new TextEncoder();
    const body = new Uint8Array([
      ...encoder.encode(`--${boundary}\r\n`),
      ...encoder.encode('Content-Disposition: form-data; name="file"; filename="test.txt"\r\n'),
      ...encoder.encode('Content-Type: text/plain\r\n\r\n'),
      ...encoder.encode('hello multipart'),
      ...encoder.encode('\r\n--' + boundary + '--\r\n'),
    ]);
    const ctx = makeCtx();
    ctx.request.headers.set('content-type', `multipart/form-data; boundary=${boundary}`);
    ctx.request.bytes = () => Promise.resolve(body);
    const mw = createUploadMiddleware();
    let nextCalled = false;
    await mw(ctx, (): Promise<void> => {
      nextCalled = true;
      return Promise.resolve();
    });
    expect(nextCalled).toBe(true);
    const uploads = ctx.state.get(
      'storage-plugin:uploads',
    ) as import('../../src/interfaces/index.ts').UploadedFile[];
    expect(uploads).toBeDefined();
    expect(uploads.length).toBe(1);
    expect(uploads[0].name).toBe('file');
    expect(uploads[0].mimeType).toBe('text/plain');
    expect(new TextDecoder().decode(uploads[0].data)).toBe('hello multipart');
  });
  it('oversize file returns 400 without calling next', async () => {
    const boundary = '----TestBoundary99';
    const largeData = new Uint8Array(20 * 1024 * 1024); // 20 MB
    const encoder = new TextEncoder();
    const body = new Uint8Array([
      ...encoder.encode(`--${boundary}\r\n`),
      ...encoder.encode('Content-Disposition: form-data; name="file"; filename="big.bin"\r\n'),
      ...encoder.encode('Content-Type: application/octet-stream\r\n\r\n'),
      ...largeData,
      ...encoder.encode('\r\n--' + boundary + '--\r\n'),
    ]);
    const ctx = makeCtx();
    ctx.request.headers.set('content-type', `multipart/form-data; boundary=${boundary}`);
    ctx.request.bytes = () => Promise.resolve(body);
    const mw = createUploadMiddleware({ maxSize: 10 * 1024 * 1024 }); // 10 MB limit
    let nextCalled = false;
    await mw(ctx, (): Promise<void> => {
      nextCalled = true;
      return Promise.resolve();
    });
    expect(nextCalled).toBe(false);
  });
  it('maxFiles rejection returns 400 without calling next', async () => {
    const boundary = '----MaxFilesBoundary';
    const encoder = new TextEncoder();
    const body = new Uint8Array([
      ...encoder.encode(`--${boundary}\r\n`),
      ...encoder.encode('Content-Disposition: form-data; name="file"; filename="a.txt"\r\n'),
      ...encoder.encode('Content-Type: text/plain\r\n\r\n'),
      ...encoder.encode('aaa'),
      ...encoder.encode('\r\n--' + boundary + '\r\n'),
      ...encoder.encode('Content-Disposition: form-data; name="file"; filename="b.txt"\r\n'),
      ...encoder.encode('Content-Type: text/plain\r\n\r\n'),
      ...encoder.encode('bbb'),
      ...encoder.encode('\r\n--' + boundary + '\r\n'),
      ...encoder.encode('Content-Disposition: form-data; name="file"; filename="c.txt"\r\n'),
      ...encoder.encode('Content-Type: text/plain\r\n\r\n'),
      ...encoder.encode('ccc'),
      ...encoder.encode('\r\n--' + boundary + '--\r\n'),
    ]);
    const ctx = makeCtx();
    ctx.request.headers.set('content-type', `multipart/form-data; boundary=${boundary}`);
    ctx.request.bytes = () => Promise.resolve(body);
    const mw = createUploadMiddleware({ maxFiles: 2 });
    let nextCalled = false;
    await mw(ctx, (): Promise<void> => {
      nextCalled = true;
      return Promise.resolve();
    });
    expect(nextCalled).toBe(false);
    // M70f: the rejection goes through the responder seam, which returns void
    // and short-circuits by ending the response — the status is what matters.
    expect((ctx.response as unknown as { _lastStatus: number })._lastStatus).toBe(400);
  });
  it('missing field returns undefined from helper', () => {
    const ctx = makeCtx();
    // No upload performed — state is empty.
    const result = getUploadedFile(ctx, 'nonexistent');
    expect(result).toBeUndefined();
  });
  it('allowedMimeTypes rejection short-circuits', async () => {
    const boundary = '----TestBoundary99';
    const encoder = new TextEncoder();
    const body = new Uint8Array([
      ...encoder.encode(`--${boundary}\r\n`),
      ...encoder.encode('Content-Disposition: form-data; name="file"; filename="bad.exe"\r\n'),
      ...encoder.encode('Content-Type: application/x-executable\r\n\r\n'),
      ...encoder.encode('pe.exe'),
      ...encoder.encode('\r\n--' + boundary + '--\r\n'),
    ]);
    const ctx = makeCtx();
    ctx.request.headers.set('content-type', `multipart/form-data; boundary=${boundary}`);
    ctx.request.bytes = () => Promise.resolve(body);
    const mw = createUploadMiddleware({ allowedMimeTypes: ['text/plain'] });
    let nextCalled = false;
    await mw(ctx, (): Promise<void> => {
      nextCalled = true;
      return Promise.resolve();
    });
    expect(nextCalled).toBe(false);
  });
  it('custom fieldname option filters by different field name', async () => {
    const boundary = '----CustomFieldBoundary';
    const encoder = new TextEncoder();
    const body = new Uint8Array([
      ...encoder.encode(`--${boundary}\r\n`),
      ...encoder.encode('Content-Disposition: form-data; name="avatar"; filename="pic.png"\r\n'),
      ...encoder.encode('Content-Type: image/png\r\n\r\n'),
      ...encoder.encode('PNGDATA'),
      ...encoder.encode('\r\n--' + boundary + '--\r\n'),
    ]);
    const ctx = makeCtx();
    ctx.request.headers.set('content-type', `multipart/form-data; boundary=${boundary}`);
    ctx.request.bytes = () => Promise.resolve(body);
    const mw = createUploadMiddleware({ fieldname: 'avatar' });
    let nextCalled = false;
    await mw(ctx, (): Promise<void> => {
      nextCalled = true;
      return Promise.resolve();
    });
    expect(nextCalled).toBe(true);
    const uploads = ctx.state.get(
      'storage-plugin:uploads',
    ) as import('../../src/interfaces/index.ts').UploadedFile[];
    expect(uploads).toBeDefined();
    expect(uploads.length).toBe(1);
    expect(uploads[0].name).toBe('avatar');
    expect(uploads[0].mimeType).toBe('image/png');
  });
  it('a multipart content-type with NO boundary is not a form and passes through (M94b §3.4)', async () => {
    // Changed with M94b: the ONE classifier classifies a boundary-less
    // multipart type as not-a-form (a body it could never parse), so the
    // guard passes the request through instead of parsing into a bare throw
    // answered `400`. A caller that wants the fields gets the accessor's
    // `415`; this middleware only decides it is not the upload path.
    const ctx = makeCtx();
    ctx.request.headers.set('content-type', 'multipart/form-data');
    ctx.request.bytes = () => Promise.resolve(new Uint8Array([0x01, 0x02, 0x03]));
    const mw = createUploadMiddleware();
    let nextCalled = false;
    await mw(ctx, (): Promise<void> => {
      nextCalled = true;
      return Promise.resolve();
    });
    expect(nextCalled).toBe(true);
    expect(ctx.state.get('storage-plugin:uploads')).toBeUndefined();
  });
  it('multiple files stored correctly', async () => {
    const boundary = '----MultiFileBoundary';
    const encoder = new TextEncoder();
    const body = new Uint8Array([
      ...encoder.encode(`--${boundary}\r\n`),
      ...encoder.encode('Content-Disposition: form-data; name="file"; filename="f1.txt"\r\n'),
      ...encoder.encode('Content-Type: text/plain\r\n\r\n'),
      ...encoder.encode('first'),
      ...encoder.encode('\r\n--' + boundary + '\r\n'),
      ...encoder.encode('Content-Disposition: form-data; name="file"; filename="f2.txt"\r\n'),
      ...encoder.encode('Content-Type: text/plain\r\n\r\n'),
      ...encoder.encode('second'),
      ...encoder.encode('\r\n--' + boundary + '--\r\n'),
    ]);
    const ctx = makeCtx();
    ctx.request.headers.set('content-type', `multipart/form-data; boundary=${boundary}`);
    ctx.request.bytes = () => Promise.resolve(body);
    const mw = createUploadMiddleware();
    let nextCalled = false;
    await mw(ctx, (): Promise<void> => {
      nextCalled = true;
      return Promise.resolve();
    });
    expect(nextCalled).toBe(true);
    const uploads = ctx.state.get(
      'storage-plugin:uploads',
    ) as import('../../src/interfaces/index.ts').UploadedFile[];
    expect(uploads!.length).toBe(2);
    expect(new TextDecoder().decode(uploads![0].data)).toBe('first');
    expect(new TextDecoder().decode(uploads![1].data)).toBe('second');
  });
  it('default fieldname=file works', async () => {
    const boundary = '----DefaultFieldBoundary';
    const encoder = new TextEncoder();
    const body = new Uint8Array([
      ...encoder.encode(`--${boundary}\r\n`),
      ...encoder.encode('Content-Disposition: form-data; name="file"; filename="default.txt"\r\n'),
      ...encoder.encode('Content-Type: text/plain\r\n\r\n'),
      ...encoder.encode('default content'),
      ...encoder.encode('\r\n--' + boundary + '--\r\n'),
    ]);
    const ctx = makeCtx();
    ctx.request.headers.set('content-type', `multipart/form-data; boundary=${boundary}`);
    ctx.request.bytes = () => Promise.resolve(body);
    const mw = createUploadMiddleware();
    let nextCalled = false;
    await mw(ctx, (): Promise<void> => {
      nextCalled = true;
      return Promise.resolve();
    });
    expect(nextCalled).toBe(true);
    const uploads = ctx.state.get(
      'storage-plugin:uploads',
    ) as import('../../src/interfaces/index.ts').UploadedFile[];
    expect(uploads).toBeDefined();
    expect(uploads.length).toBe(1);
    expect(uploads[0].name).toBe('file');
  });

  it('A2: oversized body rejected (413) before parsing via Content-Length header', async () => {
    const ctx = makeCtx();
    const response = ctx.response as unknown as {
      _lastStatus: number;
      constructor: { name: string };
    };
    ctx.request.headers.set(
      'content-type',
      `multipart/form-data; boundary=${response.constructor.name ?? 'b'}`,
    );
    ctx.request.bytes = () => Promise.resolve(new Uint8Array([1, 2, 3]));
    ctx.request.headers.set('content-length', '60000000');
    const mw = createUploadMiddleware({ maxSize: 10 * 1024 * 1024 });
    let nextCalled = false;
    await mw(ctx, (): Promise<void> => {
      nextCalled = true;
      return Promise.resolve();
    });
    expect(nextCalled).toBe(false);
    expect(response._lastStatus).toBe(413);
  });

  it('A2: oversized body rejected (413) even without Content-Length (buffer cap)', async () => {
    const ctx = makeCtx();
    const response = ctx.response as unknown as { _lastStatus: number };
    ctx.request.headers.set('content-type', 'multipart/form-data; boundary=b');
    // Send a body larger than the 50 MB hard cap — use 51 MB.
    const bigBody = new Uint8Array(51 * 1024 * 1024);
    bigBody.fill(65);
    ctx.request.bytes = () => Promise.resolve(bigBody);
    const mw = createUploadMiddleware({ maxSize: 10 * 1024 * 1024 });
    let nextCalled = false;
    await mw(ctx, (): Promise<void> => {
      nextCalled = true;
      return Promise.resolve();
    });
    expect(nextCalled).toBe(false);
    expect(response._lastStatus).toBe(413);
  });
});
describe('getUploadedFile', () => {
  it('returns the matching uploaded file', () => {
    const ctx = makeCtx();
    const file: import('../../src/interfaces/index.ts').UploadedFile = {
      name: 'file',
      filename: 'file.txt',
      data: new Uint8Array([88]),
      mimeType: 'text/plain',
      size: 1,
    };
    ctx.state.set('storage-plugin:uploads', [file]);
    const result = getUploadedFile(ctx, 'file');
    expect(result).toEqual(file);
  });
  it('returns undefined when no uploads exist', () => {
    const ctx = makeCtx();
    expect(getUploadedFile(ctx, 'any')).toBeUndefined();
  });
  it('returns undefined when upload has different name (default fieldname)', () => {
    const ctx = makeCtx();
    const file: import('../../src/interfaces/index.ts').UploadedFile = {
      name: 'other',
      filename: 'other.txt',
      data: new Uint8Array([88]),
      mimeType: 'text/plain',
      size: 1,
    };
    ctx.state.set('storage-plugin:uploads', [file]);
    const result = getUploadedFile(ctx); // defaults to 'file'
    expect(result).toBeUndefined();
  });
  it('returns the first matching file using default fieldname', () => {
    const ctx = makeCtx();
    const files: import('../../src/interfaces/index.ts').UploadedFile[] = [
      {
        name: 'file',
        filename: 'a.txt',
        data: new Uint8Array([1]),
        mimeType: 'text/plain',
        size: 1,
      },
      {
        name: 'file',
        filename: 'b.txt',
        data: new Uint8Array([2]),
        mimeType: 'text/plain',
        size: 1,
      },
    ];
    ctx.state.set('storage-plugin:uploads', files);
    const result = getUploadedFile(ctx); // default fieldname='file'
    expect(result).toEqual(files[0]);
  });
  it('returns undefined for empty uploads array', () => {
    const ctx = makeCtx();
    ctx.state.set('storage-plugin:uploads', []);
    expect(getUploadedFile(ctx, 'any')).toBeUndefined();
  });

  // --- M94b: the accessor arm, and the file/text discriminator ---

  it('an EMPTY filename is NOT an upload, with or without bytes', async () => {
    // Changed: `filename=""` is what an empty <input type="file"> sends, so
    // the part is left out of the uploads whatever bytes travelled with it.
    // The discriminator is still `typeof value === 'string'` — this part DID
    // declare a filename, so the old filename-truthiness trap stays closed.
    const boundary = '----EmptyName';
    const encoder = new TextEncoder();
    const body = new Uint8Array([
      ...encoder.encode(`--${boundary}\r\n`),
      ...encoder.encode('Content-Disposition: form-data; name="file"; filename=""\r\n'),
      ...encoder.encode('Content-Type: application/octet-stream\r\n\r\n'),
      ...encoder.encode('x'),
      ...encoder.encode(`\r\n--${boundary}--\r\n`),
    ]);
    const ctx = makeCtx();
    attachAccessor(ctx, `multipart/form-data; boundary=${boundary}`, body);
    ctx.request.headers.set('content-type', `multipart/form-data; boundary=${boundary}`);
    ctx.request.bytes = () => Promise.resolve(body);
    const mw = createUploadMiddleware();
    let nextCalled = false;
    await mw(ctx, (): Promise<void> => {
      nextCalled = true;
      return Promise.resolve();
    });
    expect(nextCalled).toBe(true);
    const uploads = ctx.state.get('storage-plugin:uploads') as
      import('../../src/interfaces/index.ts').UploadedFile[] | undefined;
    expect(uploads).toEqual([]);
    expect(getUploadedFile(ctx as unknown as IRequestContext)).toBeUndefined();
  });

  it('a part with NO filename under the field name is no longer an upload (§3.8)', async () => {
    // The accepted behaviour change: a plain value under the file field is a
    // form value in the web standard's terms, not an upload.
    const boundary = '----NoName';
    const encoder = new TextEncoder();
    const body = new Uint8Array([
      ...encoder.encode(`--${boundary}\r\n`),
      ...encoder.encode('Content-Disposition: form-data; name="file"\r\n\r\n'),
      ...encoder.encode('plain-value'),
      ...encoder.encode(`\r\n--${boundary}--\r\n`),
    ]);
    const ctx = makeCtx();
    attachAccessor(ctx, `multipart/form-data; boundary=${boundary}`, body);
    ctx.request.headers.set('content-type', `multipart/form-data; boundary=${boundary}`);
    ctx.request.bytes = () => Promise.resolve(body);
    const mw = createUploadMiddleware();
    let nextCalled = false;
    await mw(ctx, (): Promise<void> => {
      nextCalled = true;
      return Promise.resolve();
    });
    expect(nextCalled).toBe(true);
    // A parse that yields no file still writes the (empty) uploads list —
    // `getUploadedFile` reads it as "no upload".
    const uploads = ctx.state.get('storage-plugin:uploads') as
      import('../../src/interfaces/index.ts').UploadedFile[] | undefined;
    expect(uploads?.length).toBe(0);
  });

  it('reads through the request accessor when it is present, delivering the file', async () => {
    const boundary = '----Accessor';
    const encoder = new TextEncoder();
    const body = new Uint8Array([
      ...encoder.encode(`--${boundary}\r\n`),
      ...encoder.encode('Content-Disposition: form-data; name="file"; filename="a.bin"\r\n'),
      ...encoder.encode('Content-Type: application/octet-stream\r\n\r\n'),
      ...encoder.encode('DATA'),
      ...encoder.encode(`\r\n--${boundary}--\r\n`),
    ]);
    const ctx = makeCtx();
    attachAccessor(ctx, `multipart/form-data; boundary=${boundary}`, body);
    ctx.request.headers.set('content-type', `multipart/form-data; boundary=${boundary}`);
    ctx.request.bytes = () => Promise.resolve(body);
    const mw = createUploadMiddleware();
    await mw(ctx, (): Promise<void> => Promise.resolve());
    const uploads = ctx.state.get('storage-plugin:uploads') as
      import('../../src/interfaces/index.ts').UploadedFile[] | undefined;
    expect(uploads?.length).toBe(1);
    expect(uploads?.[0].filename).toBe('a.bin');
    expect(new TextDecoder().decode(uploads?.[0].data ?? new Uint8Array(0))).toBe('DATA');
  });
});

describe('createUploadMiddleware — the M95c Content-Disposition name forms', () => {
  it('R7: delivers an upload whose filename was sent UNQUOTED', async () => {
    const boundary = '----m95cUnquotedFilename';
    const encoder = new TextEncoder();
    const body = new Uint8Array([
      ...encoder.encode(`--${boundary}\r\n`),
      ...encoder.encode('Content-Disposition: form-data; name="file"; filename=a.txt\r\n'),
      ...encoder.encode('Content-Type: text/plain\r\n\r\n'),
      ...encoder.encode('hello'),
      ...encoder.encode(`\r\n--${boundary}--\r\n`),
    ]);
    const ctx = makeCtx();
    ctx.request.headers.set('content-type', `multipart/form-data; boundary=${boundary}`);
    ctx.request.bytes = () => Promise.resolve(body);
    const mw = createUploadMiddleware();
    let nextCalled = false;
    await mw(ctx, (): Promise<void> => {
      nextCalled = true;
      return Promise.resolve();
    });
    expect(nextCalled).toBe(true);

    // The accessor an application calls — the OLD parser delivered this part
    // as a plain text field, so `getUploadedFile()` found nothing for an
    // upload the client did send.
    const file = getUploadedFile(ctx as unknown as IRequestContext, 'file');
    expect(file).toBeDefined();
    expect(file?.filename).toBe('a.txt');
    expect(new TextDecoder().decode(file?.data ?? new Uint8Array(0))).toBe('hello');
  });

  it('R5: a nameless part carrying a filename is delivered under NO field', async () => {
    const boundary = '----m95cNamelessFile';
    const encoder = new TextEncoder();
    const body = new Uint8Array([
      ...encoder.encode(`--${boundary}\r\n`),
      ...encoder.encode('Content-Disposition: form-data; filename=ghost.txt\r\n\r\n'),
      ...encoder.encode('GHOSTDATA'),
      ...encoder.encode(`\r\n--${boundary}--\r\n`),
    ]);
    const ctx = makeCtx();
    ctx.request.headers.set('content-type', `multipart/form-data; boundary=${boundary}`);
    ctx.request.bytes = () => Promise.resolve(body);
    const mw = createUploadMiddleware();
    await mw(ctx, (): Promise<void> => Promise.resolve());

    // The old sentinel would have delivered this under `unknown`; dropped, no
    // field exists and the state list is empty.
    const uploads = ctx.state.get('storage-plugin:uploads') as
      import('../../src/interfaces/index.ts').UploadedFile[] | undefined;
    expect(uploads).toEqual([]);
    expect(getUploadedFile(ctx as unknown as IRequestContext, 'unknown')).toBeUndefined();
  });
});

describe('getUploadedFiles and the empty-file-field / %22 rules', () => {
  /** Builds a real multipart body from the given parts, in order. */
  function multipartBody(
    boundary: string,
    parts: readonly { name: string; filename?: string; type?: string; data: string }[],
  ): Uint8Array {
    const encoder = new TextEncoder();
    const bytes: number[] = [];
    for (const part of parts) {
      bytes.push(...encoder.encode(`--${boundary}\r\n`));
      let disposition = `Content-Disposition: form-data; name="${part.name}"`;
      if (part.filename !== undefined) disposition += `; filename="${part.filename}"`;
      bytes.push(...encoder.encode(`${disposition}\r\n`));
      if (part.type !== undefined) bytes.push(...encoder.encode(`Content-Type: ${part.type}\r\n`));
      bytes.push(...encoder.encode('\r\n'));
      bytes.push(...encoder.encode(part.data));
      bytes.push(...encoder.encode('\r\n'));
    }
    bytes.push(...encoder.encode(`--${boundary}--\r\n`));
    return new Uint8Array(bytes);
  }

  async function runUpload(
    body: Uint8Array,
    boundary: string,
    options?: UploadMiddlewareOptions,
  ): Promise<{ ctx: IRequestContext; nextCalled: boolean; status: number }> {
    const ctx = makeCtx();
    attachAccessor(ctx, `multipart/form-data; boundary=${boundary}`, body);
    ctx.request.headers.set('content-type', `multipart/form-data; boundary=${boundary}`);
    ctx.request.bytes = () => Promise.resolve(body);
    const mw = createUploadMiddleware(options);
    let nextCalled = false;
    await mw(ctx, (): Promise<void> => {
      nextCalled = true;
      return Promise.resolve();
    });
    return {
      ctx,
      nextCalled,
      status: (ctx.response as unknown as { _lastStatus: number })._lastStatus,
    };
  }

  it('returns every file of the field in the order the client sent them', async () => {
    const boundary = '----Order';
    const body = multipartBody(boundary, [
      { name: 'file', filename: 'a.txt', type: 'text/plain', data: 'A' },
      { name: 'file', filename: 'b.txt', type: 'text/plain', data: 'B' },
      { name: 'file', filename: 'c.txt', type: 'text/plain', data: 'C' },
    ]);
    const { ctx, nextCalled } = await runUpload(body, boundary);
    expect(nextCalled).toBe(true);
    const files = getUploadedFiles(ctx);
    expect(files.map((file) => file.filename)).toEqual(['a.txt', 'b.txt', 'c.txt']);
    // getUploadedFile stays the FIRST of the same lookup.
    expect(getUploadedFile(ctx)?.filename).toBe('a.txt');
  });

  it('returns only the requested field, and [] for a field with no upload', async () => {
    // The middleware parses its configured field only; here that is 'avatar',
    // so the 'file' part beside it is not an upload this middleware stored.
    const boundary = '----Fields';
    const body = multipartBody(boundary, [
      { name: 'avatar', filename: 'pic1.png', type: 'image/png', data: 'P1' },
      { name: 'file', filename: 'ignored.txt', type: 'text/plain', data: 'M' },
      { name: 'avatar', filename: 'pic2.png', type: 'image/png', data: 'P2' },
    ]);
    const { ctx } = await runUpload(body, boundary, { fieldname: 'avatar' });
    expect(getUploadedFiles(ctx, 'avatar').map((file) => file.filename)).toEqual([
      'pic1.png',
      'pic2.png',
    ]);
    // A field the middleware did not parse, and one that does not exist.
    expect(getUploadedFiles(ctx, 'file')).toEqual([]);
    expect(getUploadedFiles(ctx, 'absent')).toEqual([]);
    // The default field is 'file', which this run did not parse.
    expect(getUploadedFiles(ctx)).toEqual([]);
  });

  it('returns [] when the middleware never ran', () => {
    const ctx = makeCtx();
    expect(getUploadedFiles(ctx)).toEqual([]);
    expect(getUploadedFiles(ctx, 'avatar')).toEqual([]);
  });

  it('turns %22 back into a double quote and decodes nothing else', async () => {
    const boundary = '----Quote';
    const body = multipartBody(boundary, [
      { name: 'file', filename: 'a%22b%0D%0A%41.txt', type: 'text/plain', data: 'Q' },
    ]);
    const { ctx } = await runUpload(body, boundary);
    const file = getUploadedFile(ctx);
    // Only %22 is decoded; %0D, %0A and %41 stay exactly as sent.
    expect(file?.filename).toBe('a"b%0D%0A%41.txt');
  });

  it('an empty file field with ZERO bytes is left out', async () => {
    const boundary = '----EmptyZero';
    const body = multipartBody(boundary, [
      { name: 'file', filename: '', type: 'application/octet-stream', data: '' },
    ]);
    const { ctx, nextCalled } = await runUpload(body, boundary);
    expect(nextCalled).toBe(true);
    expect(getUploadedFiles(ctx)).toEqual([]);
    expect(getUploadedFile(ctx)).toBeUndefined();
  });

  it('an empty file field WITH bytes is left out', async () => {
    const boundary = '----EmptyBytes';
    const body = multipartBody(boundary, [
      { name: 'file', filename: '', type: 'application/octet-stream', data: 'leftover' },
    ]);
    const { ctx, nextCalled } = await runUpload(body, boundary);
    expect(nextCalled).toBe(true);
    expect(getUploadedFiles(ctx)).toEqual([]);
  });

  it('an empty field beside a real file does not count against maxFiles: 1', async () => {
    const boundary = '----EmptyBeside';
    const body = multipartBody(boundary, [
      { name: 'file', filename: '', type: 'application/octet-stream', data: '' },
      { name: 'file', filename: 'real.txt', type: 'text/plain', data: 'R' },
    ]);
    const { ctx, nextCalled, status } = await runUpload(body, boundary, { maxFiles: 1 });
    expect(nextCalled).toBe(true);
    expect(status).toBe(200);
    expect(getUploadedFiles(ctx).map((file) => file.filename)).toEqual(['real.txt']);
  });

  it('an empty field is left out before maxSize is checked', async () => {
    const boundary = '----EmptyBig';
    const body = multipartBody(boundary, [
      { name: 'file', filename: '', type: 'application/octet-stream', data: 'x'.repeat(64) },
      { name: 'file', filename: 'small.txt', type: 'text/plain', data: 'ok' },
    ]);
    const { ctx, nextCalled, status } = await runUpload(body, boundary, { maxSize: 8 });
    expect(nextCalled).toBe(true);
    expect(status).toBe(200);
    expect(getUploadedFiles(ctx).map((file) => file.filename)).toEqual(['small.txt']);
  });

  it('an empty field is left out before allowedMimeTypes is checked', async () => {
    const boundary = '----EmptyMime';
    const body = multipartBody(boundary, [
      { name: 'file', filename: '', type: 'application/x-empty', data: '' },
      { name: 'file', filename: 'ok.txt', type: 'text/plain', data: 'ok' },
    ]);
    const { ctx, nextCalled, status } = await runUpload(body, boundary, {
      allowedMimeTypes: ['text/plain'],
    });
    expect(nextCalled).toBe(true);
    expect(status).toBe(200);
    expect(getUploadedFiles(ctx).map((file) => file.filename)).toEqual(['ok.txt']);
  });
});
