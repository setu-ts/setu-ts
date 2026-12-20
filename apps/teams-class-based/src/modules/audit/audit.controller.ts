/**
 * The audit route, as a `@Controller` — owner only, through the scoped ROLE
 * decorator (`@ScopedRoles`, the class form of `requireScopedRole`; a
 * non-owner may hold every permission through a custom role and still not be
 * an owner).
 *
 * @module
 */
import type { IRequestContext } from '@setu-ts/common';
import { requireAuth } from '@setu-ts/auth-plugin';
import {
  Controller,
  Ctx,
  Get,
  Inject,
  Params,
  ScopedRoles,
  UseGuards,
} from '@setu-ts/decorator-plugin';
import { requireTenant } from '../tenant.ts';
import { AUDIT_SERVICE } from './audit.service.ts';
import type { AuditEntryView, AuditService } from './audit.service.ts';

/**
 * Serves `GET /audit`: the workspace's own recorded changes, owner only.
 */
@Controller('/audit')
@Inject(AUDIT_SERVICE)
export class AuditController {
  /**
   * @param audit - The audit view service
   */
  constructor(private readonly audit: AuditService) {}

  /**
   * Lists the workspace's recorded changes.
   *
   * @param ctx - The request context (names the workspace)
   * @returns The entries, newest first
   */
  @Get('/')
  @ScopedRoles(['owner'])
  @UseGuards(requireAuth())
  @Params(Ctx())
  async list(ctx: IRequestContext): Promise<AuditEntryView[]> {
    return await this.audit.listAuditEntries(requireTenant(ctx).id);
  }
}
