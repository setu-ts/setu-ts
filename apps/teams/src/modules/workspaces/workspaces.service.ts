/**
 * The bootstrap path: a signed-in user creates a workspace and becomes its
 * first owner. No tenant permission is needed — there is no workspace yet to
 * hold one — and no token is involved.
 *
 * Application code in `apps/teams/`; the developer owns and changes it.
 *
 * @module
 */
import { CAPABILITIES } from '@setu-ts/common';
import type { IRequestContext, IServiceRegistry, IRuntimeServices } from '@setu-ts/common';
import type { IDatabaseService } from '@setu-ts/database-plugin';
import { conflict, forbidden } from '@setu-ts/exceptions';
import { WORKSPACES_ENTITY, ROLE_GRANTS_ENTITY, scopedRowId } from '../entities.ts';
import type { RoleGrant, Workspace } from '../entities.ts';
import type { CreateWorkspaceBody, WorkspaceResponse } from './workspaces.schemas.ts';

/** What the workspace route reads and writes. */
export interface WorkspacesDeps {
  readonly db: IDatabaseService;
  readonly runtime: IRuntimeServices;
}

/** Resolves the workspace dependencies once, from the service registry. */
export function workspacesDeps(services: IServiceRegistry): WorkspacesDeps {
  return {
    db: services.get(CAPABILITIES.DATABASE),
    runtime: services.get(CAPABILITIES.RUNTIME),
  };
}

/**
 * Creates the workspace and makes the caller its first owner: one
 * `Workspace` row (whose `version` starts the owner fence) and one `owner`
 * `RoleGrant` for the caller, in one serializable transaction. A workspace
 * id that already exists is refused.
 *
 * This is the ONE write the owner fence cannot carry — its precondition, an
 * existing workspace row, cannot hold before the row exists — so it opens
 * its own serializable transaction and re-checks the id inside it.
 *
 * @param deps - The resolved workspace dependencies
 * @param ctx - The request context (the caller becomes the owner)
 * @param body - The validated body
 * @returns The workspace as the route returns it
 * @throws {HttpError} 403 when the caller is not signed in (unreachable
 *   behind the route's `requireAuth()`), or the created row cannot be read
 *   back
 * @throws {HttpError} 409 when the workspace id is already taken
 */
export async function createWorkspace(
  deps: WorkspacesDeps,
  ctx: IRequestContext,
  body: CreateWorkspaceBody,
): Promise<WorkspaceResponse> {
  const userId = ctx.request.user?.id;
  if (userId === undefined) throw forbidden('You are not signed in.');

  await deps.db.transaction(
    async (unitOfWork) => {
      const workspaces = unitOfWork.getRepository<Workspace>(WORKSPACES_ENTITY);
      // Re-check inside the transaction: two concurrent bootstraps of the
      // same id cannot both commit.
      if ((await workspaces.findById(body.id)) !== null) {
        throw conflict(`A workspace named '${body.id}' already exists.`);
      }
      const now = deps.runtime.now();
      await workspaces.create({ id: body.id, name: body.name, version: 1, createdAt: now });
      await unitOfWork.getRepository<RoleGrant>(ROLE_GRANTS_ENTITY).create({
        id: scopedRowId(body.id, deps.runtime.uuid()),
        subject: userId,
        role: 'owner',
        scopeType: 'tenant',
        scopeId: body.id,
        createdAt: now,
      });
    },
    { isolation: 'serializable' },
  );
  const created = await deps.db.getRepository<Workspace>(WORKSPACES_ENTITY).findById(body.id);
  if (created === null) throw forbidden('The workspace could not be created; try again.');
  return { id: created.id, name: created.name, createdAt: created.createdAt };
}
