/**
 * Runtime abstraction — the contract the RuntimePlugin fulfills so that no
 * other package ever touches runtime-specific APIs (AI_GUIDELINES §4).
 *
 * @module
 */
import type { RuntimePlatform } from './types.ts';
import type { IRequest, IResponse } from './http.ts';
import type { WebSocketUpgradeRouter } from './services/websocket.ts';
import type { RpcFetchHandler } from './services/grpc.ts';

/**
 * Opaque handle returned by runtime timer methods. Its concrete shape is
 * runtime-specific (a number on Deno, an object on Node); consumers only
 * ever pass it back to `clearTimeout`/`clearInterval`.
 *
 * @since 0.1.0
 */
export type TimerHandle = unknown;

/**
 * Opaque handle for a running HTTP server, created and consumed only by the
 * runtime's HTTP adapter.
 *
 * @since 0.1.0
 */
export type ServerHandle = unknown;

/**
 * A process-termination signal an application can shut down gracefully on.
 *
 * Deliberately narrow. These are the signals an application is actually sent
 * when it is meant to end: Kubernetes and `docker stop` send `SIGTERM`, a
 * terminal sends `SIGINT` on Ctrl+C, and a closed terminal or a lost SSH
 * session sends `SIGHUP`. All three can be registered on Node, Bun and Deno
 * on POSIX. Widening the union further would promise handling for signals
 * that are unavailable, unmaskable, or platform-specific.
 *
 * @since 0.3.0 (`'SIGHUP'` since 0.14.0)
 */
export type RuntimeSignal = 'SIGTERM' | 'SIGINT' | 'SIGHUP';

/**
 * How an error escaped every handler and is ending the process: thrown and
 * not caught, or a rejected promise nobody handled.
 *
 * @since 0.14.0
 */
export type FatalErrorOrigin = 'uncaughtException' | 'unhandledRejection';

/**
 * File metadata returned by {@linkcode IFileSystem.stat}.
 *
 * @since 0.1.0
 */
export interface StatResult {
  /** Whether the path is a regular file. */
  readonly isFile: boolean;
  /** Whether the path is a directory. */
  readonly isDirectory: boolean;
  /** Size in bytes. */
  readonly size: number;
  /** Last modification time, when the runtime provides it. */
  readonly mtime?: Date;
}

/**
 * Runtime-agnostic file system operations. Absent on runtimes without file
 * system access (edge platforms).
 * A method that finds no file must reject with an error whose `code` is
 * `ENOENT`. This also applies to custom implementations.
 *
 * @since 0.1.0
 */
export interface IFileSystem {
  /**
   * Reads a file.
   *
   * @param path - File path
   * @returns The file contents
   */
  readFile(path: string): Promise<Uint8Array>;
  /**
   * Resolves a path to its canonical absolute form, following symlinks.
   *
   * Optional: absent on runtimes/adapters that cannot canonicalize paths.
   * Callers MUST degrade gracefully when it is not provided (e.g. fall back to
   * lexical containment) — see the static-asset handler in the React Router
   * plugin, which uses it for symlink-safe containment when available.
   *
   * @param path - File path
   * @returns The canonical absolute path
   */
  realPath?(path: string): Promise<string>;
  /**
   * Writes a file, creating it if absent.
   *
   * @param path - File path
   * @param data - Bytes to write
   */
  writeFile(path: string, data: Uint8Array): Promise<void>;
  /**
   * Appends bytes to the end of the file in one call, creating it if absent.
   * Keeps an existing file's permissions and follows symbolic links.
   *
   * @since 0.15.0
   */
  appendFile?(path: string, data: Uint8Array): Promise<void>;
  /**
   * Writes a file incrementally without buffering the whole body. If the
   * body fails partway, rejects with the source error and may leave a partial
   * file at this path. If opening the file fails, cancels the body with the
   * open error and rejects with that error. Write to a temporary path when
   * publishing atomically.
   *
   * @since 0.14.0
   */
  writeStream?(path: string, body: ReadableStream<Uint8Array>): Promise<void>;
  /**
   * Renames a file. On the same filesystem this publishes a temporary file
   * atomically at its destination.
   *
   * @since 0.14.0
   */
  rename?(from: string, to: string): Promise<void>;
  /**
   * Returns file metadata.
   *
   * @param path - File path
   * @returns The stat result
   */
  stat(path: string): Promise<StatResult>;
  /**
   * Lists directory entries.
   *
   * @param path - Directory path
   * @returns Entry names
   */
  readdir(path: string): Promise<readonly string[]>;
  /**
   * Creates a directory.
   *
   * @param path - Directory path
   * @param options - Set `recursive` to create parents
   */
  mkdir(path: string, options?: { readonly recursive?: boolean }): Promise<void>;
  /**
   * Removes a file or directory.
   *
   * @param path - Path to remove
   * @param options - Set `recursive` to remove directories with contents
   */
  rm(path: string, options?: { readonly recursive?: boolean }): Promise<void>;
  /**
   * Reads a file as a stream, optionally with byte range.
   *
   * Optional: absent on runtimes/adapters that do not support streaming reads.
   * Callers MUST degrade gracefully when it is not provided (e.g. fall back to
   * reading the entire file via {@linkcode readFile}).
   *
   * The `end` offset is INCLUSIVE, matching both node:fs createReadStream and
   * HTTP Range semantics.
   *
   * @param path - File path
   * @param options - Optional byte range (both start and end are inclusive)
   * @returns A readable stream of bytes
   * @since 0.1.0
   */
  readStream?(
    path: string,
    options?: { readonly start?: number; readonly end?: number },
  ): Promise<ReadableStream<Uint8Array>>;
}

