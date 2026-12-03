import { z } from 'zod';

/** One uploaded document: a safe file name and its text. */
export const VerificationDocument = z.object({
  name: z
    .string()
    .min(1)
    .max(100)
    .regex(/^[A-Za-z0-9._-]+$/, 'letters, digits, dot, underscore and hyphen only'),
  text: z.string().max(100_000),
});
export type VerificationDocument = z.infer<typeof VerificationDocument>;

/** Input for a new verification: the documents it was decided on. */
export const CreateVerificationBody = z.object({
  documents: z.array(VerificationDocument).min(1).max(10),
});
export type CreateVerificationBody = z.infer<typeof CreateVerificationBody>;

/** Sets or clears a legal hold. */
export const HoldVerificationBody = z.object({ legalHold: z.boolean() });
export type HoldVerificationBody = z.infer<typeof HoldVerificationBody>;

export const VerificationParams = z.object({ id: z.string().min(1).max(128) });
export type VerificationParams = z.infer<typeof VerificationParams>;

/**
 * A verification as the routes return it. The record lists the storage paths
 * of its files, because storage has no `list()`: the purge can only delete
 * what the record names.
 */
export const VerificationResponse = z.object({
  id: z.string(),
  createdAt: z.number().int(),
  legalHold: z.boolean(),
  files: z.array(z.string()),
});
export type VerificationResponse = z.infer<typeof VerificationResponse>;
