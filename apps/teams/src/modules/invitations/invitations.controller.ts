/**
 * Registers the invitations routes. Every route runs `requireAuth()`; the
 * inviter's routes add the `members:invite` permission, the accept route is
 * open to any signed-in user (the invitee may be a plain `viewer` elsewhere).
 *
 * @param router - The application router
 * @param services - The service registry
 */
import type { IRouterApi, IServiceRegistry } from '@setu-ts/common';
import { requireAuth, requireScopedPermission } from '@setu-ts/auth-plugin';
import { validateBody, validateParams } from '@setu-ts/validation-plugin';
import { requireTenant } from '../tenant.ts';
import {
  AcceptInvitationBody,
  CreateInvitationBody,
  InvitationParams,
  InvitationResponse,
} from './invitations.schemas.ts';
import {
  acceptInvitation,
  invitationsDeps,
  inviteMember,
  listInvitations,
  revokeInvitation,
} from './invitations.service.ts';

const createBody = validateBody(CreateInvitationBody);
const acceptBody = validateBody(AcceptInvitationBody);
const params = validateParams(InvitationParams);

/**
 * @param router - The application router
 * @param services - The service registry
 */
export function registerInvitationsRoutes(router: IRouterApi, services?: IServiceRegistry): void {
  if (services === undefined) throw new Error('invitations routes need the service registry');
  const deps = (): ReturnType<typeof invitationsDeps> => invitationsDeps(services);
  router.group('/invitations', (routes) => {
    routes.post('/', {
      middleware: [requireAuth(), requireScopedPermission('members:invite'), createBody],
      schema: { response: { 201: InvitationResponse } },
      handler: async (ctx) => {
        const invitation = await inviteMember(
          deps(),
          ctx,
          requireTenant(ctx).id,
          createBody.value(ctx),
        );
        return ctx.response.status(201).json(invitation);
      },
    });
    routes.get('/', {
      middleware: [requireAuth(), requireScopedPermission('members:invite')],
      schema: { response: { 200: InvitationResponse.array() } },
      handler: async (ctx) =>
        ctx.response.json(await listInvitations(deps(), requireTenant(ctx).id)),
    });
    routes.delete('/:id', {
      middleware: [requireAuth(), requireScopedPermission('members:invite'), params],
      handler: async (ctx) => {
        await revokeInvitation(deps(), ctx, requireTenant(ctx).id, params.value(ctx).id);
        return ctx.response.status(204).send();
      },
    });
    routes.post('/accept', {
      middleware: [requireAuth(), acceptBody],
      schema: { response: { 200: InvitationResponse } },
      handler: async (ctx) => {
        const invitation = await acceptInvitation(
          deps(),
          ctx,
          requireTenant(ctx).id,
          acceptBody.value(ctx),
        );
        return ctx.response.json(invitation);
      },
    });
  });
}
