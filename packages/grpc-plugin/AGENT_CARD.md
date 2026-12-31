# @setu-ts/grpc-plugin — RPC services

**Add it:** `setu add grpc` adds Connect and Protobuf peers and prints registration. Provides
`CAPABILITIES.GRPC` (`IGrpcService`). Outside Workers, outbound clients need
`@connectrpc/connect-node`. Workers refuse outbound clients.

## Serve generated service descriptors

```ts
import { GrpcPlugin } from '@setu-ts/grpc-plugin';
import type { GrpcServiceDefinition } from '@setu-ts/common';

export function rpcPlugin(definition: GrpcServiceDefinition, implementation: unknown) {
  return GrpcPlugin({
    services: [{ definition, implementation }],
    basePath: '/',
  });
}
```

## Add another service after startup

```ts
import { CAPABILITIES } from '@setu-ts/common';
import type { GrpcServiceDefinition, IGrpcService, IServiceRegistry } from '@setu-ts/common';

export function registerRpcService(
  services: IServiceRegistry,
  definition: GrpcServiceDefinition,
  implementation: unknown,
): void {
  services.get<IGrpcService>(CAPABILITIES.GRPC).addService(definition, implementation);
}
```

## Behaviour the types do not show

- Global client interceptors run first; call overrides replace target lists. Reuse interceptor
  functions across calls. Pass `contextValues` on to `next`; after calling a fallback, throw your
  own error, or the call runs again. Decorated services go in the decorator plugin's `ingress`.
- `basePath` defaults to `/`; a prefix needs a matching client URL.
- `health` defaults to `true`, `reflection` to `false`.
- `services[].middleware` guards a service; `grpcRequestContext(call)` gives a handler the request's
  `ctx` (user, tenant).
- Handlers may throw framework errors: the status becomes the code.
- Native gRPC needs Node/Bun with `RuntimePlugin({ http2 })`; otherwise status 12. Connect and
  gRPC-Web are served.
- Duplicate service names throw.
- `grpcClient(services, Definition, target, options)` resolves a typed client by discovery name or
  URL; `grpcClientProvider` does so for DI.
- Only `Unavailable` is repeated by default. Uncaught in a route: 503, `DeadlineExceeded` 504.
- One-answer calls end after 5 s; streams have no limit unless `timeoutMs` is set.
- Cancelling aborts `call.signal`. Pass it on, with `timeoutMs: call.timeoutMs()`, to calls you
  make.

## Options

- `interceptors` wraps server calls. Set `serve: false` with no services for clients only. Use
  `clients` for target defaults and `clientInterceptors` for global client hooks.
- `GrpcClientOptions` from @setu-ts/common has basePath, protocol, httpVersion, timeoutMs,
  pingIntervalMs, tls and interceptors. Plugin `readMaxBytes` bounds inbound messages and client
  replies.
