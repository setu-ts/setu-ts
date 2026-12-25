/**
 * The missing-record error every database adapter answers `update()` with.
 *
 * It lives in common because more than one package raises it: the adapters of
 * `@setu-ts/database-plugin` and the D1 adapter of `@setu-ts/cloudflare-plugin`,
 * which must not import each other.
 *
 * @module
 */
import { withHttpStatusHint } from './status-hint.ts';

/**
 * Thrown when a write names a record that does not exist: `update()` on every
 * database adapter, and `updateVersioned` and `deleteVersioned`. Nothing was
 * written.
 *
 * The client receives `404 Not Found` with a fixed `detail`. The entity, when
 * known, is on {@linkcode EntityNotFoundError.entity} and in the logged
 * `message`. An adapter's message never contains the id.
 *
 * @example
 * ```typescript
 * import { EntityNotFoundError } from '@setu-ts/common';
 *
 * try {
 *   await repository.update(id, { name: 'Ada' });
 * } catch (error) {
 *   if (error instanceof EntityNotFoundError) {
 *     // No such record.
 *   }
 * }
 * ```
 *
 * @since 0.15.0
 */
export class EntityNotFoundError extends Error {
  /** Discriminant for consumers that cannot use `instanceof` across realms. */
  override readonly name = 'EntityNotFoundError';

  /** The entity the write targeted, when the producer knows it. */
  readonly entity: string | undefined;

  /**
   * @param message - The full diagnostic, safe to log, never served
   * @param options - The entity the write targeted
   */
  constructor(message: string, options?: { entity?: string }) {
    super(message);
    this.entity = options?.entity;
    withHttpStatusHint(this, {
      status: 404,
      title: 'Not Found',
      detail: 'The record does not exist.',
    });
  }
}
