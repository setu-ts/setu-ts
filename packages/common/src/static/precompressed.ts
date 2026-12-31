/**
 * Precompressed sidecar negotiation for static file serving.
 *
 * @module
 */

import { isUnreachablePathError } from '../errors/missing-file.ts';
import type { IFileSystem, StatResult } from '../runtime.ts';

/**
 * Supported sidecar formats. The order is the tie-break: two encodings the
 * client weights equally answer with brotli, then gzip.
 *
 * @since 0.14.0
 */
export const COMPRESSION_FORMATS = ['br', 'gz'] as const;

/**
 * Content encodings for each compression format.
 *
 * @since 0.14.0
 */
export const CONTENT_ENCODINGS: Record<string, string> = {
  br: 'br',
  gz: 'gzip',
};

/**
 * Converts a sidecar filename format to its HTTP Content-Encoding token.
 *
 * @param format - The sidecar filename format
 * @returns The HTTP Content-Encoding token
 * @since 0.14.0
 */
export function contentEncodingFor(format: string): string {
  return CONTENT_ENCODINGS[format] ?? format;
}

/**
 * Options for precompressed sidecar negotiation.
 *
 * @since 0.14.0
 */
export type PrecompressedOptions = {
  /** The filesystem to use */
  fs: IFileSystem;
  /** The original file path */
  originalPath: string;
  /** The original file stat */
  originalStat: StatResult;
  /** The Accept-Encoding header value */
  acceptEncoding?: string | undefined;
};

/**
 * Parses Accept-Encoding header into a list of encoding preferences with quality values.
 *
 * Handles:
 * - Wildcard `*` (matches any encoding)
 * - Quality values (`gzip;q=0.5`, `br;q=1.0`)
 * - Identity `identity` (explicitly requested)
 * - Multiple comma-separated values
 *
 * @param acceptEncoding - The Accept-Encoding header value
 * @returns Array of { encoding, quality } sorted by quality descending
 * @since 0.14.0
 */
export function parseAcceptEncoding(
  acceptEncoding: string,
): Array<{ encoding: string; quality: number }> {
  return acceptEncoding
    .split(',')
    .map((e) => e.trim())
    .filter((e) => e !== '')
    .map((e) => {
      const parts = e.split(';');
      const encoding = parts[0].trim().toLowerCase();
      let quality = 1.0;
      for (const part of parts.slice(1)) {
        const qMatch = /^q\s*=\s*([0-9]+(?:\.[0-9]*)?|\.[0-9]+)$/i.exec(part.trim());
        if (qMatch) {
          quality = parseFloat(qMatch[1]);
        }
      }
      return { encoding, quality };
    })
    .sort((a, b) => b.quality - a.quality);
}

/**
 * The weight Accept-Encoding gives one content-coding token: the entry naming
 * it when there is one, else the wildcard — which the RFC applies to every
 * name not listed — else nothing, an unnamed token not being a candidate at
 * all. An explicit entry always wins over the wildcard, so `br;q=0, *` keeps
 * brotli refused (RFC 9110 §12.5.3).
 *
 * @param parsed - The parsed Accept-Encoding entries
 * @param token - The content-coding token to weigh
 * @returns The weight, or undefined when nothing names the token
 */
function weightFor(
  parsed: ReturnType<typeof parseAcceptEncoding>,
  token: string,
): number | undefined {
  const explicit = parsed.find(({ encoding }) => encoding === token);
  if (explicit !== undefined) {
    return explicit.quality;
  }
  const wildcard = parsed.find(({ encoding }) => encoding === '*');
  return wildcard?.quality;
}

/**
 * Orders the content-codings a static file can answer with, by the weights the
 * client's `Accept-Encoding` states: highest weight first, `q=0` never, and —
 * on equal weights — brotli ahead of gzip, and gzip ahead of the plain file.
 * A token the header neither names nor covers with `*` is not ordered at all.
 * This reads {@linkcode parseAcceptEncoding}; there is no second parser.
 *
 * @param acceptEncoding - The Accept-Encoding header value
 * @returns Content-coding tokens in preference order: `br`, `gzip`, then
 *   `identity` when named
 * @example
 * ```typescript
 * preferredEncodings('identity;q=1, br;q=0.8, gzip;q=0.5'); // ['identity', 'br', 'gzip']
 * preferredEncodings('gzip;q=0.5'); // ['gzip']
 * ```
 * @since 0.15.0
 */
export function preferredEncodings(acceptEncoding: string): readonly string[] {
  const parsed = parseAcceptEncoding(acceptEncoding);
  // Candidates in tie order — the plain file last — then sorted by weight,
  // stably, so equal weights keep the order above.
  const candidates: Array<{ readonly token: string; readonly weight: number }> = [];
  for (const format of COMPRESSION_FORMATS) {
    const token = contentEncodingFor(format);
    const weight = weightFor(parsed, token);
    if (weight !== undefined && weight > 0) {
      candidates.push({ token, weight });
    }
  }
  const identity = weightFor(parsed, 'identity');
  if (identity !== undefined && identity > 0) {
    candidates.push({ token: 'identity', weight: identity });
  }
  return candidates.sort((a, b) => b.weight - a.weight).map(({ token }) => token);
}

/**
 * Finds the best available precompressed sidecar for a file.
 *
 * The sidecars are probed in the order the client's `Accept-Encoding` ranks
 * them (see {@linkcode preferredEncodings}): the highest-weighted encoding
 * whose sidecar exists is served. `identity` ranked above every remaining
 * sidecar stops the search — the plain file outranks any encoding the client
 * weighted below it, so probing further would send an encoding the client did
 * not ask for first.
 *
 * @param options - Precompressed options
 * @param reportFailure - Rethrow filesystem errors outside unreachable paths
 * @returns The sidecar path and format, or null if none found
 * @since 0.14.0
 */
export async function findPrecompressedSidecar(
  options: PrecompressedOptions,
  reportFailure = false,
): Promise<{ path: string; format: string; stat: StatResult } | null> {
  const { fs, originalPath, acceptEncoding } = options;

  if (!acceptEncoding) {
    return null;
  }

  for (const token of preferredEncodings(acceptEncoding)) {
    if (token === 'identity') {
      // The plain file is the highest-ranked representation left standing.
      return null;
    }
    // `preferredEncodings` names only 'br' and 'gzip' here (identity returned
    // above), and each is the content-coding of exactly one COMPRESSION_FORMATS
    // entry, so the find always matches.
    const format = COMPRESSION_FORMATS.find(
      (candidate) => contentEncodingFor(candidate) === token,
    )!;
    const sidecarPath = `${originalPath}.${format}`;

    try {
      const sidecarStat = await fs.stat(sidecarPath);
      if (sidecarStat.isFile) {
        return { path: sidecarPath, format, stat: sidecarStat };
      }
    } catch (error) {
      if (reportFailure && !isUnreachablePathError(error)) throw error;
      // Sidecar doesn't exist, try next format
      continue;
    }
  }

  return null;
}
