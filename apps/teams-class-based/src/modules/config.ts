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
 * The longest lifetime a signed value may carry: 400 days, in milliseconds —
 * the bound the signed-values service enforces on `expiresIn`
 * (`packages/auth-plugin/src/signing/signed-values.ts`). Restated here so the
 * configuration refuses, at startup, every value the first invitation's
 * signing would refuse.
 */
export const MAX_INVITE_TTL_MS = 400 * 24 * 60 * 60 * 1000;

/** Unit multipliers for {@linkcode parseTtlMs}, in milliseconds. */
const UNIT_MS: Readonly<Record<string, number>> = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

/**
 * The ONE parser for the invitation lifetime — the same grammar and bounds
 * the signed-values service applies to `expiresIn` (a bare integer number of
 * seconds, or a number with an `s`/`m`/`h`/`d` unit; greater than zero; at
 * most 400 days). The configuration schema refines through it, so a value
 * the signer would refuse stops the application. The service passes the
 * lifetime to the signer as the NUMBER of seconds this parser returns (the
 * signer's string grammar refuses a zero-padded bare integer such as `'07'`
 * that this parser accepts as 7 seconds; the number arm has one grammar —
 * this parser's) and computes the row's `expiresAt` from it: the row and
 * the token share the lifetime, and the ROW is the deadline — accept
 * refuses past `expiresAt` even while the token still verifies.
 *
 * @param ttl - The configured lifetime
 * @returns The lifetime in milliseconds, rounded to whole milliseconds
 * @throws {RangeError} When the value is empty, malformed, zero, negative or
 *   longer than the signed-values service allows
 */
export function parseTtlMs(ttl: string): number {
  const match = /^(\d+)(s|m|h|d)?$/.exec(ttl.trim());
  if (match === null) {
    throw new RangeError('a bare integer number of seconds, or a number with an s/m/h/d unit');
  }
  const amount = Number(match[1]);
  const ms = amount * (UNIT_MS[match[2] ?? 's'] ?? UNIT_MS['s']);
  if (!Number.isFinite(ms) || ms <= 0 || ms > MAX_INVITE_TTL_MS) {
    throw new RangeError(`a lifetime greater than 0 and at most 400 days`);
  }
  return Math.round(ms);
}

/**
 * Reports whether a configured lifetime is one the signed-values service
 * would accept — the schema refine for `TEAMS_INVITE_TTL`, so a bad value
 * stops the application instead of breaking the first invitation.
 *
 * @param ttl - The candidate
 * @returns `true` when the lifetime parses within the signer's bounds
 */
export function isUsableInviteTtl(ttl: string): boolean {
  try {
    parseTtlMs(ttl);
    return true;
  } catch {
    return false;
  }
}

/** The shortest HMAC key the audit trail accepts, in UTF-8 bytes. */
export const AUDIT_KEY_MIN_BYTES = 32;

/**
 * Reports whether a value is a usable audit signing key: at least
 * {@linkcode AUDIT_KEY_MIN_BYTES} UTF-8 bytes.
 *
 * @param key - The candidate
 * @returns `true` when the key is long enough
 */
export function isUsableAuditKey(key: string): boolean {
  return new TextEncoder().encode(key).byteLength >= AUDIT_KEY_MIN_BYTES;
}

/** The ONE refusal message for a key that fails {@linkcode isUsableAuditKey}. */
export const AUDIT_KEY_MESSAGE = `at least ${AUDIT_KEY_MIN_BYTES} bytes`;

/**
 * `TEAMS_INVITE_TTL` — how long an invitation token is valid;
 * `TEAMS_PUBLIC_URL` — the origin the mailed accept link points at; and
 * `TEAMS_AUDIT_KEY` — the HMAC key the audit trail is stamped with (≥ 32
 * bytes). The audit plugin's integrity check refuses an unset or short key
 * while `createApp()` composes the plugins — before any config validation
 * runs; this section keeps the key documented and validated for config
 * readers.
 */
export const TEAMS_CONFIG = defineConfigSection({
  prefix: 'TEAMS_',
  keys: ['INVITE_TTL', 'PUBLIC_URL', 'AUDIT_KEY'],
  schema: z.object({
    INVITE_TTL: z
      .string()
      .refine(isUsableInviteTtl, {
        message:
          'must be a bare integer number of seconds, or a number with an s/m/h/d unit, greater than 0 and at most 400 days',
      })
      .default('48h'),
    PUBLIC_URL: z
      .string()
      .refine(isHttpOrigin, {
        message: 'must be an http(s) origin such as https://teams.example.com, with no path',
      })
      .default('http://localhost:3000'),
    AUDIT_KEY: z.string().refine(isUsableAuditKey, { message: AUDIT_KEY_MESSAGE }),
  }),
});

/**
 * Reports whether a value is an http(s) origin with no path, query or
 * credentials — what a mailed link is prefixed with.
 *
 * @param value - The candidate
 * @returns `true` when the value is an origin
 */
export function isHttpOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      (url.protocol === 'https:' || url.protocol === 'http:') &&
      url.pathname === '/' &&
      url.search === '' &&
      url.username === '' &&
      url.password === ''
    );
  } catch {
    return false;
  }
}

/**
 * Builds the accept link a mailed invitation carries. The link names the
 * workspace (the client sends it as `x-tenant-id`), the invitation and the
 * token, encoded; nothing else about it is secret.
 *
 * The invitation id rides beside the token because the token is BOUND to the
 * invitation row's state (`<id>:<status>`): the public `ISignedValues`
 * contract has no decode, so accept needs the row named to verify the token
 * against its current binding.
 *
 * @param publicUrl - The configured `TEAMS_PUBLIC_URL` origin
 * @param tenantId - The workspace the invitation belongs to
 * @param invitationId - The invitation the token was signed for
 * @param token - The signed invitation token
 * @returns The absolute accept URL
 */
export function inviteLink(
  publicUrl: string,
  tenantId: string,
  invitationId: string,
  token: string,
): string {
  const origin = publicUrl.replace(/\/+$/, '');
  return (
    `${origin}/invitations/accept?workspace=${encodeURIComponent(tenantId)}` +
    `&invitation=${encodeURIComponent(invitationId)}&token=${encodeURIComponent(token)}`
  );
}
