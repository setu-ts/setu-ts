/** Audit storage refusals. @module */

/** A storage backend cannot roll back with the caller's transaction. @since 0.14.0 */
export class AuditScopeUnsupportedError extends Error {
  /** Stable error discriminant. */
  override readonly name = 'AuditScopeUnsupportedError';

  /** Builds a value-free refusal before the storage writes anything. */
  constructor() {
    super(
      'This audit storage does not support transactional scopes; use database storage, give your own store an appendIn method, or omit the scope.',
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

/**
 * A configured `record.dataChanges.attribute` cannot be carried: the runtime
 * exposes no `createAsyncContext`, so the plugin could neither install its
 * attribution middleware nor read the request back at write time. Thrown at
 * registration — never per request. @since 0.14.0
 */
export class AuditAttributionUnavailableError extends Error {
  /** Stable error discriminant. */
  override readonly name = 'AuditAttributionUnavailableError';

  /**
   * Builds the refusal, naming the cause and the remedy.
   *
   * @param message - What attribution needs and how to provide it
   */
  constructor(message: string) {
    super(message);
  }
}
