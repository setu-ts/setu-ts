/**
 * Registers the workspace bootstrap route. `POST /workspaces` is the one
 * route WITHOUT tenant resolution (it names the new tenant in its body), so
 * the multi-tenancy middleware excludes it in `setu.config.ts`.
 *
 * @param router - The application router
 * @param services - The service registry
 */
import type { IRouterApi, IServiceRegistry } from '@setu-ts/common';
import { requireAuth } from '@setu-ts/auth-plugin';
import { validateBody } from '@setu-ts/validation-plugin';
import { CreateWorkspaceBody, WorkspaceResponse } from './workspaces.schemas.ts';
import { createWorkspace, workspacesDeps } from './workspaces.service.ts';

const createBody = validateBody(CreateWorkspaceBody);

/**
 * @param router - The application router
 * @param services - The service registry
 */
export function registerWorkspacesRoutes(router: IRouterApi, services?: IServiceRegistry): void {
  if (services === undefined) throw new Error('workspace routes need the service registry');
  const deps = (): ReturnType<typeof workspacesDeps> => workspacesDeps(services);
  router.group('/workspaces', (routes) => {
    routes.post('/', {
      middleware: [requireAuth(), createBody],
      schema: { response: { 201: WorkspaceResponse } },
      handler: async (ctx) => {
        const workspace = await createWorkspace(deps(), ctx, createBody.value(ctx));
        return ctx.response.status(201).json(workspace);
      },
    });
  });
}