/**
 * Handle to one spawned worker thread, normalized across web `Worker`
 * (Deno/Bun) and `node:worker_threads` (Node).
 *
 * Messages travel by structured clone. Listeners receive the message payload
 * directly (already unwrapped from `MessageEvent` on web-worker runtimes).
 *
 * @since 0.1.0
 */
export interface IWorkerHandle {
  /**
   * Posts a structured-clonable message to the worker.
   *
   * @param message - The message payload
   * @param transfer - Buffers to move instead of copy (Node `transferList`,
   *   the web `transfer` option); detached in the sender afterwards. The
   *   parameter is since 0.14.0.
   */
  postMessage(message: unknown, transfer?: readonly ArrayBuffer[]): void;
  /**
   * Registers a listener for messages from the worker.
   *
   * @param listener - Receives each message payload
   */
  onMessage(listener: (message: unknown) => void): void;
  /**
   * Registers a listener for worker-level errors (module evaluation failure,
   * uncaught error in the worker).
   *
   * @param listener - Receives the normalized error
   */
  onError(listener: (error: Error) => void): void;
  /**
   * Registers a listener for the worker's THREAD ENDING, however it ended —
   * a clean self-termination included. This is distinct from
   * {@linkcode onError}, which reports a failure the worker survived long
   * enough to report; a worker that simply stops raises no error at all.
   *
   * Optional, and its absence is load-bearing information rather than a
   * shortfall to work around: a host omits it when its runtime emits nothing
   * when a worker ends, so a consumer MUST treat absence as "this runtime
   * cannot tell me a worker died" and not as "no worker has died". Ask
   * {@linkcode IWorkerHost.reportsExit} before spawning if the answer changes
   * what you configure.
   *
   * Fires for a host-requested `terminate()` too on runtimes that implement it
   * that way, so a consumer that terminates deliberately must track that
   * itself rather than reading every exit as a crash.
   *
   * @param listener - Receives the exit code when the runtime reports one, and
   * `null` when it ends the worker without one
   * @since 0.3.0
   */
  onExit?(listener: (code: number | null) => void): void;
  /**
   * Terminates the worker immediately.
   */
  terminate(): Promise<void>;
}

/**
 * Limits for one worker, given to {@linkcode IWorkerHost.spawn}.
 *
 * @since 0.15.0
 */
export interface WorkerSpawnOptions {
  /**
   * The largest JavaScript heap of the worker, in megabytes. A worker that
   * needs more ends with an error and the process goes on, unless one very large
   * allocation passes the limit at once: that can end the process. A host that
   * cannot apply it, such as Node started with a heap size flag, ignores it, and
   * its {@linkcode IWorkerHost.limitsMemory} is absent or reports `false`.
   */
  readonly maxMemoryMb?: number;
}

/**
 * Thread-spawning primitive provided by runtimes that support worker threads.
 * Absent on runtimes without them (e.g. Cloudflare Workers) — consumers MUST
 * degrade gracefully when it is not provided (see the WorkerPoolPlugin, which
 * fails `run()` with a typed error when no host exists).
 *
 * @since 0.1.0
 */
export interface IWorkerHost {
  /**
   * Spawns a module worker.
   *
   * @param specifier - Module specifier (URL string) of the worker module
   * @param options - Limits for the worker (the parameter is since 0.15.0)
   * @returns A normalized handle to the worker
   */
  spawn(specifier: string, options?: WorkerSpawnOptions): IWorkerHandle;
  /**
   * Number of threads the host can usefully run in parallel.
   *
   * @returns The available parallelism (at least 1)
   */
  availableParallelism(): number;
  /**
   * Reports whether handles from {@linkcode spawn} will implement
   * {@linkcode IWorkerHandle.onExit}.
   *
   * Answerable BEFORE a worker exists, which is the reason it sits here rather
   * than being inferred from a handle: a consumer that must warn about — or
   * configure around — undetectable worker death has to know at registration
   * time, and the first spawn may be far later or never happen at all.
   *
   * Optional so an existing custom host stays valid; a host that omits it is
   * treated exactly as one reporting `false`.
   *
   * @returns `true` when an exit signal is available on this runtime
   * @since 0.3.0
   */
  reportsExit?(): boolean;
  /**
   * Reports whether {@linkcode spawn} applies
   * {@linkcode WorkerSpawnOptions.maxMemoryMb}. A host that omits it is treated
   * as one that reports `false`.
   *
   * @returns `true` when a worker's memory can be limited on this runtime
   * @since 0.15.0
   */
  limitsMemory?(): boolean;
}

