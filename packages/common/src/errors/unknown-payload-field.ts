/** Portable unknown payload field refusal. @module */
import { withHttpStatusHint } from './status-hint.ts';

/**
 * A write or a read names a field the entity does not have, or a name reaches a
 * column in another spelling than the configured one. Nothing was written. Which
 * reads are checked depends on the adapter: Drizzle and D1 check every clause,
 * Prisma `select` and what its client refuses as an unknown argument, and the
 * memory adapter `select` and `orderBy`.
 * Diagnostics name the entity and field; the HTTP detail discloses neither.
 *
 * @example
 * ```typescript
 * if (error instanceof UnknownPayloadFieldError) {
 *   // Pick the resource's known fields before submitting the payload again.
 * }
 * ```
 * @since 0.11.0
 */
export class UnknownPayloadFieldError extends Error {
  /** Stable error discriminant. */
  override readonly name = 'UnknownPayloadFieldError';

  /**
   * @param entity - The addressed entity
   * @param field - The unknown payload field
   */
  constructor(entity: string, field: string, options?: ErrorOptions) {
    super(`Entity '${entity}' has no payload field ${renderDiagnosticName(field)}.`, options);
    withHttpStatusHint(this, {
      status: 400,
      title: 'Bad Request',
      detail: 'The request names a field this resource does not have.',
    });
  }
}

/**
 * Bounded, single-line rendering for caller-chosen names in diagnostics.
 *
 * Every control character and line separator is escaped. Takes `unknown` because
 * a JavaScript caller may forward a JSON value where a field name is typed: a
 * non-string renders as its type rather than throwing
 * (M113g audit round 3, L7).
 */
function renderDiagnosticName(name: unknown): string {
  if (typeof name !== 'string') return `<${name === null ? 'null' : typeof name}>`;
  // `JSON.stringify` escapes C0 and lone surrogates, not DEL, C1, U+2028 or U+2029.
  const escaped = JSON.stringify(name.slice(0, 64)).replace(
    /[\u007f-\u009f\u2028\u2029]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
  return `${escaped}${name.length > 64 ? '…' : ''}`;
}
