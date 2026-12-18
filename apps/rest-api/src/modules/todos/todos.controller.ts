import { CAPABILITIES, respondByAccept } from '@setu-ts/common';
import type { IRouterApi, IRuntimeServices, IServiceRegistry } from '@setu-ts/common';
import { requireAuth } from '@setu-ts/auth-plugin';
import { notFound } from '@setu-ts/exceptions';
import { validateBody } from '@setu-ts/validation-plugin';
import { ProblemDetails } from '../../shared/schemas/problem-details.schemas.ts';
import { CreateTodoBody, TodoResponse } from './todos.schemas.ts';
import { createTodoStore } from './todos.service.ts';

const createBody = validateBody(CreateTodoBody);

/** Quotes one CSV field when it carries a comma, a quote or a newline. */
function csvField(value: string): string {
  return /[",\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

/** Renders todos as CSV: one `id,title` row per todo under a header row. */
function csvOf(todos: readonly TodoResponse[]): string {
  return ['id,title', ...todos.map((todo) => `${todo.id},${csvField(todo.title)}`)].join('\n');
}

/**
 * Registers the authenticated todo routes.
 *
 * The request body is documented from `validateBody`, and the `:id` path
 * parameter is documented as a string without a `params` schema.
 */
export function registerTodosRoutes(router: IRouterApi, services?: IServiceRegistry): void {
  void services;
  const todos = createTodoStore();
  router.group('/todos', (routes) => {
    routes.post('/', {
      middleware: [requireAuth(), createBody],
      schema: {
        tags: ['Todos'],
        summary: 'Create a todo',
        response: { 201: TodoResponse, 401: ProblemDetails },
      },
      handler: (ctx) => {
        const id = ctx.services.get<IRuntimeServices>(CAPABILITIES.RUNTIME).uuid();
        // The named show route builds the Location header.
        return ctx.response
          .status(201)
          .header('Location', router.urlFor('todos.show', { id }))
          .json(todos.create(id, createBody.value(ctx)));
      },
    });

    routes.get('/export', {
      middleware: [requireAuth()],
      schema: {
        tags: ['Todos'],
        summary: 'Export todos as JSON or CSV',
      },
      // Negotiates over `Accept` and refuses what it cannot serve: `text/csv`
      // answers CSV, anything neither offered type accepts answers 406.
      handler: (ctx) =>
        respondByAccept(
          ctx,
          {
            'application/json': (c) => c.response.json(todos.list()),
            'text/csv': (c) =>
              c.response
                .header('Content-Type', 'text/csv; charset=utf-8')
                .send(new TextEncoder().encode(csvOf(todos.list()))),
          },
          { onUnacceptable: 'refuse' },
        ),
    });

    routes.get('/:id', {
      name: 'todos.show',
      middleware: [requireAuth()],
      schema: {
        tags: ['Todos'],
        summary: 'Read a todo',
        response: { 200: TodoResponse, 401: ProblemDetails, 404: ProblemDetails },
      },
      handler: (ctx) => {
        const todo = todos.get(ctx.params.id);
        if (todo === undefined) throw notFound(`Todo ${ctx.params.id} was not found.`);
        return ctx.response.json(todo);
      },
    });
  });
}
