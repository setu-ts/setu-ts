/**
 * The example's module classes, in feature order. `setu.config.ts` passes
 * this array to `DecoratorPlugin({ modules })`, which flattens each
 * `@Module` — providers first, then controllers — and registers them with
 * the kernel.
 *
 * @module
 */
import type { Constructor } from '@setu-ts/common';
import { AccessModule } from '../shared/access/access.module.ts';
import { WorkspacesModule } from './workspaces/workspaces.module.ts';
import { MembersModule } from './members/members.module.ts';
import { InvitationsModule } from './invitations/invitations.module.ts';
import { RolesModule } from './roles/roles.module.ts';
import { ProjectsModule } from './projects/projects.module.ts';
import { AuditModule } from './audit/audit.module.ts';

/** Every module class of the example, for `DecoratorPlugin({ modules })`. */
export const MODULES: readonly Constructor[] = [
  AccessModule,
  WorkspacesModule,
  MembersModule,
  InvitationsModule,
  RolesModule,
  ProjectsModule,
  AuditModule,
];
