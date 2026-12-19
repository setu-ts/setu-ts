import type { Interceptor } from '@connectrpc/connect';

/** The header billing reads to know which member is calling. */
export const CALLER_HEADER = 'x-setu-caller';

/**
 * Stamps every call to billing with this member's name. A Connect interceptor:
 * it runs on the client transport `GrpcPlugin` builds for `billing`, before the
 * request leaves, so the header reaches the server exactly as set here.
 */
export const stampCaller: Interceptor = (next) => async (request) => {
  request.header.set(CALLER_HEADER, 'orders');
  return await next(request);
};
