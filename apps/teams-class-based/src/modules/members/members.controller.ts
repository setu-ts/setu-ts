/**
 * The members routes, as a `@Controller`. Every route runs `requireAuth()`
 * and then the scoped permission the route names (`@ScopedPermissions`, the
 * class form of `requireScopedPermission`); the escalation and owner rules
 * run inside the service on the paths that write a grant (change and
 * remove), each calling `assertCanGrant` itself.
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
  Inject,
  Param,
  Params,
  Patch,
  Post,
  ScopedPermissions,
  UseGuards,
  ValidateBody,
  ValidateParams,
} from '@setu-ts/decorator-plugin';
import { requireTenant } from '../tenant.ts';
import { MemberParams, MemberResponse, UpdateMemberBody } from './members.schemas.ts';
import type { MembersService } from './members.service.ts';
import { MEMBERS_SERVICE } from './members.service.ts';

/**
 * Serves the `/members` routes: list (`members:read`), change and remove
 * (`members:manage`), and leave (any signed-in member).
 */
@Controller('/members')
@Inject(MEMBERS_SERVICE)
export class MembersController {
  /**
   * @param members - The members service
   */
  constructor(private readonly members: MembersService) {}

  /**
   * Lists the workspace's members.
   *
   * @param ctx - The request context (names the workspace)
   * @returns The members
   */
  @Get('/')
  @ScopedPermissions(['members:read'])
  @UseGuards(requireAuth())
  @ApiResponse({ status: 200, schema: MemberResponse.array() })
  @Params(Ctx())
  async list(ctx: IRequestContext): Promise<MemberResponse[]> {
    return await this.members.listMembers(requireTenant(ctx).id);
  }

  /**
   * Changes a member's role.
   *
   * @param userId - The member whose role changes
   * @param body - The validated body, carrying the new role
   * @param ctx - The request context (the acting principal, the workspace)
   * @returns The member as changed
   */
  @Patch('/:userId')
  @ScopedPermissions(['members:manage'])
  @UseGuards(requireAuth())
  @ApiResponse({ status: 200, schema: MemberResponse })
  @ValidateParams(MemberParams)
  @ValidateBody(UpdateMemberBody)
  @Params(Param('userId'), Body<UpdateMemberBody>(), Ctx())
  async change(
    userId: string,
    body: UpdateMemberBody,
    ctx: IRequestContext,
  ): Promise<MemberResponse> {
    return await this.members.changeMemberRole(ctx, requireTenant(ctx).id, userId, body);
  }

  /**
   * Removes a member.
   *
   * @param userId - The member to remove
   * @param ctx - The request context (the acting principal, the workspace)
   * @returns Nothing; the answer is `204`
   */
  @Delete('/:userId')
  @ScopedPermissions(['members:manage'])
  @UseGuards(requireAuth())
  @ValidateParams(MemberParams)
  @Params(Param('userId'), Ctx())
  async remove(userId: string, ctx: IRequestContext): Promise<unknown> {
    await this.members.removeMember(ctx, requireTenant(ctx).id, userId);
    return ctx.response.status(204).send();
  }

  /**
   * Lets the signed-in member leave.
   *
   * @param ctx - The request context (the leaving principal, the workspace)
   * @returns The leave confirmation
   */
  @Post('/me/leave')
  @UseGuards(requireAuth())
  @Params(Ctx())
  async leave(ctx: IRequestContext): Promise<{ left: boolean }> {
    return await this.members.leaveWorkspace(ctx, requireTenant(ctx).id);
  }
}
