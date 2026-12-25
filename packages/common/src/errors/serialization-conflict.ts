/**
 * The write-conflict error every database adapter answers when a concurrent
 * change refused a write.
 *
 * It lives in common because more than one package raises it: the adapters of
 * `@setu-ts/database-plugin` and the D1 adapter of `@setu-ts/cloudflare-plugin`,
 * which must not import each other.
 *
 * @module
 */
import { DATABASE_PROBLEM_TYPES } from './problem-types.ts';
import { withHttpStatusHint } from './status-hint.ts';

/**
 * Thrown when the database rejected a write because a concurrent transaction
 * changed the same data, or when a conditional write inside a unit of work no
 * longer holds at the commit. The refused write, or the refused transaction,
 * saved nothing. Run the whole transaction again; writes made outside it stay.
 *
 * The client receives `409 Conflict` with a fixed `detail`, never the driver's
 * message, which can quote the failing statement. The driver error is kept as
 * `cause` for the log.
 *
 * @example
 * ```typescript
 * import { SerializationConflictError } from '@setu-ts/common';
 *
 * try {
 *   await db.transaction(async (uow) => {
 *     const row = await uow.getRepository('Account').findById(id);
 *     await uow.getRepository('Account').update(id, { balance: row.balance - 10 });
 *   });
 * } catch (error) {
 *   if (error instanceof SerializationConflictError) {
 *     // The transaction rolled back: run it again.
 *   }
 * }
 * ```
 *
 * @since 0.15.0
 */
export class SerializationConflictError extends Error {
  /** Discriminant for consumers that cannot use `instanceof` across realms. */
  override readonly name = 'SerializationConflictError';

  /** The server's refusal condition. See docs/problem-types.md. */
  readonly reason: 'write-conflict' | 'lock-timeout';

  /**
   * @param message - The full diagnostic, safe to log, never served
   * @param options - The original driver error as `cause`, and the reason
   */
  constructor(
    message: string,
    options?: { cause?: unknown; reason?: 'write-conflict' | 'lock-timeout' },
  ) {
    super(message, options);
    this.reason = options?.reason ?? 'write-conflict';
    withHttpStatusHint(this, {
      status: 409,
      title: 'Conflict',
      problem: DATABASE_PROBLEM_TYPES[this.reason],
      detail: 'The write conflicted with a concurrent transaction.',
    });
  }
}
