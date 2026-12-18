/**
 * The projects routes, as a `@Controller` — the demo resource a member's role
 * is checked against: `projects:read` lists, `projects:write` adds
 * (`@ScopedPermissions`, the class form of `requireScopedPermission`).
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
  Get,
  HttpCode,
  Inject,
  Params,
  Post,
  ScopedPermissions,
  UseGuards,
  ValidateBody,
} from '@setu-ts/decorator-plugin';
import { requireTenant } from '../tenant.ts';
import { CreateProjectBody, PROJECTS_SERVICE, ProjectResponse } from './projects.service.ts';
import type { Project, ProjectsService } from './projects.service.ts';

/**
 * Serves the `/projects` routes: the demo resource a role — a custom one
 * included — visibly takes effect on.
 */
@Controller('/projects')
@Inject(PROJECTS_SERVICE)
export class ProjectsController {
  /**
   * @param projects - The projects service
   */
  constructor(private readonly projects: ProjectsService) {}

  /**
   * Lists the workspace's projects.
   *
   * @param ctx - The request context (names the workspace)
   * @returns The projects
   */
  @Get('/')
  @ScopedPermissions(['projects:read'])
  @UseGuards(requireAuth())
  @ApiResponse({ status: 200, schema: ProjectResponse.array() })
  @Params(Ctx())
  list(ctx: IRequestContext): readonly Project[] {
    return [...this.projects.listProjects(requireTenant(ctx).id)];
  }

  /**
   * Adds a project.
   *
   * @param body - The validated body
   * @param ctx - The request context (names the workspace)
   * @returns The project as created
   */
  @Post('/')
  @HttpCode(201)
  @ScopedPermissions(['projects:write'])
  @UseGuards(requireAuth())
  @ApiResponse({ status: 201, schema: ProjectResponse })
  @ValidateBody(CreateProjectBody)
  @Params(Body<CreateProjectBody>(), Ctx())
  create(body: CreateProjectBody, ctx: IRequestContext): Project {
    return this.projects.addProject(requireTenant(ctx).id, body);
  }
}
