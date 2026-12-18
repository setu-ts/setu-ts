/**
 * The invitations routes, as a `@Controller`. Every route runs
 * `requireAuth()`; the inviter's routes add the `members:invite` permission
 * (`@ScopedPermissions`, the class form of `requireScopedPermission`), the
 * accept route is open to any signed-in user (the invitee may be a plain
 * `viewer` elsewhere).
 *
 * @module
 */
import type { IRequestContext } from '@setu-ts/common';
import { requireAuth } from '@setu-ts/auth-plugin';
import {
  ApiResponse,
  Body,
  Controller,
  Ctx,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Params,
  Post,
  ScopedPermissions,
  UseGuards,
  ValidateBody,
  ValidateParams,
} from '@setu-ts/decorator-plugin';
import { requireTenant } from '../tenant.ts';
import {
  AcceptInvitationBody,
  CreateInvitationBody,
  InvitationParams,
  InvitationResponse,
} from './invitations.schemas.ts';
import type { InvitationsService } from './invitations.service.ts';
import { INVITATIONS_SERVICE } from './invitations.service.ts';

/**
 * Serves the `/invitations` routes: invite and list and revoke
 * (`members:invite`), and accept (any signed-in user).
 */
@Controller('/invitations')
@Inject(INVITATIONS_SERVICE)
export class InvitationsController {
  /**
   * @param invitations - The invitations service
   */
  constructor(private readonly invitations: InvitationsService) {}

  /**
   * Invites an email address with a role and mails the accept link.
   *
   * @param body - The validated body
   * @param ctx - The request context (the inviter, the workspace)
   * @returns The invitation as created
   */
  @Post('/')
  @HttpCode(201)
  @ScopedPermissions(['members:invite'])
  @UseGuards(requireAuth())
  @ApiResponse({ status: 201, schema: InvitationResponse })
  @ValidateBody(CreateInvitationBody)
  @Params(Body<CreateInvitationBody>(), Ctx())
  async invite(body: CreateInvitationBody, ctx: IRequestContext): Promise<InvitationResponse> {
    return await this.invitations.inviteMember(ctx, requireTenant(ctx).id, body);
  }

  /**
   * Lists the workspace's invitations.
   *
   * @param ctx - The request context (names the workspace)
   * @returns The invitations
   */
  @Get('/')
  @ScopedPermissions(['members:invite'])
  @UseGuards(requireAuth())
  @ApiResponse({ status: 200, schema: InvitationResponse.array() })
  @Params(Ctx())
  async list(ctx: IRequestContext): Promise<InvitationResponse[]> {
    return await this.invitations.listInvitations(requireTenant(ctx).id);
  }

  /**
   * Revokes a pending invitation.
   *
   * @param id - The invitation to revoke
   * @param ctx - The request context (names the workspace)
   * @returns Nothing; the answer is `204`
   */
  @Delete('/:id')
  @ScopedPermissions(['members:invite'])
  @UseGuards(requireAuth())
  @ValidateParams(InvitationParams)
  @Params(Param('id'), Ctx())
  async revoke(id: string, ctx: IRequestContext): Promise<unknown> {
    await this.invitations.revokeInvitation(ctx, requireTenant(ctx).id, id);
    return ctx.response.status(204).send();
  }

  /**
   * Accepts an invitation through its mailed link.
   *
   * @param body - The validated body: the link's invitation id and token
   * @param ctx - The request context (the accepting principal, the workspace)
   * @returns The membership as accepted
   */
  @Post('/accept')
  @UseGuards(requireAuth())
  @ApiResponse({ status: 200, schema: InvitationResponse })
  @ValidateBody(AcceptInvitationBody)
  @Params(Body<AcceptInvitationBody>(), Ctx())
  async accept(body: AcceptInvitationBody, ctx: IRequestContext): Promise<InvitationResponse> {
    return await this.invitations.acceptInvitation(ctx, requireTenant(ctx).id, body);
  }
}
