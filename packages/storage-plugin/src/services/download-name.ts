/**
 * The `downloadName` check and the `Content-Disposition` header every
 * signing backend builds from it.
 *
 * Internal: nothing here is exported from the package barrel.
 *
 * @module
 */
import { withHttpStatusHint } from '@setu-ts/common';

/**
 * Refuses a `downloadName` that is not a non-empty string free of control
 * characters.
 *
 * @param downloadName - The caller-supplied name, read as unknown
 * @throws {Error} With a `400` status hint when the name is empty, not a
 *   string, or carries a control character
 * @since 0.15.0
 */
export function assertDownloadName(downloadName: unknown): void {
  if (typeof downloadName !== 'string' || downloadName === '') {
    throw withHttpStatusHint(
      new Error('storage-plugin: a download name must be a non-empty string'),
      {
        status: 400,
        title: 'Bad Request',
        detail: 'A download name must be a non-empty string.',
      },
    );
  }
  // eslint-disable-next-line no-control-regex -- control characters are what this refuses
  if (/[\u0000-\u001f\u007f]/.test(downloadName)) {
    throw withHttpStatusHint(new Error('storage-plugin: a download name has a control character'), {
      status: 400,
      title: 'Bad Request',
      detail: 'A download name may not contain control characters.',
    });
  }
}

/** RFC 8187 `attr-char`: the ASCII bytes kept verbatim in the extended value. */
function isAttrChar(byte: number): boolean {
  return (
    (byte >= 0x30 && byte <= 0x39) || // 0-9
    (byte >= 0x41 && byte <= 0x5a) || // A-Z
    (byte >= 0x61 && byte <= 0x7a) || // a-z
    byte === 0x21 || // !
    byte === 0x23 || // #
    byte === 0x24 || // $
    byte === 0x26 || // &
    byte === 0x2b || // +
    byte === 0x2d || // -
    byte === 0x2e || // .
    byte === 0x5e || // ^
    byte === 0x5f || // _
    byte === 0x60 || // `
    byte === 0x7c || // |
    byte === 0x7e // ~
  );
}

/**
 * The `Content-Disposition` header for a `downloadName`:
 * `attachment; filename="<ASCII fallback>"; filename*=UTF-8''<RFC 8187 encoding>`.
 *
 * The fallback replaces every character outside `0x20`–`0x7E` and `"`, `\`
 * and `%` with `_`. The extended encoding percent-encodes every UTF-8 byte
 * that is not an RFC 8187 `attr-char`, which also escapes `'`, `(`, `)`,
 * `*`, space and `"`.
 *
 * @param downloadName - The validated download name
 * @returns The header value
 * @throws {Error} With a `400` status hint when the name is refused
 * @since 0.15.0
 */
export function contentDispositionHeader(downloadName: string): string {
  assertDownloadName(downloadName);
  let fallback = '';
  for (const character of downloadName) {
    const code = character.codePointAt(0)!;
    fallback +=
      code >= 0x20 && code <= 0x7e && character !== '"' && character !== '\\' && character !== '%'
        ? character
        : '_';
  }
  let encoded = '';
  for (const byte of new TextEncoder().encode(downloadName)) {
    encoded += isAttrChar(byte)
      ? String.fromCharCode(byte)
      : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}
