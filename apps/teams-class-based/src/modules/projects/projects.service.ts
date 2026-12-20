/**
 * The demo resource the example guards with scoped permissions: a small
 * project list per workspace, so a role — a custom one included — visibly
 * takes effect (`projects:read` to list, `projects:write` to add).
 *
 * The list is IN MEMORY and per workspace, held by the application-scoped
 * `ProjectsService` (created once, never a module-level singleton): this
 * module exists to demonstrate the guards, not persistence. Application code
 * in `apps/teams-class-based/`; the developer owns and changes it.
 *
 * @module
 */
import { CAPABILITIES } from '@setu-ts/common';
import type { IRuntimeServices } from '@setu-ts/common';
import { Inject, Injectable } from '@setu-ts/decorator-plugin';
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
 * Creates the in-memory store. One instance per application, held by the
 * `ProjectsService` — restarting the process resets it.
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

/** The DI token `ProjectsService` is registered under. */
export const PROJECTS_SERVICE = 'projects-service';

/**
 * The demo projects of each workspace, held in memory by this
 * application-scoped service.
 */
@Injectable({ token: PROJECTS_SERVICE })
@Inject(CAPABILITIES.RUNTIME)
export class ProjectsService {
  /**
   * The per-workspace lists. One instance per application — the service is a
   * singleton, so this field is the store the routes share.
   */
  private readonly store: ProjectsStore = createProjectsStore();

  /**
   * @param runtime - The runtime facilities (ids and clock)
   */
  constructor(private readonly runtime: IRuntimeServices) {}

  /**
   * Lists a workspace's projects.
   *
   * @param tenantId - The workspace
   * @returns The projects
   */
  listProjects(tenantId: string): readonly Project[] {
    return this.store.list(tenantId);
  }

  /**
   * Adds a project to a workspace.
   *
   * @param tenantId - The workspace
   * @param body - The validated body
   * @returns The project as created
   */
  addProject(tenantId: string, body: CreateProjectBody): Project {
    return this.store.add(tenantId, {
      id: this.runtime.uuid(),
      name: body.name,
      createdAt: this.runtime.now(),
    });
  }
}
