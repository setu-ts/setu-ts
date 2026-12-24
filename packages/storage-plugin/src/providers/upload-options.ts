/** Validation shared by the cloud upload signers. @module */
import type { PutObjectOptions, SignedUploadUrlOptions } from '@setu-ts/common';

/**
 * Validates upload expiry and content type before the SDK resolves credentials.
 * SigV4 and GCS V4 allow up to seven days. Azure's SAS has no equivalent limit
 * imposed by the existing signer.
 *
 * @since 0.14.1
 */
export function assertUploadSigningOptions(
  options: SignedUploadUrlOptions,
  maxExpiry = 604_800,
): void {
  const { expiresIn, contentType } = options;
  if (!Number.isInteger(expiresIn) || expiresIn < 1 || expiresIn > maxExpiry) {
    throw new RangeError(`expiresIn must be a whole number from 1 to ${maxExpiry} seconds`);
  }
  if (contentType !== undefined && typeof contentType !== 'string') {
    throw new TypeError('contentType must be a string');
  }
}

/** Refuses explicit null attributes before consuming a stream. @since 0.14.1 */
export function assertStreamOptions(options: PutObjectOptions | undefined): void {
  if (options === null || options?.contentType === null || options?.metadata === null) {
    throw new TypeError('putStream options and attributes cannot be null');
  }
}
