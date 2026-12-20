import { Inject, QueryHandler } from '@setu-ts/decorator-plugin';
import { READ_NOTES_QUERY } from '../cqrs/read-notes.query.ts';
import type { ReadNotesQuery } from '../cqrs/read-notes.query.ts';
import { NOTE_STORE } from '../modules/notes/notes.service.ts';
import type { NoteStore } from '../modules/notes/notes.service.ts';

/** The read side; querying never mutates the feature store. */
@Inject(NOTE_STORE)
export class ReadNotesQueryHandlerIngress {
  constructor(private readonly store: NoteStore) {}

  /**
   * Handles one read-notes query.
   *
   * @param query - The query to handle
   * @returns Every recorded note
   */
  @QueryHandler(READ_NOTES_QUERY)
  handle(query: ReadNotesQuery): Promise<readonly string[]> {
    void query;
    return Promise.resolve(this.store.all());
  }
}
