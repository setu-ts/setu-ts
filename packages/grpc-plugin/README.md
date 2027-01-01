# @setu-ts/grpc-plugin

gRPC plugin for Setu-TS — enables co-serving of gRPC, Connect, and gRPC-Web protocols on the same
port as ordinary Hono routes. The plugin registers an `IGrpcService` under `CAPABILITIES.GRPC`; the
kernel resolves that service from the registry and dispatches RPC traffic itself — after the
middleware pipeline, before route matching — so gRPC rides the same auth, metrics, and shutdown
drain as every other route. No adapter seam is involved: `GrpcService.available` is unconditionally
`true`, and `Application.inject()` reaches gRPC handlers exactly as it reaches ordinary routes.

## Features

- Supports all four RPC kinds: unary, server-streaming, client-streaming, and bidi (bidi needs
  HTTP/2). Streamed responses reach the client message by message, and client- and bidi-streaming
  requests reach the procedure while the client is still sending
- Connect protocol (`application/connect+json`, `application/connect+proto`)
- gRPC-Web protocol (`application/grpc-web+json`, `application/grpc-web+proto`)
- Native gRPC (`application/grpc`, `+proto`, `+json`) on Node and Bun with
  `RuntimePlugin({ http2 })` — so `grpcurl`, `ghz` and grpc-go/grpc-java clients reach the server
  directly. Elsewhere it is refused with a Trailers-Only `UNIMPLEMENTED` — see
  [Limitations](#limitations)
- Server reflection (v1, off by default), reachable over Connect and gRPC-Web everywhere, and from
  stock `grpcurl`/`grpcui` wherever native gRPC is served
- gRPC Health v1 service bridged to the health plugin (default ON)
- A client for calling other services (`grpcClient`): targets resolved through service discovery per
  call, one HTTP/2 session per instance, a default deadline and trace propagation — see
  [Calling another service](#calling-another-service)
- Zero runtime dependencies in the source — Connect-ES is loaded lazily behind a structural facade
- Module loading works on Node, Deno, Bun, and Cloudflare Workers without modification

## Installation

The Connect and Protobuf-ES modules are lazy-loaded on first use. In a Setu project, `setu add grpc`
records both beside the plugin. By hand, install the plugin and both modules with the package
manager that matches your runtime:

```bash
# Deno
deno add npm:@setu-ts/grpc-plugin npm:@connectrpc/connect@^2.2.0 npm:@bufbuild/protobuf@^2.7.0
# npm
npm i @setu-ts/grpc-plugin @connectrpc/connect @bufbuild/protobuf
# Bun
bun add @setu-ts/grpc-plugin @connectrpc/connect @bufbuild/protobuf
```

A member that calls other services also needs `@connectrpc/connect-node` (the client's transport),
loaded on the first call, never by a member that only serves.

## Usage

Pass your services through the plugin's **`services` option**. Plugins register during
`app.start()`, so `CAPABILITIES.GRPC` does not exist until `start()` resolves — resolving it before
`start()` throws `No service registered for capability 'grpc'`. (`createApplication()` returns a
descriptor, not a running application; there is no `new Application()` / `app.use()` API.)

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { GrpcPlugin } from '@setu-ts/grpc-plugin';
import type { GrpcServiceDefinition } from '@setu-ts/grpc-plugin';

// Your generated descriptor + implementation (illustrative stand-ins).
declare const MyServiceDefinition: GrpcServiceDefinition;
declare const myServiceImpl: Record<string, unknown>;

const app = createApplication({
  plugins: [
    // HTTP/2 beside HTTP/1.1 on the same port. grpcClient() needs it by default.
    RuntimePlugin({ http2: true }),
    GrpcPlugin({
      services: [{ definition: MyServiceDefinition, implementation: myServiceImpl }],
    }),
  ],
});

await app.start({ port: 3000 });
```

A method of the definition that the implementation does not have answers `Unimplemented`. The plugin
names such methods in one `warn` line for each service at start, so a misspelled method shows there.

## The user, the tenant and the request

Middleware runs before a call reaches its handler. Read what it found with `grpcRequestContext()`,
which gives the same `ctx` an HTTP handler gets, or `undefined` for a call that came without one
(`GrpcService.handleRequest()` in a test).

```typescript
import { GrpcPlugin, grpcRequestContext } from '@setu-ts/grpc-plugin';
import type { GrpcServiceDefinition } from '@setu-ts/grpc-plugin';
import { requireAuth } from '@setu-ts/auth-plugin';

declare const OrderService: GrpcServiceDefinition;

GrpcPlugin({
  services: [
    {
      definition: OrderService,
      // Runs before every method of this service. Take the middleware you use on routes.
      middleware: [requireAuth()],
      implementation: {
        list(_request: unknown, call: Parameters<typeof grpcRequestContext>[0]) {
          const user = grpcRequestContext(call)?.request.user;
          return { owner: user?.id };
        },
      },
    },
  ],
});
```

- A middleware that answers the request ends the call. The code comes from the status it set: 401 is
  `Unauthenticated`, 403 is `PermissionDenied`, a redirect is `Unauthenticated`.
- A middleware that neither answers nor calls `next()` ends the call with `PermissionDenied`.
- Code after `next()` runs before the handler. So a service's middleware can check a call, but not
  time it or clean up after it.
- Middleware on the application itself runs for gRPC calls too, and does not need to be repeated.

## Calling another service

Register the plugin with `serve: false` in a member that only calls (it then claims no request and
serves no procedure, health or reflection service), and ask for a typed client with `grpcClient()`.
The server must speak HTTP/2, as in [Usage](#usage). When it has a `basePath`, name the same one
here in `clients`, such as `clients: { billing: { basePath: '/grpc' } }`.

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { GrpcPlugin, grpcClient } from '@setu-ts/grpc-plugin';
import { ServiceDiscoveryPlugin } from '@setu-ts/service-discovery-plugin';

// The generated descriptor of the service billing serves (illustrative stand-in).
declare const BillingService: Parameters<typeof grpcClient>[1];

const app = createApplication({
  plugins: [
    RuntimePlugin(),
    // The service name is looked up with ServiceDiscoveryPlugin; a URL needs no plugin.
    ServiceDiscoveryPlugin({
      provider: 'static',
      services: { billing: [{ host: 'localhost', port: 3000 }] },
    }),
    GrpcPlugin({ serve: false }),
  ],
});
await app.start({ port: 3001 });

// In a handler: the same arguments return the same client, so this is a lookup.
const billing = grpcClient(app.services, BillingService, 'billing');
```

- **Target.** A service name resolves through `CAPABILITIES.SERVICE_DISCOVERY` on every call (a name
  with no discovery registered throws a `TypeError` at `grpcClient()`); an absolute `http(s)://` URL
  is used as is. A service name is letters, digits, `.`, `_` and `-` (at most 253, starting with a
  letter or digit); anything else that is not an `http(s)://` URL — a malformed URL, a path, a
  query, whitespace — throws a `TypeError` that does not repeat it, as does a URL that does not
  parse. A target carrying credentials (`http://user:secret@host`, or `user:secret@host`) throws a
  `TypeError` that does not repeat it: send credentials as call headers, never in a target, where
  every error naming the target would carry them. So does a URL target with a query or fragment,
  which Connect never sends; an error about a URL target names only its origin. A `clients` key is a
  target and is checked the same way at `GrpcPlugin()`. After each call the client reports to
  discovery: an instance fails when it did not answer, refused the stream, returned `Unavailable`,
  `Unimplemented`, `DeadlineExceeded` (wire or not), or returned `Canceled` on its own. Every other
  server answer reports success, including application codes and `Internal`, `Unknown`, `DataLoss`.
  A status Connect itself cannot decode (such as 99) is a protocol failure when the server sent it
  as its own status; a peer relaying a downstream's invalid-status message under a valid status
  stays an answer. Status details (`grpc-status-details-bin`) take precedence over the header; valid
  status 13 remains an application answer. The same codes without a server answer fail. A request
  that makes a healthy handler throw must not eject replicas. A replica whose handlers fail every
  call with `Internal` (a broken dependency, say) is not ejected by call outcomes. Take it out
  through readiness (health checks) instead. On the default `connect` protocol a well-formed JSON
  error object (`application/json`) on any non-200 unary answer is read as a server answer, its code
  taken from the body's `code` field or else from the HTTP status (404 `Unimplemented`; 429, 502,
  503, 504 `Unavailable`; 400 `Internal`; 401 and 403 their auth codes; any other status `Unknown`).
  It fails only when that code is `Unavailable`, `Unimplemented`, `DeadlineExceeded` or `Canceled`,
  so a wrong service or proxy that answers every call with, say, a JSON 400, 401, 403 or 500 counts
  as answered and is not ejected by call outcomes either; an HTML error page is no answer and fails.
  A stream reset with HTTP/2 `ENHANCE_YOUR_CALM` before the response headers (by the server, or by
  this client's own HTTP/2 session when it is over its memory cap) means this client's behaviour
  looked excessive (Node's server says so for more than 128 header fields): it is never counted
  against the instance and is not resent, and the call fails as `ResourceExhausted` with
  `GrpcExcessiveLoadError` as its `cause`. A reset after the response headers is not covered: a
  unary call then reports failure, and a streaming call surfaces it while iterating and reports
  nothing. An interceptor that fails before reaching the transport records no instance outcome.
  Other client-side faults raised before the request leaves report nothing: Connect's binary
  serialization failure (`Internal`), its `writeMaxBytes` refusal (`ResourceExhausted`), and a
  request header Node refuses before sending: a connection-specific header on HTTP/2 (`connection`,
  `keep-alive`, `proxy-connection`, `upgrade`, `transfer-encoding`, `http2-settings`, `te` other
  than `trailers`) or a control character in a header value on HTTP/1.1. A header name or value that
  `Headers` itself rejects fails the call before any instance is picked. A call whose header list
  (RFC 7541 §4.1 sizes) is over the peer's advertised HTTP/2 `SETTINGS_MAX_HEADER_LIST_SIZE` is
  stopped before the peer processes it. Counting follows Node's Latin-1 encoding; Bun sends UTF-8,
  so values above U+007F are undercounted there (gRPC metadata values are ASCII by spec). If the
  list is also over 8 KiB (8192 octets), it is the caller's fault, with
  `GrpcHeaderListTooLargeError` as its error's `cause`: no report or resend. At or under 8 KiB it
  counts as `failure` against that instance; unary calls are resent once to another pick within the
  remaining deadline, like a refused stream: the peer advertised less than any gRPC default. If the
  resend meets the same fault, the call fails as `Unavailable`, with a message naming the header
  size and advertised limit. Calls started before the session holds the peer's SETTINGS (the first
  on each new session, and after a reconnect or GOAWAY) skip that advertised-limit check. When no
  header-list limit was known when the call started, a `REFUSED_STREAM` on a sent header list over
  64 KiB (65536 octets) instead fails with `GrpcHeaderListTooLargeError` (on Node the client's
  HTTP/2 library refused to send it; another peer may refuse it itself): no report and no resend.
  Its `size` is the sent list's RFC size and its `limit` is the client's 65536-octet threshold. At
  or under 65536, a refusal still reports failure and is resent; an accepted larger list is
  unaffected. A refusal from a peer shutting down (its session closed or destroyed) stays a refused
  stream and is resent. Caller cancellation reports nothing. Streaming reports success when response
  headers arrive; later iteration errors report nothing. A deadline tighter than healthy latency can
  eject a healthy instance, bounded by discovery's defaults (5 failures in 30 s, 50% cap, never the
  last instance, 30 s ejection). Passing mass client disconnects through to outbound calls (aborting
  thousands of in-flight calls at once) can trip the peer's limit on stream resets: a Node server
  (`streamResetBurst` 1000, `streamResetRate` 33 by default) then closes the session with GOAWAY
  `INTERNAL_ERROR`, the calls on it fail, and the instance is reported failed. The ejection that
  follows is bounded the same way (30 s, at most 50%, never the last instance).
- **Connections.** A Service address that balances connections pins every call to one pod. Discover
  pods themselves with DNS mode `'a'` over a headless Service, or the `kubernetes` provider, so each
  pod is an instance and round-robin spreads calls. One HTTP/2 session per instance, shared by every
  call to it and closed with the application. Each session may buffer 64 MB (Node's
  `maxSessionMemory`; its default of 10 MB reset streams once sixteen 1 MB replies were in flight on
  one connection). At most 64 instance origins keep a session; the least recently used is forgotten
  first, never closed by the client — a call may still be on it. connect-node closes a session once
  it has had no stream for 60 s (its default is 15 minutes), so an evicted session closes 60 s after
  its last stream ends, and the application's stop closes whatever is left. A stream the application
  drops without cancelling it stays open until the application stops, or until its `timeoutMs` when
  you set one. Each reply message is bounded by the plugin's `readMaxBytes`, as each request is.
- **Defaults.** The Connect protocol, binary, over HTTP/2. Per target in `clients`, or per client in
  `grpcClient()`'s options: `basePath`, `protocol` (`'connect'`, `'grpc'`, `'grpc-web'`),
  `httpVersion` (`'2'`, `'1.1'`; native gRPC needs `'2'`), `timeoutMs`, `pingIntervalMs`, `tls` and
  `interceptors`. An option out of range, or one with an unknown name, throws a `TypeError` at
  `GrpcPlugin()` or `grpcClient()`.
- **Time limits.** A call with one answer ends after 5 s with `DeadlineExceeded`. A streaming call
  has no limit, because it may stay open on purpose. `timeoutMs` (0 to 2147483647) sets one for both
  kinds, `0` means none, and a call's own `{ timeoutMs }` wins. To keep to the time your own caller
  gave you, pass on what is left of it:
  `billing.charge(request, { timeoutMs: call.timeoutMs(), signal: call.signal })`. Without a limit
  of your caller, the client's own applies.
- **Silent connections.** When a call ends without an answer, the client sends one HTTP/2 PING on
  that connection. If no reply comes within 3 s, the connection is closed and the next call opens a
  new one. The next PING waits until a call has been answered, because servers close a connection
  that is pinged often. A connection with only quiet streams on it has no such call: set
  `pingIntervalMs` (1000 or more) to send a PING at that interval.
- **TLS.** An `https://` target is checked against the authorities the runtime trusts. For your own
  authority, a client certificate, or a server reached by its address, set `tls`: `ca`, `cert` and
  `key` (PEM text or bytes) and `serverName` (the name in the server's certificate). A service name
  with `tls` is always called over `https`.
- **Tracing.** With telemetry registered **and an exporter set**, each call carries the active span
  as `traceparent`, unless the call sets its own. Without an exporter there are no spans, so the
  trace ends at the first service.
- **Rolling restarts.** A server shutting down refuses a call already on the wire (HTTP/2
  `REFUSED_STREAM`, never processed). The client reports that instance's failure and sends a unary
  call once more on another instance when there is one, within what is left of the call's deadline
  (its own, or the configured one). That spares most unary calls during a restart; a call whose
  retry is refused too (by the only instance, say) still fails, and a refused streaming call rejects
  as `Unavailable`. A refused stream (Node's stream error, connect-node's own reading of the reset
  code, or Bun's stream refused after `GOAWAY`; never an error a server sent, even one whose message
  names `REFUSED_STREAM`: that server ran its handler) or an `Unavailable` carrying response
  metadata `x-setu-unprocessed: shutdown` gets this one resend. With interceptors the rule covers
  every request they make: see [outgoing interceptors](#decorated-rpcs-and-outgoing-interceptors).
  The marker comparison is exact and does not depend on the wire flag. The kernel's pre-pipeline
  drain 503 carries it even with a custom error responder. Over HTTP/2 a draining Setu server on
  Node refuses a new stream instead (its drain `GOAWAY`), so the marked 503 reaches a client over
  HTTP/1.1 (`httpVersion: '1.1'` on `connect` or `grpc-web`) or through a proxy that forwards the
  kernel's answer. An unmarked `Unavailable` from a server, other marker values, other codes and
  streaming calls are not resent. A second marked failure surfaces to the caller. Retry setup races
  caller abort and the remaining deadline. Stopping before the resend starts returns the original
  refusal, records no outcome for that unsent attempt, and cannot dispatch through a late pick. A
  resend that starts returns its own outcome. The instance still reports failure. The header is
  reserved: an application setting it on its own `Unavailable` claims the request was not processed
  and gets one resend of that unary call. The kernel does not strip it from application responses.
  The server's own post-`close()` 503 is unmarked.
- **An instance that cannot be reached.** A unary call for which no connection could be made (the
  host refused it, the system reported a connect timeout, or the name did not resolve) gets the same
  one resend on another pick: no server saw it. The rule for
  [interceptors](#decorated-rpcs-and-outgoing-interceptors) applies here too. The instance still
  reports failure. When the second pick cannot be reached either, the call fails as `Unavailable`,
  `could not connect to "billing"`, with the system error as its `cause`. A connection lost after it
  was made is not resent, nor is a call that the client library's own connect timeout ended.
- **Caching.** The same arguments return the same client; each service definition keeps at most 256
  clients, the least recently used dropped first, so a target built from request data cannot grow
  the cache without bound.
- **Failures** reject with Connect's `ConnectError`: `Unavailable` when discovery knows no instance
  (`no instance of "billing" is available`) or the discovery backend fails
  (`could not resolve "billing"`, the backend's error as `cause`), when the connection fails, and
  after the application stops (`the gRPC client is closed`); `DeadlineExceeded` past the deadline;
  otherwise the server's code. A missing `@connectrpc/connect-node` rejects the call with
  `GrpcRuntimeLoadError`.

  Each `ConnectError` a call rejects with says whether it may be repeated (`withRetryHint` from
  `@setu-ts/common`; `ResiliencePlugin`'s `retry` reads it). Only `Unavailable` may: every other
  code can arrive after the server did the work. To repeat more, pass `retryOn`, which replaces this
  rule, so name `Unavailable` too; wrap only calls that are safe to run twice. Three refusals of the
  client itself are never repeated: the closed client, the excessive-load refusal, and a request it
  could not send. An error that already has a hint keeps it. A call its own caller cancelled gets
  none, and neither does an error raised while a stream is being read.

  In a route, an `Unavailable` nobody catches is answered with 503 and a `DeadlineExceeded`
  with 504. Every other code is answered with 500: which status a `NotFound` of another service
  means for your caller is yours to decide.

- **Runtimes.** Node and Bun. On Cloudflare Workers `grpcClient()` throws a `TypeError` where it is
  called: connect-node loads there, but `workerd` implements no `node:http2` client, and an HTTP/1.1
  call hangs until its deadline (measured on `workerd`). **Not on Deno yet:** Deno's own Node-style
  HTTP clients can crash the Deno process natively (`free(): invalid pointer`, a segmentation fault)
  when the server they are connected to goes away — measured with connect-node alone and no Setu
  code, so it is a Deno defect, but a Setu member on Deno would die when a member it calls restarts.

A workspace member generated with `--depends-on` a gRPC member gets this wiring from the CLI.

With `DiPlugin` and decorators, take the client by injection instead: `grpcClientProvider()` is the
same client as an `@Module` provider entry, registered under a token a class `@Inject`s (a string,
or a token from `createToken()`).

```typescript
import { Inject, Injectable, Module } from '@setu-ts/decorator-plugin';
import { grpcClient, grpcClientProvider } from '@setu-ts/grpc-plugin';

declare const BillingService: Parameters<typeof grpcClient>[1];

export const BILLING = 'billing.client';

@Injectable({ token: 'orders' })
@Inject(BILLING)
export class OrdersService {
  // Connect's `Client<typeof BillingService>`, as grpcClient() types it.
  constructor(private readonly billing: ReturnType<typeof grpcClient<typeof BillingService>>) {}
}

@Module({ providers: [OrdersService, grpcClientProvider(BILLING, BillingService, 'billing')] })
export class OrdersModule {}
```

## Options

The `GrpcPlugin` accepts optional configuration:

- `basePath`: Base path under which gRPC services are served (defaults to `/` — the root, so a
  client pointed at `http://host:3000` reaches its procedures without a path prefix). A missing
  leading `/` is added. Detection is still segment-aware: with the default, `/grpcfoo` and other
  prefix-adjacent routes stay yours.
- `reflection`: Whether to serve server reflection (defaults to `false`). It lists every service to
  anyone who can reach the port. Tools such as `grpcurl` and `grpcui` need it, or the `.proto` file
- `health`: Whether to serve the gRPC Health v1 service (defaults to `true`), under `basePath` and
  at the root
- `services`: Initial services to register at startup, each with a `definition`, an `implementation`
  and optional `middleware` ([more](#the-user-the-tenant-and-the-request))
- `connectModule`: Injected Connect runtime module (for testing)
- `interceptors`: Application Connect interceptors, forwarded to Connect router construction
  (`createConnectRouter({ interceptors })`). Composed after the built-in handler-error logging, so a
  handler throw is logged before an application interceptor observes it. Absent: none installed
  (defaults to `[]`)
- `serve`: Whether the plugin serves gRPC (defaults to `true`). `false` registers it for calling
  only: no request is claimed and no procedure, health or reflection service is served; `services`
  must then be empty. Not a boolean → `TypeError` at `GrpcPlugin()`
- `clients`: Per-target client defaults, keyed by the target passed to `grpcClient()` — see
  [Calling another service](#calling-another-service)
- `readMaxBytes`: The largest request message a procedure accepts, and the largest reply message
  this plugin's clients accept, in bytes (defaults to 4 MiB, the receive limit grpc-go and grpc-js
  default to; connect-node's own client default is 4 GiB). Connect applies it per message on gRPC,
  gRPC-Web and Connect streaming, and to the whole body of a unary Connect request; a larger message
  is refused with `RESOURCE_EXHAUSTED`. It is the bound on a streamed request:
  `RuntimePlugin({ maxBodyBytes })` is a total, so it bounds only the buffered bodies of unary and
  server-streaming calls. An integer from 1 to `4294967295`; anything else throws at `GrpcPlugin()`

```typescript
GrpcPlugin({
  basePath: '/my-grpc',
  reflection: true,
  health: true,
  services: [{ definition: MyServiceDescriptor, implementation: MyServiceImpl }],
  interceptors: [myInterceptor],
});
```

## Reflection and Health

Reflection (`grpc.reflection.v1.ServerReflection`, off by default) answers `list_services`,
`file_by_filename`, `file_containing_symbol` and `all_extension_numbers_of_type`. Symbols resolve
for services, their methods, messages, nested types, enums and extensions — of the plugin's own two
protos AND of every registered application service's `DescFile` plus its transitive `dependencies`.
Nothing else is exposed. `file_containing_extension` answers `UNIMPLEMENTED` (the framework
registers no extensions); an unknown filename, symbol or type answers `NOT_FOUND`. Set
`reflection: true` to serve it.

<!-- version:history -->

Health (`grpc.health.v1.Health`, default ON) implements `Check` only, resolving
`CAPABILITIES.HEALTH` optionally — absent, it answers `SERVING`. An empty `service` field means "the
whole server" and returns the mapped readiness aggregate: `up → SERVING`, `down → NOT_SERVING`, and
`degraded → NOT_SERVING`. Since **0.11.0** the bridge reads the readiness report (`checkReady()`),
so it agrees with the health plugin's `/ready`: an indicator that counts toward `/health` but not
`/ready` (the `mail` indicator, by default) does not turn the server `NOT_SERVING`. `degraded` still
maps to `NOT_SERVING` because the health plugin already withdraws a degraded replica from its
Service (503) — reporting `SERVING` here would leave the two health faces of one process
disagreeing, with gRPC clients load-balancing onto a replica HTTP has taken out of rotation. A
`service` naming something this server does not serve answers `SERVICE_UNKNOWN`. `List` and `Watch`
are left to Connect's automatic `unimplemented` responder.

With a `basePath`, health answers there and at the root, because a standard gRPC probe has no
setting for a path.

## Errors

<!-- version:history -->

| Error                         | Thrown when                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GrpcRuntimeLoadError`        | A Connect/Protobuf-ES specifier cannot be imported at registration, or `@connectrpc/connect-node` on a client's first call                                                                                                                                                                                                                                                                                                                       |
| `GrpcDescriptorError`         | An embedded descriptor set cannot be decoded or lacks its expected service                                                                                                                                                                                                                                                                                                                                                                       |
| `GrpcExcessiveLoadError`      | The `cause` of a `ResourceExhausted` call whose stream was reset with HTTP/2 `ENHANCE_YOUR_CALM` before the response headers, by the server or by this client's own session over its memory cap (this client's behaviour excessive, such as more than 128 header fields on Node); no report or resend                                                                                                                                            |
| `GrpcHeaderListTooLargeError` | The `cause` of a call over both the peer's advertised header-list limit and 8 KiB, or over the client's 65536-octet threshold when no header-list limit was known when the call started and the stream is refused on an open session (on Node, the client's HTTP/2 library refused to send it); carries `size` and `limit`; no report or resend. At or under 8 KiB, exceeding an advertised limit counts against the instance and is resent once |
| `GrpcUnavailableError`        | **Deprecated — never thrown since 0.1.0-alpha.9.** Retained as published surface only; gRPC dispatch no longer depends on any adapter capability, so `handleRequest` is always serviceable and `available` is always `true`                                                                                                                                                                                                                      |

### The code a caller gets

A handler may throw the same errors as an HTTP handler:

| Thrown                                     | Code                                                                                          | Text                                            |
| ------------------------------------------ | --------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| a `ConnectError`                           | its own                                                                                       | its own                                         |
| an error of status 400, 401, 403, 404, 410 | `InvalidArgument`, `Unauthenticated`, `PermissionDenied`, `NotFound`, `NotFound`              | its own                                         |
| an error of status 408, 409, 412, 413, 429 | `DeadlineExceeded`, `Aborted`, `FailedPrecondition`, `ResourceExhausted`, `ResourceExhausted` | its own                                         |
| an error of status 428, 499                | `FailedPrecondition`, `Canceled`                                                              | its own                                         |
| `DuplicateKeyError`                        | `AlreadyExists`                                                                               | its own                                         |
| any other status below 500                 | `InvalidArgument`                                                                             | its own                                         |
| an error of status 501, 502, 503, 504      | `Unimplemented`, `Unavailable`, `Unavailable`, `DeadlineExceeded`                             | a fixed one, or the `detail` of its status hint |
| any other error                            | `Internal`                                                                                    | `internal error`                                |

### What a failing handler logs

The caller gets the code and text of the table above. The log gets `gRPC handler failed` with the
procedure:

| Level   | When                                                                                                                                                                                         | Fields                    |
| ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- |
| `warn`  | The caller's code is `Canceled`, `InvalidArgument`, `NotFound`, `AlreadyExists`, `PermissionDenied`, `Unauthenticated`, `ResourceExhausted`, `FailedPrecondition`, `Aborted` or `OutOfRange` | code, name and message    |
| `warn`  | The client ended the call, by leaving or by its deadline, and the handler stopped because of it                                                                                              | name and message          |
| `error` | Every other failure, also one after the client has left                                                                                                                                      | the error, with its stack |

The second row needs an error that names the cancellation. `context.signal.throwIfAborted()` throws
one, and so do `fetch` and Node's own calls that take the signal. A library with an abort error of
its own may use the same one for a lost connection, so it stays an `error`: rethrow
`context.signal.reason` where you know the client left.

## Limitations

- **Detection is prefix-only.** A request is RPC when its path starts with `basePath`. Content-type
  sniffing is deliberately NOT used: Connect's real unary content types include `application/json`
  and `application/proto`, so matching them would hijack ordinary application routes. Point your
  client's base URL at `basePath`. Paths outside it — including prefix-adjacent ones like `/grpcfoo`
  — fall through to Hono untouched.

<!-- version:history -->

- **What each runtime serves** (since `0.13.0`):

  | Runtime and listener                                             | Connect, gRPC-Web | Server streams as sent | Client and bidi streaming                                    | Native gRPC, reflection via `grpcurl`      |
  | ---------------------------------------------------------------- | ----------------- | ---------------------- | ------------------------------------------------------------ | ------------------------------------------ |
  | Node, default (HTTP/1.1)                                         | yes               | yes                    | client yes, bidi no                                          | refused                                    |
  | Node, `RuntimePlugin({ http2: true })`                           | yes, h1 and h2c   | yes                    | yes over HTTP/2                                              | yes over HTTP/2                            |
  | Node, `RuntimePlugin({ http2: { key, cert } })`                  | yes, h1 and h2    | yes                    | yes over HTTP/2                                              | yes over HTTP/2                            |
  | Bun, default (`Bun.serve`)                                       | yes               | yes                    | client yes, bidi no                                          | refused                                    |
  | Bun with `http2` (served by `node:http2`)                        | as Node           | yes                    | as Node                                                      | as Node                                    |
  | Deno (`Deno.serve`, h1 and h2c; TLS with `http2: { key, cert }`) | yes               | yes                    | yes over HTTP/2                                              | refused — `Deno.serve` writes no trailers  |
  | Cloudflare Workers                                               | yes               | yes                    | client yes; bidi half-duplex only (full duplex not verified) | refused — no trailers on a Worker response |

  Native gRPC reports each call's status in HTTP/2 trailers, so it is served only where the adapter
  can write them: the Node adapter on an HTTP/2 connection (`IRequest.responseTrailers`). On the
  shared cleartext port, an HTTP/1.1 request for a native procedure is still refused, since a native
  client never speaks HTTP/1.1. Bidi needs a full-duplex transport: over HTTP/1.1 Connect's own bidi
  check is left unset (the adapter reports no negotiated version), so a bidi call there fails at the
  transport rather than with a clean `505`.

- **Request bodies.** A unary or server-streaming call's single request message is buffered under
  `RuntimePlugin({ maxBodyBytes })`. A client- or bidi-streaming call gets the unread body stream,
  bounded per message by `readMaxBytes` — unless middleware already read the body, in which case it
  is dispatched from that read.

- **Compression.** A request compressed with gzip is accepted; `readMaxBytes` bounds it after it is
  unpacked. A request made of several gzip parts is refused. Replies are sent uncompressed.
- **Timing and `inject()`.** The request logger and the metrics time a streaming RPC to its end. The
  telemetry span ends at its first message; time a whole call in a Connect interceptor
  (`interceptors`). `Application.inject()` reaches unary and client-streaming procedures, whose
  replies are buffered; a server-streaming or bidi reply is a stream, which `inject()` refuses — use
  `app.fetch()` with a web `Request` and read the body.
- **Clients on Workers and Deno**: on Workers `grpcClient()` refuses with a `TypeError`; call
  another service with Connect's own `@connectrpc/connect-web` transport, or a service binding. On
  Deno the client is not safe to use until Deno's `node:http2` client stops crashing when its peer
  goes away (see [Calling another service](#calling-another-service)).

<!-- version:history -->

- **Native gRPC before `0.13.0`** was refused on every runtime, because the kernel wrote replies
  through a fetch `Response`, which carries no trailers, and Node served HTTP/1.1 only. Where it is
  still refused (see the table above), the answer is a **Trailers-Only `UNIMPLEMENTED`** — HTTP
  `200`, `content-type: application/grpc`, `grpc-status: 12` in the headers — decided from the
  request headers before the body is read, so a half-open native stream gets it without hanging.
  There, use Connect or gRPC-Web (`buf curl --protocol connect` or `--protocol grpcweb`, a generated
  Connect client, or Envoy's `grpc_web` filter in front of a native fleet); `grpcurl` implements
  native gRPC only.
- **Cancelling a response stream** aborts the handler's `ctx.signal` before awaiting its iterator
  cleanup, with no bound. A handler that ignores the signal still holds the stream until it yields.

## Health Indicator

The plugin registers a health indicator named `'grpc'` whose `data` reports:

<!-- version:history -->

- `available`: whether gRPC dispatch is available — unconditionally `true` since 0.1.0-alpha.9,
  because the kernel resolves `IGrpcService` from the service registry and dispatches after the
  middleware pipeline; the previous adapter-based seam (and the `GrpcUnavailableError` that guarded
  it) is retired
- `serviceCount`: how many application services are registered

## Development

To regenerate embedded descriptor constants (when upgrading protos):

```bash
# From grpc/grpc-proto at the desired commit
protoc -Iproto --include_imports \
  --descriptor_set_out=health.binpb proto/grpc/health/v1/health.proto
protoc -Iproto --include_imports \
  --descriptor_set_out=reflection.binpb proto/grpc/reflection/v1/reflection.proto

base64 -w0 < health.binpb      # 1168 chars
base64 -w0 < reflection.binpb  # 2332 chars
```

## See Also

- [PUBLIC_API.md](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#api-reference-setu-tsgrpc-plugin)
  — the `grpc-plugin` Options / Exports / Notes section
- [ARCHITECTURE.md](https://github.com/setu-ts/setu-ts/blob/main/ARCHITECTURE.md) — §7 the
  `IHttpAdapter` seam, §18 why the plugin does not hang off the kernel

## Decorated RPCs and outgoing interceptors

Pass classes carrying `@GrpcService(definition)` and `@GrpcMethod()` in
`DecoratorPlugin({ ingress: [...] })`. HTTP auth decorators on an RPC or its service class refuse
startup. A class serving both protocols can apply those decorators to individual HTTP methods.

Set `clientInterceptors` on the plugin for all targets. A target can configure its own
`interceptors`; a per-call client option replaces that target's list. Global interceptors run before
the selected local list. Define interceptor functions once and reuse their references so calls can
reuse the client and transport.

Interceptors run inside each attempt. A unary call the peer refused before processing, or whose peer
could not be reached, is sent again at most once, so its interceptors can run twice for one call.
When an interceptor makes several calls to `next` in one attempt, the attempt is sent again only if
every one of them has ended unprocessed: refused, or never connected. If the attempt ends in such a
failure and another of its requests may have run, or is still running, the caller gets `Unavailable`
instead. To repeat a call that is safe to run twice, wrap the client method in resilience-plugin's
`retry`, which repeats `Unavailable` by default. A request that an interceptor starts after the
attempt was given up for the resend is not sent. Always pass the request's own `contextValues` on to
`next`: a request with others is not counted, so the call can be sent again although that request
ran.

What an interceptor of a unary call throws after such a failure decides too. Rethrowing the error it
caught sends the call again. An error of its own ends the attempt and reaches the caller, even with
the caught one as its `cause` (one that is no `ConnectError` arrives as the `cause` of an `Unknown`
one; an `AbortError` or `TimeoutError` arrives as `Canceled`, without a `cause`), so an interceptor
that calls a fallback service must throw its own error when it gives up. `retry` repeats that error
only when it is `Unavailable` or marked with `withRetryHint(error, { retryable: true })`. A
streaming call is never sent again. When its HTTP/2 stream is refused, its caller gets
`Unavailable`. An interceptor's own error reaches the caller instead when it is `Unavailable` itself
or does not have the refusal as its `cause`; otherwise it becomes the `cause` of that `Unavailable`.
On a refused HTTP/2 stream an interceptor sees connect-node's own error, usually `Internal`, because
the plugin turns it into `Unavailable` after the interceptors have run, so only the caller sees
`Unavailable`. To count or time a whole call, wrap the client method; do not read an interceptor's
`Internal` as the server's answer.

## Exports

| Export                        | Kind      |
| ----------------------------- | --------- |
| `adaptConnectModule`          | function  |
| `grpcClient`                  | function  |
| `grpcClientProvider`          | function  |
| `GrpcPlugin`                  | function  |
| `grpcRequestContext`          | function  |
| `GrpcDescriptorError`         | class     |
| `GrpcExcessiveLoadError`      | class     |
| `GrpcHeaderListTooLargeError` | class     |
| `GrpcRuntimeLoadError`        | class     |
| `GrpcService`                 | class     |
| `GrpcUnavailableError`        | class     |
| `CAPABILITIES`                | const     |
| `ConnectModuleLike`           | interface |
| `GrpcClientOptions`           | interface |
| `GrpcClientTlsOptions`        | interface |
| `GrpcPluginOptions`           | interface |
| `GrpcServiceDefinition`       | interface |
| `GrpcServiceRegistration`     | interface |
| `IGrpcService`                | interface |
| `GrpcServingStatus`           | type      |
| `RpcFetchHandler`             | type      |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.
