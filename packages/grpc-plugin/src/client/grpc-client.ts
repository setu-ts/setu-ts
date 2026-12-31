/**
 * The calling side of the plugin (M139b §3.12). Internal — reached through
 * `GrpcService.client` and the exported `grpcClient()`.
 *
 * A client is Connect's own `createClient` over a delegating transport. Each
 * call picks the target's origin — fixed for a URL target, through service
 * discovery for a name — runs on a transport cached for that origin (one HTTP/2
 * session per origin), and reports its outcome back to discovery.
 *
 * @module
 */
import {
  UNPROCESSED_HEADER,
  UNPROCESSED_SHUTDOWN,
  describeValueKind,
  retryHintOf,
  optionChecks,
  traceHeaders,
  withDeadline,
  withHttpStatusHint,
  withRetryHint,
} from '@setu-ts/common';
import type {
  GrpcClientOptions,
  GrpcClientTlsOptions,
  GrpcServiceDefinition,
  IServiceDiscovery,
  ITelemetryService,
  RuntimePlatform,
  ServiceInstance,
} from '@setu-ts/common';

import { DEFAULT_READ_MAX_BYTES } from '../interfaces/index.ts';
import type { ClientTransportLike, ConnectRuntime } from '../interfaces/connect-runtime.ts';
import {
  contextValuesOf,
  type CallContextKey,
  type CallContextValues,
} from '../interfaces/context-values.ts';
import type { ConnectNodeModuleLike, Http2SessionLike } from './connect-node-loader.ts';
import {
  GRPC_CODE,
  callOutcome,
  isConnectFailure,
  isExcessiveLoadReset,
  isPreSendFault,
  isRefusedStream,
  retryableGrpcCode,
} from './call-outcome.ts';
import { GrpcExcessiveLoadError } from '../errors/grpc-errors.ts';
import { findPeerHeaderListLimitError, guardHeaderList } from './header-list-guard.ts';
import { replaceSilentConnections } from './silent-connection.ts';
import { TransportCalls } from './transport-calls.ts';

const checks = optionChecks('grpc-plugin');

const TRANSPORT_CALLS: CallContextKey<TransportCalls | undefined> = {
  id: Symbol('gRPC transport calls'),
  defaultValue: undefined,
};

/** Carries the attempt's call log while preserving caller-supplied context values. */
function attemptContext(values: unknown, calls: TransportCalls): CallContextValues {
  return contextValuesOf(TRANSPORT_CALLS, calls, values as CallContextValues | undefined);
}

/** The innermost interceptor: records each request that enters the transport. */
function watchTransport<
  Request extends { readonly contextValues: CallContextValues; readonly signal: AbortSignal },
  Result,
>(next: (request: Request) => Promise<Result>): (request: Request) => Promise<Result> {
  return (request) => {
    const calls = request.contextValues.get(TRANSPORT_CALLS);
    return calls === undefined ? next(request) : calls.watch(() => next(request), request.signal);
  };
}

/** Every option, resolved; one without a default stays absent. */
type ResolvedClientOptions = Required<
  Omit<GrpcClientOptions, 'timeoutMs' | 'pingIntervalMs' | 'tls'>
> &
  Pick<GrpcClientOptions, 'timeoutMs' | 'pingIntervalMs' | 'tls'>;

/**
 * The resolved options of ONE client, carrying the interceptor list its
 * plugin-wide and per-client options merged into, and the cache-key fragment
 * that list hashes to — both computed once, when the client is created, and
 * passed down so no attempt recomputes them.
 */
type ResolvedClient = ResolvedClientOptions & {
  readonly interceptorFragment: string;
  readonly tlsFragment: string;
};

/** The defaults §3.12 settles on. */
export const CLIENT_DEFAULTS: ResolvedClientOptions = {
  basePath: '',
  protocol: 'connect',
  httpVersion: '2',
  interceptors: [],
};

/**
 * The limit of a call that sets none, in milliseconds. Only for a call with
 * one answer: a stream may stay open for hours on purpose.
 */
export const DEFAULT_CALL_TIMEOUT_MS = 5000;

/** How often a call may ask discovery again for an instance other than the one that refused it. */
const OTHER_INSTANCE_TRIES = 4;

/** Every option there is, so that a misspelled one is refused. */
const CLIENT_OPTION_NAMES: ReadonlySet<string> = new Set([
  'basePath',
  'protocol',
  'httpVersion',
  'timeoutMs',
  'interceptors',
  'pingIntervalMs',
  'tls',
] satisfies (keyof GrpcClientOptions)[]);
const TLS_OPTION_NAMES: ReadonlySet<string> = new Set([
  'ca',
  'cert',
  'key',
  'serverName',
] satisfies (keyof GrpcClientTlsOptions)[]);

/**
 * How much one client HTTP/2 session may buffer, in megabytes (Node's
 * `maxSessionMemory`, default 10). Measured 2026-11-11: with sixteen 1 MB
 * replies in flight on one session, a client at the default reset streams
 * with `ENHANCE_YOUR_CALM`; the cap that bit was the client's, since HTTP/2
 * flow control already bounds what a client can make a server buffer. 64
 * holds sixteen replies at the plugin's 4 MiB `readMaxBytes`.
 */
export const CLIENT_MAX_SESSION_MEMORY_MB = 64;

/**
 * How many clients one service definition keeps cached; the least recently used
 * goes first. A target built from request data would otherwise add a client
 * per distinct value, forever.
 */
export const MAX_CLIENTS_PER_DEFINITION = 256;

/**
 * How long a client session may sit with no stream before connect-node closes
 * it (its default is 15 minutes). Under the server's 75 s idle bound, so the
 * client, which knows when it is about to send, closes first. It is what
 * closes an evicted session: never while a stream is on it.
 */
export const CLIENT_IDLE_TIMEOUT_MS = 60_000;

/** How many origins keep a transport (and session) before the oldest is forgotten. */
export const MAX_CLIENT_ORIGINS = 64;

/** Largest delay a runtime timer accepts. */
const MAX_TIMER_MS = 2_147_483_647;
const PROTOCOLS: ReadonlySet<string> = new Set(['connect', 'grpc', 'grpc-web']);
const HTTP_VERSIONS: ReadonlySet<string> = new Set(['2', '1.1']);
const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
/**
 * A service name: what a discovery backend names a service by (a DNS label,
 * a Consul or Kubernetes name). Anything else — a malformed URL, a path, a
 * query, whitespace or a control character — is refused before it can reach a
 * discovery query, an error message or a log.
 */
