/**
 * Structural facades and ports for the Connect-ES runtime.
 *
 * These are NOT exported from `src/index.ts` — they form an internal port that
 * adapts the lazy-loaded Connect modules without introducing a hard dependency
 * on `@connectrpc/connect` or `@bufbuild/protobuf` in the plugin's type graph
 * (AI_GUIDELINES §12.2; the `adaptWsModule` precedent in M46).
 *
 * Every member below exists because a real code path reads it — the port is
 * sized to the plugin's needs, not to the libraries' surface.
 *
 * @module
 */

/** A Protobuf-ES `DescEnum`, seen structurally. */
export interface EnumDescriptorLike {
  readonly typeName: string;
}

/** A Protobuf-ES `DescExtension`, seen structurally. */
export interface ExtensionDescriptorLike {
  readonly typeName: string;
  /** The extension's field number, reported by `all_extension_numbers_of_type`. */
  readonly number: number;
  /** The message this extension extends. */
  readonly extendee: { readonly typeName: string };
}

/**
 * A Protobuf-ES `DescMessage`, seen structurally.
 *
 * The nested collections matter: neither `FileRegistry.get()` nor
 * `getService()` resolves a nested type (verified against
 * `@bufbuild/protobuf@2.13.0` — `get('pkg.Msg.NestedEntry')` returns
 * `undefined`), so the reflection symbol index walks these itself.
 */
export interface MessageDescriptorLike {
  readonly typeName: string;
  readonly nestedMessages: readonly MessageDescriptorLike[];
  readonly nestedEnums: readonly EnumDescriptorLike[];
  readonly nestedExtensions: readonly ExtensionDescriptorLike[];
}

/** A Protobuf-ES `DescMethod`, seen structurally. */
export interface MethodDescriptorLike {
  /** The proto method name, e.g. `Check` (not the camelCase `localName`). */
  readonly name: string;
  /**
   * The camelCase property name Connect looks up on the implementation
   * (`impl[method.localName]` in `@connectrpc/connect`'s
   * `createServiceImplSpec`), e.g. `check`. Real `DescMethod`s always carry it;
   * it is optional on this facade so hand-built test descriptors may omit it,
   * in which case the router builder falls back to `name`.
   */
  readonly localName?: string;
  /** Which sides stream; absent on a hand-built descriptor, then unary. */
  readonly methodKind?: string;
}

/**
 * A Protobuf-ES `DescService`, seen structurally. Real descriptors carry
 * `kind: 'service'`; the plugin reads `typeName` for routing and dedup, `file`
 * when building the reflection registry, and `methods` for symbol indexing.
 */
export interface ServiceDescriptorLike {
  readonly kind?: string;
  readonly typeName: string;
  readonly file?: FileDescriptorLike;
  readonly methods?: readonly MethodDescriptorLike[];
}

/**
 * A Protobuf-ES `DescFile`, seen structurally.
 *
 * `name` is the proto path WITHOUT the `.proto` suffix, while `proto.name`
 * retains it — verified against `@bufbuild/protobuf@2.13.0`, where
 * `getFile('grpc/reflection/v1/reflection.proto')` resolves but
 * `getFile('grpc/reflection/v1/reflection')` returns `undefined`. Reflection
 * clients send the suffixed form, so `proto.name` is the key the registry
 * indexes by.
 */
export interface FileDescriptorLike {
  /** Proto path without the `.proto` suffix (e.g. `grpc/health/v1/health`). */
  readonly name: string;
  /** The raw `FileDescriptorProto`; `proto.name` retains the `.proto` suffix. */
  readonly proto: { readonly name: string };
  /** Files this one imports, already resolved to descriptors. */
  readonly dependencies: readonly FileDescriptorLike[];
  readonly messages: readonly MessageDescriptorLike[];
  readonly enums: readonly EnumDescriptorLike[];
  readonly extensions: readonly ExtensionDescriptorLike[];
  readonly services: readonly ServiceDescriptorLike[];
}

/** A Protobuf-ES `FileRegistry`, seen structurally. */
export interface FileRegistryLike {
  /** Every file in the revived descriptor set. */
  readonly files: Iterable<FileDescriptorLike>;
  getService(name: string): ServiceDescriptorLike | undefined;
}

/** A Connect `UniversalHandler`, seen structurally. */
export interface UniversalHandlerLike {
  /** The procedure path without prefixes, e.g. `/pkg.Svc/Method`. */
  readonly requestPath: string;
  /**
   * The procedure's method descriptor. Only `methodKind` is read — to tell
   * which procedures stream their request or their response (M139b). Absent
   * on a hand-built handler, which is then treated as unary.
   */
  readonly method?: { readonly methodKind?: string };
}

/**
 * A Connect `UniversalServerRequest`, seen structurally: what a universal
 * handler takes. The plugin builds it directly from the kernel's `RpcCall`
 * (M139b §3.11), with no fetch `Request` in between.
 */
