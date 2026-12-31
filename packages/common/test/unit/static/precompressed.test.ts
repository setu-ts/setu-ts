import type { IFileSystem } from '../../../src/index.ts';
import { describe, expect, it } from 'vitest';
import {
  contentEncodingFor,
  findPrecompressedSidecar,
  getOriginalContentType,
  isEncodingAcceptable,
  parseAcceptEncoding,
} from '../../../src/static/precompressed.ts';

describe('contentEncodingFor', () => {
  it('translates filename formats to HTTP content-coding tokens', () => {
    expect(contentEncodingFor('gz')).toBe('gzip');
    expect(contentEncodingFor('br')).toBe('br');
    expect(contentEncodingFor('custom')).toBe('custom');
  });
});

describe('isEncodingAcceptable', () => {
  it('should accept br when present', () => {
    expect(isEncodingAcceptable('gzip, br', 'br')).toBe(true);
  });

  it('should accept gzip when present', () => {
    expect(isEncodingAcceptable('gzip, br', 'gz')).toBe(true);
  });

  it('should reject when not present', () => {
    expect(isEncodingAcceptable('gzip', 'br')).toBe(false);
  });

  it('should accept any encoding with wildcard', () => {
    expect(isEncodingAcceptable('*', 'br')).toBe(true);
  });

  it('should handle empty encoding list', () => {
    expect(isEncodingAcceptable('', 'br')).toBe(false);
  });

  it('should handle whitespace in encodings', () => {
    expect(isEncodingAcceptable('  gzip  ,  br  ', 'br')).toBe(true);
  });

  it('should respect quality values', () => {
    expect(isEncodingAcceptable('gzip;q=0.5, br;q=1.0', 'br')).toBe(true);
    expect(isEncodingAcceptable('gzip;q=0.5, br;q=1.0', 'gz')).toBe(true);
  });

  it('ignores a parameter that is not a quality', () => {
    expect(isEncodingAcceptable('br;level=0', 'br')).toBe(true);
  });

  it('should reject q=0 encoding', () => {
    expect(isEncodingAcceptable('gzip;q=0', 'gz')).toBe(false);
    expect(isEncodingAcceptable('gzip;Q=0', 'gz')).toBe(false);
    expect(isEncodingAcceptable('gzip;q=0, br', 'gz')).toBe(false);
  });

  it('should accept identity when explicitly listed', () => {
    expect(isEncodingAcceptable('identity', 'br')).toBe(false);
    expect(isEncodingAcceptable('identity, gzip', 'gz')).toBe(true);
  });
});

describe('parseAcceptEncoding', () => {
  it('should parse simple encoding', () => {
    const result = parseAcceptEncoding('gzip');
    expect(result).toEqual([{ encoding: 'gzip', quality: 1.0 }]);
  });

  it('should parse multiple encodings', () => {
    const result = parseAcceptEncoding('gzip, br');
    expect(result).toHaveLength(2);
    expect(result[0].encoding).toBe('gzip');
    expect(result[1].encoding).toBe('br');
  });

  it('should parse quality values', () => {
    const result = parseAcceptEncoding('gzip;q=0.5, br;q=1.0');
    expect(result).toEqual([
      { encoding: 'br', quality: 1.0 },
      { encoding: 'gzip', quality: 0.5 },
    ]);
  });

  it('should sort by quality descending', () => {
    const result = parseAcceptEncoding('br;q=0.3, gzip;q=0.8, identity');
    expect(result.map((e) => e.encoding)).toEqual(['identity', 'gzip', 'br']);
  });
});

