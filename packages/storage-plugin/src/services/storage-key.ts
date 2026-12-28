/** Storage keys for signed uploads. @module */
import { storageKeyRefusal, withHttpStatusHint } from '@setu-ts/common';

/**
 * Returns the refusal for a key a signed upload may not use, or `undefined`.
 * Adds one rule to {@linkcode storageKeyRefusal}: a key containing
 * `${filename}` is refused with a `RangeError`. S3 and GCS POST uploads
 * replace `${filename}` with the name the uploader sends, and the S3 POST
 * signer turns a key ending in it into a prefix condition, so the uploader
 * would choose the object's name, on S3 any key under that prefix. Checked by
 * `StorageService` and by every provider that signs uploads.
 *
 * @param path - The object key
 * @returns An `Error` with a `400` status hint, or `undefined`
 * @since 0.14.1
 */
export function signedUploadKeyRefusal(path: unknown): Error | undefined {
  const refusal = storageKeyRefusal(path);
  if (refusal !== undefined || !(path as string).includes('${filename}')) return refusal;
  return withHttpStatusHint(
    new RangeError('storage-plugin: a signed upload key contains ${filename}'),
    {
      status: 400,
      title: 'Bad Request',
      detail: 'A signed upload key may not contain ${filename}.',
    },
  );
}
