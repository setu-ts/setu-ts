/**
 * Registers the roles routes, all under `roles:manage`. The escalation and
 * delete-refusal rules run inside the service.
 *
 * @param router - The application router
 * @param services - The service registry
 */
import type { IRouterApi, IServiceRegistry } from '@setu-ts/common';
import { requireAuth, requireScopedPermission } from '@setu-ts/auth-plugin';
import { validateBody, validateParams } from '@setu-ts/validation-plugin';
import { requireTenant } from '../tenant.ts';
import { RoleParams, RoleResponse, UpsertRoleBody } from './roles.schemas.ts';
import { createRole, deleteRole, listRoles, rolesDeps, updateRole } from './roles.service.ts';

const upsertBody = validateBody(UpsertRoleBody);
const params = validateParams(RoleParams);

/**
 * @param router - The application router
 * @param services - The service registry
 */
export function registerRolesRoutes(router: IRouterApi, services?: IServiceRegistry): void {
  if (services === undefined) throw new Error('roles routes need the service registry');
  const deps = (): ReturnType<typeof rolesDeps> => rolesDeps(services);
  router.group('/roles', (routes) => {
    routes.get('/', {
      middleware: [requireAuth(), requireScopedPermission('roles:manage')],
      schema: { response: { 200: RoleResponse.array() } },
      handler: async (ctx) => ctx.response.json(await listRoles(deps(), requireTenant(ctx).id)),
    });
    routes.post('/:name', {
      middleware: [requireAuth(), requireScopedPermission('roles:manage'), params, upsertBody],
      schema: { response: { 201: RoleResponse } },
      handler: async (ctx) => {
        const role = await createRole(
          deps(),
          ctx,
          requireTenant(ctx).id,
          params.value(ctx).name,
          upsertBody.value(ctx),
        );
        return ctx.response.status(201).json(role);
      },
    });
    routes.put('/:name', {
      middleware: [requireAuth(), requireScopedPermission('roles:manage'), params, upsertBody],
      schema: { response: { 200: RoleResponse } },
      handler: async (ctx) => {
        const role = await updateRole(
          deps(),
          ctx,
          requireTenant(ctx).id,
          params.value(ctx).name,
          upsertBody.value(ctx),
        );
        return ctx.response.json(role);
      },
    });
    routes.delete('/:name', {
      middleware: [requireAuth(), requireScopedPermission('roles:manage'), params],
      handler: async (ctx) => {
        await deleteRole(deps(), ctx, requireTenant(ctx).id, params.value(ctx).name);
        return ctx.response.status(204).send();
      },
    });
  });
}
