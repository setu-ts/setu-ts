import { CAPABILITIES } from '@setu-ts/common';
import type { IRuntimeServices } from '@setu-ts/common';
import { Inject, Injectable } from '@setu-ts/decorator-plugin';
import type { CreateTodoBody, TodoResponse } from './todos.schemas.ts';

/** One stored todo: the declared fields plus a revision the API does not list. */
type StoredTodo = TodoResponse & { readonly revision: number };

/** The token {@linkcode TodosService} is registered under. */
export const TODOS_SERVICE = 'todos-service';

/**
 * Stores todos. A real service would use a repository from `DatabasePlugin`.
 *
 * One instance is built per application, so two applications never share a
 * store.
 */
@Injectable({ token: TODOS_SERVICE })
@Inject(CAPABILITIES.RUNTIME)
export class TodosService {
  private readonly todos = new Map<string, StoredTodo>();

  constructor(private readonly runtime: IRuntimeServices) {}

  /**
   * Stores a new todo under a fresh id.
   *
   * `revision` is internal bookkeeping returned with the todo; the declared
   * response schemas do not list it, so the response-schema layer strips it
   * from every body.
   *
   * @param body - The validated create body
   * @returns The stored todo
   */
  create(body: CreateTodoBody): TodoResponse {
    const todo: StoredTodo = { ...body, id: this.runtime.uuid(), revision: 1 };
    this.todos.set(todo.id, todo);
    return todo;
  }

  /**
   * Reads one todo.
   *
   * @param id - The todo's id
   * @returns The todo, or `undefined` when the id is unknown
   */
  get(id: string): TodoResponse | undefined {
    return this.todos.get(id);
  }

  /** @returns Every stored todo. */
  list(): readonly TodoResponse[] {
    return [...this.todos.values()];
  }
}
