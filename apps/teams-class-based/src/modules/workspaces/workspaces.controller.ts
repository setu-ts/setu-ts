/**
 * The workspace bootstrap route, as a `@Controller`. `POST /workspaces` is
 * the one route WITHOUT tenant resolution (it names the new tenant in its
 * body), so the multi-tenancy middleware excludes it in `setu.config.ts`.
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
  HttpCode,
  Inject,
  Params,
  Post,
  UseGuards,
  ValidateBody,
} from '@setu-ts/decorator-plugin';
import { CreateWorkspaceBody, WorkspaceResponse } from './workspaces.schemas.ts';
import type { WorkspacesService } from './workspaces.service.ts';
import { WORKSPACES_SERVICE } from './workspaces.service.ts';

/**
 * Serves `POST /workspaces`: the caller becomes the new workspace's first
 * owner, and the answer is `201`.
 */
@Controller('/workspaces')
@Inject(WORKSPACES_SERVICE)
export class WorkspacesController {
  /**
   * @param workspaces - The bootstrap service
   */
  constructor(private readonly workspaces: WorkspacesService) {}

  /**
   * Creates a workspace and makes the caller its first owner.
   *
   * @param body - The validated body
   * @param ctx - The request context (the caller becomes the owner)
   * @returns The workspace as created
   */
  @Post('/')
  @HttpCode(201)
  @UseGuards(requireAuth())
  @ApiResponse({ status: 201, schema: WorkspaceResponse })
  @ValidateBody(CreateWorkspaceBody)
  @Params(Body<CreateWorkspaceBody>(), Ctx())
  async create(body: CreateWorkspaceBody, ctx: IRequestContext): Promise<WorkspaceResponse> {
    return await this.workspaces.createWorkspace(ctx, body);
  }
}
