import { Module } from '@setu-ts/decorator-plugin';
import { createNoteStore, NOTE_STORE } from './notes.service.ts';

/**
 * The notes module: provides the application-owned store the decorated
 * command and query handlers share.
 */
@Module({
  providers: [{ provide: NOTE_STORE, useFactory: () => createNoteStore() }],
})
export class NotesModule {}
