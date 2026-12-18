import { CAPABILITIES } from '@setu-ts/common';
import type { IRuntimeServices } from '@setu-ts/common';
import { CommandHandler, Inject } from '@setu-ts/decorator-plugin';
import { ADD_NOTE_COMMAND } from '../cqrs/add-note.command.ts';
import type { AddNoteCommand } from '../cqrs/add-note.command.ts';
import { NOTE_STORE } from '../modules/notes/notes.service.ts';
import type { NoteStore } from '../modules/notes/notes.service.ts';

/**
 * Records a note, stamped with the time it was added.
 *
 * `@Inject` names the constructor dependencies in argument order; the
 * decorator plugin resolves them from the service registry at `onInit`, after
 * every plugin has registered.
 */
@Inject(NOTE_STORE, CAPABILITIES.RUNTIME)
export class AddNoteCommandHandlerIngress {
  constructor(
    private readonly store: NoteStore,
    private readonly runtime: IRuntimeServices,
  ) {}

  /**
   * Handles one add-note command.
   *
   * @param command - The command carrying the text to record
   * @returns A promise settled once the note is stored
   */
  @CommandHandler(ADD_NOTE_COMMAND)
  handle(command: AddNoteCommand): Promise<void> {
    this.store.add(`${command.data.text} @ ${this.runtime.now()}`);
    return Promise.resolve();
  }
}
