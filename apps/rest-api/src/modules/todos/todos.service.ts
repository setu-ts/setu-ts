import type { CreateTodoBody, TodoResponse } from './todos.schemas.ts';

/** One stored todo: the declared fields plus a revision the API does not list. */
type StoredTodo = TodoResponse & { readonly revision: number };

/** Stores todos. A real service would use a repository from `DatabasePlugin`. */
export interface TodoStore {
  create(id: string, body: CreateTodoBody): TodoResponse;
  get(id: string): TodoResponse | undefined;
  list(): readonly TodoResponse[];
}

/** Creates an in-memory store owned by one application. */
export function createTodoStore(): TodoStore {
  const todos = new Map<string, StoredTodo>();
  return {
    create(id, body) {
      // `revision` is internal bookkeeping the handler returns with the todo;
      // the declared response schemas do not list it, so the response-schema
      // layer strips it from every body.
      const todo: StoredTodo = { ...body, id, revision: 1 };
      todos.set(id, todo);
      return todo;
    },
    get: (id) => todos.get(id),
    list: () => [...todos.values()],
  };
}
