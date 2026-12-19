/**
 * Inbox routes over the notification store channel's read side.
 *
 * @module
 */
import { CAPABILITIES } from '@setu-ts/common';
import type {
  HandlerResult,
  IRequestContext,
  INotificationInbox,
  NotificationPage,
} from '@setu-ts/common';
import { Controller, Ctx, Get, Inject, Params, Post } from '@setu-ts/decorator-plugin';
import { badRequest } from '@setu-ts/exceptions';
import { requireOwner } from '../../identity.ts';
import { wholeNumber } from '../../query.ts';

/** The inbox page size when `limit` is absent: the contract's default. */
const DEFAULT_PAGE_SIZE = 20;

/** The largest page the contract serves. */
const MAX_PAGE_SIZE = 100;

/**
 * Reads the ids to mark read from `{ "ids": ["..."] }`.
 *
 * @param ctx - The request context
 * @returns The ids
 * @throws {HttpError} 400 when the body is not an array of string ids
 */
async function readIds(ctx: IRequestContext): Promise<readonly string[]> {
  const body: unknown = await ctx.request.json();
  if (typeof body !== 'object' || body === null || Array.isArray(body) || !('ids' in body)) {
    throw badRequest('POST /inbox/read needs a JSON body like {"ids": ["notification-id"]}.');
  }
  const ids: unknown = body.ids;
  if (!Array.isArray(ids) || !ids.every((id): id is string => typeof id === 'string')) {
    throw badRequest('ids must be an array of notification ids.');
  }
  return ids;
}

/**
 * The inbox feature's HTTP surface: the decorated routes over the
 * notification store channel's read side.
 *
 * The inbox is scoped by recipient in the store itself, so marking an id that
 * belongs to another user changes nothing and is not an error.
 *
 * `@Inject` names the constructor dependency; the decorator plugin resolves
 * the inbox from the service registry when the controller is registered.
 */
@Controller('/inbox')
@Inject(CAPABILITIES.NOTIFICATION_INBOX)
export class InboxController {
  constructor(private readonly inbox: INotificationInbox) {}

  /**
   * Lists one page of the caller's notifications, newest first; `nextCursor`
   * names the next page while there is one.
   *
   * @param ctx - Request context
   * @returns 200 with the page, the unread count and the cursor when there is
   * more
   * @throws {HttpError} 400 when `limit` or `cursor` is malformed, or a cursor
   * was issued to another caller
   */
  @Get('/')
  @Params(Ctx())
  async list(ctx: IRequestContext): Promise<HandlerResult> {
    const owner = requireOwner(ctx);
    const limit = wholeNumber(ctx.query['limit'], 'limit', DEFAULT_PAGE_SIZE, 1, MAX_PAGE_SIZE);
    const cursor = ctx.query['cursor'];
    let page: NotificationPage;
    try {
      page = await this.inbox.list(owner, { limit, ...(cursor === undefined ? {} : { cursor }) });
    } catch (error) {
      // The store refuses a cursor it did not issue to this caller.
      if (error instanceof RangeError) throw badRequest('cursor is not one this inbox issued.');
      throw error;
    }
    return ctx.response.json({
      unread: await this.inbox.countUnread(owner),
      items: page.items,
      ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
    });
  }

  /**
   * Marks the given notification ids read for the caller.
   *
   * @param ctx - Request context
   * @returns 200 with how many ids were marked and the remaining unread count
   */
  @Post('/read')
  @Params(Ctx())
  async markRead(ctx: IRequestContext): Promise<HandlerResult> {
    const owner = requireOwner(ctx);
    const ids = await readIds(ctx);
    const marked = await this.inbox.markRead(owner, ids);
    return ctx.response.json({ marked, unread: await this.inbox.countUnread(owner) });
  }
}