describe('findPrecompressedSidecar', () => {
  const fs = {
    stat: (path: string) => {
      if (path.endsWith('.br')) {
        return Promise.resolve({ isFile: true, isDirectory: false, size: 50 });
      }
      throw new Error('ENOENT');
    },
    readFile: () => Promise.resolve(new Uint8Array()),
    writeFile: () => Promise.resolve(),
    readdir: () => Promise.resolve([]),
    mkdir: () => Promise.resolve(),
    rm: () => Promise.resolve(),
    realPath: (path: string) => Promise.resolve(path),
  };

  it('should prefer brotli over gzip', async () => {
    const result = await findPrecompressedSidecar({
      fs,
      originalPath: '/root/test.js',
      originalStat: { isFile: true, isDirectory: false, size: 100 },
      acceptEncoding: 'gzip, br',
    });
    expect(result).not.toBeNull();
    expect(result!.format).toBe('br');
  });

  it('should return null when no sidecar exists', async () => {
    const fsNoSidecar = {
      stat: () => {
        throw new Error('ENOENT');
      },
      readFile: () => Promise.resolve(new Uint8Array()),
      writeFile: () => Promise.resolve(),
      readdir: () => Promise.resolve([]),
      mkdir: () => Promise.resolve(),
      rm: () => Promise.resolve(),
      realPath: (path: string) => Promise.resolve(path),
    };

    const result = await findPrecompressedSidecar({
      fs: fsNoSidecar,
      originalPath: '/root/test.js',
      originalStat: { isFile: true, isDirectory: false, size: 100 },
      acceptEncoding: 'gzip, br',
    });
    expect(result).toBeNull();
  });

  it('reports a filesystem failure when asked to, but never a missing sidecar', async () => {
    const find = (code: string, reportFailure: boolean) =>
      findPrecompressedSidecar(
        {
          fs: { ...fs, stat: () => Promise.reject(Object.assign(new Error('stat'), { code })) },
          originalPath: '/root/test.js',
          originalStat: { isFile: true, isDirectory: false, size: 100 },
          acceptEncoding: 'br',
        },
        reportFailure,
      );
    await expect(find('EACCES', true)).rejects.toMatchObject({ code: 'EACCES' });
    expect(await find('EACCES', false)).toBeNull();
    expect(await find('ENOENT', true)).toBeNull();
  });

  it('should return null when accept-encoding is absent', async () => {
    const result = await findPrecompressedSidecar({
      fs,
      originalPath: '/root/test.js',
      originalStat: { isFile: true, isDirectory: false, size: 100 },
    });
    expect(result).toBeNull();
  });

  it('should use sidecar stat for ETag', async () => {
    const result = await findPrecompressedSidecar({
      fs,
      originalPath: '/root/test.js',
      originalStat: { isFile: true, isDirectory: false, size: 100 },
      acceptEncoding: 'br',
    });
    expect(result).not.toBeNull();
    expect(result!.stat.size).toBe(50);
  });

  it('should fall back to gzip when brotli is not available', async () => {
    const fsGzOnly = {
      stat: (path: string) => {
        if (path.endsWith('.gz')) {
          return Promise.resolve({ isFile: true, isDirectory: false, size: 60 });
        }
        throw new Error('ENOENT');
      },
      readFile: () => Promise.resolve(new Uint8Array()),
      writeFile: () => Promise.resolve(),
      readdir: () => Promise.resolve([]),
      mkdir: () => Promise.resolve(),
      rm: () => Promise.resolve(),
      realPath: (path: string) => Promise.resolve(path),
    };

    const result = await findPrecompressedSidecar({
      fs: fsGzOnly,
      originalPath: '/root/test.js',
      originalStat: { isFile: true, isDirectory: false, size: 100 },
      acceptEncoding: 'gzip, br',
    });
    expect(result).not.toBeNull();
    expect(result!.format).toBe('gz');
  });

  it('should return null when sidecar exists but encoding is not acceptable', async () => {
    const fsBrOnly = {
      stat: (path: string) => {
        if (path.endsWith('.br')) {
          return Promise.resolve({ isFile: true, isDirectory: false, size: 50 });
        }
        throw new Error('ENOENT');
      },
      readFile: () => Promise.resolve(new Uint8Array()),
      writeFile: () => Promise.resolve(),
      readdir: () => Promise.resolve([]),
      mkdir: () => Promise.resolve(),
      rm: () => Promise.resolve(),
      realPath: (path: string) => Promise.resolve(path),
    };

    const result = await findPrecompressedSidecar({
      fs: fsBrOnly,
      originalPath: '/root/test.js',
      originalStat: { isFile: true, isDirectory: false, size: 100 },
      acceptEncoding: 'gzip',
    });
    expect(result).toBeNull();
  });

  it('should use sidecar ETag for conditional responses', async () => {
    const fsBrOnly = {
      stat: (path: string) => {
        if (path.endsWith('.br')) {
          return Promise.resolve({ isFile: true, isDirectory: false, size: 50 });
        }
        throw new Error('ENOENT');
      },
      readFile: () => Promise.resolve(new Uint8Array()),
      writeFile: () => Promise.resolve(),
      readdir: () => Promise.resolve([]),
      mkdir: () => Promise.resolve(),
      rm: () => Promise.resolve(),
      realPath: (path: string) => Promise.resolve(path),
    };

    const result = await findPrecompressedSidecar({
      fs: fsBrOnly,
      originalPath: '/root/test.js',
      originalStat: { isFile: true, isDirectory: false, size: 100 },
      acceptEncoding: 'br',
    });
    expect(result).not.toBeNull();
    expect(result!.stat.size).toBe(50);
  });
});

