/** Audit storage refusals. @module */

/** A storage backend cannot roll back with the caller's transaction. @since 0.14.0 */
export class AuditScopeUnsupportedError extends Error {
  /** Stable error discriminant. */
  override readonly name = 'AuditScopeUnsupportedError';

  /** Builds a value-free refusal before the storage writes anything. */
  constructor() {
    super(
      'This audit storage does not support transactional scopes; use database storage or omit the scope.',
    );
  }
}

/**
 * A configured automatic recording has no source to subscribe to: the
 * capability it needs is absent, or the storage cannot write inside the
 * caller's transaction. @since 0.14.0
 */
export class AuditRecordingUnavailableError extends Error {
  /** Stable error discriminant. */
  override readonly name = 'AuditRecordingUnavailableError';

  /**
   * Builds the refusal, naming what is missing.
   *
   * @param message - What the recording needs and does not have
   */
  constructor(message: string) {
    super(message);
  }
}
