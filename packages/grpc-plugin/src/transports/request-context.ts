/**
 * The HTTP request behind an RPC, for its handler and for the middleware its
 * service was registered with.
 *
 * @module
 * @since 0.15.0
 */
import type { HandlerContext } from '@connectrpc/connect';
import type { IRequestContext, MiddlewareFunction } from '@setu-ts/common';

import { contextValuesOf, type CallContextKey } from '../interfaces/context-values.ts';
import type { ConnectRuntime } from '../interfaces/connect-runtime.ts';
import { GRPC_CODE } from '../client/call-outcome.ts';
import { grpcCodeOfStatus } from './handler-error.ts';

const REQUEST_CONTEXT: CallContextKey<IRequestContext | undefined> = {
  id: Symbol('gRPC request context'),
  defaultValue: undefined,
};

/** The context values of a call, holding its request. Internal. */
export function requestContextValues(ctx: IRequestContext): unknown {
  return contextValuesOf(REQUEST_CONTEXT, ctx);
}

/**
 * The request an RPC arrived in, as a route handler gets it: the signed-in
 * user is `request.user`, the tenant `request.tenant`, and `id`, `logger` and
 * `services` are there too. Do not write to its `response`: the RPC's answer
 * is what the handler returns.
 *
 * @example
 * ```typescript
 * grpc.addService(OrdersService, {
 *   list: async (_request, call) => {
 *     const user = grpcRequestContext(call)?.request.user;
 *     return { orders: await ordersOf(user?.id) };
 *   },
 * });
 * ```
 *
 * @param call - The second argument of the handler
 * @returns The request, or `undefined` for a call that did not come through
 *   the application, such as one made with `GrpcService.handleRequest`
 * @since 0.15.0
 */
export function grpcRequestContext(
  call: Pick<HandlerContext, 'values'>,
): IRequestContext | undefined {
  return (call.values as { get<T>(key: CallContextKey<T>): T }).get(REQUEST_CONTEXT);
}

/**
 * Runs the middleware of a service before one of its handlers. Each one must
 * call `next()`; one that answers instead refuses the call, with the code that
 * matches its status.
 *
 * @param middleware - The service's middleware, in order
 * @param call - The second argument of the handler
 * @param runtime - Builds the refusal
 * @throws The refusal, or what a middleware threw
 */
export async function runServiceMiddleware(
  middleware: readonly MiddlewareFunction[],
  call: Pick<HandlerContext, 'values'>,
  runtime: ConnectRuntime,
): Promise<void> {
  const ctx = grpcRequestContext(call);
  if (ctx === undefined) {
    // Never served unguarded: without a request nothing can be checked.
    throw runtime.failure(
      GRPC_CODE.Internal,
      'this service has middleware, which needs a call that came through the application',
    );
  }
  for (const run of middleware) {
    let passed = false;
    await run(ctx, () => {
      passed = true;
      return Promise.resolve();
    });
    if (passed) continue;
    const { status } = ctx.response.snapshot();
    // A redirect is how a page asks for a sign-in.
    const code =
      status >= 300 && status < 400
        ? GRPC_CODE.Unauthenticated
        : (grpcCodeOfStatus(status) ?? GRPC_CODE.PermissionDenied);
    throw runtime.failure(
      code,
      code === GRPC_CODE.Unauthenticated ? 'sign in to make this call' : 'the call was refused',
    );
  }
}