/**
 * One DNS `SRV` record, normalized across runtimes.
 *
 * The field is named `host` deliberately: Deno's resolver calls it `target`
 * and Node's calls it `name`, so passing either spelling through would make a
 * consumer correct on one runtime and silently `undefined` on the other. Each
 * adapter maps its own spelling onto this one.
 *
 * @since 0.2.0
 */
export interface SrvRecord {
  /** Target hostname. Trailing dots are left as the resolver returned them. */
  readonly host: string;
  /** TCP port the service listens on. */
  readonly port: number;
  /** RFC 2782 priority — clients use the lowest-numbered tier first. */
  readonly priority: number;
  /** RFC 2782 weight — relative share within one priority tier. */
  readonly weight: number;
}

/**
 * DNS resolution, abstracted across runtimes.
 *
 * Exposed as the optional {@linkcode IRuntimeServices.dns}. `fetch` cannot
 * express an `SRV` lookup, which is how Consul DNS, Kubernetes headless
 * services, and ECS Service Connect are actually consumed — hence a resolver
 * seam rather than making callers reach for a runtime global.
 *
 * @since 0.2.0
 */
export interface IDnsResolver {
  /**
   * Resolves `SRV` records for a hostname.
   *
   * @param hostname - Fully qualified `SRV` name (`_http._tcp.example.com`)
   * @returns The records, possibly empty
   * @throws {Error} If the lookup fails
   */
  resolveSrv(hostname: string): Promise<readonly SrvRecord[]>;
  /**
   * Resolves a hostname to IP address literals.
   *
   * Concatenates `A` and `AAAA` results. A host with only one family present
   * resolves successfully with just that family's addresses; the lookup
   * rejects only when both families fail. The error's cause is an AggregateError
   * whose errors contain the A failure followed by the AAAA failure.
   *
   * @param hostname - Hostname to resolve
   * @returns IPv4 and IPv6 address literals, possibly empty
   * @throws {Error} If both address families fail to resolve
   */
  resolveHost(hostname: string): Promise<readonly string[]>;
}

/**
 * Chosen DNS servers and a whole-lookup bound for a new resolver.
 *
 * @since 0.14.0
 */
export interface DnsResolverOptions {
  /** Non-empty IP literals, optionally with ports; IPv6 ports require brackets. */
  readonly servers: readonly string[];
  /** Integer 0..2_147_483_647; zero leaves only the runtime's own timeout. */
  readonly timeoutMs: number;
}

/**
 * A `fetch`-compatible function that refuses internal addresses, redirects and
 * oversized responses.
 *
 * Offered by {@linkcode IRuntimeServices.createGuardedFetch} for calls whose
 * target a user or tenant supplied — a webhook endpoint, a callback, a link
 * preview. The shape is a drop-in for `fetch` seams (for example an SDK
 * client's `(input: RequestInfo, init?) => Promise<Response>`): a `string`,
 * `URL` or `Request` in, one `Response` out. Every refusal rejects with an
 * {@linkcode OutboundRequestRefusedError} naming the rule in its `reason`,
 * except timeouts and caller aborts, which reject with the same
 * `TimeoutError` / abort reason a plain `fetch` produces, so caller code
 * handles both fetches alike. A network failure — a refused connection, a
 * reset, a name that does not resolve, a failed TLS handshake — rejects as a
 * plain `fetch` does too: a `TypeError('fetch failed')` whose `cause` is the
 * runtime's error, carrying its `code` (`ECONNREFUSED`, `ENOTFOUND`). The
 * guard reads identity encoding: a caller's
 * `accept-encoding` header is removed before sending, so bodies arrive
 * undecoded and the response-size cap counts the bytes on the wire.
 *
 * @since 0.14.0
 */
export type GuardedFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/**
 * Options for a new guarded fetch.
 *
 * A guarded call is never unbounded: `timeoutMs`, `maxResponseBytes` and
 * `maxRequestBytes` have defaults, and `0` is refused, so a URL a user chose
 * can neither hang a job forever nor buffer a memory-sized body — in either
 * direction. Invalid values throw `RangeError` at creation, like
 * {@linkcode createDnsResolver}.
 *
 * @since 0.14.0
 */
