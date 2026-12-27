/** A secret manager could not find the named secret.
 * @since 0.15.0
 */
export class SecretNotFoundError extends Error {
  /** Discriminant shared by all copies of the package. */
  override readonly name = 'SecretNotFoundError' as const;
  /** The missing secret name. */
  readonly secretName: string;

  /**
   * @param secretName - The missing secret name
   * @param options - Optional cause
   */
  constructor(secretName: string, options?: ErrorOptions) {
    super(`Secret not found: ${secretName}`, options);
    this.secretName = secretName;
  }
}

/** Identifies a missing secret across copies of the package.
 * @param error - The reported failure
 * @returns Whether the secret was missing
 * @since 0.15.0
 */
export function isSecretNotFound(error: unknown): boolean {
  try {
    return (
      typeof error === 'object' &&
      error !== null &&
      (error as { readonly name?: unknown }).name === 'SecretNotFoundError'
    );
  } catch {
    return false;
  }
}
