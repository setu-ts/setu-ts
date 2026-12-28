/** Validation shared by the cloud upload signers. @module */
import { describeValueKind, optionChecks } from '@setu-ts/common';
import type { PutObjectOptions, SignedUploadUrlOptions, SignedUrlOptions } from '@setu-ts/common';

/** The longest validity a SigV4 or GCS V4 signature may have: seven days. */
export const MAX_SIGNED_EXPIRY = 604_800;

function expiryRule(max: number): string {
  return `expiresIn must be a whole number ${
    max === Number.MAX_SAFE_INTEGER ? 'of at least 1 second' : `from 1 to ${max} seconds`
  }`;
}

/**
 * Reads the expiry of a signed read URL.
 *
 * @param options - The caller's options, read once
 * @param max - The backend's own limit in seconds, when it has one
 * @returns The expiry in seconds
 * @throws {TypeError} When the options are no object
 * @throws {RangeError} When it is not a whole number from 1 to `max`
 * @since 0.15.0
 */
export function readSignedExpiry(
  options: SignedUrlOptions,
  max: number = Number.MAX_SAFE_INTEGER,
): number {
  const { expiresIn } = optionChecks('storage-plugin').required.object('options', options);
  return optionChecks('storage-plugin', {
    error: () => new RangeError(expiryRule(max)),
  }).required.number('expiresIn', expiresIn, { min: 1, max, integer: true });
}

/**
 * The time a signature ends.
 *
 * @param nowMs - The wall clock
 * @param expiresIn - The checked expiry in seconds
 * @returns The end of the signature
 * @throws {RangeError} When it lies past the last time a `Date` holds, which an SDK reports as an unclassified error
 * @since 0.15.0
 */
export function signedExpiryDate(nowMs: number, expiresIn: number): Date {
  const expiresOn = new Date(nowMs + expiresIn * 1000);
  if (Number.isNaN(expiresOn.getTime())) {
    throw new RangeError('expiresIn names an expiry past the latest time a Date can hold');
  }
  return expiresOn;
}

/**
 * Validates upload expiry and content type before the SDK resolves credentials.
 * SigV4 and GCS V4 allow up to seven days. Azure's SAS has no equivalent limit
 * imposed by the existing signer.
 *
 * @since 0.14.1
 */
export function assertUploadSigningOptions(
  options: SignedUploadUrlOptions,
  maxExpiry: number = MAX_SIGNED_EXPIRY,
): void {
  const { expiresIn, contentType } = options;
  if (!Number.isInteger(expiresIn) || expiresIn < 1 || expiresIn > maxExpiry) {
    throw new RangeError(`${expiryRule(maxExpiry)}; received ${describeValueKind(expiresIn)}`);
  }
  if (contentType !== undefined && typeof contentType !== 'string') {
    throw new TypeError(`contentType must be a string; received ${describeValueKind(contentType)}`);
  }
}

/** Refuses explicit null attributes before consuming a stream. @since 0.14.1 */
export function assertStreamOptions(options: PutObjectOptions | undefined): void {
  if (options === null || options?.contentType === null || options?.metadata === null) {
    throw new TypeError('putStream options and attributes cannot be null');
  }
}
