import type { Constructor } from '@setu-ts/common';
import { TodosModule } from './todos/todos.module.ts';

/** Every module class, for `DecoratorPlugin({ modules })`. */
export const MODULES: readonly Constructor[] = [TodosModule];
