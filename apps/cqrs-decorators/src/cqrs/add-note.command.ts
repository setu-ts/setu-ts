import type { CqrsCommand } from '@setu-ts/common';

/**
 * Type name the command bus routes on.
 *
 * The declaration stays at this path because `notes.client.ts` imports it
 * from here; the decorated handler is `src/ingress/add-note-command-handler.ingress.ts`.
 */
export const ADD_NOTE_COMMAND = 'add-note';

/** The text to record. */
export interface AddNotePayload {
  readonly text: string;
}

/** Records a note, stamped with the time it was added. */
export interface AddNoteCommand extends CqrsCommand<AddNotePayload> {
  readonly type: typeof ADD_NOTE_COMMAND;
}
