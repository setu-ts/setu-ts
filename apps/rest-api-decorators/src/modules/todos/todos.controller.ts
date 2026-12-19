import { CAPABILITIES, respondByAccept } from '@setu-ts/common';
import type { HandlerResult, IRequestContext, IRouteUrls } from '@setu-ts/common';
import { requireAuth } from '@setu-ts/auth-plugin';
import {
  ApiOperation,
  ApiResponse,
  ApiTags,
  Body,
  Controller,
  Ctx,
  Get,
  Inject,
  Param,
  Params,
  Post,
  RouteName,
  UseGuards,
  ValidateBody,
} from '@setu-ts/decorator-plugin';
import { notFound } from '@setu-ts/exceptions';
import { ProblemDetails } from '../../shared/schemas/problem-details.schemas.ts';
import { CreateTodoBody, TodoListResponse, TodoResponse } from './todos.schemas.ts';
import { TODOS_SERVICE } from './todos.service.ts';
import type { TodosService } from './todos.service.ts';

/**
 * Quotes one CSV field (RFC 4180): quotes doubled, and quotes around the
 * field. A value a spreadsheet would run as a formula (starting `=`, `+`, `-`,
 * `@`, a tab or a carriage return) gets a leading `'`, so a title like
 * `=HYPERLINK(…)` opens as text for whoever downloads the file.
 */
function csvField(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return `"${safe.replaceAll('"', '""')}"`;
}

/** Renders todos as CSV: one `id,title` row per todo under a header row; ids are server UUIDs. */
function csvOf(todos: readonly { id: string; title: string }[]): string {
  return ['id,title', ...todos.map((todo) => `${todo.id},${csvField(todo.title)}`)].join('\n');
}

/**
 * The authenticated todo HTTP surface.
 *
 * The request body is documented from `@ValidateBody`, and the `:id` path
 * parameter is documented as a string without a params schema.
 */
@Controller('/todos')
@ApiTags('Todos')
@UseGuards(requireAuth())
@Inject(TODOS_SERVICE)
export class TodosController {
  constructor(private readonly todos: TodosService) {}

  /**
   * Creates a todo and answers 201 with its `Location`.
   *
   * @param body - The validated create body
   * @param ctx - Request context
   * @returns 201 with the stored todo
   */
  @Post('/')
  @ValidateBody(CreateTodoBody)
  @ApiResponse({ status: 201, schema: TodoResponse })
  @ApiResponse({ status: 401, schema: ProblemDetails })
  @ApiOperation({ summary: 'Create a todo' })
  @Params(Body<CreateTodoBody>(), Ctx())
  create(body: CreateTodoBody, ctx: IRequestContext): HandlerResult {
    const todo = this.todos.create(body);
    // The named show route builds the Location header.
    const urls = ctx.services.get<IRouteUrls>(CAPABILITIES.ROUTE_URLS);
    return ctx.response
      .status(201)
      .header('Location', urls.urlFor('todos.show', { id: todo.id }))
      .json(todo);
  }

  /**
   * Exports every todo as JSON or CSV, negotiated over `Accept`; anything
   * neither offered type accepts is refused with 406.
   *
   * @param ctx - Request context
   * @returns The negotiated export
   */
  @Get('/export')
  @ApiResponse({ status: 200, schema: TodoListResponse })
  @ApiOperation({ summary: 'Export todos as JSON or CSV' })
  @Params(Ctx())
  exportTodos(ctx: IRequestContext): HandlerResult | Promise<HandlerResult> {
    return respondByAccept(
      ctx,
      {
        'application/json': (c) => c.response.json(this.todos.list()),
        'text/csv': (c) => {
          const rows = this.todos.list().map((todo) => ({ id: todo.id, title: todo.title }));
          return c.response
            .header('Content-Type', 'text/csv; charset=utf-8')
            .send(new TextEncoder().encode(csvOf(rows)));
        },
      },
      { onUnacceptable: 'refuse' },
    );
  }

  /**
   * Reads one todo.
   *
   * @param id - Path parameter
   * @param ctx - Request context
   * @returns 200 with the todo
   * @throws A `404 Not Found` when the id is unknown
   */
  @Get('/:id')
  @RouteName('todos.show')
  @ApiResponse({ status: 200, schema: TodoResponse })
  @ApiResponse({ status: 401, schema: ProblemDetails })
  @ApiResponse({ status: 404, schema: ProblemDetails })
  @ApiOperation({ summary: 'Read a todo' })
  @Params(Param('id'), Ctx())
  show(id: string, ctx: IRequestContext): HandlerResult {
    const todo = this.todos.get(id);
    if (todo === undefined) throw notFound(`Todo ${id} was not found.`);
    return ctx.response.json(todo);
  }
}