const SERVICE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/;

/**
 * Checks an interceptor list, so a misconfiguration fails where it is written.
 * Shared by the per-client option and the plugin's plugin-wide one.
 *
 * @param interceptors - The list to check
 * @param path - The option path to name in a refusal (`clientInterceptors`,
 *   `interceptors`, `interceptors[2]`)
 * @throws {TypeError} When the list is not an array or an element is not a
 *   function, naming the option path
 */
export function validateInterceptors(interceptors: readonly unknown[], path: string): void {
  if (!Array.isArray(interceptors)) {
    throw new TypeError(
      `${path} must be an array of interceptor functions, received ${JSON.stringify(interceptors)}`,
    );
  }
  for (const [index, interceptor] of interceptors.entries()) {
    if (typeof interceptor !== 'function') {
      throw new TypeError(`${path}[${index}] must be a function, received ${typeof interceptor}`);
    }
  }
}

/**
 * Checks client options, so a misconfiguration fails where it is written.
 *
 * @param options - The options
 * @param where - Who passed them, for the message
 * @throws {TypeError} Naming the first option out of range
 */
export function validateClientOptions(options: GrpcClientOptions, where: string): void {
  checks.required.object(where, options);
  refuseUnknown(options, CLIENT_OPTION_NAMES, where);
  const { basePath, protocol, httpVersion, timeoutMs, interceptors, pingIntervalMs, tls } = options;
  if (
    basePath !== undefined &&
    (typeof basePath !== 'string' ||
      (basePath !== '' &&
        basePath !== '/' &&
        (!basePath.startsWith('/') || basePath.endsWith('/'))))
  ) {
    throw new TypeError(
      `${where}: basePath must be '' or start with '/' and not end with one, received ${JSON.stringify(basePath)}`,
    );
  }
  if (protocol !== undefined && !PROTOCOLS.has(protocol)) {
    throw new TypeError(
      `${where}: protocol must be 'connect', 'grpc' or 'grpc-web', received ${JSON.stringify(protocol)}`,
    );
  }
  if (httpVersion !== undefined && !HTTP_VERSIONS.has(httpVersion)) {
    throw new TypeError(
      `${where}: httpVersion must be '2' or '1.1', received ${JSON.stringify(httpVersion)}`,
    );
  }
  if (
    timeoutMs !== undefined &&
    (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_TIMER_MS)
  ) {
    throw new TypeError(
      `${where}: timeoutMs must be an integer from 0 (no limit) to 2147483647, received ${String(timeoutMs)}`,
    );
  }
  if (
    pingIntervalMs !== undefined &&
    (!Number.isInteger(pingIntervalMs) || pingIntervalMs < 1000 || pingIntervalMs > MAX_TIMER_MS)
  ) {
    throw new TypeError(
      `${where}: pingIntervalMs must be an integer from 1000 to 2147483647, received ${String(pingIntervalMs)}`,
    );
  }
  if (pingIntervalMs !== undefined && httpVersion === '1.1') {
    throw new TypeError(`${where}: pingIntervalMs needs httpVersion '2'`);
  }
  if (tls !== undefined) validateTls(tls, `${where}: tls`);
  if (protocol === 'grpc' && httpVersion === '1.1') {
    throw new TypeError(`${where}: protocol 'grpc' needs httpVersion '2'`);
  }
  if (interceptors !== undefined) validateInterceptors(interceptors, `${where}: interceptors`);
}

/** Refuses a name that is no option, without its value. */
function refuseUnknown(options: object, known: ReadonlySet<string>, where: string): void {
  for (const name of Object.keys(options)) {
    if (!known.has(name)) {
      throw new TypeError(
        `${where}: ${JSON.stringify(name)} is not an option; use one of ${[...known].join(', ')}`,
      );
    }
  }
}

/** Checks the certificates. No message holds a value: one of them is a private key. */
function validateTls(tls: GrpcClientTlsOptions, where: string): void {
  checks.required.object(where, tls);
  refuseUnknown(tls, TLS_OPTION_NAMES, where);
  const isPem = (value: unknown): boolean =>
    (typeof value === 'string' && value !== '') ||
    (value instanceof Uint8Array && value.length > 0);
  const { ca, cert, key, serverName } = tls;
  const authorities: readonly unknown[] = ca === undefined ? [] : Array.isArray(ca) ? ca : [ca];
  if ((Array.isArray(ca) && ca.length === 0) || !authorities.every(isPem)) {
    throw new TypeError(`${where}.ca must be a PEM certificate, or a list of them`);
  }
  if ((cert === undefined) !== (key === undefined)) {
    throw new TypeError(`${where}: cert and key belong together; set both or neither`);
  }
  if (cert !== undefined && !(isPem(cert) && isPem(key))) {
    throw new TypeError(`${where}: cert and key must be PEM text or bytes`);
  }
  if (serverName !== undefined && (typeof serverName !== 'string' || serverName === '')) {
    throw new TypeError(`${where}.serverName must be the name in the server's certificate`);
  }
}

/** The certificates as Node's TLS options name them. */
function tlsNodeOptions(tls: GrpcClientTlsOptions | undefined): Record<string, unknown> {
  if (tls === undefined) return {};
  const { serverName, ...certificates } = definedOptions(tls) as GrpcClientTlsOptions;
  return { ...certificates, ...(serverName === undefined ? {} : { servername: serverName }) };
}

/**
 * The options that are set: a key present with `undefined` (from JavaScript, or
 * options built from optional configuration) would otherwise spread over the
 * default and pass validation, leaving no base path or no deadline.
 *
 * @param options - Per-target or per-call options
 * @returns A copy without `undefined` values
 */
function definedOptions<T extends object>(options: T | undefined): Partial<T> {
  return Object.fromEntries(
    Object.entries(options ?? {}).filter(([, value]) => value !== undefined),
  ) as Partial<T>;
}

/** The refusal for a URL target with a query or fragment; it never echoes the target. */
const QUERY_REFUSAL =
  'grpc client: a target URL must not carry a query or fragment; Connect never sends them';

