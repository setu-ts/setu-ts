/** Input and output shapes of the members routes. @module */
import { z } from 'zod';

/** A member as the routes return it — the grant joined with the user's email. */
export const MemberResponse = z.object({
  userId: z.string(),
  email: z.string().nullable(),
  role: z.string(),
  grantedAt: z.number().int(),
});
export type MemberResponse = z.infer<typeof MemberResponse>;

/** The body of `PATCH /members/:userId` — the role to move the member to. */
export const UpdateMemberBody = z.object({
  role: z.string().min(1).max(64),
});
export type UpdateMemberBody = z.infer<typeof UpdateMemberBody>;

/** The path parameter naming a member. */
export const MemberParams = z.object({ userId: z.string().min(1).max(128) });
export type MemberParams = z.infer<typeof MemberParams>;
