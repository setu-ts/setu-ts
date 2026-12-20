/**
 * Registers the projects routes — the demo resource a member's role is
 * checked against: `projects:read` lists, `projects:write` adds.
 *
 * @param router - The application router
 * @param services - The service registry
 */
import type { IRouterApi, IServiceRegistry } from '@setu-ts/common';
import { requireAuth, requireScopedPermission } from '@setu-ts/auth-plugin';
import { validateBody } from '@setu-ts/validation-plugin';
import { requireTenant } from '../tenant.ts';
import {
  CreateProjectBody,
  ProjectResponse,
  projectsDeps,
  createProjectsStore,
} from './projects.service.ts';

const createBody = validateBody(CreateProjectBody);

/**
 * @param router - The application router
 * @param services - The service registry
 */
export function registerProjectsRoutes(router: IRouterApi, services?: IServiceRegistry): void {
  if (services === undefined) throw new Error('projects routes need the service registry');
  // One store per application, created at registration — never per request.
  const store = createProjectsStore();
  const deps = (): ReturnType<typeof projectsDeps> => projectsDeps(store, services);
  router.group('/projects', (routes) => {
    routes.get('/', {
      middleware: [requireAuth(), requireScopedPermission('projects:read')],
      schema: { response: { 200: ProjectResponse.array() } },
      handler: (ctx) => {
        const projects = deps().store.list(requireTenant(ctx).id);
        return ctx.response.json([...projects]);
      },
    });
    routes.post('/', {
      middleware: [requireAuth(), requireScopedPermission('projects:write'), createBody],
      schema: { response: { 201: ProjectResponse } },
      handler: (ctx) => {
        const { store, runtime } = deps();
        const project = store.add(requireTenant(ctx).id, {
          id: runtime.uuid(),
          name: createBody.value(ctx).name,
          createdAt: runtime.now(),
        });
        return ctx.response.status(201).json(project);
      },
    });
  });
}