export interface GuardedFetchOptions {
  /**
   * Exact origins (`new URL(x).origin`) the guard may reach without the
   * address check — internal endpoints of the application itself, named in
   * configuration, never inferred from the request. Skipping covers the
   * address rule only: protocol, redirect, size and time rules still apply.
   *
   * @throws {RangeError} (at creation) A value that is not an exact origin,
   *   such as `'http://x/path'` or `'nope'`
   */
  readonly trustedOrigins?: readonly string[];
  /**
   * Whole-request bound in milliseconds, covering connection, request,
   * response headers and the full body read.
   *
   * @default 30_000
   */
  readonly timeoutMs?: number;
  /**
   * Largest response body in bytes. A declared `Content-Length` above the cap
   * refuses before reading; a streamed body errors its stream once it passes
   * the cap.
   *
   * @default 1_048_576
   */
  readonly maxResponseBytes?: number;
  /**
   * Largest request body in bytes. A body whose length is known up front (a
   * string, ArrayBuffer, typed array, Blob, URLSearchParams or FormData) refuses before anything is
   * sent; a stream body is counted while it is buffered and refused the
   * moment it passes the cap — a body exactly at the cap is sent whole.
   *
   * @default 1_048_576
   */
  readonly maxRequestBytes?: number;
  /**
   * Answers the hostname lookup the address check classifies — for example
   * `runtime.createDnsResolver({ servers, timeoutMs })` to pin the name
   * servers. Absent, the runtime's own `node:dns` lookup answers.
   */
  readonly resolver?: IDnsResolver;
}

/**
 * A value carried through the current asynchronous execution context — the
 * runtime-agnostic twin of `AsyncLocalStorage`, so no other package reaches
 * for a runtime API (AI_GUIDELINES §4).
 *
 * One context is created per factory call ({@linkcode
 * IRuntimeServices.createAsyncContext}) and lives as long as its owner.
 * {@linkcode IAsyncContext.run} scopes a value to a callback and everything
 * that callback schedules asynchronously; {@linkcode IAsyncContext.get}
 * reads the value visible at the current point of execution.
 *
 * @since 0.14.0
 */
export interface IAsyncContext<T> {
  /**
   * Runs `fn` with `value` installed as the context's current value. The
   * value stays visible inside `fn` — including across `await` points and in
   * every callback `fn` schedules — and is gone again once `run` returns.
   *
   * @param value - The value to install
   * @param fn - The work to run under it
   * @returns Whatever `fn` returns
   * @since 0.14.0
   */
  run<R>(value: T, fn: () => R): R;
  /**
   * The value visible at the current point of execution, or `undefined`
   * when no {@linkcode run} is in progress on this context.
   *
   * @since 0.14.0
   */
  get(): T | undefined;
}

/**
 * Runtime services — every runtime-specific operation the framework needs,
 * abstracted behind one interface. Registered under `CAPABILITIES.RUNTIME`
 * by the RuntimePlugin, which is mandatory in every application.
 *
 * @example
 * ```typescript
 * const runtime = ctx.services.get<IRuntimeServices>(CAPABILITIES.RUNTIME);
 * const requestId = runtime.uuid();
 * ```
 * @since 0.1.0
 */
export interface IRuntimeServices {
  /**
   * Last-resort error sink: writes one JSON line to standard error (the log
   * channel on Workers). Serialization and write failures never escape.
   * @param record - The already sanitized diagnostic
   * @since 0.10.0
   */
  reportError?(record: Readonly<Record<string, unknown>>): void;
  /**
   * Identifies the current runtime.
   *
   * @returns The runtime platform identifier
   */
  platform(): RuntimePlatform;
  /**
   * Returns the runtime version string.
   *
   * @returns The version (e.g. `"2.7.5"`)
   */
  version(): string;
  /**
   * Returns the host name, when the runtime exposes one.
   *
   * @returns The host name
   */
  hostname(): string;

  /**
   * Generates a UUID v4.
   *
   * @returns A random UUID
   */
  uuid(): string;
  /**
   * Generates cryptographically secure random bytes.
   *
   * @param length - Number of bytes
   * @returns The random bytes
   */
  randomBytes(length: number): Uint8Array;
  /** Web Crypto `SubtleCrypto` for cryptographic operations. */
  readonly subtle: SubtleCrypto;

