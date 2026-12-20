/**
 * Inbox routes over the notification store channel's read side.
 *
 * @module
 */
import { CAPABILITIES } from '@setu-ts/common';
import type {
  IRequestContext,
  IRouterApi,
  IServiceRegistry,
  NotificationPage,
} from '@setu-ts/common';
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
 * Registers the inbox routes.
 *
 * The inbox is scoped by recipient in the store itself, so marking an id that
 * belongs to another user changes nothing and is not an error.
 *
 * @param router - The application router
 * @param services - The service registry
 */
export function registerInboxRoutes(router: IRouterApi, services?: IServiceRegistry): void {
  if (services === undefined) throw new Error('inbox routes need the service registry');

  // One page, newest first; `nextCursor` names the next page while there is one.
  router.get('/inbox', async (ctx) => {
    const owner = requireOwner(ctx);
    const limit = wholeNumber(ctx.query['limit'], 'limit', DEFAULT_PAGE_SIZE, 1, MAX_PAGE_SIZE);
    const cursor = ctx.query['cursor'];
    const inbox = services.get(CAPABILITIES.NOTIFICATION_INBOX);
    let page: NotificationPage;
    try {
      page = await inbox.list(owner, { limit, ...(cursor === undefined ? {} : { cursor }) });
    } catch (error) {
      // The store refuses a cursor it did not issue to this caller.
      if (error instanceof RangeError) throw badRequest('cursor is not one this inbox issued.');
      throw error;
    }
    return ctx.response.json({
      unread: await inbox.countUnread(owner),
      items: page.items,
      ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
    });
  });

  router.post('/inbox/read', async (ctx) => {
    const owner = requireOwner(ctx);
    const ids = await readIds(ctx);
    const inbox = services.get(CAPABILITIES.NOTIFICATION_INBOX);
    const marked = await inbox.markRead(owner, ids);
    return ctx.response.json({ marked, unread: await inbox.countUnread(owner) });
  });
}
