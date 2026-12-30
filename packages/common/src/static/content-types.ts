/**
 * Content-type mapping for static file serving.
 *
 * @module
 */

/**
 * Maps file extensions to content types. Text types name UTF-8: without a
 * charset a browser may guess another encoding. SVG and XML name none: such a file
 * can declare its own encoding, which a charset here would override. `.ts` is
 * absent on purpose: it names both MPEG transport streams and TypeScript.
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
  '.jxl': 'image/jxl',
  '.heic': 'image/heic',
  '.ico': 'image/x-icon',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml',
  '.map': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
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
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.rss': 'application/rss+xml',
  '.atom': 'application/atom+xml',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  '.ogv': 'video/ogg',
  '.mov': 'video/quicktime',
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.vtt': 'text/vtt; charset=utf-8',
  '.tar': 'application/x-tar',
  '.7z': 'application/x-7z-compressed',
  '.epub': 'application/epub+zip',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.doc': 'application/msword',
  '.xls': 'application/vnd.ms-excel',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.geojson': 'application/geo+json',
  '.jsonld': 'application/ld+json',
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

/**
 * Returns the content type for a file, preferring the caller's own extension
 * map over the built-in table. The extension is read after the path's last
 * `.` (so `archive.tar.gz` reads as `gz`) and lower-cased. Map keys match with
 * or without their leading dot and in any case (`md` and `.MD` both match a
 * `.md` path). Only the record's own keys are read, so a `constructor`
 * extension finds nothing unless the caller listed it. Unknown extensions
 * fall through to {@linkcode contentTypeFor}.
 *
 * @param path - The file path
 * @param contentTypes - The caller's extension map, or undefined for the built-in table alone
 * @returns The content type, or 'application/octet-stream' if unknown
 * @since 0.15.0
 */
export function resolveContentType(
  path: string,
  contentTypes: Readonly<Record<string, string>> | undefined,
): string {
  const dotIndex = path.lastIndexOf('.');
  if (contentTypes !== undefined && dotIndex !== -1 && dotIndex + 1 < path.length) {
    const ext = path.slice(dotIndex + 1).toLowerCase();
    if (ext !== '') {
      // A normalized map (lower-case, dotless keys) hits directly.
      if (Object.hasOwn(contentTypes, ext)) {
        const custom: string | undefined = contentTypes[ext];
        if (custom !== undefined) {
          return custom;
        }
      }
      // Otherwise match keys written with a dot or in another case. Own keys
      // only, so a prototype key such as `constructor` is never read.
      for (const key of Object.keys(contentTypes)) {
        const normalized = (key.startsWith('.') ? key.slice(1) : key).toLowerCase();
        if (normalized === ext) {
          const custom: string | undefined = contentTypes[key];
          if (custom !== undefined) {
            return custom;
          }
        }
      }
    }
  }
  return contentTypeFor(path);
}
