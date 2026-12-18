/**
 * The roles routes, as a `@Controller` — all under `roles:manage`
 * (`@ScopedPermissions`, the class form of `requireScopedPermission`). The
 * escalation and delete-refusal rules run inside the service.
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
  Put,
  ScopedPermissions,
  UseGuards,
  ValidateBody,
  ValidateParams,
} from '@setu-ts/decorator-plugin';
import { requireTenant } from '../tenant.ts';
import { RoleParams, RoleResponse, UpsertRoleBody } from './roles.schemas.ts';
import type { RolesService } from './roles.service.ts';
import { ROLES_SERVICE } from './roles.service.ts';

/**
 * Serves the `/roles` routes: list, define, edit and delete a workspace's
 * custom roles beside the fixed catalogue.
 */
@Controller('/roles')
@Inject(ROLES_SERVICE)
export class RolesController {
  /**
   * @param roles - The roles service
   */
  constructor(private readonly roles: RolesService) {}

  /**
   * Lists the roles the workspace can grant.
   *
   * @param ctx - The request context (names the workspace)
   * @returns The roles
   */
  @Get('/')
  @ScopedPermissions(['roles:manage'])
  @UseGuards(requireAuth())
  @ApiResponse({ status: 200, schema: RoleResponse.array() })
  @Params(Ctx())
  async list(ctx: IRequestContext): Promise<RoleResponse[]> {
    return await this.roles.listRoles(requireTenant(ctx).id);
  }

  /**
   * Defines a custom role.
   *
   * @param name - The role's name
   * @param body - The validated body
   * @param ctx - The request context (the acting principal, the workspace)
   * @returns The role as defined
   */
  @Post('/:name')
  @HttpCode(201)
  @ScopedPermissions(['roles:manage'])
  @UseGuards(requireAuth())
  @ApiResponse({ status: 201, schema: RoleResponse })
  @ValidateParams(RoleParams)
  @ValidateBody(UpsertRoleBody)
  @Params(Param('name'), Body<UpsertRoleBody>(), Ctx())
  async create(name: string, body: UpsertRoleBody, ctx: IRequestContext): Promise<RoleResponse> {
    return await this.roles.createRole(ctx, requireTenant(ctx).id, name, body);
  }

  /**
   * Replaces a custom role's permissions.
   *
   * @param name - The role to edit
   * @param body - The validated body
   * @param ctx - The request context (the acting principal, the workspace)
   * @returns The role as edited
   */
  @Put('/:name')
  @ScopedPermissions(['roles:manage'])
  @UseGuards(requireAuth())
  @ApiResponse({ status: 200, schema: RoleResponse })
  @ValidateParams(RoleParams)
  @ValidateBody(UpsertRoleBody)
  @Params(Param('name'), Body<UpsertRoleBody>(), Ctx())
  async update(name: string, body: UpsertRoleBody, ctx: IRequestContext): Promise<RoleResponse> {
    return await this.roles.updateRole(ctx, requireTenant(ctx).id, name, body);
  }

  /**
   * Deletes a custom role.
   *
   * @param name - The role to delete
   * @param ctx - The request context (names the workspace)
   * @returns Nothing; the answer is `204`
   */
  @Delete('/:name')
  @ScopedPermissions(['roles:manage'])
  @UseGuards(requireAuth())
  @ValidateParams(RoleParams)
  @Params(Param('name'), Ctx())
  async remove(name: string, ctx: IRequestContext): Promise<unknown> {
    await this.roles.deleteRole(ctx, requireTenant(ctx).id, name);
    return ctx.response.status(204).send();
  }
}
