import { z } from 'zod';

export const CreateTodoBody = z.object({ title: z.string().min(1) });
export type CreateTodoBody = z.infer<typeof CreateTodoBody>;

export const TodoResponse = CreateTodoBody.extend({ id: z.string() });
export type TodoResponse = z.infer<typeof TodoResponse>;

/** The JSON export: every stored todo, shaped to the declared fields. */
export const TodoListResponse = z.array(TodoResponse);
export type TodoListResponse = z.infer<typeof TodoListResponse>;
