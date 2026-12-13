/**
 * The notification store bridge's startup refusal (M149).
 *
 * @module
 */

/** The diagnostic each reason states, after the database it could not resolve. */
const REASON_TEXT: Readonly<Record<NotificationStoreUnavailableError['reason'], string>> = {
  'database-unavailable':
    'no database capability is registered; add DatabasePlugin(...) to the application',
  'named-database-unregistered':
    'no connection is registered under that name; add DatabasePlugin({ name }) for it',
};

/**
 * Rejected by the factory {@linkcode createDatabaseNotificationStore} builds
 * when the registry it is handed holds no database to build the store over.
 *
 * The notification plugin resolves the factory in `onInit`, so a missing
 * database is a named startup failure rather than a store channel that fails
 * every send. The message names the database the store was configured to
 * resolve and what to register; the fixed {@linkcode reason} vocabulary lets
 * an application branch without matching message text.
 *
 * @example
 * ```typescript
 * import { NotificationStoreUnavailableError } from '@setu-ts/database-plugin';
 *
 * try {
 *   await app.start({ port: 3000 });
 * } catch (error) {
 *   if (error instanceof Error && error.cause instanceof NotificationStoreUnavailableError) {
 *     // register DatabasePlugin(...) — or the named connection it configures
 *   }
 *   throw error;
 * }
 * ```
 * @since 0.14.0
 */
export class NotificationStoreUnavailableError extends Error {
  /** Discriminant for consumers that cannot use `instanceof` across realms. */
  override readonly name = 'NotificationStoreUnavailableError';

  /** The database the store was configured to resolve: `'database'` or `'database.<name>'`. */
  readonly database: string;

  /**
   * Why the registry cannot serve the store — a fixed vocabulary, so an
   * application can branch on it without matching message text:
   *
   * - `'database-unavailable'` — `CAPABILITIES.DATABASE` is not registered.
   * - `'named-database-unregistered'` — no `database.<name>` connection is
   *   registered under the configured name.
   */
  readonly reason: 'database-unavailable' | 'named-database-unregistered';

  /**
   * Creates the error.
   *
   * @param database - The token the store resolves: `'database'` or `'database.<name>'`
   * @param reason - Why the registry cannot serve the store
   * @param options - Native error options
   * @since 0.14.0
   */
  constructor(
    database: string,
    reason: NotificationStoreUnavailableError['reason'],
    options?: ErrorOptions,
  ) {
    super(`The notification store cannot resolve '${database}': ${REASON_TEXT[reason]}.`, options);
    this.database = database;
    this.reason = reason;
  }
}