  /**
   * Returns the current wall-clock time in milliseconds since the epoch.
   *
   * @returns Milliseconds since the Unix epoch
   */
  now(): number;
  /**
   * Returns a high-resolution monotonic timestamp in milliseconds, suitable
   * for measuring durations.
   *
   * @returns Monotonic milliseconds
   */
  hrtime(): number;
  /**
   * Schedules a one-shot callback.
   *
   * @param fn - Callback to invoke
   * @param ms - Delay in milliseconds
   * @returns Handle for {@linkcode clearTimeout}
   */
  setTimeout(fn: () => void, ms: number): TimerHandle;
  /**
   * Cancels a {@linkcode setTimeout}.
   *
   * @param handle - The timer handle
   */
  clearTimeout(handle: TimerHandle): void;
  /**
   * Lets the process exit while this timer is still pending: Node, Bun and
   * Deno 2 call the handle's `unref()` (a numeric id falls back to
   * `Deno.unrefTimer` where that exists). On Cloudflare Workers it does
   * nothing, since an isolate does not outlive its requests.
   * Optional; a caller that needs it calls it as `runtime.unrefTimer?.(h)`.
   *
   * @param handle - A handle from {@linkcode setTimeout} or {@linkcode setInterval}
   * @since 0.14.0
   */
  unrefTimer?(handle: TimerHandle): void;
  /**
   * Schedules a repeating callback.
   *
   * @param fn - Callback to invoke
   * @param ms - Interval in milliseconds
   * @returns Handle for {@linkcode clearInterval}
   */
  setInterval(fn: () => void, ms: number): TimerHandle;
  /**
   * Cancels a {@linkcode setInterval}.
   *
   * @param handle - The timer handle
   */
  clearInterval(handle: TimerHandle): void;

  /**
   * Environment variables. Always read env through this, never `process.env`.
   *
   * Treat it as a snapshot taken when the runtime services were created: the
   * Deno adapter materializes `Deno.env.toObject()` and the Workers adapter
   * receives a per-invocation bindings object. The kernel writes declared
   * defaults once at startup, visible to `runtime.env` readers from `onInit`
   * onward. `config.get` does not see those values because ConfigPlugin takes
   * its own snapshot when it registers.
   */
  readonly env: Readonly<Record<string, string | undefined>>;
  /**
   * Terminates the process.
   *
   * @param code - Exit code (defaults to 0)
   * @returns Never returns
   */
  exit(code?: number): never;

  /** File system access; absent on runtimes without one (edge platforms). */
  readonly fs?: IFileSystem;

  /** Worker-thread spawning; absent on runtimes without threads (edge platforms). */
  readonly workers?: IWorkerHost;

  /**
   * DNS resolution; absent on runtimes with no resolver API (edge platforms).
   *
   * Cloudflare Workers omits this key entirely — its network access is
   * `fetch`, which resolves names internally and exposes no lookup surface.
   *
   * @since 0.2.0
   */
  readonly dns?: IDnsResolver;

  /**
   * Creates a resolver using chosen name servers; absent on Workers.
   *
   * @param options - IP-literal servers and a whole-lookup timeout in milliseconds
   * @returns A new resolver, independent of other lookups and runtime.dns
   * @throws {RangeError} If servers or timeoutMs are invalid
   * @since 0.14.0
   */
  createDnsResolver?(options: DnsResolverOptions): IDnsResolver;

  /**
   * Creates a `fetch`-compatible function that refuses internal addresses at
   * the moment the socket picks its address, refuses IP-literal targets before
   * connecting, refuses redirects, and bounds every call in time, request
   * size and response size. For URLs a user or tenant supplied (webhook
   * endpoints, callbacks, link previews); drop the returned
   * {@linkcode GuardedFetch} into any library that takes a `fetch`.
   *
   * Refusals reject with `OutboundRequestRefusedError` (`reason`:
   * `'protocol'`, `'address'`, `'redirect'`, `'response-too-large'`,
   * `'request-too-large'`, `'credentials'`); a timeout rejects with
   * `DOMException('…', 'TimeoutError')` and a caller abort with
   * `init.signal.reason`, matching plain `fetch`.
   *
   * **Absent on Cloudflare Workers:** the platform resolves names inside its
   * own `fetch` and exposes no socket lookup, so there is no address to check
   * at connect time — its egress controls are the Worker's own. A caller must
   * treat this member as optional (`runtime.createGuardedFetch?.(…)`), the same
   * as {@linkcode IRuntimeServices.dns}.
   *
   * @param options - Trusted origins and the request bounds; invalid values
   *   throw `RangeError` at creation
   * @returns A new guarded fetch, independent of other calls
   * @throws {RangeError} If an option value is invalid
   * @example
   * ```typescript
   * const fetchGuarded = runtime.createGuardedFetch?.({
   *   trustedOrigins: ['http://127.0.0.1:8080'],
   * });
   * await fetchGuarded?.('https://hooks.example.com/x', { method: 'POST', body });
   * ```
   * @since 0.14.0
   */
  createGuardedFetch?(options?: GuardedFetchOptions): GuardedFetch;

