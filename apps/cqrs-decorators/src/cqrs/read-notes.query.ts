import type { CqrsQuery } from '@setu-ts/common';

/**
 * Type name the query bus routes on. The decorated handler is
 * `src/ingress/read-notes-query-handler.ingress.ts`.
 */
export const READ_NOTES_QUERY = 'read-notes';

/** Reads every recorded note. */
export interface ReadNotesQuery extends CqrsQuery<Record<string, never>> {
  readonly type: typeof READ_NOTES_QUERY;
}
