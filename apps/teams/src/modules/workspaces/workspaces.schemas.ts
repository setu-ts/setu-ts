/** Input and output shapes of the workspaces routes. @module */
import { z } from 'zod';

/**
 * The id a workspace (tenant) may carry: lowercase letters, digits and
 * hyphens, starting with a letter, at most 64 characters. Tenant ids reach
 * cache keys, scope ids and repository partitions, so the grammar is fixed.
 */
export const WORKSPACE_ID = /^[a-z][a-z0-9-]{0,63}$/;

/** The body of `POST /workspaces` — the bootstrap path. */
export const CreateWorkspaceBody = z.object({
  id: z.string().regex(WORKSPACE_ID),
  name: z.string().min(1).max(128),
});
export type CreateWorkspaceBody = z.infer<typeof CreateWorkspaceBody>;

/** A workspace as the routes return it. */
export const WorkspaceResponse = z.object({
  id: z.string(),
  name: z.string(),
  createdAt: z.number().int(),
});
export type WorkspaceResponse = z.infer<typeof WorkspaceResponse>;
