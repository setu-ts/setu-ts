# @setu-ts/grpc-plugin — RPC services

**Add it:** `setu add grpc` adds Connect and Protobuf peers and prints registration. Provides
`CAPABILITIES.GRPC` (`IGrpcService`). Clients need `@connectrpc/connect-node` and Node or Bun.
Workers refuse; on Deno a departing peer may crash the process.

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
  functions across calls. Register decorated services in the decorator plugin's `ingress`.
- `basePath` defaults to `/`; a prefix needs a matching client URL.
- `reflection` and `health` default to `true`.
- Native gRPC needs Node/Bun with `RuntimePlugin({ http2 })`; otherwise status 12. Connect and
  gRPC-Web are served.
- Duplicate service names throw; omit implementation for reflection only.
- Server answers (handler errors) succeed; status Connect cannot decode, no answer, unavailable,
  unimplemented, deadline and peer cancel fail. Abort, pre-send faults and early ENHANCE_YOUR_CALM
  resets report nothing, as do headers over a peer's advertised limit and 8 KiB, or over 64 KiB
  refused on an open session with no known limit; at or under 8 KiB the instance fails.
- Marked drain 503s resent once; wire errors carry a retry hint from the code; discover pods.
- Stream cancel aborts `ctx.signal`, then awaits cleanup unbounded.
- Health works without HealthPlugin; aggregate degraded is not serving.

## Options

- `interceptors` adds Connect interceptors.
- `connectModule` injects a loaded runtime; `adaptConnectModule` adapts modules.
- `GrpcRuntimeLoadError`: missing runtime; `GrpcDescriptorError`: bad descriptors;
  `GrpcHeaderListTooLargeError`: caller headers too large; `GrpcExcessiveLoadError`: an
  ENHANCE_YOUR_CALM reset, not resent.
