import type { IRequestContext } from '@setu-ts/common';
import { badRequest } from '@setu-ts/exceptions';

/** The demo identity header. A real application takes the user from authentication. */
const OWNER_HEADER = 'x-user';

/** Demo owner ids: 1-32 lowercase letters, digits and dashes, starting with a letter or digit. */
const OWNER = /^[a-z0-9][a-z0-9-]{0,31}$/;

/**
 * Reads the demo owner from `x-user`.
 *
 * This example has no authentication, so the caller names itself in a header.
 * A real application takes the user from its authenticated principal, never
 * from request input.
 *
 * @param ctx - The request context
 * @returns The owner id
 * @throws {HttpError} 400 when the header is missing or malformed
 */
export function requireOwner(ctx: IRequestContext): string {
  const owner = ctx.request.headers.get(OWNER_HEADER);
  if (owner === null) {
    throw badRequest(`${OWNER_HEADER} is required: this example has no authentication.`);
  }
  if (!OWNER.test(owner)) {
    throw badRequest(
      `${OWNER_HEADER} must be 1-32 lowercase letters, digits or dashes, starting with a letter or digit.`,
    );
  }
  return owner;
}
