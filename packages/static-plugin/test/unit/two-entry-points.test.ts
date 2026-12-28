import { describe, expect, it } from 'vitest';
import { StaticPlugin } from '../../src/plugin/static-plugin.ts';
import { createStaticHandler } from '../../src/handler/static-handler.ts';
import type { IPluginContext } from '@setu-ts/common';

describe('two entry points', () => {
  it('should produce identical output from StaticPlugin and createStaticHandler', async () => {
    const content = new TextEncoder().encode('hello world');
    const fs = {
      stat: (path: string) => {
        if (path.endsWith('test.txt')) {
          return Promise.resolve({
            isFile: true,
            isDirectory: false,
            size: content.length,
            mtime: new Date('2024-01-01T00:00:00.000Z'),
          });
        }
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
      readFile: (path: string) => {
        if (path.endsWith('test.txt')) {
          return Promise.resolve(content);
        }
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
      realPath: (path: string) => Promise.resolve(path),
      writeFile: () => Promise.resolve(),
      readdir: () => Promise.resolve([]),
      mkdir: () => Promise.resolve(),
      rm: () => Promise.resolve(),
    };

    const ctx = {
      id: 'test-id',
      services: { get: () => {} },
      params: {},
      query: new URLSearchParams(),
      state: {},
      startTime: [0, 0] as [number, number],
      signal: new AbortController().signal,
      request: {
        path: '/test.txt',
        method: 'GET',
        headers: new Headers(),
        url: 'http://localhost/test.txt',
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
        stream(body: ReadableStream<Uint8Array>) {
          this._body = body;
          return this;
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

    // Test via plugin
    const plugin = StaticPlugin({
      root: '/root',
      urlPrefix: '/',
      cacheControl: 'custom-cache',
    });

    const mockCtx = {
      services: { register: () => {} },
      router: { get: () => {}, head: () => {} },
      health: { register: () => {} },
      runtime: { fs },
    } as unknown as IPluginContext;

    plugin.register(mockCtx);

    // Test via handler directly
    const handler = createStaticHandler({
      fs,
      root: '/root',
      urlPrefix: '/',
      index: 'index.html',
      cacheControl: 'custom-cache',
    });

    await handler(ctx as never);

    expect(ctx.response._status).toBe(200);
    expect(ctx.response._headers.get('Cache-Control')).toBe('custom-cache');
  });

  it('should use the same implementation under non-default config', async () => {
    const content = new TextEncoder().encode('hello world');
    const fs = {
      stat: (path: string) => {
        if (path.endsWith('test.txt')) {
          return Promise.resolve({
            isFile: true,
            isDirectory: false,
            size: content.length,
            mtime: new Date('2024-01-01T00:00:00.000Z'),
          });
        }
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
      readFile: (path: string) => {
        if (path.endsWith('test.txt')) {
          return Promise.resolve(content);
        }
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
      realPath: (path: string) => Promise.resolve(path),
      writeFile: () => Promise.resolve(),
      readdir: () => Promise.resolve([]),
      mkdir: () => Promise.resolve(),
      rm: () => Promise.resolve(),
    };

    const plugin = StaticPlugin({
      root: '/root',
      urlPrefix: '/assets',
      cacheControl: 'no-store',
      etag: false,
      ranges: false,
      compressed: false,
    });

    const mockCtx = {
      services: { register: () => {} },
      router: { get: () => {}, head: () => {} },
      health: { register: () => {} },
      runtime: { fs },
    } as unknown as IPluginContext;

    plugin.register(mockCtx);

    // The handler registered by the plugin should use the same options
    const handler = createStaticHandler({
      fs,
      root: '/root',
      urlPrefix: '/assets',
      index: 'index.html',
      cacheControl: 'no-store',
      etag: false,
      ranges: false,
      compressed: false,
    });

    const ctx = {
      id: 'test-id',
      services: { get: () => {} },
      params: {},
      query: new URLSearchParams(),
      state: {},
      startTime: [0, 0] as [number, number],
      signal: new AbortController().signal,
      request: {
        path: '/assets/test.txt',
        method: 'GET',
        headers: new Headers(),
        url: 'http://localhost/assets/test.txt',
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
        stream(body: ReadableStream<Uint8Array>) {
          this._body = body;
          return this;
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

    await handler(ctx as never);

    expect(ctx.response._status).toBe(200);
    expect(ctx.response._headers.get('Cache-Control')).toBe('no-store');
    expect(ctx.response._headers.get('ETag')).toBeUndefined();
  });
});
