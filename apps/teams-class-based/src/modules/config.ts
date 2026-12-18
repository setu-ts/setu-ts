/**
 * The example's settings, read from `TEAMS_*` and validated at startup: a bad
 * value stops the application rather than breaking the first invitation. The
 * secrets (`JWT_SECRET`, `SIGNING_SECRET`) are NOT declared here: AuthPlugin
 * resolves them itself from configuration, then the environment, and refuses
 * to start when either is missing or shorter than 32 bytes, or when the two
 * are the same. A deployment injects its own; development values live ONLY in
 * `.env.example` and the test and smoke setup.
 *
 * @module
 */
import { defineConfigSection } from '@setu-ts/config-plugin';
import { z } from 'zod';

/**
 * The grammar of an invitation lifetime, as the signed-values service parses
 * it: a bare number of seconds, or a number with an `s`/`m`/`h`/`d` unit.
 * (`'48h'` is the default.)
 */
export const INVITE_TTL_PATTERN = /^\d+(\.\d+)?(s|m|h|d)?$|^$/;

/**
 * `TEAMS_INVITE_TTL` — how long an invitation token is valid; and
 * `TEAMS_PUBLIC_URL` — the origin the mailed accept link points at.
 */
export const TEAMS_CONFIG = defineConfigSection({
  prefix: 'TEAMS_',
  keys: ['INVITE_TTL', 'PUBLIC_URL'],
  schema: z.object({
    INVITE_TTL: z.string().regex(INVITE_TTL_PATTERN).default('48h'),
    PUBLIC_URL: z
      .string()
      .refine(isHttpOrigin, {
        message: 'must be an http(s) origin such as https://teams.example.com, with no path',
      })
      .default('http://localhost:3000'),
  }),
});

/**
 * Reports whether a value is an http(s) origin with no path — what a mailed
 * link is prefixed with.
 *
 * @param value - The candidate
 * @returns `true` when the value is an origin
 */
export function isHttpOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:') && url.pathname === '/';
  } catch {
    return false;
  }
}

/**
 * Builds the accept link a mailed invitation carries. The link names the
 * invitation and carries the token, encoded; nothing else about it is secret.
 *
 * The invitation id rides beside the token because the token is BOUND to the
 * invitation row's state (`<id>:<status>`): the public `ISignedValues`
 * contract has no decode, so accept needs the row named to verify the token
 * against its current binding.
 *
 * @param publicUrl - The configured `TEAMS_PUBLIC_URL` origin
 * @param invitationId - The invitation the token was signed for
 * @param token - The signed invitation token
 * @returns The absolute accept URL
 */
export function inviteLink(publicUrl: string, invitationId: string, token: string): string {
  const origin = publicUrl.replace(/\/+$/, '');
  return `${origin}/invitations/accept?invitation=${encodeURIComponent(invitationId)}&token=${encodeURIComponent(token)}`;
}

/** Unit multipliers for {@linkcode parseTtlMs}, in milliseconds. */
const UNIT_MS: Readonly<Record<string, number>> = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

/**
 * Converts an invitation TTL to milliseconds for the row's `expiresAt` — the
 * SAME grammar the signed-values service accepts for `expiresIn`, parsed here
 * so the stored expiry and the token's lifetime agree. The signed-values
 * service validates the string independently when it signs the token.
 *
 * @param ttl - A bare number of seconds, or a number with an `s`/`m`/`h`/`d` unit
 * @returns The lifetime in milliseconds
 * @throws {RangeError} When the value does not match the grammar
 */
export function parseTtlMs(ttl: string): number {
  const match = /^(\d+(?:\.\d+)?)(s|m|h|d)?$/.exec(ttl.trim());
  if (match === null) {
    throw new RangeError(
      `TEAMS_INVITE_TTL must be a bare number of seconds or a number with an s/m/h/d unit, received a value that does not parse`,
    );
  }
  const amount = Number(match[1]);
  const unit = match[2] ?? 's';
  return amount * (UNIT_MS[unit] ?? UNIT_MS['s']);
}
