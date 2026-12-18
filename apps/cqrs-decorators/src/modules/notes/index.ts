/** The notes feature: its module declaration and the store the handlers share. */
export { NotesModule } from './notes.module.ts';
export { createNoteStore, NOTE_STORE } from './notes.service.ts';
export type { NoteStore } from './notes.service.ts';