  /**
   * Registers a handler for a process-termination signal, so an application
   * can run `app.stop()` before the process dies.
   *
   * Without this, an application catching `SIGTERM` has to reach for
   * `Deno.addSignalListener` or `process.on` directly — a runtime API in
   * application code, which is what AI_GUIDELINES §4.2 exists to prevent, and
   * which forces a different entry point per target.
   *
   * **Absent on two platforms, for two different reasons.** Cloudflare Workers
   * omits the key entirely: an isolate is evicted, never signalled, so there is
   * nothing to register for. The Deno adapter omits it **on Windows**, where
   * `Deno.addSignalListener('SIGTERM')` throws — so a caller must treat this as
   * optional (`runtime.onSignal?.(…)`) rather than assuming a non-edge runtime
   * always provides it.
   *
   * Handlers are additive: registering twice for one signal runs both, in
   * registration order. The framework keeps them until `exit()` — a process that
   * has received a termination signal is ending.
   *
   * On Deno, `exit()` after a `SIGHUP` ends the process with that signal, so a
   * shell reports 129 and not the given code: `deno run --watch` would otherwise
   * keep running after its terminal closed. `unload` listeners do not run then,
   * and a `SIGHUP` listener added on `Deno` itself keeps the plain exit. Before
   * Deno 2.9, ending with the signal needs `--allow-run`; without it, the given
   * code is used.
   *
   * @param signal - The signal to listen for
   * @param handler - Invoked when the signal arrives; must not throw
   * @example
   * ```typescript
   * runtime.onSignal?.('SIGTERM', () => {
   *   void app.stop().then(() => runtime.exit(0));
   * });
   * ```
   * @since 0.3.0
   */
  onSignal?(signal: RuntimeSignal, handler: () => void): void;

  /**
   * Observes an error that is about to end the process: an uncaught exception
   * or an unhandled rejection. The handler runs before the process dies, so a
   * structured logger can record why it died. On Node and Bun an error the
   * application handles itself is not reported, since the process survives
   * it: an `unhandledRejection` listener handles a rejection, an
   * `uncaughtException` listener a throw (and on Node a rejection too; Bun
   * never hands it one). Deno cannot tell whether a later listener calls
   * `preventDefault()`, so it reports such an error too.
   *
   * It OBSERVES only. The process still ends with the runtime's own exit code
   * and the runtime still prints its own report on stderr; registering a
   * handler never keeps a process alive. Node uses
   * `uncaughtExceptionMonitor`; Deno the global `error` and
   * `unhandledrejection` events, without `preventDefault()`; Bun
   * `uncaughtExceptionMonitor` for thrown errors and, because a Bun
   * `unhandledRejection` listener would otherwise suppress the crash, an
   * `unhandledRejection` listener that removes itself and raises the reason
   * again, so Bun ends the process itself, unless the application registered
   * its own. Each handler is called once per crash.
   *
   * Absent on Cloudflare Workers, where an exception ends a request, not the
   * isolate. A handler that throws is ignored.
   *
   * @param handler - Called with the error and how it escaped
   * @returns Removes the handler
   * @example
   * ```typescript
   * const stop = runtime.onFatalError?.((error, origin) => {
   *   logger.fatal('Process failed', { origin, error: describeError(error) });
   * });
   * ```
   * @since 0.14.0
   */
  onFatalError?(handler: (error: unknown, origin: FatalErrorOrigin) => void): () => void;

  /**
   * Keeps the current invocation alive until `promise` settles, on a platform
   * that may end an invocation once its response is done (Cloudflare Workers).
   *
   * Absent where a process outlives its requests (Node, Deno, Bun): work there
   * simply continues, so there is nothing to extend. Absent rather than a no-op,
   * so a caller can tell whether work after the response is protected. The
   * kernel hands it the `ctx.defer` cleanups that run after a response was
   * handed back (a client that left mid-stream, a late `defer`, a handler still
   * running after an early response); `@setu-ts/cloudflare-plugin` uses it when
   * its own `waitUntil` option is omitted, and plugins hand it work such as
   * trace exports, mail events and stale cache refreshes.
   *
   * On Workers it is set only when the Worker entry passes `waitUntil` to
   * `RuntimePlugin`; pass the module import (`import { waitUntil } from
   * 'cloudflare:workers'`), which resolves the current request, never one
   * request's `ctx.waitUntil`. Cloudflare keeps such work alive for up to 30
   * seconds after the response.
   *
   * @param promise - Work that must not be cut off
   * @example
   * ```typescript
   * runtime.waitUntil?.(flushMetrics());
   * ```
   * @since 0.14.0
   */
  waitUntil?(promise: Promise<unknown>): void;

