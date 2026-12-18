/**
 * Path parameters of the file routes.
 *
 * @module
 */
import { z } from 'zod';

/** A file id: one path segment, so it can never change the signed target. */
export const FileParams = z.object({
  id: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9-]+$/),
});
export type FileParams = z.infer<typeof FileParams>;
