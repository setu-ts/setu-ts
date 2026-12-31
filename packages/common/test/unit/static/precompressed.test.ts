import type { IFileSystem } from '../../../src/index.ts';
import { describe, expect, it } from 'vitest';
import {
  contentEncodingFor,
  findPrecompressedSidecar,
  parseAcceptEncoding,
  preferredEncodings,
} from '../../../src/static/precompressed.ts';

describe('contentEncodingFor', () => {
  it('translates filename formats to HTTP content-coding tokens', () => {
    expect(contentEncodingFor('gz')).toBe('gzip');
    expect(contentEncodingFor('br')).toBe('br');
    expect(contentEncodingFor('custom')).toBe('custom');
  });
});

describe('preferredEncodings — the Accept-Encoding weight table', () => {
  it.each([
    // Highest weight first; on equal weight brotli ahead of gzip, gzip ahead
    // of the plain file. A token neither named nor covered by '*' is absent.
    ['gzip, br', ['br', 'gzip']],
    ['br, gzip', ['br', 'gzip']],
    ['gzip;q=0.5, br;q=1.0', ['br', 'gzip']],
    ['gzip;q=1.0, br;q=0.5', ['gzip', 'br']],
    ['br;q=0.5, gzip;q=0.5', ['br', 'gzip']],
    ['gzip', ['gzip']],
    ['br', ['br']],
    ['identity', ['identity']],
    // q=0 is never a candidate.
    ['br;q=0, gzip', ['gzip']],
    ['gzip;q=0', []],
    // The parameter's name ignores case.
    ['gzip;Q=0, br;Q=0.5', ['br']],
    ['br;q=0, gzip;q=0', []],
    // identity ranked above both compressed forms serves the plain file first.
    ['identity;q=1, br;q=0.8, gzip;q=0.5', ['identity', 'br', 'gzip']],
    ['identity;q=0.5, br;q=0.8', ['br', 'identity']],
    ['identity;q=0.9, gzip;q=0.5', ['identity', 'gzip']],
    // '*' applies to every name not listed; an explicit entry beats it.
    ['*', ['br', 'gzip', 'identity']],
    ['*;q=0', []],
    ['br;q=0, *', ['gzip', 'identity']],
    // A parameter that is no quality leaves the encoding at full weight.
    ['br;level=0', ['br']],
    ['br, *;q=0', ['br']],
    ['gzip;q=0.5, *', ['br', 'identity', 'gzip']],
    // A name with no sidecar support is never ordered.
    ['deflate', []],
    ['', []],
  ])('%s → %j', (header, expected) => {
    expect(preferredEncodings(header)).toEqual(expected);
  });
});

describe('parseAcceptEncoding', () => {
  it('should parse simple encoding', () => {
    const result = parseAcceptEncoding('gzip');
    expect(result).toEqual([{ encoding: 'gzip', quality: 1.0 }]);
  });

  it('reads the weight whatever the case of its name', () => {
    expect(parseAcceptEncoding('gzip;Q=0')).toEqual([{ encoding: 'gzip', quality: 0 }]);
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

  it('should prefer brotli over gzip on equal weight', async () => {
    const result = await findPrecompressedSidecar({
      fs,
      originalPath: '/root/test.js',
      originalStat: { isFile: true, isDirectory: false, size: 100 },
      acceptEncoding: 'gzip, br',
    });
    expect(result).not.toBeNull();
    expect(result!.format).toBe('br');
  });

  it('probes the higher-weighted encoding first even when it is gzip', async () => {
    const both: IFileSystem = {
      ...fs,
      stat: (path: string) =>
        path.endsWith('.br') || path.endsWith('.gz')
          ? Promise.resolve({ isFile: true, isDirectory: false, size: 50 })
          : Promise.reject(new Error('ENOENT')),
    };
    const result = await findPrecompressedSidecar({
      fs: both,
      originalPath: '/root/test.js',
      originalStat: { isFile: true, isDirectory: false, size: 100 },
      acceptEncoding: 'gzip;q=1, br;q=0.5',
    });
    expect(result!.format).toBe('gz');
  });

  it('serves the plain file when identity outranks every sidecar', async () => {
    const result = await findPrecompressedSidecar({
      fs,
      originalPath: '/root/test.js',
      originalStat: { isFile: true, isDirectory: false, size: 100 },
      acceptEncoding: 'identity;q=1, br;q=0.8',
    });
    expect(result).toBeNull();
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

describe('review regression — explicit q=0 beats the wildcard', () => {
  it('refuses brotli when it is explicitly rejected alongside a wildcard', () => {
    expect(preferredEncodings('br;q=0, *')).not.toContain('br');
  });

  it('still orders an encoding covered only by the wildcard', () => {
    expect(preferredEncodings('br;q=0, *')).toContain('gzip');
  });

  it('orders an explicitly listed encoding', () => {
    expect(preferredEncodings('br, gzip')).toContain('br');
  });
});
