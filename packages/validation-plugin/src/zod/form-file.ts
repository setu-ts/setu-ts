import { z } from 'zod';
import type { FormFile } from '@setu-ts/common';
import { optionChecks, withFormFileMetadata } from '@setu-ts/common';
import { isFormFileShape, PART_ESSENCE, UNSAFE_PART_TYPE } from './form-part.ts';

/**
 * Constraints on a parsed form file.
 *
 * @since 0.13.0
 */
export interface FormFileOptions {
  /**
   * A non-empty list of accepted client-claimed MIME essences (type/subtype or
   * type/*).
   */
  readonly mimeTypes?: readonly string[];
  /** Maximum parsed byte length, a positive safe integer. */
  readonly maxBytes?: number;
}

const checks = optionChecks('validation-plugin');

// RFC 9110 token characters, with a wildcard permitted only as the whole subtype.
const MIME_ESSENCE = /^[!#$%&'+.^_`|~0-9a-z-]+\/(?:[!#$%&'+.^_`|~0-9a-z-]+|\*)$/i;

/**
 * Validates a parsed FormFile and records its constraints for documentation.
 * Filenames and MIME types are client supplied; neither is trusted or sniffed.
 * @param options - Accepted MIME types and maximum parsed byte length
 * @returns A Zod schema with FormFile input and output
 * @throws {TypeError} When an option is invalid
 * @example formFile({ mimeTypes: ['image/*'], maxBytes: 1_000_000 });
 * @since 0.13.0
 */
export function formFile(options?: FormFileOptions): z.ZodCustom<FormFile, FormFile> {
  options = checks.object('options', options);
  const listed = checks.textList('mimeTypes', options?.mimeTypes);
  const mimeTypes = listed?.map((entry) => {
    if (typeof entry !== 'string' || !MIME_ESSENCE.test(entry)) {
      throw new TypeError(`Invalid mimeTypes entry: ${String(entry)}`);
    }
    return entry.toLowerCase();
  });
  if (mimeTypes?.length === 0) throw new TypeError('Invalid mimeTypes: empty array');
  // Frozen: the brand exposes this same list to readers, and the check below
  // reads it, so a reader must not be able to widen the allow-list.
  if (mimeTypes !== undefined) Object.freeze(mimeTypes);
  const maxBytes = options?.maxBytes;
  if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes <= 0)) {
    throw new TypeError(`Invalid maxBytes: ${String(maxBytes)}`);
  }
  const schema = z
    .custom<FormFile>(isFormFileShape, { message: 'Expected a file' })
    .superRefine((file, ctx) => {
      const raw = file.mimeType.split(';', 1)[0]!.trim();
      const essence = raw.toLowerCase();
      if (
        mimeTypes !== undefined &&
        (UNSAFE_PART_TYPE.test(file.mimeType) ||
          // Checked before lower-casing, on the text the handler receives.
          !PART_ESSENCE.test(raw) ||
          !mimeTypes.some(
            (type) =>
              type === essence || (type.endsWith('/*') && essence.startsWith(type.slice(0, -1))),
          ))
      ) {
        // The client's type is not echoed: it is client-chosen text.
        ctx.addIssue({ code: 'custom', message: 'File type is not accepted' });
      }
      if (maxBytes !== undefined && file.data.byteLength > maxBytes) {
        ctx.addIssue({ code: 'custom', message: `File exceeds ${maxBytes} bytes` });
      }
    });
  return withFormFileMetadata(
    schema,
    Object.freeze({
      ...(mimeTypes === undefined ? {} : { mimeTypes }),
      ...(maxBytes === undefined ? {} : { maxBytes }),
    }),
  );
}
