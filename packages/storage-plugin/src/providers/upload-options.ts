/** Validation shared by the cloud uploads and their signers. @module */
import { describeValueKind, optionChecks, withHttpStatusHint } from '@setu-ts/common';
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
  assertStorableContentType(contentType);
  if (contentType !== undefined && typeof contentType !== 'string') {
    throw new TypeError(`contentType must be a string; received ${describeValueKind(contentType)}`);
  }
}

/** Refuses explicit null attributes before consuming a stream. @since 0.14.1 */
export function assertStreamOptions(options: PutObjectOptions | undefined): void {
  if (options === null || options?.contentType === null || options?.metadata === null) {
    throw new TypeError('putStream options and attributes cannot be null');
  }
  assertStorableContentType(options?.contentType);
}

/** Refuses content type text that cannot be carried as an HTTP header. */
export function assertStorableContentType(contentType: string | undefined): void {
  // The existing option checks own the handling of values of other types.
  if (typeof contentType !== 'string' || isPrintableHeaderValue(contentType)) return;
  throw withHttpStatusHint(new Error('storage-plugin: contentType is not storable'), {
    status: 400,
    title: 'Bad Request',
    detail: 'Content type may contain only printable ASCII and cannot start or end with a space.',
  });
}

function isPrintableHeaderValue(value: string): boolean {
  return !/[^\u0020-\u007E]/u.test(value) && !value.startsWith(' ') && !value.endsWith(' ');
}

/** The metadata names every header-carried backend accepts. */
const METADATA_NAME = /^[A-Za-z0-9_-]+$/;

/** The metadata names Azure accepts: a C# identifier in ASCII. */
const AZURE_METADATA_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The caller-facing sentence for a refused value. */
const VALUE_DETAIL =
  'A metadata value may contain printable ASCII characters only; ' +
  'encode other text, for example with encodeURIComponent.';

/**
 * Refuses metadata that the backends which carry it as HTTP headers (S3, B2,
 * GCS, Azure) cannot store: a name outside `[A-Za-z0-9_-]+`, or a value that
 * is not a string of printable ASCII (0x20–0x7E) or that starts or ends with a
 * space. With `azure`, the name must additionally be a C# identifier in ASCII
 * (`[A-Za-z_][A-Za-z0-9_]*`), which is Azure's own rule.
 *
 * An empty value is allowed: the installed S3 SDK types carry `Metadata` as
 * a plain `Record<string, string>` and Azure's carry a plain string map, and
 * neither documents a refusal of an empty value, so none is invented here.
 * An empty NAME is refused by the name rule itself.
 *
 * A refusal names a metadata key only when that key itself passed the name
 * rule (the name is checked first, so a value refusal always follows a passed
 * name), and never quotes the value: both reach logs.
 *
 * @param metadata - The caller's metadata, when any was given
 * @param azure - Apply Azure's stricter name rule
 * @throws {Error} With a `400` status hint, when a name or value is not
 *   storable
 * @since 0.15.0
 */
export function assertStorableMetadata(
  metadata: Readonly<Record<string, string>> | undefined,
  azure = false,
): void {
  if (metadata === undefined) return;
  for (const [name, value] of Object.entries(metadata)) {
    if (!(azure ? AZURE_METADATA_NAME : METADATA_NAME).test(name)) {
      throw withHttpStatusHint(new Error('storage-plugin: a metadata name is not storable'), {
        status: 400,
        title: 'Bad Request',
        detail: azure
          ? "Azure stores metadata under a C# identifier: a name may contain only ASCII letters, digits and '_', beginning with a letter or '_'."
          : "A metadata name may contain only ASCII letters, digits, '-' and '_'.",
      });
    }
    if (typeof value !== 'string' || !isPrintableHeaderValue(value)) {
      throw withHttpStatusHint(
        new Error(`storage-plugin: the value of metadata '${name}' is not storable`),
        {
          status: 400,
          title: 'Bad Request',
          detail: VALUE_DETAIL,
        },
      );
    }
  }
}
