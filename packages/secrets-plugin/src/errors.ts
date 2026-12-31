/**
 * Errors the secrets plugin throws, exported so consumers can branch on them
 * with `instanceof` rather than matching message text.
 *
 * Before M90f this package had no error vocabulary at all: the one refusal a
 * caller could cause — writing through a read-only provider — rejected with
 * a plain `Error`, reached `errorHandler` as a server fault, and was masked
 * into a `500` that by convention means the opposite of what happened
 * (X20-2). The error is branded with an `HttpStatusHint` from
 * `@setu-ts/common`, so `errorHandler` answers `501 Not Implemented` with a
 * caller-safe sentence instead: the deployment's provider cannot store or
 * rotate secrets, permanently, and no request body can change that.
 *
 * @module
 */
import { withHttpStatusHint } from '@setu-ts/common';

/**
 * Thrown when a secret is written through a provider that cannot store.
 *
 * `EnvProvider` and `CredentialsFileProvider` are the read-only providers:
 * environment variables are process state, immutable at runtime, and the
 * credentials file changes only outside the application, with the
 * `setu credentials set` command. The provider's `set` is the
 * provider's ONLY write method and
 * rejects with this class, so both public write operations inherit the
 * refusal from one site — `SecretsService.rotate()` delegates to
 * `provider.set()`. It **rejects**, never throws synchronously: a
 * synchronous throw from a method typed `Promise<void>` would bypass any
 * caller using `.catch()`, the M52b/M52c/M70j defect class.
 *
 * The status is `501`, not `403`: nothing is wrong with the caller or its
 * credentials — the deployment's provider cannot perform the operation at
 * all, which is what `501` means.
 *
 * @example
 * ```typescript
 * import { ReadOnlySecretProviderError } from '@setu-ts/secrets-plugin';
 * try {
 *   await secrets.set('database/password', 'next');
 * } catch (err) {
 *   if (err instanceof ReadOnlySecretProviderError) {
 *     // The configured provider is read-only; use a writable provider.
 *   }
 * }
 * ```
 * @since 0.5.0
 */
export class ReadOnlySecretProviderError extends Error {
  /** Discriminant for consumers that cannot use `instanceof` across realms. */
  override readonly name = 'ReadOnlySecretProviderError';

  /** The provider that refused the write (e.g. `'EnvProvider'`). */
  readonly provider: string;

  /**
   * Creates the error. The `message` is the full diagnostic — safe to log,
   * never to serve.
   *
   * @param provider - The name of the read-only provider
   */
  constructor(provider: string) {
    super(
      provider === 'EnvProvider'
        ? `${provider} is read-only; environment secrets cannot be rotated at runtime`
        : `${provider} is read-only; its secrets cannot be rotated at runtime`,
    );
    this.provider = provider;
    withHttpStatusHint(this, {
      status: 501,
      title: 'Not Implemented',
      detail: `The '${provider}' secrets provider is read-only and cannot store or rotate secrets.`,
    });
  }
}

/**
 * Thrown when a secrets provider cannot be reached: the request failed on the
 * network, it answered HTTP 5xx, or it did not answer within the provider's bound.
 *
 * Branded with a `503 Service Unavailable` status hint, so `errorHandler`
 * answers a retryable status with a fixed, caller-safe sentence instead of
 * masking an outage into a `500`. The transport error rides as `cause` for
 * the log and never reaches the response body (the M89b rule). An HTTP
 * 4xx error status keeps the provider's existing refusal or not-found handling.
 *
 * @example
 * ```typescript
 * import { SecretProviderUnavailableError } from '@setu-ts/secrets-plugin';
 * try {
 *   await secrets.get('database/password');
 * } catch (err) {
 *   if (err instanceof SecretProviderUnavailableError) {
 *     // Vault did not answer — retry later, or fail the request with 503.
 *   }
 * }
 * ```
 * @since 0.9.0
 */
export class SecretProviderUnavailableError extends Error {
  /** Discriminant for consumers that cannot use `instanceof` across realms. */
  override readonly name = 'SecretProviderUnavailableError';

  /** The provider that could not be reached (e.g. `'HashiCorpVaultProvider'`). */
  readonly provider: string;

  /**
   * Creates the error. The `message` is the full diagnostic — safe to log,
   * never to serve.
   *
   * @param provider - The name of the unreachable provider
   * @param cause - The transport failure or deadline error, kept for the log
   */
  constructor(provider: string, cause: unknown) {
    super(`${provider} is unreachable: ${describe(cause)}`, { cause });
    this.provider = provider;
    withHttpStatusHint(this, {
      status: 503,
      title: 'Service Unavailable',
      detail: 'The secrets provider is temporarily unreachable.',
    });
  }
}

/** Whether a failure says that the provider is unreachable, across copies of the package. */
export function isProviderOutage(error: unknown): boolean {
  return error instanceof Error && error.name === 'SecretProviderUnavailableError';
}

/** Renders a cause for the diagnostic message without trusting its shape. */
function describe(cause: unknown): string {
  if (cause instanceof Error) return cause.message;
  try {
    return String(cause);
  } catch {
    // An object with no prototype has no text form.
    return 'a value with no text form';
  }
}

/**
 * Why an encrypted credentials file could not be used.
 *
 * - `key` — the key is missing, or is not 32 bytes of base64url.
 * - `file` — the file cannot be read, or there is no file system to read it from.
 * - `format` — the file is not a credentials envelope this version writes.
 * - `decrypt` — the key does not open the file, or the file was altered.
 * - `value` — the decrypted content is not an object of string values.
 *
 * @since 0.14.1
 */
export type CredentialsFileErrorReason = 'key' | 'file' | 'format' | 'decrypt' | 'value';

/**
 * Thrown when the `credentials-file` provider, or `openCredentials`, cannot
 * use an encrypted credentials file. The message names the cause and the file,
 * never a key or a value. Thrown from `SecretsPlugin`'s `register()`, so the
 * application does not start.
 *
 * @since 0.14.1
 */
export class CredentialsFileError extends Error {
  /** Discriminant for consumers that cannot use `instanceof` across realms. */
  override readonly name = 'CredentialsFileError';

  /** Why the file could not be used. */
  readonly reason: CredentialsFileErrorReason;

  /**
   * @param reason - Why the file could not be used
   * @param message - The diagnostic, naming no key or value
   * @param options - The underlying file or decoding failure
   */
  constructor(reason: CredentialsFileErrorReason, message: string, options?: ErrorOptions) {
    super(message, options);
    this.reason = reason;
  }
}
