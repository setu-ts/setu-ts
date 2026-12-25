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
  functions across calls. Pass `contextValues` on to `next`, and rethrow its error to keep the
  resend; after calling a fallback, throw your own, or the call runs again. Register decorated
  services in the decorator plugin's `ingress`.
- `basePath` defaults to `/`; a prefix needs a matching client URL.
- `reflection` and `health` default to `true`.
- Native gRPC needs Node/Bun with `RuntimePlugin({ http2 })`; otherwise status 12. Connect and
  gRPC-Web are served.
- Duplicate service names throw; omit implementation for reflection only.
- `grpcClient(services, Definition, target, options)` resolves a typed client by discovery name or
  absolute URL. Use `grpcClientProvider` for DI.
- Wire errors carry retry hints. Server answers such as NOT_FOUND are final by default.
- Stream cancel aborts `ctx.signal`. Pass it to cancellable work.
- Health works without HealthPlugin; aggregate degraded is not serving.

## Options

- `interceptors` wraps server calls. Set `serve: false` with no services for clients only. Use
  `clients` for target defaults and `clientInterceptors` for global client hooks.
- `connectModule` injects a loaded runtime; `adaptConnectModule` adapts modules.
- `GrpcClientOptions` from @setu-ts/common includes basePath, protocol, httpVersion, timeoutMs and
  interceptors. Plugin `readMaxBytes` bounds inbound messages and client replies.
  `GrpcUnavailableError` signals service unavailability.