  /**
   * Creates an {@linkcode IAsyncContext} — a value carried through the
   * current asynchronous execution context. Backed by `AsyncLocalStorage` on
   * Node, Deno, Bun and Workers (`nodejs_compat`), and absent on a runtime
   * without one.
   *
   * Optional: a caller must degrade gracefully when it is not provided —
   * `DatabaseService` then keeps opening a separate transaction for a nested
   * `transaction()` call instead of joining its caller.
   *
   * @since 0.14.0
   */
  createAsyncContext?<T>(): IAsyncContext<T>;
}

/**
 * HTTP server adapter provided by the runtime plugin. No other plugin may
 * create HTTP servers (AI_GUIDELINES §4.3).
 *
 * The contract is web-standard `fetch`-centric: `setHandler` installs the
 * request handler, `fetch` is the universal entry point callable without
 * `listen` (Cloudflare Workers), `listen` binds a real socket, and `close`
 * tears it down.
 *
 * @since 0.1.0
 */
export interface IHttpAdapter {
  /**
   * The largest request body, in bytes, that this adapter's requests let a
   * handler read. The kernel's `inject()` applies the same limit. Absent when
   * the adapter has none.
   *
   * @since 0.15.0
   */
  readonly maxBodyBytes?: number;
  /**
   * Installs the framework request handler. Called once at `start()` time,
   * after the middleware pipeline compiles and before any `fetch` or `listen`.
   *
   * @param handler - Handles a normalized request, produces a response
   */
  setHandler(handler: (request: IRequest) => IResponse | Promise<IResponse>): void;
  /**
   * The universal web-standard entry point. Accepts a web `Request` and
   * returns a web `Response`. May be called without `listen` (e.g. Cloudflare
   * Workers where `export default { fetch: app.fetch }` is the deploy path).
   *
   * @param request - A web-standard `Request`
   * @returns A web-standard `Response`
   */
  fetch(request: Request): Response | Promise<Response>;
  /**
   * Binds the adapter's `fetch` to a real TCP socket.
   *
   * @param port - TCP port to bind
   * @param hostname - Bind address (defaults to all interfaces)
   * @returns An opaque server handle only once the port is bound (passed to `close`)
   * @throws The native bind error when the port cannot be bound
   */
  listen(port: number, hostname?: string): Promise<ServerHandle>;
  /**
   * Stops accepting requests and closes server resources. The adapter may
   * bound graceful shutdown, force remaining connections closed, and report
   * when shutdown reaches its final bound. Invalid handles reject the returned
   * promise rather than throwing before it is returned.
   *
   * @param handle - The server handle returned by `listen`
   * @param options - `graceMs`: how long, in milliseconds, answers that are
   *   still being sent may take to finish. An adapter may ignore it.
   */
  close(handle: ServerHandle, options?: { readonly graceMs?: number }): Promise<void>;
  /**
   * Starts the drain: tells clients with persistent connections that this
   * server is going away, while every request already in flight continues.
   * The kernel calls it once, as `stop()` begins draining, before
   * {@linkcode IHttpAdapter.close}.
   *
   * From then on an HTTP/1.1 response closes its connection, so a client that
   * keeps connections open moves on instead of collecting `503`s. On Node and
   * Bun the server closes it, except where a request body may still be
   * arriving or, on Node, `@hono/node-server` refused the request itself; on
   * Deno the response carries `Connection: close` and the client closes. The Node adapter also sends HTTP/2
   * `GOAWAY` on every open session (a client then opens new streams elsewhere;
   * a stream it opened after the `GOAWAY` is refused without being processed)
   * and closes idle HTTP/1.1 keep-alive connections, once no answer is still
   * being sent. Bun serving HTTP/2 runs
   * on the Node adapter. Deno gives no session control, so it sends no
   * `GOAWAY`. Absent on Workers, which has no server to drain.
   *
   * @param handle - The server handle returned by `listen`
   * @since 0.14.0
   */
  beginDrain?(handle: ServerHandle): void;
  /**
   * Installs a WebSocket upgrade router. The adapter stores the router but does
   * not consult it: since M70a the kernel's terminal handler resolves
   * {@linkcode IWebSocketService} and calls `routeUpgrade` itself, after the
   * middleware pipeline has run without short-circuiting and **before** route
   * matching — so an application catch-all cannot shadow an upgrade. What the
   * adapter needs from this setter is the bare fact that a router was
   * installed: Node attaches its raw `upgrade` listener only then.
   *
   * Optional: absent on adapters that cannot perform a WebSocket handshake.
   * Callers MUST degrade gracefully when it is not provided — see the
   * WebSocketPlugin, which still registers its service and health indicator
   * but fails `route()` with a typed error. Because the member is optional,
   * adapters written before this seam existed remain valid implementations.
   *
   * Upgrade detection is the router's own job — it returns `null` for anything
   * that is not an upgrade on a path it owns, and the kernel falls through to
   * normal HTTP handling — so installing a router never changes the behavior of
   * non-WebSocket traffic.
   *
   * @param router - Decides accept, reject, or fall-through per upgrade request
   * @param options - `maxMessageBytes` (0.15.0) is the largest inbound message,
   *   `0` for unlimited. Only an adapter whose server takes one limit at
   *   `listen` reads it: Bun, where an absent value leaves 16 MiB. The others
   *   read {@linkcode WebSocketEventSink.maxMessageBytes} per connection.
   * @since 0.2.0
   */
  setUpgradeRouter?(
    router: WebSocketUpgradeRouter,
    options?: { readonly maxMessageBytes?: number },
  ): void;
  /**
   * Installs a gRPC/Connect fetch handler.
   *
   * @deprecated This method is no longer called by the kernel. gRPC dispatch
   * now occurs inside the kernel terminal handler, after the middleware
   * pipeline runs. The kernel resolves {@linkcode IGrpcService} from the
   * service registry and calls `handleRequest` directly. This setter is
   * retained for backward compatibility but is a no-op in current adapters.
   * It will be removed in the next major release.
   *
   * @param handler - The RPC fetch handler (retained for compatibility)
   * @since 0.3.0
   */
  setRpcHandler?(handler: RpcFetchHandler): void;
}

