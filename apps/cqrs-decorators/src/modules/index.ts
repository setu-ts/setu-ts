import type { Constructor } from '@setu-ts/common';
import { NotesModule } from './notes/notes.module.ts';

/** Every module class, for `DecoratorPlugin({ modules })`. */
export const MODULES: readonly Constructor[] = [NotesModule];
