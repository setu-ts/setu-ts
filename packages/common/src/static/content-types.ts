/**
 * Content-type mapping for static file serving.
 *
 * @module
 */

/**
 * Maps file extensions to content types. Text types name UTF-8: without a
 * charset a browser may guess another encoding. SVG and XML name none: such a file
 * can declare its own encoding, which a charset here would override.
 *
 * @since 0.1.0
 */
const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml',
  '.map': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.eot': 'application/vnd.ms-fontobject',
  '.md': 'text/markdown; charset=utf-8',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.br': 'application/brotli',
  '.bmp': 'image/bmp',
  '.csv': 'text/csv; charset=utf-8',
  '.ics': 'text/calendar; charset=utf-8',
} as const;

/**
 * Returns the content type for a file based on its extension. `text/*`, JavaScript and
 * `application/json` types carry `charset=utf-8`; the others, SVG and XML among them, do not.
 *
 * @param path - The file path
 * @returns The content type, or 'application/octet-stream' if unknown
 * @since 0.1.0
 */
export function contentTypeFor(path: string): string {
  const dotIndex = path.lastIndexOf('.');
  if (dotIndex === -1) {
    return 'application/octet-stream';
  }
  const ext = path.slice(dotIndex).toLowerCase();
  return CONTENT_TYPES[ext] ?? 'application/octet-stream';
}
