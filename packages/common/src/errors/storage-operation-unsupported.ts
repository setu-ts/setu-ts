/**
 * The storage refusal `@setu-ts/storage-plugin` and `@setu-ts/cloudflare-plugin`
 * share (they may not import one another).
 *
 * @module
 */

/**
 * A storage provider was asked for an operation or option it cannot honour —
 * for example `getSignedUploadUrl` on the memory provider, or `maxBytes` on
 * B2. A server-side capability gap, so it carries no HTTP status hint.
 *
 * @example
 * ```typescript
 * import { StorageOperationUnsupportedError } from '@setu-ts/common';
 *
 * const error = new StorageOperationUnsupportedError('b2', 'getSignedUploadUrl maxBytes');
 * // error.provider → 'b2'; error.operation → 'getSignedUploadUrl maxBytes'
 * ```
 * @since 0.14.0
 */
export class StorageOperationUnsupportedError extends Error {
  /** Stable error discriminant. */
  override readonly name = 'StorageOperationUnsupportedError';

  /** The provider that refused. */
  readonly provider: string;

  /** The operation, or operation and option, that was refused. */
  readonly operation: string;

  /**
   * @param provider - The provider that refused
   * @param operation - The operation, or operation and option, refused
   */
  constructor(provider: string, operation: string) {
    super(`The ${provider} storage provider does not support ${operation}`);
    this.provider = provider;
    this.operation = operation;
  }
}
