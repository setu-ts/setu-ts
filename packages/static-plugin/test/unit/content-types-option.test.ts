/**
 * The `contentTypes` option: validated and normalized when the handler is
 * created, and consulted before the built-in content-type table when a file is
 * served.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import type { IFileSystem, IRequestContext } from '@setu-ts/common';
import { createStaticHandler } from '../../src/index.ts';
import { readContentTypes } from '../../src/handler/static-handler.ts';

/** A minimal filesystem serving one file at `/root/notes.md`. */
function makeFs(): IFileSystem {
  const body = new TextEncoder().encode('hello');
  return {
    stat: (path: string) =>
      path === '/root/notes.md'
        ? Promise.resolve({
            isFile: true,
            isDirectory: false,
            size: body.length,
            mtime: new Date(0),
          })
        : Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })),
    readFile: () => Promise.resolve(body),
    writeFile: () => Promise.resolve(),
    readdir: () => Promise.resolve([]),
    mkdir: () => Promise.resolve(),
    rm: () => Promise.resolve(),
  };
}

/** A request context whose response records the headers it is given. */
function makeCtx(path: string): { ctx: IRequestContext; headers: Headers } {
  const headers = new Headers();
  const response = {
    status() {
      return response;
    },
    header(k: string, v: string) {
      headers.set(k, v);
      return response;
    },
    appendHeader(k: string, v: string) {
      headers.append(k, v);
      return response;
    },
    send() {
      return { __handlerResult: true };
    },
    stream() {
      return { __handlerResult: true };
    },
  };
  const ctx = {
    request: { method: 'GET', path, url: `http://localhost${path}`, headers: new Headers() },
    response,
    services: { has: () => false },
  };
  return { ctx: ctx as unknown as IRequestContext, headers };
}

describe('readContentTypes normalization', () => {
  it('lower-cases keys and strips their leading dot', () => {
    expect(readContentTypes({ '.MD': 'text/x-custom', TXT: 'text/plain' })).toEqual({
      md: 'text/x-custom',
      txt: 'text/plain',
    });
  });

  it('returns undefined when the option is absent', () => {
    expect(readContentTypes(undefined)).toBeUndefined();
  });

  it('accepts an empty map', () => {
    expect(readContentTypes({})).toEqual({});
  });

  it('keeps a constructor key only when the caller listed it', () => {
    expect(readContentTypes({ constructor: 'text/x-custom' })).toEqual({
      constructor: 'text/x-custom',
    });
  });
});

describe('contentTypes is checked when the handler is created', () => {
  const build = (contentTypes: unknown): unknown =>
    createStaticHandler({
      fs: makeFs(),
      root: '/root',
      urlPrefix: '/',
      index: 'index.html',
      contentTypes: contentTypes as Readonly<Record<string, string>>,
    });

  it.each([
    ['an empty extension', { '': 'text/plain' }],
    ['a lone dot', { '.': 'text/plain' }],
    ['a key with a slash', { 'a/b': 'text/plain' }],
    ['a value without a subtype', { md: 'plain' }],
    ['an empty subtype', { md: 'text/' }],
    ['an empty type', { md: '/plain' }],
    ['a space in the type', { md: 'text plain' }],
    ['an empty parameter', { md: 'text/plain;' }],
    ['a control character in the value', { md: 'text/plain\r\nX-Injected: 1' }],
    ['a character above U+00FF', { md: 'text/plain; title=€' }],
    ['an empty value', { md: '' }],
    ['a non-string value', { md: 123 }],
    ['a key with two extensions', { 'tar.gz': 'application/gzip' }],
  ])('refuses %s', (_label, contentTypes) => {
    expect(() => build(contentTypes)).toThrow(/contentTypes/);
  });

  it.each([
    ['a plain type', { md: 'text/plain' }],
    ['a type with parameters', { md: 'text/plain; charset=utf-8' }],
    ['a dotted upper-case key', { '.MD': 'text/x-custom' }],
  ])('accepts %s', (_label, contentTypes) => {
    expect(() => build(contentTypes)).not.toThrow();
  });

  it.each([[null], [[]], ['text/plain'], [123]])('refuses a non-record value %j', (value) => {
    expect(() => build(value)).toThrow(/contentTypes/);
  });
});

describe('contentTypes is consulted before the built-in table when serving', () => {
  it('overrides the built-in type for a listed extension', async () => {
    const handler = createStaticHandler({
      fs: makeFs(),
      root: '/root',
      urlPrefix: '/',
      index: 'index.html',
      contentTypes: { md: 'text/plain; charset=utf-8' },
    });
    const { ctx, headers } = makeCtx('/notes.md');
    await handler(ctx);
    expect(headers.get('Content-Type')).toBe('text/plain; charset=utf-8');
  });

  it('matches a dotted upper-case key against a lower-case path', async () => {
    const handler = createStaticHandler({
      fs: makeFs(),
      root: '/root',
      urlPrefix: '/',
      index: 'index.html',
      contentTypes: { '.MD': 'text/x-custom' },
    });
    const { ctx, headers } = makeCtx('/notes.md');
    await handler(ctx);
    expect(headers.get('Content-Type')).toBe('text/x-custom');
  });

  it('keeps the built-in type for an unlisted extension', async () => {
    const handler = createStaticHandler({
      fs: makeFs(),
      root: '/root',
      urlPrefix: '/',
      index: 'index.html',
      contentTypes: { txt: 'text/x-custom' },
    });
    const { ctx, headers } = makeCtx('/notes.md');
    await handler(ctx);
    expect(headers.get('Content-Type')).toBe('text/markdown; charset=utf-8');
  });
});
