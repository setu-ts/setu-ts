/** Input and output shapes of the invitations routes. @module */
import { z } from 'zod';

/** An invitation as the routes return it. The token is NEVER in the response. */
export const InvitationResponse = z.object({
  id: z.string(),
  email: z.string(),
  role: z.string(),
  status: z.enum(['pending', 'accepted', 'revoked']),
  invitedBy: z.string(),
  expiresAt: z.number().int(),
  createdAt: z.number().int(),
});
export type InvitationResponse = z.infer<typeof InvitationResponse>;

/** The body of `POST /invitations`. */
export const CreateInvitationBody = z.object({
  email: z.email().max(254),
  role: z.string().min(1).max(64),
});
export type CreateInvitationBody = z.infer<typeof CreateInvitationBody>;

/** The body of `POST /invitations/accept` — the mailed link's two parts. */
export const AcceptInvitationBody = z.object({
  invitationId: z.string().min(1).max(128),
  token: z.string().min(1).max(2048),
});
export type AcceptInvitationBody = z.infer<typeof AcceptInvitationBody>;

/** The path parameter naming an invitation. */
export const InvitationParams = z.object({ id: z.string().min(1).max(128) });
export type InvitationParams = z.infer<typeof InvitationParams>;
