/**
 * The tenant the request resolved, or a 401. The tenant middleware runs with
 * `required: true`, so this never fires on a live route — it narrows the
 * optional `ctx.request.tenant` for the handlers that need the id. (Only
 * `POST /workspaces` is excluded from tenant resolution; it reads the new
 * workspace's id from the body.)
 *
 * @module
 */
import type { IRequestContext, ITenant } from '@setu-ts/common';
import { unauthorized } from '@setu-ts/exceptions';

/**
 * @param ctx - The request context
 * @returns The resolved tenant
 * @throws {HttpError} 401 when no tenant is on the request
 */
export function requireTenant(ctx: IRequestContext): ITenant {
  const tenant = ctx.request.tenant;
  if (tenant === undefined) throw unauthorized('Tenant not resolved.');
  return tenant;
}
