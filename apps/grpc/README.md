# gRPC example

This application co-hosts a normal HTTP health route with `GrpcPlugin` and a descriptor-backed Echo
service on one application. `src/modules/echo/echo.proto` is the readable source of the committed
descriptor set in `echo.descriptor.ts`; no code-generation step is required. The service is declared
with the decorator plugin's ingress (RPC) decorators: `EchoService` carries
`@GrpcService(ECHO_SERVICE)` and one `@GrpcMethod()` per procedure, and
`DecoratorPlugin({ modules: [...MODULES], ingress: [EchoService] })` hands the bound instance to
`GrpcPlugin` as the same `addService(definition, implementation)` call the functional `services`
entry makes. `src/modules/echo/echo.module.ts` is an empty `@Module({})`: it is the module
declaration `setu check` requires, and `@Module` has no ingress list, so the service is passed
through `ingress`.

```bash
pnpm --dir apps/grpc run start
```

The server keeps running; send the requests from another terminal:

```bash
curl localhost:5000/health
curl -X POST localhost:5000/example.EchoService/Echo -H 'content-type: application/json' -d '{"message":"hi"}'
```

The second request is a Connect unary call with a JSON body; it answers `{"response":"echo: hi"}`.

Its smoke check sends real Connect JSON RPCs through the plugin's interception seam — `Echo` and
`Ping`, the two procedures the functional form served — and verifies the decoded responses alongside
the ordinary HTTP route.

`src/modules/index.ts` and `src/modules/echo/index.ts` are CLI-owned module indexes, called through
`registerModules(app.router, app.services)`. The CLI has no gRPC-service schematic; the existing
descriptor, client and service files stay application-owned and `setu.config.ts` still registers the
RPC transport through `GrpcPlugin`.

Read the [example deep dive](../../docs/examples.md#grpc) for the concept and source walkthrough.
Next, [grpc-workspace](https://setu-ts.dev/examples/grpc-workspace/) calls one service from another
over gRPC, in a workspace the CLI generates.
