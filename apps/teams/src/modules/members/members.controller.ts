/**
 * Registers the members routes. Every route runs `requireAuth()` and then the
 * scoped permission the route names; the escalation and owner rules run
 * inside the service on the paths that write a grant (change and remove),
 * each calling `assertCanGrant` itself.
 *
 * @param router - The application router
 * @param services - The service registry
 */
import type { IRouterApi, IServiceRegistry } from '@setu-ts/common';
import { requireAuth, requireScopedPermission } from '@setu-ts/auth-plugin';
import { validateBody, validateParams } from '@setu-ts/validation-plugin';
import { requireTenant } from '../tenant.ts';
import { MemberParams, MemberResponse, UpdateMemberBody } from './members.schemas.ts';
import {
  changeMemberRole,
  leaveWorkspace,
  listMembers,
  membersDeps,
  removeMember,
} from './members.service.ts';

const updateBody = validateBody(UpdateMemberBody);
const params = validateParams(MemberParams);

/**
 * @param router - The application router
 * @param services - The service registry
 */
export function registerMembersRoutes(router: IRouterApi, services?: IServiceRegistry): void {
  if (services === undefined) throw new Error('members routes need the service registry');
  const deps = (): ReturnType<typeof membersDeps> => membersDeps(services);
  router.group('/members', (routes) => {
    routes.get('/', {
      middleware: [requireAuth(), requireScopedPermission('members:read')],
      schema: { response: { 200: MemberResponse.array() } },
      handler: async (ctx) => ctx.response.json(await listMembers(deps(), requireTenant(ctx).id)),
    });
    routes.patch('/:userId', {
      middleware: [requireAuth(), requireScopedPermission('members:manage'), params, updateBody],
      schema: { response: { 200: MemberResponse } },
      handler: async (ctx) => {
        const member = await changeMemberRole(
          deps(),
          ctx,
          requireTenant(ctx).id,
          params.value(ctx).userId,
          updateBody.value(ctx),
        );
        return ctx.response.json(member);
      },
    });
    routes.delete('/:userId', {
      middleware: [requireAuth(), requireScopedPermission('members:manage'), params],
      handler: async (ctx) => {
        await removeMember(deps(), ctx, requireTenant(ctx).id, params.value(ctx).userId);
        return ctx.response.status(204).send();
      },
    });
    routes.post('/me/leave', {
      middleware: [requireAuth()],
      handler: async (ctx) => {
        const left = await leaveWorkspace(deps(), ctx, requireTenant(ctx).id);
        return ctx.response.json(left);
      },
    });
  });
}
