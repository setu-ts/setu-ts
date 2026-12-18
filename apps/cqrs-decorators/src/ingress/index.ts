import type { Constructor } from '@setu-ts/common';
import { AddNoteCommandHandler } from './add-note-command-handler.ingress.ts';
import { ReadNotesQueryHandler } from './read-notes-query-handler.ingress.ts';

/** Every decorated ingress class, for `DecoratorPlugin({ ingress })`. */
export const INGRESS_HANDLERS: readonly Constructor[] = [
  AddNoteCommandHandler,
  ReadNotesQueryHandler,
];