export interface UniversalServerRequestLike {
  /** Left empty: no adapter reports the negotiated HTTP version (plan §3.5/§3.8). */
  readonly httpVersion: string;
  readonly method: string;
  readonly url: string;
  readonly header: Headers;
  readonly body: AsyncIterable<Uint8Array>;
  /** The call's cancellation signal; absent means none. */
  readonly signal?: AbortSignal;
  /** Values the handler reads through `context.values`. */
  readonly contextValues?: unknown;
}

/**
 * A Connect `UniversalServerResponse`, seen structurally: status, headers, the
 * body as an iterable, and the `trailer` native gRPC needs.
 */
export interface UniversalServerResponseLike {
  readonly status: number;
  readonly header?: Headers;
  readonly body?: AsyncIterable<Uint8Array>;
  /** Mutated by Connect as the call ends; read only after `body` is exhausted. */
  readonly trailer?: Headers;
}

/** A Connect `ConnectRouter`, seen structurally. */
export interface ConnectRouterLike {
  readonly handlers: readonly UniversalHandlerLike[];
  service(
    service: ServiceDescriptorLike,
    implementation: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): unknown;
}

/**
 * Internal port produced by the Connect runtime loader. The plugin never
 * imports `@connectrpc/connect` or `@bufbuild/protobuf` directly; everything
 * downstream of the loader consumes this port.
 */
export interface ConnectRuntime {
  /**
   * Creates a new `ConnectRouter` for registering services.
   *
   * @param options - Options forwarded to `@connectrpc/connect`'s
   *   `createConnectRouter` (e.g. `{ interceptors }`); omitted when there are
   *   none.
   */
  createConnectRouter(options?: Record<string, unknown>): ConnectRouterLike;

  /**
   * Runs a universal request through a universal handler (M139b §3.11).
   */
  handleUniversal(
    handler: UniversalHandlerLike,
    request: UniversalServerRequestLike,
  ): Promise<UniversalServerResponseLike>;

  /**
   * Revives a base64 `FileDescriptorSet` into a `FileRegistry`.
   *
   * `createFileRegistry` is the only `@bufbuild/protobuf` entry point that
   * resolves service descriptors from a serialized descriptor set.
   *
   * @throws {GrpcDescriptorError} If the bytes are not a valid `FileDescriptorSet`.
   */
  reviveDescriptorSet(base64: string): FileRegistryLike;

  /** Looks a service descriptor up in a revived registry. */
  getService(registry: FileRegistryLike, serviceName: string): ServiceDescriptorLike | undefined;

  /**
   * Re-serializes a file descriptor to `FileDescriptorProto` bytes — the wire
   * payload of a reflection `file_descriptor_response`.
   */
  serializeFileDescriptor(file: FileDescriptorLike): Uint8Array;

  /**
   * Builds a Connect client for a service over a transport (§3.12) —
   * `@connectrpc/connect`'s `createClient`.
   */
  createClient(service: unknown, transport: ClientTransportLike): unknown;

  /**
   * A Connect `Unavailable` error, which is what a client caller already
   * handles for an unreachable server (§3.12).
   *
   * @param message - The error message
   * @param cause - The error it replaces, kept as its `cause`
   */
  unavailable(message: string, cause?: unknown): Error;

  /**
   * A Connect `ResourceExhausted` error, for a call whose stream was reset with
   * HTTP/2 `ENHANCE_YOUR_CALM`, by the server or by this client's own session (grpc-go's mapping of that code).
   *
   * @param message - The error message
   * @param cause - The error it replaces, kept as its `cause`
   */
  resourceExhausted(message: string, cause?: unknown): Error;

  /**
   * A Connect error with any code.
   *
   * @param code - The gRPC code
   * @param message - The text the caller reads
   * @param cause - The error it stands for, kept as its `cause` and never sent
   */
  failure(code: number, message: string, cause?: unknown): Error;

  /** Whether an error is a Connect error with code `Unavailable`. */
  isUnavailable(error: unknown): boolean;
  /**
   * The gRPC code a Connect error carries, or `undefined` for any
   * non-Connect value — a plain `Error` or a thrown non-object. A Connect
   * error always carries a code (its constructor defaults it to `Unknown`),
   * so the answer is never `undefined` for one. The client uses it to mark
   * its rejections with a retry hint (`withRetryHint` from `@setu-ts/common`)
   * before a retry predicate reads them.
   */
  errorCode(error: unknown): number | undefined;
  /** Response metadata on a Connect error, including non-wire HTTP status errors. */
  errorMetadata(error: unknown): Headers | undefined;
  /** Whether Connect decoded the error from a server answer. */
  isWireError(error: unknown): boolean;
}

/**
 * A Connect client `Transport`, seen structurally: what `createClient` calls
 * for every unary and streaming method (§3.12).
 */
export interface ClientTransportLike {
  unary(
    method: unknown,
    signal: AbortSignal | undefined,
    timeoutMs: number | undefined,
    header: HeadersInit | undefined,
    input: unknown,
    contextValues?: unknown,
  ): Promise<unknown>;
  stream(
    method: unknown,
    signal: AbortSignal | undefined,
    timeoutMs: number | undefined,
    header: HeadersInit | undefined,
    input: AsyncIterable<unknown>,
    contextValues?: unknown,
  ): Promise<unknown>;
}
