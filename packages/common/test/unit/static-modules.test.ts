import { describe, expect, it } from 'vitest';
import { contentTypeFor, resolveContentType } from '../../src/static/content-types.ts';
import {
  assertRealPathContained,
  isLexicallyContained,
} from '../../src/static/path-containment.ts';

describe('content-types', () => {
  it('should return correct content type for known extensions', () => {
    expect(contentTypeFor('test.js')).toBe('text/javascript; charset=utf-8');
    expect(contentTypeFor('test.css')).toBe('text/css; charset=utf-8');
    expect(contentTypeFor('test.html')).toBe('text/html; charset=utf-8');
    expect(contentTypeFor('test.json')).toBe('application/json; charset=utf-8');
    expect(contentTypeFor('test.png')).toBe('image/png');
  });

  it('should be case-insensitive', () => {
    expect(contentTypeFor('test.JS')).toBe('text/javascript; charset=utf-8');
    expect(contentTypeFor('test.CSS')).toBe('text/css; charset=utf-8');
  });

  it('should return octet-stream for unknown extensions', () => {
    expect(contentTypeFor('test.unknown')).toBe('application/octet-stream');
  });

  it('should return octet-stream for no extension', () => {
    expect(contentTypeFor('test')).toBe('application/octet-stream');
  });

  it.each([
    ['webmanifest', 'application/manifest+json'],
    ['avif', 'image/avif'],
    ['webp', 'image/webp'],
    ['jxl', 'image/jxl'],
    ['heic', 'image/heic'],
    ['mjs', 'text/javascript; charset=utf-8'],
    ['cjs', 'text/javascript; charset=utf-8'],
    ['map', 'application/json; charset=utf-8'],
    ['md', 'text/markdown; charset=utf-8'],
    ['csv', 'text/csv; charset=utf-8'],
    ['ics', 'text/calendar; charset=utf-8'],
    ['yaml', 'application/yaml'],
    ['yml', 'application/yaml'],
    ['rss', 'application/rss+xml'],
    ['atom', 'application/atom+xml'],
    ['mp3', 'audio/mpeg'],
    ['m4a', 'audio/mp4'],
    ['ogg', 'audio/ogg'],
    ['oga', 'audio/ogg'],
    ['opus', 'audio/ogg'],
    ['wav', 'audio/wav'],
    ['flac', 'audio/flac'],
    ['aac', 'audio/aac'],
    ['mp4', 'video/mp4'],
    ['m4v', 'video/mp4'],
    ['webm', 'video/webm'],
    ['ogv', 'video/ogg'],
    ['mov', 'video/quicktime'],
    ['m3u8', 'application/vnd.apple.mpegurl'],
    ['vtt', 'text/vtt; charset=utf-8'],
    ['woff', 'font/woff'],
    ['woff2', 'font/woff2'],
    ['ttf', 'font/ttf'],
    ['otf', 'font/otf'],
    ['eot', 'application/vnd.ms-fontobject'],
    ['zip', 'application/zip'],
    ['gz', 'application/gzip'],
    ['tar', 'application/x-tar'],
    ['7z', 'application/x-7z-compressed'],
    ['epub', 'application/epub+zip'],
    ['docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ['xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
    ['pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
    ['doc', 'application/msword'],
    ['xls', 'application/vnd.ms-excel'],
    ['ppt', 'application/vnd.ms-powerpoint'],
    ['wasm', 'application/wasm'],
    ['glb', 'model/gltf-binary'],
    ['gltf', 'model/gltf+json'],
    ['geojson', 'application/geo+json'],
    ['jsonld', 'application/ld+json'],
  ])('maps .%s to %s', (ext, type) => {
    expect(contentTypeFor(`file.${ext}`)).toBe(type);
    expect(contentTypeFor(`file.${ext.toUpperCase()}`)).toBe(type);
  });

  it('leaves .ts unmapped because it names both a transport stream and TypeScript', () => {
    expect(contentTypeFor('segment.ts')).toBe('application/octet-stream');
    expect(contentTypeFor('module.ts')).toBe('application/octet-stream');
  });
});

describe('resolveContentType — the caller map before the built-in table', () => {
  it('prefers a caller extension over the built-in type', () => {
    expect(resolveContentType('notes.md', { md: 'text/plain; charset=utf-8' })).toBe(
      'text/plain; charset=utf-8',
    );
  });

  it('matches keys with or without the dot, in any case', () => {
    for (const key of ['md', '.md', 'MD', '.MD']) {
      expect(resolveContentType('notes.md', { [key]: 'text/x-custom' }), key).toBe('text/x-custom');
    }
  });

  it('falls through to the built-in table for an unlisted extension', () => {
    expect(resolveContentType('app.js', { md: 'text/plain' })).toBe(
      'text/javascript; charset=utf-8',
    );
    expect(resolveContentType('file.unknown', { md: 'text/plain' })).toBe(
      'application/octet-stream',
    );
  });

  it('reads the extension after the last dot', () => {
    expect(resolveContentType('archive.tar.gz', { gz: 'application/x-custom' })).toBe(
      'application/x-custom',
    );
  });

  it('reads only own keys, so a prototype name finds nothing unless listed', () => {
    // `constructor` is on Object.prototype, not an own key of a plain literal.
    expect(resolveContentType('file.constructor', {})).toBe('application/octet-stream');
    expect(resolveContentType('file.toString', {})).toBe('application/octet-stream');
    expect(resolveContentType('file.constructor', { constructor: 'text/x-custom' })).toBe(
      'text/x-custom',
    );
  });

  it('uses the built-in table alone when no map is given', () => {
    expect(resolveContentType('notes.md', undefined)).toBe('text/markdown; charset=utf-8');
  });
});

describe('path-containment', () => {
  describe('isLexicallyContained', () => {
    it('should reject path traversal', () => {
      expect(isLexicallyContained('../etc/passwd')).toBe(false);
      expect(isLexicallyContained('foo/../../bar')).toBe(false);
    });

    it('should reject absolute paths', () => {
      expect(isLexicallyContained('/etc/passwd')).toBe(false);
      expect(isLexicallyContained('\\etc\\passwd')).toBe(false);
    });

    it('should accept normal paths', () => {
      expect(isLexicallyContained('test.txt')).toBe(true);
      expect(isLexicallyContained('foo/bar.txt')).toBe(true);
    });

    it('should reject empty paths but accept root', () => {
      expect(isLexicallyContained('')).toBe(false);
      expect(isLexicallyContained('/')).toBe(true);
    });
  });

  describe('assertRealPathContained', () => {
    it('should return true for paths inside root', async () => {
      const fs = {
        realPath: (path: string) => Promise.resolve(path.replace('/root', '/canonical/root')),
        stat: () => Promise.resolve({ isFile: true, isDirectory: false, size: 0 }),
      };

      const result = await assertRealPathContained(
        fs,
        '/canonical/root',
        '/canonical/root/test.txt',
      );
      expect(result).toBe(true);
    });

    it('should return false for paths outside root', async () => {
      const fs = {
        realPath: (path: string) => {
          if (path.includes('escape')) {
            return Promise.resolve('/outside/root');
          }
          return Promise.resolve('/canonical/root');
        },
        stat: () => Promise.resolve({ isFile: true, isDirectory: false, size: 0 }),
      };

      const result = await assertRealPathContained(
        fs,
        '/canonical/root',
        '/canonical/root/escape.txt',
      );
      expect(result).toBe(false);
    });

    it('should fall back to lexical check when realPath is absent', async () => {
      const fs = {
        stat: () => Promise.resolve({ isFile: true, isDirectory: false, size: 0 }),
      };

      const result = await assertRealPathContained(fs, '/root', '/root/test.txt');
      expect(result).toBe(true);
    });
  });
});