describe('quality values', () => {
  it.each([
    ['1', 1],
    ['0.5', 0.5],
    ['.5', 0.5],
    ['0', 0],
    ['0.', 0],
    // Not a number, so the entry keeps the default.
    ['.', 1],
    ['0.5.5', 1],
    ['x', 1],
  ])('reads q=%s as %d', (given, quality) => {
    expect(parseAcceptEncoding(`br;q=${given}`)).toEqual([{ encoding: 'br', quality }]);
  });

  it('reads a long value in time that grows with its length', () => {
    const started = performance.now();
    expect(parseAcceptEncoding(`br;q=${'1'.repeat(200_000)}x`)).toEqual([
      { encoding: 'br', quality: 1 },
    ]);
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});

describe('sidecars the client does not accept', () => {
  it('are not read, so their errors do not fail the request', async () => {
    const read: string[] = [];
    const fs = {
      stat: (path: string) => {
        read.push(path);
        return path.endsWith('.br')
          ? Promise.reject(new Error('EIO'))
          : Promise.resolve({ isFile: true, isDirectory: false, size: 50 });
      },
    } as unknown as IFileSystem;
    const options = {
      fs,
      originalPath: '/root/test.js',
      originalStat: { isFile: true, isDirectory: false, size: 100 },
    };
    const found = await findPrecompressedSidecar({ ...options, acceptEncoding: 'gzip' }, true);
    expect(found?.path).toBe('/root/test.js.gz');
    expect(read).toEqual(['/root/test.js.gz']);
    await expect(
      findPrecompressedSidecar({ ...options, acceptEncoding: 'br, gzip' }, true),
    ).rejects.toThrow('EIO');
  });
});

describe('getOriginalContentType', () => {
  it('should return the content type for the original path', () => {
    const contentType = getOriginalContentType('/root/test.js');
    expect(contentType).toBe('text/javascript; charset=utf-8');
  });

  it('should return application/octet-stream for unknown extensions', () => {
    const contentType = getOriginalContentType('/root/test.unknown');
    expect(contentType).toBe('application/octet-stream');
  });
});

describe('review regression — explicit q=0 beats the wildcard', () => {
  it('refuses brotli when it is explicitly rejected alongside a wildcard', () => {
    expect(isEncodingAcceptable('br;q=0, *', 'br')).toBe(false);
  });

  it('still accepts an encoding covered only by the wildcard', () => {
    expect(isEncodingAcceptable('br;q=0, *', 'gz')).toBe(true);
  });

  it('accepts an explicitly listed encoding', () => {
    expect(isEncodingAcceptable('br, gzip', 'br')).toBe(true);
  });
});
