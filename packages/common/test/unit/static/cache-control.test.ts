import { describe, expect, it } from 'vitest';
import { DEFAULT_MUTABLE, resolveCacheControl } from '../../../src/static/cache-control.ts';

describe('resolveCacheControl', () => {
  it('gives every file the must-revalidate default, whatever its name', () => {
    // The default no longer reads the file name: a hash-shaped suffix earns no
    // special cache, and an ordinary name keeps the value it always had.
    for (const path of [
      'index.html',
      'style.css',
      'index-a1b2c3d4.js',
      '/assets/entry.client-A9acsx54.js',
      '/assets/manifest-b7075365.js',
      '/report-2024-01-15.pdf',
      '/assets/styles-production.css',
    ]) {
      expect(resolveCacheControl(path, {}), path).toBe(DEFAULT_MUTABLE);
      expect(resolveCacheControl(path, {}), path).toBe('public, max-age=0, must-revalidate');
    }
  });

  it('should use string override verbatim', () => {
    const result = resolveCacheControl('index.html', { cacheControl: 'no-cache' });
    expect(result).toBe('no-cache');
  });

  it('gives a hashed build folder a long lifetime through the option', () => {
    // The long-lived policy is the caller's to give, never guessed from a name.
    const immutable = 'public, max-age=31536000, immutable';
    expect(resolveCacheControl('/assets/app-a1b2c3d4.js', { cacheControl: immutable })).toBe(
      immutable,
    );
    const policy = (requestPath: string): string =>
      requestPath.startsWith('/assets/') ? immutable : DEFAULT_MUTABLE;
    expect(resolveCacheControl('/assets/app-a1b2c3d4.js', { cacheControl: policy })).toBe(
      immutable,
    );
    expect(resolveCacheControl('/index.html', { cacheControl: policy })).toBe(DEFAULT_MUTABLE);
  });

  it('should call function override with the request path', () => {
    const seen: string[] = [];
    const fn = (path: string): string => {
      seen.push(path);
      return 'custom';
    };
    const result = resolveCacheControl('/assets/test.js', { cacheControl: fn });
    expect(result).toBe('custom');
    expect(seen).toEqual(['/assets/test.js']);
  });
});

it('requires the cacheControl option to be text or a function', () => {
  expect(() => resolveCacheControl('/file', { cacheControl: null as unknown as string })).toThrow(
    /'cacheControl'/,
  );
});

it('requires the cacheControl callback to return a string and permits an empty string', () => {
  expect(() =>
    resolveCacheControl('/file', { cacheControl: () => null as unknown as string }),
  ).toThrow(TypeError);
  expect(resolveCacheControl('/file', { cacheControl: () => '' })).toBe('');
});

it('refuses a cacheControl promise and observes its rejection', async () => {
  const callback = (() => Promise.reject(new Error('callback failed'))) as unknown as () => string;
  let error: unknown;
  try {
    resolveCacheControl('/file', { cacheControl: callback });
  } catch (cause) {
    error = cause;
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(error).toBeInstanceOf(TypeError);
});
