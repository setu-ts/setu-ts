/**
 * Path containment utilities for static file serving.
 *
 * @module
 */

import { isUnreachablePathError } from '../errors/missing-file.ts';
import type { IFileSystem } from '../runtime.ts';

/**
 * Checks if a relative path is lexically contained within a root.
 *
 * This is a simple lexical check that rejects paths containing '..' segments.
 * For symlink-safe containment, use {@linkcode isRealPathContained}.
 *
 * @param relativePath - The relative path to check
 * @returns True if the path is contained, false otherwise
 * @since 0.1.0
 */
export function isLexicallyContained(relativePath: string): boolean {
  // Reject empty paths
  if (!relativePath) {
    return false;
  }

  // Allow '/' as root
  if (relativePath === '/') {
    return true;
  }

  // Reject path traversal attempts. Whole segments only: a file name such as
  // `report..final.pdf` has two dots in it and stays servable.
  if (relativePath.split(/[/\\]/).includes('..')) {
    return false;
  }

  // Reject percent-encoded traversal. Callers decode once before reaching here,
  // so a surviving `%2e`/`%2f`/`%5c` means the input was DOUBLE encoded
  // (`%252e%252e` -> `%2e%2e`), which the raw `..` check above cannot see. A
  // legitimate filename containing these sequences is pathological; refusing
  // them is the safe trade.
  if (/%(2e|2f|5c)/i.test(relativePath)) {
    return false;
  }

  // Reject absolute paths
  if (relativePath.startsWith('/') || relativePath.startsWith('\\')) {
    return false;
  }

  return true;
}

/**
 * Whether a path names a hidden file: one of its segments starts with a dot.
 *
 * `.well-known` as the first segment does not count, because clients look for
 * `security.txt` and certificate checks there (RFC 8615). `/` and `\\` both
 * separate segments.
 *
 * @param relativePath - The decoded path, relative to the served folder
 * @returns True if a segment is hidden
 * @since 0.15.0
 */
export function isHiddenPath(relativePath: string): boolean {
  return relativePath
    .replace(/^[/\\]+/, '')
    .split(/[/\\]/)
    .some((segment, at) => segment.startsWith('.') && !(at === 0 && segment === '.well-known'));
}

/**
 * Checks whether a target path is contained within a root by comparing canonical paths.
 *
 * This function uses the filesystem's realPath capability to resolve symlinks
 * and compare canonical paths, preventing symlink-based traversal attacks.
 *
 * @param fs - The filesystem to use for path resolution
 * @param root - The root directory (must be an absolute path)
 * @param target - The target path to check (must be an absolute path)
 * @returns True if the target is contained within the root; false when it is
 *   outside it or either path cannot be resolved (it never throws).
 * @since 0.15.0
 */
export async function isRealPathContained(
  fs: Pick<IFileSystem, 'realPath' | 'stat'>,
  root: string,
  target: string,
): Promise<boolean> {
  return await checkRealPathContained(fs, root, target, false);
}

/** Checks canonical containment with the caller's filesystem error policy.
 * @since 0.15.0
 */
export async function checkRealPathContained(
  fs: Pick<IFileSystem, 'realPath' | 'stat'>,
  root: string,
  target: string,
  reportFailure: boolean,
): Promise<boolean> {
  // If realPath is not available, fall back to lexical check
  if (!fs.realPath) {
    // For lexical check, we need to ensure both paths are normalized
    const normalizedRoot = root.replace(/\\/g, '/');
    const normalizedTarget = target.replace(/\\/g, '/');

    if (!isLexicallyContained(normalizedTarget.replace(normalizedRoot + '/', ''))) {
      return false;
    }
    return true;
  }

  try {
    const realRoot = await fs.realPath(root);
    const realTarget = await fs.realPath(target);

    // Check if target starts with root
    if (realTarget === realRoot) {
      return true;
    }

    // Check if target is a child of root
    const prefix = realRoot.endsWith('/') ? realRoot : realRoot + '/';
    return realTarget.startsWith(prefix);
  } catch (error) {
    if (reportFailure && !isUnreachablePathError(error)) throw error;
    // If we can't resolve the path, it's not contained
    return false;
  }
}
