/**
 * The public host published for a request by the request-origin step.
 *
 * Kept off the request object and out of the resolver options so a resolver
 * reads it by request identity only. Internal: not exported from `src/index.ts`.
 *
 * @module
 */
import type { IRequest } from '@setu-ts/common';

/** Public hosts by request; a stored host lives as long as its request does. */
const publicHosts = new WeakMap<IRequest, string>();

/**
 * Records the public host resolved for one request.
 *
 * @param request - The request identity
 * @param host - The public host, with its optional port
 */
export function setPublicHost(request: IRequest, host: string): void {
  publicHosts.set(request, host);
}

/**
 * Reads the public host recorded for one request.
 *
 * @param request - The request identity
 * @returns The recorded public host, or `undefined` when none was published
 */
export function publicHostOf(request: IRequest): string | undefined {
  return publicHosts.get(request);
}