/** The refusal for a target that is neither a URL nor a service name; never echoes it. */
const NAME_REFUSAL =
  "grpc client: a target must be an http(s) URL or a service name (letters, digits, '.', '_' and '-', at most 253)";

/** The refusal for a target carrying credentials; it never echoes the target. */
const USERINFO_REFUSAL =
  'grpc client: a target must not carry credentials (user:password@); send them as call headers';

/**
 * A URL target's base, or `undefined` for a service name.
 *
 * @param target - The target
 * @returns The origin plus any path, without a trailing slash
 * @throws {TypeError} For an empty target, a URL that is not `http(s)` or does
 *   not parse, a URL with a query or fragment, a target carrying credentials,
 *   or a name outside the service-name grammar; none of them echoes the target
 */
export function targetBase(target: string): string | undefined {
  if (typeof target !== 'string' || target === '') {
    throw new TypeError(
      `grpc client: target must be a URL or a service name; received ${describeValueKind(target)}`,
    );
  }
  // Credentials have no place in a target: connect-node would drop them, and
  // every error that names the target would carry them. Refused unechoed.
  if (!SCHEME.test(target)) {
    if (target.includes('@')) throw new TypeError(USERINFO_REFUSAL);
    if (!SERVICE_NAME.test(target)) throw new TypeError(NAME_REFUSAL);
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    // The parser's own error carries the input; this one does not.
    throw new TypeError('grpc client: the target URL does not parse');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new TypeError(`grpc client: target URL must be http or https, received ${url.protocol}`);
  }
  if (url.username !== '' || url.password !== '') throw new TypeError(USERINFO_REFUSAL);
  // A query or fragment is never sent (Connect builds each call's URL from the
  // base), so one there is a mistake at best and a token at worst. Neither
  // character can appear unencoded anywhere else in an http(s) URL.
  if (target.includes('?') || target.includes('#')) {
    throw new TypeError(QUERY_REFUSAL);
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

/**
 * An instance's origin, as the discovery plugin formats it (IPv6 bracketed).
 *
 * @param instance - The instance
 * @returns `scheme://host:port`
 */
export function instanceOrigin(instance: ServiceInstance): string {
  const scheme = instance.secure === true ? 'https' : 'http';
  const host = instance.host.includes(':') ? `[${instance.host}]` : instance.host;
  return `${scheme}://${host}:${instance.port}`;
}

/**
 * The target as an error names it. A URL target is named by its origin only:
 * its path is the application's, never echoed (a service name is not secret).
 */
function displayName(target: string, base: string | undefined): string {
  return base === undefined ? target : new URL(base).origin;
}

/** An unprocessed call, carrying the `Unavailable` error the caller will see. */
class RefusedStream {
  // A field, not a parameter property: the sources run through type stripping,
  // which accepts only erasable syntax.
  readonly error: Error;
  /** The instance that did not process it. */
  readonly instance: ServiceInstance | undefined;
  constructor(error: Error, instance: ServiceInstance | undefined) {
    this.error = error;
    this.instance = instance;
  }
}

/**
 * Internal observation seam for tests, passed in through
 * {@linkcode GrpcClientDeps.observe}. Nothing in the plugin reads it; it is
 * not exported from the package barrel.
 */
export interface GrpcClientObservation {
  /**
   * Counts one non-empty interceptor list hashed into a client cache-key
   * fragment — once per client, never per attempt.
   */
  readonly onFragmentComputed?: () => void;
  /**
   * Receives the per-interceptor-set transport cache size right after an
   * origin eviction's cleanup.
   */
  readonly onOriginEvicted?: (interceptedCacheSize: number) => void;
}

/** What a client needs from the plugin. */
export interface GrpcClientDeps {
  /** The Connect runtime: `createClient` and its errors. */
  readonly runtime: ConnectRuntime;
  /** Loads `@connectrpc/connect-node` on the first call. */
  readonly loadNode: () => Promise<ConnectNodeModuleLike>;
  /** Service discovery, resolved when used, or `undefined` when none is registered. */
  readonly discovery: () => IServiceDiscovery | undefined;
  /** Telemetry, resolved when used, or `undefined` when none is registered. */
  readonly telemetry: () => ITelemetryService | undefined;
  /**
   * The largest reply message a call accepts, in bytes: the plugin's
   * `readMaxBytes`. Absent, the 4 MiB default.
   */
  readonly readMaxBytes?: number;
  /** Per-target defaults from `GrpcPluginOptions.clients`. */
  readonly targets: Readonly<Record<string, GrpcClientOptions>>;
  /**
   * Plugin-wide client interceptors (`GrpcPluginOptions.clientInterceptors`),
   * applied before every client's own. Absent or empty: none.
   */
  readonly clientInterceptors?: readonly unknown[];
  /** Internal observation seam; absent: nothing observed. */
  readonly observe?: GrpcClientObservation;
  /** The runtime platform, when a runtime capability reports one. */
  readonly platform?: () => RuntimePlatform | undefined;
  /**
   * A monotonic clock in milliseconds, for what is left of a deadline. The
   * plugin passes the runtime's `hrtime`; absent, `performance.now`.
   */
  readonly clock?: () => number;
}

/**
 * Why a client is refused on Cloudflare Workers, measured on `workerd`
 * (2026-11-11): connect-node loads, but an HTTP/2 call rejects `Internal`
 * ("The http2.connect method is not implemented") and an HTTP/1.1 call hangs
 * until its deadline. Refused where it is asked for, with the alternatives.
 */
export const WORKERS_REFUSAL =
  "grpc client: not available on Cloudflare Workers — its transport, @connectrpc/connect-node, needs node:http2, which workerd does not implement; call the service with Connect's @connectrpc/connect-web transport, or through a service binding";

/** One cached transport and the session under it. */
interface OriginEntry {
  readonly transport: ClientTransportLike;
  readonly session: Http2SessionLike | undefined;
}

/**
 * The time limit of a call: its own, else the client's, else the default of a
 * call with one answer. Zero is Connect's "no limit".
 *
 * Connect reads a negative time as "no limit" too, but a handler that passes on
 * what is left of its caller's time gets one when that time is over: it ends the
 * call at once. A value that is no number counts as none given.
 *
 * @param timeoutMs - The call's own `timeoutMs`
 * @param configured - The client's `timeoutMs`
 * @param unary - Whether the call has one answer
 * @returns The value for the transport; `0` for none
 */
function limitOf(
  timeoutMs: number | undefined,
  configured: number | undefined,
  unary: boolean,
): number {
  if (typeof timeoutMs === 'number' && !Number.isNaN(timeoutMs)) {
    return timeoutMs < 0 ? 1 : timeoutMs;
  }
  return configured ?? (unary ? DEFAULT_CALL_TIMEOUT_MS : 0);
}

/** What a route answers when a call it made fails and it does not catch it. */
const ROUTE_STATUS: ReadonlyMap<number, { status: number; title: string; detail: string }> =
  new Map([
    [
      GRPC_CODE.Unavailable,
      {
        status: 503,
        title: 'Service Unavailable',
        detail: 'A service this request needs is unavailable.',
      },
    ],
    [
      GRPC_CODE.DeadlineExceeded,
      {
        status: 504,
        title: 'Gateway Timeout',
        detail: 'A service this request needs took too long to answer.',
      },
    ],
  ]);

/**
 * Picks an instance, one other than `refusedBy` where discovery offers one:
 * an instance that is shutting down refuses the second try as well.
 */
async function pickOther(
  discovery: IServiceDiscovery,
  target: string,
  refusedBy: ServiceInstance | undefined,
): Promise<ServiceInstance | null> {
  let picked = await discovery.pick(target);
  if (refusedBy === undefined) return picked;
  const refused = instanceOrigin(refusedBy);
  for (let tries = 1; tries < OTHER_INSTANCE_TRIES; tries++) {
    if (picked === null || instanceOrigin(picked) !== refused) return picked;
    picked = await discovery.pick(target);
  }
  return picked;
}

/** connect-node states in which a session holds no connection to close. */
const ENDED: ReadonlySet<string> = new Set(['closed', 'error']);

/**
 * Why a closed client refuses a call. `close()` is final — the sessions are
 * gone — so a refusal raised with this message is one no other attempt can
 * help, and the rejection carries `retryable: false`.
 */
const CLOSED_CLIENT_REFUSAL = 'the gRPC client is closed';

/**
 * Whether a non-wire Connect rejection is a fault the client itself knows is
 * final — one no other attempt can help: the excessive-load refusal (whose
 * message says the call was not resent), or a send-side caller fault
 * (`writeMaxBytes`, binary serialization, a refused header list — the faults
 * {@linkcode callOutcome} exempts from instance reporting). The closed-client
 * refusal is branded where it is thrown, not recognised here: a real
 * `ConnectError` carries the code in its `message` (`[unavailable] …`), so a
 * message match made after the fact would never fire. Every other non-wire
 * fault is left unmarked.
 *
 * @param error - The rejected call
 * @param code - The gRPC code the runtime reported for it
 * @returns Whether the rejection is known-final
 */
function isFinalClientFault(error: unknown, code: number): boolean {
  return isExcessiveLoadReset(error) || isPreSendFault(error, code);
}

/** A session's state; one whose `state()` throws reads as still connected. */
function stateOf(session: Http2SessionLike): string {
  try {
    return session.state();
  } catch {
    return 'open';
  }
}

/** Every client of one plugin instance, their transports and their sessions. */
export class GrpcClients {
  readonly #deps: GrpcClientDeps;
  readonly #clients = new WeakMap<object, Map<string, unknown>>();
  readonly #origins = new Map<string, OriginEntry>();
  /**
   * Transports built for one origin AND one interceptor list, keyed
   * `<origin key>\u0000<interceptor fragment>`. Interceptors cannot ride on
   * the shared per-origin transport — every client of the origin would run
   * them — so a client with interceptors gets its own transport over the
   * origin's one session (see {@linkcode GrpcClients.#transportFrom}). The
   * entries hold no session of their own, so eviction drops the transport
   * alone and `close()` has nothing extra to close.
   */
  readonly #intercepted = new Map<string, ClientTransportLike>();
  /**
   * Interceptor identity, for the client cache key: the first time a
   * function is seen in an interceptor list it takes the next serial number,
   * and the fragment is the sequence of those numbers. Two lists with the
   * same functions in the same order produce one fragment; two clients that
   * differ in interceptors never collide.
   */
  readonly #interceptorIds = new WeakMap<object, number>();
  #interceptorSerial = 0;
  readonly #tlsIds = new WeakMap<object, string>();
  readonly #tlsContents = new Map<string, string>();
  #tlsSerial = 0;
  /**
   * Evicted sessions, by when they were evicted (or last found still
   * connected). The client never closes one itself — a call may still be on
   * it — connect-node does, once it has been idle for
   * {@linkcode CLIENT_IDLE_TIMEOUT_MS}; `close()` closes whatever is left.
   */
  readonly #evicted = new Map<Http2SessionLike, number>();
  /** The connect-node import while it loads; then {@linkcode GrpcClients.#node}. */
  #loading: Promise<ConnectNodeModuleLike> | undefined;
  /** connect-node once loaded, so a call no longer waits on the import's promise. */
  #node: ConnectNodeModuleLike | undefined;
  #closed = false;

  constructor(deps: GrpcClientDeps) {
    // Checked here, once per clients set, so a directly-built GrpcClients (a
    // test, an embedder) refuses a bad plugin-wide list where the plugin
    // factory would have; `client()` then merges two validated arrays.
    if (deps.clientInterceptors !== undefined) {
      validateInterceptors(deps.clientInterceptors, 'grpc client: clientInterceptors');
    }
    this.#deps = deps;
  }

  /** How many origins hold a transport; for tests and the bound. */
  get originCount(): number {
    return this.#origins.size;
  }

  /**
   * The client for a service at a target, cached per options.
   *
   * @param definition - The service descriptor
   * @param target - A URL or a service name
   * @param options - Per-client overrides
   * @returns The Connect client
   */
  client(
    definition: GrpcServiceDefinition,
    target: string,
    options: GrpcClientOptions = {},
  ): unknown {
    if (this.#deps.platform?.() === 'cloudflare-workers') throw new TypeError(WORKERS_REFUSAL);
    const base = targetBase(target);
    if (base === undefined && this.#deps.discovery() === undefined) {
      throw new TypeError(
        `grpc client: "${target}" is a service name, but no service discovery is registered; register ServiceDiscoveryPlugin or pass a URL`,
      );
    }
    // Read before the merge, which would hide a null or a misspelled name.
    validateClientOptions(options, 'grpc client');
    const merged: ResolvedClientOptions = {
      ...CLIENT_DEFAULTS,
      ...definedOptions(this.#deps.targets[target]),
      ...definedOptions(options),
    };
    // The server writes the root as '/'; here it adds nothing to the origin.
    const resolved = merged.basePath === '/' ? { ...merged, basePath: '' } : merged;
    // Again as a whole: two entries can be right on their own and not together.
    validateClientOptions(resolved, 'grpc client');
    if (resolved.tls !== undefined && base?.startsWith('http:') === true) {
      throw new TypeError('grpc client: tls needs an https:// target');
    }
    // The plugin-wide interceptors run first, then this client's own; the
    // merged list is the client's, and its fragment is the cache key's.
    const interceptors = [...(this.#deps.clientInterceptors ?? []), ...resolved.interceptors];
    const interceptorFragment = this.#interceptorFragment(interceptors);
    const tlsFragment = this.#tlsFragment(resolved.tls);
    const key = [
      target,
      resolved.basePath,
      resolved.protocol,
      resolved.httpVersion,
      resolved.timeoutMs,
      resolved.pingIntervalMs,
      `${tlsFragment}${interceptorFragment}`,
    ].join('\u0000');
    let byKey = this.#clients.get(definition);
    if (byKey === undefined) {
      byKey = new Map();
      this.#clients.set(definition, byKey);
    }
    const cached = byKey.get(key);
    if (cached !== undefined) {
      // Least recently used last out: move a hit to the end.
      byKey.delete(key);
      byKey.set(key, cached);
      return cached;
    }
    const resolvedClient: ResolvedClient = {
      ...resolved,
      interceptors,
      interceptorFragment,
      tlsFragment,
    };
    const created = this.#deps.runtime.createClient(
      definition,
      this.#delegate(target, base, resolvedClient),
    );
    byKey.set(key, created);
    if (byKey.size > MAX_CLIENTS_PER_DEFINITION) {
      byKey.delete(byKey.keys().next().value as string);
    }
    return created;
  }

  /** Closes every session; later calls reject as `Unavailable`. */
  close(): void {
    this.#closed = true;
    for (const entry of this.#origins.values()) entry.session?.abort();
    for (const session of this.#evicted.keys()) session.abort();
    this.#origins.clear();
    this.#intercepted.clear();
    this.#evicted.clear();
  }

  #delegate(
    target: string,
    base: string | undefined,
    options: ResolvedClient,
  ): ClientTransportLike {
    return {
      // A unary call can be sent again: its input is one message. A streaming
      // call's input may already be consumed, so it is never retried.
      // The trace header is set on the call's own headers, not through a Connect
      // interceptor: an interceptor is one more async layer on every call, even
      // one with no active span to carry.
      unary: (method, signal, timeoutMs, header, input, contextValues) => {
        let traced: HeadersInit | undefined;
        try {
          traced = this.#withTraceparent(header);
        } catch (error) {
          // An invalid caller header is the caller's fault: refused before
          // any instance is picked, so it is never reported against one.
          return Promise.reject(error);
        }
        return this.#markRejection(
          this.#call(
            target,
            base,
            options,
            true,
            (transport, timeout, calls) =>
              transport.unary(
                method,
                signal,
                timeout,
                traced,
                input,
                calls === undefined ? contextValues : attemptContext(contextValues, calls),
              ),
            limitOf(timeoutMs, options.timeoutMs, true),
            signal,
          ),
          signal,
        );
      },
      stream: (method, signal, timeoutMs, header, input, contextValues) => {
        let traced: HeadersInit | undefined;
        try {
          traced = this.#withTraceparent(header);
        } catch (error) {
          // An invalid caller header is the caller's fault: refused before
          // any instance is picked, so it is never reported against one.
          return Promise.reject(error);
        }
        return this.#markRejection(
          this.#call(
            target,
            base,
            options,
            false,
            (transport, timeout, calls) =>
              transport.stream(
                method,
                signal,
                timeout,
                traced,
                input,
                calls === undefined ? contextValues : attemptContext(contextValues, calls),
              ),
            limitOf(timeoutMs, options.timeoutMs, false),
            signal,
          ),
          signal,
        );
      },
    };
  }

  /**
   * Marks the error a call rejects with with a retry hint, so a retry
   * predicate that reads the marker (`retryHintOf` in `@setu-ts/common`) can
   * answer without knowing the gRPC code table. Applied to the promise
   * `#call` returns, so it covers errors the client made itself
   * (`runtime.unavailable(...)`, `runtime.resourceExhausted(...)`) as well as
   * ones that came back over the wire.
   *
   * Only `Unavailable` says that trying again may help, so only it is marked
   * `retryable: true`; any other code may belong to a call whose work was
   * done. `Unavailable` and `DeadlineExceeded` also get the HTTP status a
   * route answers with when it does not catch them: 503 and 504.
   *
   * An error that carries a hint keeps it: the code that threw it decided. A
   * call its caller stopped is left alone, and so is an error with no gRPC
   * code. A frozen error cannot be marked; the call's own error is never lost
   * for that. An error raised in the middle of a stream is not marked: only
   * the call's own promise is seen here.
   */
  #markRejection(pending: Promise<unknown>, signal: AbortSignal | undefined): Promise<unknown> {
    const { runtime } = this.#deps;
    return pending.catch((error: unknown) => {
      // The caller stopped the call: nothing here decides a repeat.
      if (signal?.aborted) throw error;
      const code = runtime.errorCode(error);
      if (code === undefined) throw error;
      // Only a Connect error has a code, and it is an `Error`.
      const branded = error as Error;
      try {
        if (retryHintOf(error) === undefined) {
          withRetryHint(branded, {
            retryable: retryableGrpcCode(code) && !isFinalClientFault(error, code),
          });
        }
        const status = ROUTE_STATUS.get(code);
        if (status !== undefined) withHttpStatusHint(branded, status);
      } catch {
        // Frozen: rethrown as it is.
      }
      throw branded;
    });
  }

  /**
   * Runs one call, resending a unary call once when the peer guarantees it
   * was not processed (a refused stream or marked shutdown Unavailable), or
   * when no connection to it could be made. With interceptors, that must hold
   * for every transport call of the attempt.
   */
  async #call(
    target: string,
    base: string | undefined,
    options: ResolvedClient,
    unary: boolean,
    run: (
      transport: ClientTransportLike,
      timeoutMs: number,
      calls?: TransportCalls,
    ) => Promise<unknown>,
    timeoutMs: number,
    signal: AbortSignal | undefined,
  ): Promise<unknown> {
    const now = this.#deps.clock ?? (() => performance.now());
    const started = now();
    try {
      return await this.#attempt(
        target,
        base,
        options,
        unary,
        (transport, calls) => run(transport, timeoutMs, calls),
        signal,
      );
    } catch (error) {
      if (!(error instanceof RefusedStream)) throw error;
      // The retry gets what is left of the call's deadline, never a fresh one;
      // with nothing left, the refusal is the answer.
      // A call with no deadline is retried with none.
      const deadline = timeoutMs <= 0 ? undefined : timeoutMs;
      const remaining = deadline === undefined ? undefined : deadline - Math.ceil(now() - started);
      if (!unary || signal?.aborted || (remaining !== undefined && remaining <= 0))
        throw error.error;
      // Bound each setup wait by the same original budget. The abandoned pick
      // may settle later, but only the race's result can reach the transport.
      const setup = <T>(pending: Promise<T>): Promise<T> => {
        const left = deadline === undefined ? undefined : deadline - Math.ceil(now() - started);
        return withDeadline(
          async (bound) => {
            const stopped = signal === undefined ? bound : AbortSignal.any([bound, signal]);
            let onAbort!: () => void;
            const cancelled = new Promise<never>((_, reject) => {
              onAbort = () => reject(error);
              if (stopped.aborted || (left !== undefined && left <= 0)) onAbort();
              else stopped.addEventListener('abort', onAbort, { once: true });
            });
            try {
              return await Promise.race([cancelled, pending]);
            } finally {
              stopped.removeEventListener('abort', onAbort);
            }
          },
          // A per-call timeout Connect passes unchecked (NaN, Infinity, above the timer range)
          // leaves the setup wait unbounded rather than failing the resend.
          {
            timeoutMs:
              left !== undefined && Number.isFinite(left) && left <= MAX_TIMER_MS
                ? Math.max(0, left)
                : 0,
            onTimeout: () => error.error,
          },
        );
      };
      let sent = false;
      return this.#attempt(
        target,
        base,
        options,
        unary,
        (transport, calls) => {
          const left = deadline === undefined ? undefined : deadline - Math.ceil(now() - started);
          // Return the refusal as an unsent sentinel: #attempt must record no outcome.
          if (signal?.aborted || (left !== undefined && left <= 0)) return Promise.resolve(error);
          sent = true;
          return run(transport, left ?? timeoutMs, calls);
        },
        signal,
        setup,
        error.instance,
      ).then(
        (result) => {
          if (result instanceof RefusedStream) throw result.error;
          return result;
        },
        (again: unknown) => {
          if (!sent && (signal?.aborted || (deadline !== undefined && now() - started >= deadline)))
            throw error.error;
          throw again instanceof RefusedStream ? again.error : again;
        },
      );
    }
  }

  async #attempt(
    target: string,
    base: string | undefined,
    options: ResolvedClient,
    unary: boolean,
    run: (transport: ClientTransportLike, calls?: TransportCalls) => Promise<unknown>,
    signal: AbortSignal | undefined,
    setup?: <T>(pending: Promise<T>) => Promise<T>,
    refusedBy?: ServiceInstance,
  ): Promise<unknown> {
    const { runtime } = this.#deps;
    // `close()` is final — the sessions are gone — so the refusal carries its
    // `retryable: false` FROM BIRTH. It cannot be recognised later: a real
    // `ConnectError` prefixes its message with the code, so no message made
    // after the fact matches the plain text.
    if (this.#closed)
      throw withRetryHint(runtime.unavailable(CLOSED_CLIENT_REFUSAL), { retryable: false });
    let origin = base;
    let instance: ServiceInstance | undefined;
    let discovery: IServiceDiscovery | undefined;
    if (origin === undefined) {
      discovery = this.#deps.discovery();
      if (discovery === undefined) {
        throw runtime.unavailable(`no service discovery to resolve "${target}"`);
      }
      // A backend that fails (and has nothing cached) is an unreachable
      // dependency, reported the way every other one is: Unavailable.
      const picked = pickOther(discovery, target, refusedBy).catch((cause: unknown) => {
        throw runtime.unavailable(`could not resolve "${target}"`, cause);
      });
      instance = (await (setup === undefined ? picked : setup(picked))) ?? undefined;
      if (instance === undefined) {
        throw runtime.unavailable(`no instance of "${target}" is available`);
      }
      // With certificates set, a call must not leave in plain text because an
      // instance was registered without its scheme.
      origin = instanceOrigin(options.tls === undefined ? instance : { ...instance, secure: true });
    }
    const pending = this.#transport(`${origin}${options.basePath}`, options);
    const transport =
      setup !== undefined
        ? await setup(Promise.resolve(pending))
        : pending instanceof Promise
          ? await pending
          : pending;
    // Without interceptors the attempt is one transport call, so its own error
    // says all there is to know, and the call gains no extra layer.
    const calls =
      options.interceptors.length === 0
        ? undefined
        : new TransportCalls((error) => this.#unprocessed(error) !== undefined);
    try {
      const result = await run(transport, calls);
      if (calls?.reached !== false && !(result instanceof RefusedStream))
        this.#report(discovery, instance, 'success');
      return result;
    } catch (error) {
      if (calls?.reached === false) throw error;
      const outcome = callOutcome(error, signal, runtime.isWireError);
      if (outcome !== undefined) this.#report(discovery, instance, outcome);
      if (!signal?.aborted && !runtime.isWireError(error) && isExcessiveLoadReset(error)) {
        // This client's behaviour looked excessive (to the server, or to its own
        // session's memory cap): the caller's to change, so neither counted against the instance nor sent again.
        const calm = new GrpcExcessiveLoadError(error);
        throw runtime.resourceExhausted(calm.message, calm);
      }
      const unprocessed = signal?.aborted ? undefined : this.#unprocessed(error);
      // An interceptor's own error is a unary call's answer, whatever caused it.
      if (unprocessed === undefined || (unary && calls?.raised(error) === false)) throw error;
      // Unary only: a streaming call also rejects with the error of the caller's
      // own input, whose failed connection to a database looks the same.
      if (unprocessed === 'unreached' && !unary) throw error;
      const failure =
        unprocessed === 'unreached'
          ? runtime.unavailable(
              `could not connect to "${displayName(target, base)}"`,
              (error as Error).cause ?? error,
            )
          : runtime.isUnavailable(error)
            ? (error as Error)
            : runtime.unavailable(
                findPeerHeaderListLimitError(error)?.message ??
                  `"${displayName(target, base)}" refused the call before processing it`,
                error,
              );
      // One request an interceptor made may have run on a server although another
      // was refused, so the attempt is sent again only when none did.
      if (calls?.unprocessed(error) === false) throw failure;
      // Only a unary call's first attempt is sent again.
      if (unary && setup === undefined) calls?.seal(failure);
      throw new RefusedStream(failure, instance);
    }
  }

  /**
   * How a call's error proves that no server processed it: `'unreached'` when
   * no connection was made; `'refused'` when the server refused the stream, the
   * client stopped it first (after `GOAWAY`, or over a small advertised header
   * limit), or the answer carried the shutdown marker; `undefined` when nothing
   * proves it.
   */
  #unprocessed(error: unknown): 'unreached' | 'refused' | undefined {
    const { runtime } = this.#deps;
    if (!runtime.isWireError(error) && isConnectFailure(error)) return 'unreached';
    if (
      isRefusedStream(error) ||
      (runtime.isUnavailable(error) &&
        runtime.errorMetadata(error)?.get(UNPROCESSED_HEADER) === UNPROCESSED_SHUTDOWN)
    ) {
      return 'refused';
    }
    return undefined;
  }

  /** Reports an outcome; a failing report never changes the call's. */
  #report(
    discovery: IServiceDiscovery | undefined,
    instance: ServiceInstance | undefined,
    outcome: 'success' | 'failure',
  ): void {
    if (discovery === undefined || instance === undefined) return;
    try {
      discovery.report(instance, outcome);
    } catch {
      // Discovery's bookkeeping is advisory; the call already has its answer.
    }
  }

  /** The transport for an origin: synchronous once connect-node has loaded. */
  #transport(
    url: string,
    options: ResolvedClient,
  ): ClientTransportLike | Promise<ClientTransportLike> {
    if (this.#node !== undefined) return this.#transportFrom(this.#node, url, options);
    return (this.#loading ??= this.#deps.loadNode()).then((node) => {
      this.#node = node;
      return this.#transportFrom(node, url, options);
    });
  }

  #transportFrom(
    node: ConnectNodeModuleLike,
    url: string,
    options: ResolvedClient,
  ): ClientTransportLike {
    // Closed while discovery picked: open no session the close cannot reach.
    // The refusal is branded where it is thrown, for the same reason as
    // `#attempt`'s: a real `ConnectError` message carries the code prefix.
    if (this.#closed)
      throw withRetryHint(this.#deps.runtime.unavailable(CLOSED_CLIENT_REFUSAL), {
        retryable: false,
      });
    const key = `${options.protocol}|${options.httpVersion}|${options.pingIntervalMs ?? ''}|${options.tlsFragment}|${url}`;
    const hit = this.#origins.get(key);
    if (hit !== undefined) {
      // Least recently used last out: move a hit to the end.
      this.#origins.delete(key);
      this.#origins.set(key, hit);
    }
    const session =
      hit?.session ??
      (options.httpVersion === '2'
        ? new node.Http2SessionManager(
            url,
            {
              idleConnectionTimeoutMs: CLIENT_IDLE_TIMEOUT_MS,
              ...(options.pingIntervalMs === undefined
                ? {}
                : { pingIntervalMs: options.pingIntervalMs }),
            },
            {
              maxSessionMemory: CLIENT_MAX_SESSION_MEMORY_MB,
              ...tlsNodeOptions(options.tls),
            },
          )
        : undefined);
    // The shared transport: what a client with no interceptors rides, so the
    // origin keeps one transport and one session however many clients it has.
    let shared = hit?.transport;
    if (shared === undefined) {
      if (session !== undefined) {
        guardHeaderList(session);
        replaceSilentConnections(session, () =>
          this.#deps.runtime.unavailable('the connection stopped answering'),
        );
      }
      shared = this.#transportOf(node, url, options, undefined, session);
      this.#origins.set(key, { transport: shared, session });
      if (this.#origins.size > MAX_CLIENT_ORIGINS) {
        const [oldestKey, oldest] = this.#origins.entries().next().value as [string, OriginEntry];
        this.#origins.delete(oldestKey);
        if (oldest.session !== undefined) this.#evict(oldest.session);
        // The EVICTED origin's per-client transports ride its evicted
        // session; drop them so no new client lands on it. The origin being
        // inserted keeps its own entries.
        for (const intercepted of this.#intercepted.keys()) {
          if (intercepted.startsWith(`${oldestKey}\u0000`)) this.#intercepted.delete(intercepted);
        }
        this.#deps.observe?.onOriginEvicted?.(this.#intercepted.size);
      }
    }
    const { interceptors, interceptorFragment } = options;
    if (interceptors.length === 0) return shared;
    // This client's own transport, over the origin's one session: connect-node
    // takes the session back as `sessionManager`, so the origin keeps one
    // HTTP/2 session while no client ever runs another's interceptors. The
    // fragment arrived from `client()`: no per-attempt recomputation.
    const perClientKey = `${key}\u0000${interceptorFragment}`;
    const cached = this.#intercepted.get(perClientKey);
    if (cached !== undefined) {
      // Least recently used last out: move a hit to the end.
      this.#intercepted.delete(perClientKey);
      this.#intercepted.set(perClientKey, cached);
      return cached;
    }
    const transport = this.#transportOf(node, url, options, interceptors, session);
    this.#intercepted.set(perClientKey, transport);
    if (this.#intercepted.size > MAX_CLIENT_ORIGINS) {
      const [oldest] = this.#intercepted.keys();
      this.#intercepted.delete(oldest);
    }
    return transport;
  }

  /**
   * Builds one connect-node transport for `url`: with `interceptors` for a
   * client that has them, without for the origin's shared one. Both pass the
   * origin's session as `sessionManager`, so one HTTP/2 session serves every
   * transport of the origin.
   */
  #transportOf(
    node: ConnectNodeModuleLike,
    url: string,
    options: ResolvedClientOptions,
    interceptors: readonly unknown[] | undefined,
    session: Http2SessionLike | undefined,
  ): ClientTransportLike {
    const transportOptions: Record<string, unknown> = {
      baseUrl: url,
      httpVersion: options.httpVersion,
      useBinaryFormat: true,
      // connect-node's own default is 4 GiB; bound replies as requests are.
      readMaxBytes: this.#deps.readMaxBytes ?? DEFAULT_READ_MAX_BYTES,
      ...(session === undefined
        ? options.tls === undefined
          ? {}
          : { nodeOptions: tlsNodeOptions(options.tls) }
        : { sessionManager: session }),
      ...(interceptors === undefined || interceptors.length === 0
        ? {}
        : { interceptors: [...interceptors, watchTransport] }),
    };
    return options.protocol === 'grpc'
      ? node.createGrpcTransport(transportOptions)
      : options.protocol === 'grpc-web'
        ? node.createGrpcWebTransport(transportOptions)
        : node.createConnectTransport(transportOptions);
  }

  /**
   * The cache-key fragment for an interceptor list: one serial number per
   * function, in list order. Identity is the FUNCTIONS by reference — two
   * arrays holding the same functions in the same order share the fragment,
   * and a different function anywhere changes it.
   */
  #interceptorFragment(interceptors: readonly unknown[]): string {
    if (interceptors.length === 0) return '';
    this.#deps.observe?.onFragmentComputed?.();
    const parts = interceptors.map((interceptor) => {
      // `validateInterceptors` ran on this list, so every element is a
      // function — a valid WeakMap key.
      const fn = interceptor as object;
      let id = this.#interceptorIds.get(fn);
      if (id === undefined) {
        id = ++this.#interceptorSerial;
        this.#interceptorIds.set(fn, id);
      }
      return String(id);
    });
    return `\u0000${parts.join('\u0002')}`;
  }

  /**
   * The cache-key fragment for certificates: a number per distinct content.
   * By content, so that options written inline at each call share one
   * connection, and a renewed certificate opens a new one.
   */
  #tlsFragment(tls: GrpcClientTlsOptions | undefined): string {
    if (tls === undefined) return '';
    const known = this.#tlsIds.get(tls);
    if (known !== undefined) return known;
    const content = JSON.stringify([tls.ca, tls.cert, tls.key, tls.serverName], (_, value) =>
      value instanceof Uint8Array ? [...value] : (value as unknown),
    );
    let id = this.#tlsContents.get(content);
    if (id === undefined) {
      id = String(++this.#tlsSerial);
      this.#tlsContents.set(content, id);
      if (this.#tlsContents.size > MAX_CLIENT_ORIGINS) {
        this.#tlsContents.delete(this.#tlsContents.keys().next().value as string);
      }
    }
    this.#tlsIds.set(tls, id);
    return id;
  }

  /**
   * Forgets an evicted session without closing it: a call may still be on it,
   * and connect-node closes it once idle. An entry is looked at only once
   * {@linkcode CLIENT_IDLE_TIMEOUT_MS} has passed since it was evicted: a
   * session reads `closed` both once connect-node has closed it and before it
   * has first connected — a call that looked it up while connect-node loaded
   * may connect it after its eviction — and only the first is safe to drop.
   * By then any connection it opened has either closed on its idle timer or
   * still has a stream; one still connected is looked at again a bound later.
   * The scan stops at the first entry too young to look at, so each entry
   * costs one look per bound, not one per eviction. A clock that is not a
   * finite, forward-moving reading keeps every entry rather than dropping
   * them, and a `state()` that throws reads as still connected.
   */
  #evict(session: Http2SessionLike): void {
    const now = (this.#deps.clock ?? (() => performance.now()))();
    this.#evicted.set(session, now);
    for (const [evicted, at] of this.#evicted) {
      if (!(now - at >= CLIENT_IDLE_TIMEOUT_MS)) break;
      this.#evicted.delete(evicted);
      // Still connected: to the back, looked at again a bound from now.
      if (!ENDED.has(stateOf(evicted))) this.#evicted.set(evicted, now);
    }
  }

  /**
   * The call's headers with the active span's `traceparent` — and the active
   * telemetry context's allowlisted `baggage` — added, unless they
   * already carry one. Headers given in any form other than a `Headers`
   * instance are built here, so an invalid name or value throws before the
   * call picks an instance (Connect would otherwise throw it inside the call,
   * where it would be reported against the instance). A `Headers` instance
   * with nothing to add is passed through unchanged.
   *
   * @throws {TypeError} When a header name or value is invalid
   */
  #withTraceparent(header: HeadersInit | undefined): HeadersInit | undefined {
    const propagation = this.#traceHeaders();
    if (propagation === null) {
      return header === undefined || header instanceof Headers ? header : new Headers(header);
    }
    const headers = new Headers(header);
    for (const [name, value] of Object.entries(propagation)) {
      if (!headers.has(name)) headers.set(name, value);
    }
    return headers;
  }

  /**
   * The propagation headers for the active span — `traceparent` (and
   * `tracestate`) beside the allowlisted `baggage`, through `common`'s
   * `traceHeaders` — or `null` when there is nothing to propagate.
   */
  #traceHeaders(): Record<string, string> | null {
    try {
      const telemetry = this.#deps.telemetry();
      const active = telemetry?.activeSpanContext?.();
      if (active === undefined) return null;
      const baggage = telemetry?.activeBaggage?.();
      return traceHeaders(
        active,
        baggage !== undefined && Object.keys(baggage).length > 0 ? baggage : undefined,
      );
    } catch {
      // Telemetry must not fail a call it only annotates.
      return null;
    }
  }
}
