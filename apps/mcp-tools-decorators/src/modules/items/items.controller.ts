import { CAPABILITIES } from '@setu-ts/common';
import type { HandlerResult, IRequestContext } from '@setu-ts/common';
import { requireScopes } from '@setu-ts/auth-plugin';
import {
  ApiResponse,
  Body,
  Controller,
  Ctx,
  Get,
  HttpCode,
  Idempotent,
  McpTool,
  Param,
  Params,
  Patch,
  Post,
  Query,
  UseGuards,
  UseMiddleware,
  ValidateBody,
  ValidateParams,
  ValidateQuery,
} from '@setu-ts/decorator-plugin';
import { notFound } from '@setu-ts/exceptions';
import { ARCHIVE_QUOTA, TOOL_RATE_LIMIT } from './items.tokens.ts';
import {
  ArchiveItemsBody,
  CreateItemsBody,
  ItemsListResponse,
  ItemsParams,
  ItemsResponse,
  ListItemsQuery,
  UpdateItemsBody,
} from './items.schemas.ts';
import { createItemsService } from './items.service.ts';

/**
 * The items feature routes: one decorated method per route, carrying the same
 * scope guard, rate limiter, validation, idempotency and MCP tool identity the
 * functional `registerItemsRoutes` attached, in the same order.
 *
 * The store is a field because a decorator argument is built once when the
 * class is defined, while the controller INSTANCE is built per application:
 * the process-local sample storage stays owned by one application, exactly as
 * the functional registration's closure was.
 */
@Controller('/items')
export class ItemsController {
  /** Process-local sample storage owned by one application. */
  private readonly items = createItemsService();

  /**
   * Lists items, optionally filtering archived records.
   *
   * @param query - The validated list query, coercions and defaults applied
   * @returns 200 with the page of items
   */
  @Get('/')
  @UseGuards(requireScopes('items:read'))
  @UseMiddleware(TOOL_RATE_LIMIT)
  @ValidateQuery(ListItemsQuery)
  @McpTool({
    name: 'list_items',
    description: 'List items, optionally filtering archived records',
  })
  @ApiResponse({ status: 200, schema: ItemsListResponse })
  @Params(Query<ListItemsQuery>())
  list(query: ListItemsQuery): { readonly items: readonly ItemsResponse[] } {
    return { items: this.items.listItems(query) };
  }

  /**
   * Reads one item by id.
   *
   * @param id - Path parameter
   * @param ctx - Request context
   * @returns 200 with the item
   * @throws A `404 Not Found` when the id is unknown
   */
  @Get('/:id')
  @UseGuards(requireScopes('items:read'))
  @UseMiddleware(TOOL_RATE_LIMIT)
  @ValidateParams(ItemsParams)
  @McpTool({ name: 'read_item', description: 'Read one item by id' })
  @ApiResponse({ status: 200, schema: ItemsResponse })
  @Params(Param('id'), Ctx())
  read(id: string, ctx: IRequestContext): HandlerResult {
    const record = this.items.getItems(id);
    if (record === undefined) throw notFound('Items not found.');
    return ctx.response.json(record);
  }

  /**
   * Creates an item. `@HttpCode(201)` brands the handler's success status —
   * the MCP plugin reads it to pick the 201 response as the tool's output
   * schema — while the handler states the status itself through `Ctx()`.
   *
   * @param body - The validated create body
   * @param ctx - Request context
   * @returns 201 with the stored item
   */
  @Post('/')
  @UseGuards(requireScopes('items:write'))
  @UseMiddleware(TOOL_RATE_LIMIT)
  @ValidateBody(CreateItemsBody)
  @Idempotent()
  @HttpCode(201)
  @McpTool({ name: 'create_item', description: 'Create an item' })
  @ApiResponse({ status: 201, schema: ItemsResponse })
  @Params(Body<CreateItemsBody>(), Ctx())
  create(body: CreateItemsBody, ctx: IRequestContext): HandlerResult {
    return ctx.response
      .status(201)
      .json(this.items.createItems(body, ctx.services.get(CAPABILITIES.RUNTIME)));
  }

  /**
   * Archives an item for two daily quota units. The quota runs AFTER
   * idempotency — `position: 'after-idempotency'` — so a replayed request is
   * not charged twice, as in the functional route where `quota` followed
   * `idempotent()`.
   *
   * @param id - Path parameter
   * @param body - The validated archive body
   * @param ctx - Request context
   * @returns 200 with the archived item
   * @throws A `404 Not Found` when the id is unknown
   */
  @Post('/:id/archive')
  @UseGuards(requireScopes('items:write'))
  @UseMiddleware(TOOL_RATE_LIMIT)
  @ValidateParams(ItemsParams)
  @ValidateBody(ArchiveItemsBody)
  @Idempotent()
  @UseMiddleware(ARCHIVE_QUOTA, { position: 'after-idempotency' })
  @McpTool({ name: 'archive_item', description: 'Archive an item for two daily quota units' })
  @ApiResponse({ status: 200, schema: ItemsResponse })
  @Params(Param('id'), Body<ArchiveItemsBody>(), Ctx())
  archive(id: string, body: ArchiveItemsBody, ctx: IRequestContext): HandlerResult {
    const record = this.items.archiveItems(id, body);
    if (record === undefined) throw notFound('Items not found.');
    return ctx.response.json(record);
  }

  /**
   * Updates an item's name.
   *
   * @param id - Path parameter
   * @param body - The validated update body
   * @param ctx - Request context
   * @returns 200 with the updated item
   * @throws A `404 Not Found` when the id is unknown
   */
  @Patch('/:id')
  @UseGuards(requireScopes('items:write'))
  @UseMiddleware(TOOL_RATE_LIMIT)
  @ValidateParams(ItemsParams)
  @ValidateBody(UpdateItemsBody)
  @ApiResponse({ status: 200, schema: ItemsResponse })
  @Params(Param('id'), Body<UpdateItemsBody>(), Ctx())
  update(id: string, body: UpdateItemsBody, ctx: IRequestContext): HandlerResult {
    const record = this.items.updateItems(id, body);
    if (record === undefined) throw notFound('Items not found.');
    return ctx.response.json(record);
  }
}
