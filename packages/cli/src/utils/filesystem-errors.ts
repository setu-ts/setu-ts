/** Missing-path and filesystem-failure classification for the runtime filesystem adapters, and the path a caught failure names. @module */

import { escapeName } from './names.ts';

/**
 * Recognizes absence without treating an access or I/O failure as an empty path.
 *
 * Deno preserves NotFound, Node preserves errno, and Bun's adapter emits an
 * explicit ENOENT message. Unknown errors fail closed at the caller.
 *
 * @param cause - The filesystem failure
 * @returns Whether the adapter positively reports a missing path
 */
export function isMissingPath(cause: unknown): boolean {
  if (!(cause instanceof Error)) return false;
  return (
    cause.name === 'NotFound' ||
    ('code' in cause && cause.code === 'ENOENT') ||
    cause.message.startsWith('ENOENT: no such file or directory, ')
  );
}

/**
 * Recognizes a filesystem-level failure — one carrying an errno-style `code`
 * — as opposed to the bounded reader's own refusals: plain errors naming the
 * path, plus the decoder's invalid-UTF-8 `TypeError`. Matched by code, never by
 * message text; the bounded reader's encoding refusal is not a filesystem
 * failure, so a caller letting filesystem failures surface stays quiet about
 * the refusals.
 *
 * @param error - The thrown value
 * @returns Whether the value carries an errno-style code
 * @since 0.14.1
 */
export function isFileSystemFailure(error: unknown): boolean {
  if (!(error instanceof Error) || !('code' in error) || typeof error.code !== 'string')
    return false;
  return error.code !== 'ERR_ENCODING_INVALID_ENCODED_DATA';
}

/**
 * The project-relative path a caught failure names — the `path` a filesystem
 * error carries, or the refused path a path-escape refusal names — when it
 * lies inside `dir`, else nothing. A caller printing the refusal shows this
 * and never the error's own message: a link refusal's message names the
 * target the link resolves to, which stays outside the output.
 *
 * @param cause - The caught failure
 * @param dir - The project root the path must lie inside (absolute)
 * @returns The project-relative path, or `undefined` when the failure names
 *   no path inside `dir`
 * @since 0.14.1
 */
export function refusedPathOf(cause: unknown, dir: string): string | undefined {
  if (!(cause instanceof Error) || !('path' in cause)) return undefined;
  const candidate: unknown = cause.path;
  if (typeof candidate !== 'string' || !candidate.startsWith(`${dir}/`)) return undefined;
  return candidate.slice(dir.length + 1);
}

/**
 * Records the file a failed write was for, when the failure names none: a full
 * disk is reported as `ENOSPC: no space left on device, write` and nothing else.
 * An error is returned itself, so its code and class still say what went wrong.
 *
 * @param cause - The caught failure
 * @param path - The file being written
 * @returns The failure, carrying a path
 */
export function withFailedPath(cause: unknown, path: string): Error {
  const failure = cause instanceof Error ? cause : new Error(String(cause), { cause });
  return failedPath(failure) === undefined ? Object.assign(failure, { path }) : failure;
}

/** The path a failure carries, when it carries one. */
function failedPath(cause: Error): string | undefined {
  return 'path' in cause && typeof cause.path === 'string' ? cause.path : undefined;
}

/**
 * A failure's message, led by the path it carries when the message leaves it out.
 *
 * @param cause - The caught failure
 * @returns The message, not escaped for a terminal
 */
export function failureMessage(cause: unknown): string {
  if (!(cause instanceof Error)) return String(cause);
  const path = failedPath(cause);
  return path === undefined || cause.message.includes(path)
    ? cause.message
    : `${path}: ${cause.message}`;
}

/**
 * The text a command prints for a failure: {@linkcode failureMessage}, escaped.
 *
 * @param cause - The caught failure
 * @returns The escaped message
 */
export function failureText(cause: unknown): string {
  return escapeName(failureMessage(cause));
}