/**
 * Options for one runtime-owned local diagnostics listener.
 *
 * `handler` receives the NORMALIZED framework request (never a raw socket,
 * web `Request`, adapter, or server handle) and returns the framework
 * response the listener maps back onto the wire. The protocol logic behind
 * the handler belongs to the local diagnostics connector; the listener only
 * owns the socket.
 *
 * @since 0.8.0
 */
export interface LocalDiagnosticsListenerOptions {
  /**
   * The TCP port to bind on IPv4 loopback. The implementation accepts only
   * `1024`–`65535`; port `0` (auto-selection) is refused so a session can
   * never be bound to an address nobody agreed to.
   */
  readonly port: number;
  /**
   * Handles one normalized request. Called only after the listener's
   * zero-body and duplicate-header framing checks passed; a refused request
   * never reaches it.
   */
  readonly handler: (request: IRequest) => IResponse | Promise<IResponse>;
  /**
   * Announces the bound address, REPLACING whatever banner the underlying
   * server would print itself.
   *
   * The listener is a developer-facing devtool port, and a bare
   * `Listening on http://127.0.0.1:<port>/` is indistinguishable from the
   * application's own listener — so the connector supplies a line that names
   * the devtool. Omitted, the implementation's default banner stands, which
   * is what a caller without a logger wants: a signal, if not a labelled one.
   */
  readonly onListen?: (address: { hostname: string; port: number }) => void;
}

/**
 * One active runtime-owned local diagnostics listener.
 *
 * `close()` is idempotent: every call after the first awaits the same
 * shutdown. Closing the listener never stops the owning application.
 *
 * @since 0.8.0
 */
export interface ILocalDiagnosticsListener {
  /**
   * Shuts the listener down and releases the port. Safe to call repeatedly
   * and concurrently.
   */
  close(): Promise<void>;
}

/**
 * The runtime-owned factory for the local diagnostics listener, provided by
 * the RuntimePlugin under `CAPABILITIES.LOCAL_DIAGNOSTICS_LISTENER`.
 *
 * Deliberately narrow, because the application's own {@linkcode IHttpAdapter}
 * is stateful and cannot be reused or cloned for a second listener: this
 * factory permits ONE active listener, binds ONLY `127.0.0.1`, accepts no
 * hostname, adapter, or body-limit option, and returns a handle whose sole
 * operation is {@linkcode ILocalDiagnosticsListener.close}. It is the local
 * diagnostics transport, not a generic second HTTP server API.
 *
 * Implementations on runtimes without a supported local transport reject
 * every `listen` call with one fixed unsupported-transport error before any
 * bind is attempted.
 *
 * @example
 * ```typescript
 * const factory = ctx.services.get<ILocalDiagnosticsListenerFactory>(
 *   CAPABILITIES.LOCAL_DIAGNOSTICS_LISTENER,
 * );
 * const listener = await factory.listen({ port: 4919, handler });
 * await listener.close();
 * ```
 * @since 0.8.0
 */
export interface ILocalDiagnosticsListenerFactory {
  /**
   * Binds one IPv4 loopback listener.
   *
   * @param options - The port and the protocol handler to serve
   * @returns The active listener handle
   * @throws {Error} On an unsupported runtime, before any bind
   * @throws {Error} When the port is outside `1024`–`65535`
   * @throws {Error} When another listener is still active on this factory
   * @throws {Error} When the operating system refuses the bind (port conflict)
   */
  listen(options: LocalDiagnosticsListenerOptions): Promise<ILocalDiagnosticsListener>;
}
