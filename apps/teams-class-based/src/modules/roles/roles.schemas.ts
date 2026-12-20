/** Input and output shapes of the roles routes. @module */
import { z } from 'zod';

/** A role as the routes return it: its name and expanded permissions. */
export const RoleResponse = z.object({
  name: z.string(),
  permissions: z.array(z.string()),
  /** `true` for the built-in catalogue roles, `false` for this workspace's custom ones. */
  catalogue: z.boolean(),
});
export type RoleResponse = z.infer<typeof RoleResponse>;

/**
 * The body of `POST /roles` and `PUT /roles/:name`: 1 to 50 permissions —
 * the bound the validation refuses at the boundary, before a service runs.
 */
export const UpsertRoleBody = z.object({
  permissions: z.array(z.string().min(1).max(128)).min(1).max(50),
});
export type UpsertRoleBody = z.infer<typeof UpsertRoleBody>;

/** The path parameter naming a custom role. */
export const RoleParams = z.object({ name: z.string().min(1).max(64) });
export type RoleParams = z.infer<typeof RoleParams>;
