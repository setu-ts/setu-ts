/**
 * The demo resource the example guards with scoped permissions: a small
 * project list per workspace, so a role — a custom one included — visibly
 * takes effect (`projects:read` to list, `projects:write` to add).
 *
 * The list is IN MEMORY and per workspace, created once at registration
 * (never a module-level singleton): this module exists to demonstrate the
 * guards, not persistence. Application code in `apps/teams/`; the developer
 * owns and changes it.
 *
 * @module
 */
import { CAPABILITIES } from '@setu-ts/common';
import type { IRuntimeServices, IServiceRegistry } from '@setu-ts/common';
import { z } from 'zod';

/** A demo project. */
export interface Project {
  readonly id: string;
  readonly name: string;
  readonly createdAt: number;
}

/** The per-workspace project lists, keyed by tenant id. */
export interface ProjectsStore {
  list(tenantId: string): readonly Project[];
  add(tenantId: string, project: Project): Project;
}

/**
 * Creates the in-memory store. One instance per application, made by the
 * module's registration — restarting the process resets it.
 *
 * @returns The store
 */
export function createProjectsStore(): ProjectsStore {
  const byTenant = new Map<string, Project[]>();
  return {
    list(tenantId) {
      return byTenant.get(tenantId) ?? [];
    },
    add(tenantId, project) {
      const projects = byTenant.get(tenantId) ?? [];
      projects.push(project);
      byTenant.set(tenantId, projects);
      return project;
    },
  };
}

/** Input for a new project. */
export const CreateProjectBody = z.object({
  name: z.string().min(1).max(128),
});
export type CreateProjectBody = z.infer<typeof CreateProjectBody>;

/** A project as the routes return it. */
export const ProjectResponse = z.object({
  id: z.string(),
  name: z.string(),
  createdAt: z.number().int(),
});
export type ProjectResponse = z.infer<typeof ProjectResponse>;

/** What the projects routes read and write. */
export interface ProjectsDeps {
  readonly store: ProjectsStore;
  readonly runtime: IRuntimeServices;
}

/**
 * Resolves the projects dependencies. The store arrives from the module's
 * registration; only the runtime comes from the registry.
 *
 * @param store - The per-workspace in-memory lists
 * @param services - The service registry
 * @returns The resolved dependencies
 */
export function projectsDeps(store: ProjectsStore, services: IServiceRegistry): ProjectsDeps {
  return { store, runtime: services.get(CAPABILITIES.RUNTIME) };
}
