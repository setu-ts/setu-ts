/**
 * Structural recognition of a parsed form file part, shared by the
 * `formFile` and `formJson` schemas, and the reading of a JSON part, which the
 * validation middleware shares. Internal — not exported from any index.
 *
 * @module
 * @since 0.14.0
 */

import type { FormFile } from '@setu-ts/common';

/**
 * A part's own type: one `type/subtype` essence, no wildcard. A value that is
 * not one media type — a comma list (`image/png, text/html`, which the Fetch
 * MIME extraction reads as its LAST type), a control character, an empty
 * subtype — is refused before matching, so the allow-list judges the string the
 * handler receives rather than a prefix of it.
 *
 * @since 0.14.1
 */
export const PART_ESSENCE: RegExp = /^[!#$%&'+.^_`|~0-9a-z-]+\/[!#$%&'+.^_`|~0-9a-z-]+$/i;
/**
 * Anything outside printable ASCII, and the comma. Non-ASCII matters twice:
 * a character such as U+212A (KELVIN SIGN) lower-cases to an ASCII letter, and
 * a non-ByteString value cannot be set as a header at all.
 *
 * @since 0.14.1
 */
export const UNSAFE_PART_TYPE: RegExp = /[^\u0020-\u007e]|,/;

/**
 * The structural `FormFile` check: a non-null object with a string
 * `filename`, a string `mimeType` and `Uint8Array` `data`. It recognises the
 * SHAPE the form parser produces for a part that carried a filename; it
 * judges no semantics (no MIME allow-list, no byte bound — those are
 * `formFile`'s options).
 *
 * @param value - The parsed form value to test
 * @returns `true` when the value has the `FormFile` shape
 * @since 0.14.1
 */
export function isFormFileShape(value: unknown): value is FormFile {
  return (
    typeof value === 'object' &&
    value !== null &&
    'filename' in value &&
    typeof value.filename === 'string' &&
    'mimeType' in value &&
    typeof value.mimeType === 'string' &&
    'data' in value &&
    value.data instanceof Uint8Array
  );
}

/**
 * Reads the JSON value of a form part: a text part, or the bytes of a file part
 * as strict UTF-8. Anything else is returned as it is.
 *
 * @param part - The parsed form value
 * @returns The JSON value the part holds
 * @throws {SyntaxError | TypeError} When the text or the bytes are not JSON
 * @since 0.15.0
 */
export function parseJsonPart(part: unknown): unknown {
  if (typeof part === 'string') return JSON.parse(part);
  if (isFormFileShape(part)) {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(part.data));
  }
  return part;
}
