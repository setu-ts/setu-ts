/**
 * Application — the kernel entry point. Orchestrates plugin registration,
 * environment validation, middleware pipeline compilation, and request
 * handling with lifecycle hooks.
 *
 * @module
 */
import { UNPROCESSED_HEADER, UNPROCESSED_SHUTDOWN, guardLogger } from '@setu-ts/common';
import {
  CAPABILITIES,
  describeError,
  describeValueKind,
  ERROR_RESPONDER_STATE_KEY,
  ERROR_TYPE_BASE,
  errorResponderOf,
  isClientAbort,
  isPromiseLike,
  isWebSocketUpgradeRequest,
  optionChecks,
  requestOriginOf,
  respondWithError,
  fallbackErrorHint,
  httpStatusHintOf,
  maskUrlUserinfo,
  fallbackErrorStatus,
  requestErrorFields,
  setUpgradeIntent,
  upgradeIntentOf,
  appendVary,
} from '@setu-ts/common';
import type {
  DispatchOptions,
  CliCommandHandler,
  DecoratorHandler,
  EnvVarSpec,
  HealthIndicatorFn,
  HttpMethod,
  HealthIndicatorOptions,
  IApplication,
  IConfig,
  IContainer,
  IDiagnosticsSource,
  IErrorResponder,
  IHttpAdapter,
  ILogger,
  IMetadataStore,
  IMiddlewareApi,
  IPlugin,
  IPluginContext,
  IRequest,
  IRequestContext,
  IRouterApi,
  IRuntimeServices,
  IResponseSchemaService,
  ITelemetryService,
  IWebSocketService,
  MetricConfig,
  RouteDefinition,
  MiddlewareFunction,
  RouteMiddlewareGroups,
  StartOptions,
  WebSocketUpgradeDecision,
} from '@setu-ts/common';
import type { IGrpcService, RpcCall, RpcReply, RpcTransport } from '@setu-ts/common';

import { MiddlewarePipeline } from '../pipeline/middleware-pipeline.ts';
import { executeChain } from '../pipeline/execute-chain.ts';
import type { ChainObserver } from '../pipeline/execute-chain.ts';
import { findUnsatisfiedConsumers, resolvePluginOrder } from '../registry/plugin-resolver.ts';
import { ServiceRegistry } from '../registry/service-registry.ts';
import { Router } from '../router/router.ts';
import type { RouteEntry, RouteMatchResult } from '../router/router.ts';
import { isPathDecodable } from '../router/route-matcher.ts';
import { resolveVersioning, versionFromAccept, versionFromHeader } from '../router/versioning.ts';
import { warnUnreachableRoutes } from '../router/unreachable-routes.ts';
import type { ResolvedVersioning, VersioningStrategy } from '../router/versioning.ts';
import { prepareRouteResponseSchemas } from './response-schemas.ts';
import { LifecycleManager } from '../lifecycle/lifecycle-manager.ts';
import { createRequestContext } from '../context/request-context.ts';
import { keepAlive, runDeferred, wrapDeferredStream } from '../context/deferred.ts';
import type { StallWatch } from '../context/deferred.ts';
import type { RequestContextHandle } from '../context/request-context.ts';
import { DispatchedRequest } from './dispatched-request.ts';
import { StartCancelledError } from './start-cancelled-error.ts';
import { guardEmptyChunks } from '../context/stream-guard.ts';
import { coerceInjectBody, InjectedRequest } from './inject-body.ts';
import { ResponseBuilder } from '../context/response.ts';
import { DiagnosticsCollector } from '../diagnostics/collector.ts';
import { compileLabelAllowlists } from '../diagnostics/projection.ts';
import type {
  KernelDiagnosticsLabelOptions,
  KernelDiagnosticsOptions,
} from '../diagnostics/projection.ts';
import type {
  DiagnosticsBatch,
  DiagnosticsEventOutcome,
  DiagnosticsSnapshot,
} from '@setu-ts/common';

export type { KernelDiagnosticsLabelOptions, KernelDiagnosticsOptions };

const checks = optionChecks('kernel');

/** The largest port a listener can bind. */
const MAX_PORT = 65_535;

/** The metric kinds `ctx.metrics.register` accepts. */
const METRIC_TYPES = ['counter', 'gauge', 'histogram', 'summary'] as const;

/** The start options as `start()` accepted them. */
interface ResolvedStartOptions {
  readonly port?: number;
  readonly hostname?: string;
  readonly drainTimeoutMs: number;
  readonly hookTimeoutMs: number;
}

/**
 * The early route match the kernel makes when some route declares a body-size
 * limit, so the bound is on the request before hooks and global middleware run.
 * Carries the version and method it was made under, so dispatch can reuse it
 * when neither changed and match again when a middleware altered the version.
 */
interface BodyLimitMatch {
  readonly version: string | undefined;
  readonly method: HttpMethod;
  readonly result: RouteMatchResult | null;
}

/**
 * The body-size limit a match carries: the entry's `maxBodyBytes`, or
 * `undefined` on no match, a version mismatch, or a route without a limit.
 *
 * @param result - The router's match, or `null`
 * @returns The route's limit, or `undefined`
 */
function bodyLimitOf(result: RouteMatchResult | null): number | undefined {
  return result?.entry?.maxBodyBytes;
}

/**
 * Reads the start options once. Each is checked before any plugin runs, so a
 * wrong value is refused by name and a retry with a corrected value works.
 *
 * @param options - The options given to `start()`
 * @returns The port and hostname to listen on, when given, and the stop bounds
 * @throws {TypeError} When a member has the wrong type, or `drainTimeoutMs` or
 *   `hookTimeoutMs` is outside its range
 * @throws {RangeError} When `port` is outside its range
 */
function resolveStartOptions(options?: StartOptions): ResolvedStartOptions {
  checks.object('options', options);
  const port = checks.number('port', options?.port, {
    min: 0,
    max: MAX_PORT,
    integer: true,
  });
  const hostname = checks.text('hostname', options?.hostname);
  return {
    ...(port === undefined ? {} : { port }),
    ...(hostname === undefined ? {} : { hostname }),
    drainTimeoutMs: resolveShutdownTimeout(
      'drainTimeoutMs',
      options?.drainTimeoutMs,
      DEFAULT_DRAIN_TIMEOUT_MS,
    ),
    hookTimeoutMs: resolveShutdownTimeout(
      'hookTimeoutMs',
      options?.hookTimeoutMs,
      DEFAULT_HOOK_TIMEOUT_MS,
    ),
  };
}

/**
 * Reads a specification's `default`: a string is taken as written, an empty
 * one included; a number must be finite and a boolean must be a boolean.
 *
 * @param key - The variable's name, for the messages
 * @param value - The default as declared
 * @returns The checked default
 * @throws {TypeError} When the default is none of the three
 * @throws {RangeError} When a numeric default is not finite
 */
function envDefault(key: string, value: unknown): string | number | boolean | undefined {
  if (value === undefined || typeof value === 'string') return value;
  if (typeof value === 'boolean') return checks.required.boolean(`${key}.default`, value);
  if (typeof value === 'number') return checks.required.number(`${key}.default`, value);
  throw new TypeError(
    `kernel: '${key}.default' must be a string, a number or a boolean; received ` +
      `${describeValueKind(value)}.`,
  );
}

/**
 * Reads one environment variable specification: `required` is a boolean,
 * `type` one of the three listed words, and `default` a string (an empty one
 * included), a finite number or a boolean.
 *
 * @param key - The variable's name, for the messages
 * @param spec - The specification as declared
 * @returns The checked specification
 * @throws {TypeError} When a member has the wrong type
 * @throws {RangeError} When a numeric `default` is not finite
 */
function resolveEnvSpec(key: string, spec: EnvVarSpec): EnvVarSpec {
  checks.required.object(key, spec);
  const required = checks.boolean(`${key}.required`, spec.required);
  const type = checks.oneOf(`${key}.type`, spec.type, ['string', 'number', 'boolean']);
  const defaultValue = envDefault(key, spec.default);
  return {
    ...(required === undefined ? {} : { required }),
    ...(type === undefined ? {} : { type }),
    ...(defaultValue === undefined ? {} : { default: defaultValue }),
  };
}

/**
 * Kernel-internal handle on an application's diagnostics collector.
 *
 * `IApplication.diagnostics` deliberately hands out a frozen two-method facade,
 * so the collector's writer surface is unreachable from a plugin — which is the
 * point, since `IPluginContext.app` gives every plugin the application. Kernel
 * tests still need the real object to drive its `safeObserve` boundary, so it
 * lives here: a module-scoped `WeakMap` that is NOT on the package barrel and
 * that a plugin cannot enumerate off the instance the way a symbol property
 * could. The `ServiceRegistry.peekResolved` precedent — an internal seam whose
 * absence from the public surface is the whole design.
 *
 * @internal
 */
const COLLECTORS = new WeakMap<IApplication, DiagnosticsCollector>();

/**
 * Returns an application's diagnostics collector, or `undefined` when
 * diagnostics were not enabled.
 *
 * @param app - The application to look up
 * @returns The collector, or `undefined`
 * @internal Kernel-internal; never exported from `src/index.ts`.
 */
export function collectorOf(app: IApplication): DiagnosticsCollector | undefined {
  return COLLECTORS.get(app);
}

/** Drain bound when `start()` names none. */
const DEFAULT_DRAIN_TIMEOUT_MS = 10_000;
/** Per-hook bound when `start()` names none. */
const DEFAULT_HOOK_TIMEOUT_MS = 30_000;
/** Largest shutdown bound a runtime timer can honour. */
const MAX_SHUTDOWN_TIMEOUT_MS = 2_147_483_647;
/** Interval between drain polls. */
const DRAIN_POLL_MS = 50;

/**
 * Validates a shutdown timeout in `StartOptions`.
 *
 * @param name - The option name
 * @param value - The supplied option
 * @param defaultMs - The bound when omitted
 * @returns The bound to use
 * @throws {TypeError} When it is not a whole number from 0 to 2 147 483 647
 */
function resolveShutdownTimeout(name: string, value: unknown, defaultMs: number): number {
  if (value === undefined) return defaultMs;
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > MAX_SHUTDOWN_TIMEOUT_MS
  ) {
    throw new TypeError(
      `start(): ${name} must be a whole number of milliseconds from 0 to ${MAX_SHUTDOWN_TIMEOUT_MS}.`,
    );
  }
  return value;
}

/** Options for {@linkcode createApplication}. */
export interface ApplicationOptions {
  /** Plugins to pre-register before {@linkcode IApplication.start}. */
  plugins?: IPlugin[];
  /**
   * Explicit kernel diagnostics activation. An omitted option leaves
   * {@linkcode IApplication.diagnostics} absent and creates no collector,
   * metadata mirror, ring buffer, or timer anywhere in the kernel; supplying
   * an object (even `{}`) enables collection. Malformed label allowlists
   * reject construction — the one diagnostics failure that may.
   *
   * @since 0.8.0
   */
  diagnostics?: KernelDiagnosticsOptions;
  /**
   * How the application resolves a route's API version.
   *
   * Omitted, routes are keyed by method and path exactly as before. A
   * `'header'` or `'media-type'` strategy lets one method and path answer
   * several `RouteDefinition.version` values, and answers `400` when the
   * request names an unsupported version (or none, with no default).
   *
   * @since 0.14.0
   */
  versioning?: VersioningStrategy;
  /**
   * Send the request's id as the `X-Request-Id` header of every answer, so
   * that a client's report leads to its log lines. A header the application
   * set itself is kept.
   *
   * @default true
   * @since 0.15.0
   */
  requestIdHeader?: boolean;
}

/**
 * Inject request shape for {@linkcode IKernelApplication.inject}.
 *
 * @since 0.1.0
 */
export interface InjectRequest {
  /** Socket peer to carry into `IRequest.ip`; omitted by default. */
  ip?: string;
  /** HTTP method. */
  method: string;
  /** Full request URL. */
  url: string;
  /**
   * Request headers. `host` and, with a body, `content-length` are added from
   * the request when they are missing, as a client sends them.
   */
  headers?: Record<string, string> | Headers;
  /**
   * Abort signal exposed through `ctx.signal` and `ctx.request.raw.signal`.
   * @since 0.14.0
   */
  signal?: AbortSignal;
  /**
   * Request body. Carried VERBATIM for every byte-ish shape, but the
   * content-type default differs between them: a `Uint8Array` and an
   * `ArrayBuffer` get NONE, since only the caller knows whether those bytes
   * are multipart, JSON, or an image, while a `Blob` DECLARES its own and
   * contributes a non-empty `.type` as the default — matching the platform,
   * whose `new Request(url, { body: blob })` sets the header from it and omits
   * it when the blob has none. A `URLSearchParams` is serialised with its own
   * `toString()` and defaults the content type to
   * `application/x-www-form-urlencoded`; a plain object is JSON-serialised and
   * defaults to `application/json`; a bare `string` is carried as-is and
   * defaults to `text/plain;charset=UTF-8`, as in a web `Request`.
   * An explicitly supplied content type always wins, and the default is
   * written onto a COPY of `headers`, so a `Headers` instance reused across
   * two injected requests is never mutated.
   *
   * Any other shape — an array, a `Date`, a class instance, a number — is
   * REFUSED with a `TypeError` naming the received type, rather than silently
   * JSON-stringified as before (which turned a `Uint8Array` into
   * `{"0":97,…}` and every other non-string into `{}`).
   *
   * The last arm is deliberately `Record<string, unknown>`, not `object`:
   * `object` admits arrays, `Date`s, streams and every class instance, so the
   * union would go on accepting exactly the values that used to silently
   * JSON-coerce.
   */
  body?: string | Uint8Array | ArrayBuffer | Blob | URLSearchParams | Record<string, unknown>;
}

/**
 * Inject response shape returned by {@linkcode IKernelApplication.inject}.
 *
 * @since 0.1.0
 */
export interface InjectResponse {
  /** Response status code. */
  readonly statusCode: number;
  /** Response headers. */
  readonly headers: Headers;
  /**
   * Raw response body as text. A byte body (from `response.send(bytes)`) is
   * UTF-8 decoded; `null` only when the response genuinely has no body, as for
   * a `HEAD` request and a 204, 205 or 304. Read a file from `bytes`.
   */
  readonly body: string | null;
  /**
   * The response body as it was sent; empty when there is none.
   *
   * @since 0.15.0
   */
  readonly bytes: Uint8Array;
  /**
   * Parses the response body as JSON.
   *
   * @throws {Error} If the response has no body
   * @throws {SyntaxError} If the body is not valid JSON
   */
  json<T>(): T;
}

/** Kernel application extends IApplication with inject() capability. */
export interface IKernelApplication extends IApplication {
  /**
   * Synthesizes an incoming request and runs it through the full pipeline
   * without requiring a listening server.
   *
   * @param request - The synthetic request
   * @returns The inject response
   */
  inject(request: InjectRequest): Promise<InjectResponse>;
  /**
   * Removes a pending plugin by name before the application starts.
   *
   * Plugins do not run until `start()`, so removing one here means its
   * `register()` — and any eager side effect inside it, such as a database
   * adapter's `connect()` — never happens at all. That is the one thing
   * overriding a capability cannot do: an override replaces what consumers
   * resolve, after the real plugin has already run.
   *
   * Removing a plugin another plugin declares in `dependencies` is not
   * refused here; `start()` reports it — naming the dependent plugin and the unsatisfied
   * capability, though not the removed plugin's own name when the two differ
   * (`database-plugin` provides `database`).
   *
   * Removes **every** pending plugin carrying the name, not the first. Two may
   * share one — the kernel refuses duplicates at `start()`, not at `register()`
   * — and dropping one would leave the other running while the caller was told
   * the name was gone.
   *
   * @param name - The plugin's `name`, as declared on `IPlugin`
   * @returns `true` when at least one plugin was removed, `false` when none carried that name
   * @throws {Error} If startup has begun — including after a `start()` that
   * FAILED, since the plugins that ran before the failure cannot be un-run
   * @example
   * ```typescript
   * const app = createApp();            // the project's own composition root
   * app.unregister('database');         // the real adapter never connects
   * await app.start();
   * ```
   * @since 0.6.0
   */
  unregister(name: string): boolean;
  /**
   * Reports whether a plugin carrying this name is pending.
   *
   * A pure read — it neither resolves nor constructs anything. It exists so a
   * caller applying several exclusions can validate the whole set BEFORE
   * removing any of them: `unregister` mutates immediately, so removing as you
   * go leaves earlier exclusions applied when a later name turns out to be
   * misspelled, handing a caller that catches the error a silently altered
   * application.
   *
   * Answers against the registered plugin list, which startup does NOT clear — so
   * after `start()` it still reports `true` for a plugin that has already run.
   * Its purpose is pre-`start()` validation, and `unregister` throws once any
   * plugin has registered, so a later answer is not actionable either way.
   *
   * @param name - The plugin's `name`, as declared on `IPlugin`
   * @returns `true` when at least one pending plugin carries that name
   * @since 0.6.0
   */
  hasPlugin(name: string): boolean;
}

// ---------------------------------------------------------------------------
// Application class (internal — not exported from index)
// ---------------------------------------------------------------------------

/**
 * The error of a request that ran to completion without an answer. It names the
 * route pattern, which holds no user input, or the request path when no route
 * matched. `cause` is what the handler rejected with, when nobody awaited it.
 */
class UnansweredRequestError extends Error {
  constructor(ctx: IRequestContext, cause?: unknown) {
    super(
      `${ctx.request.method} ${ctx.route ?? ctx.request.path} ended without an answer. If a middleware calls next(), it must await or ` +
        `return it; a handler or middleware that answers must call a response method. ` +
        `For an empty answer call ctx.response.send().`,
      cause === undefined ? undefined : { cause },
    );
    this.name = 'UnansweredRequestError';
  }
}

class Application implements IKernelApplication {
  readonly #registry = new ServiceRegistry();
  readonly #pipeline = new MiddlewarePipeline();
  #registeringPlugin: string | undefined;
  /** Plugins whose `register()` has completed, for a lookup's explanation. */
  readonly #finishedPlugins = new Set<IPlugin>();
  readonly #router: Router;
  #hasResponseShapers = false;
  readonly #versioning: ResolvedVersioning;
  readonly #lifecycle = new LifecycleManager();
  readonly #plugins: IPlugin[] = [];
  readonly #envSpecs: {
    name: string;
    spec: Readonly<Record<string, EnvVarSpec>>;
  }[] = [];
  #started = false;
  /**
   * Whether any plugin has begun registering. Unlike {@linkcode #started} this is
   * never reset: plugins that already ran cannot be un-run. `start()` rolls
   * `#started` back on failure, but only a failure BEFORE this flag is set can be
   * corrected and retried — once a plugin's `register()` has run, its services,
   * hooks, routes and middleware (and any side effect outside the kernel) survive
   * the rollback, so `start()` reads this to refuse a retry by name rather than
   * failing on the leftover state. `unregister` reads it so it can never report
   * having removed a plugin whose `register()` has already executed.
   *
   * Set inside the registration loop rather than on entry to `#runStartup`,
   * because plugin RESOLUTION can fail before anything runs — and correcting
   * that failure by removing the offending plugin is exactly what `unregister`
   * is for.
   */
  #registrationStarted = false;
  /** The plugins in registration order, once `start()` has resolved them. */
  #ordered: readonly IPlugin[] = [];
  #serverHandle: unknown = null;
  #inFlight = 0;
  #stopping = false;
  /** Cached in-flight/completed shutdown, so stop() runs its side effects once. */
  #stopPromise: Promise<void> | null = null;
  /** The running `start()`, while it runs; `stop()` cancels it instead of stopping. */
  #startPromise: Promise<void> | null = null;
  /** Rejects the running start's awaited steps with {@linkcode StartCancelledError}. */
  #cancelStart: (() => void) | null = null;
  /** Settles (rejecting) when `stop()` cancels the running start. */
  #startCancelled: Promise<never> | null = null;
  #cancelled = false;
  /** Set while a start that already failed runs its stopping, shutdown and close hooks. */
  #startFailing = false;
  /** Created on first read of `ctx.signal`, so an unread signal costs nothing. */
  #startAbort: AbortController | undefined;
  /** Removes the kernel's fatal-error observer; set while subscribed. */
  #unsubscribeFatal: (() => void) | undefined;
  /** The drain bound `start()` accepted, read by `stop()`. */
  #drainTimeoutMs = DEFAULT_DRAIN_TIMEOUT_MS;
  readonly #requestIdHeader: boolean;
  #hookTimeoutMs = DEFAULT_HOOK_TIMEOUT_MS;
  /** Set once startup passed its last cancellation check; a stop then shuts down normally. */
  #startCommitted = false;
  /** Requests whose streamed RPC reply holds the shutdown drain until it ends. */
  readonly #rpcStreams = new WeakSet<IRequestContext>();
  /** Clears each pending stream-cancel stall timer; `stop()` runs them all. */
  readonly #stallTimers = new Set<() => void>();
  /** Set once `stop()` has cleared the stall timers: an abort after it sets no timer. */
  #stallTimersClosed = false;
  /**
   * The kernel diagnostics collector — `undefined` unless the application was
   * created with `diagnostics` explicitly enabled. Every read of this field
   * gates instrumentation, so the disabled path performs no additional work.
   */
  readonly #collector: DiagnosticsCollector | undefined;
  /**
   * The frozen read-only facade `diagnostics` hands out. The collector itself
   * is NEVER exposed: it carries the writer surface (`markClosed`,
   * `markStartupFailed`, `safeObserve`, every `observe*`), and `ctx.app` gives
   * every plugin the application, so returning the collector put those methods
   * one cast away from any plugin in the process. Reproduced before fixing: a
   * plugin calling `markClosed(false)` through that cast left the reader
   * permanently `closed` with empty topology while the application went on
   * serving — the contract's "never a writer" broken with no error anywhere.
   */
  readonly #diagnostics: IDiagnosticsSource | undefined;

  constructor(options?: ApplicationOptions) {
    this.#versioning = resolveVersioning(options?.versioning);
    this.#requestIdHeader = checks.boolean('requestIdHeader', options?.requestIdHeader) ?? true;
    this.#router = new Router(() => this.#registeringPlugin, this.#versioning);
    const diagnostics = options?.diagnostics;
    // Bound so `fetch` survives being passed around as a bare function. The
    // Workers entry this framework documents is `export default { fetch:
    // app.fetch }`, and Cloudflare invokes it as `exported.fetch(request, …)`,
    // so `this` is the exported object: unbound, the `#registry` read below
    // threw "Cannot read private member" and every request answered 500.
    // Measured on workerd. Hono binds its `app.fetch` for the same reason.
    this.fetch = this.fetch.bind(this);
    this.#registry.setMissExplanation((token) => this.#explainMissingCapability(token));
    if (diagnostics === undefined) {
      return;
    }
    // Construction is the ONLY place option validation may reject: malformed
    // label allowlists throw here, value-free, before any collection exists.
    const collector = new DiagnosticsCollector(compileLabelAllowlists(diagnostics));
    this.#collector = collector;
    // Frozen so the facade cannot be re-pointed either: a consumer holding it
    // can reach exactly the two contract methods and nothing else.
    COLLECTORS.set(this, collector);
    this.#diagnostics = Object.freeze({
      snapshot: (): DiagnosticsSnapshot => collector.snapshot(),
      read: (after: number, limit?: number): DiagnosticsBatch => collector.read(after, limit),
    });
    collector.safeObserve('topology', () => {
      this.#lifecycle.setLifecycleObserver({
        clock: () => collector.monotonicMs(),
        onHook: (observation) => {
          collector.observeLifecycleHook(observation);
        },
      });
    });
    // Diagnostics sinks, installed beside (never instead of) the logging
    // observer registered at startup. They are installed HERE, at
    // construction, and NOT in `#runStartup()`: a route or a capability
    // registered between `createApplication()` and `start()` is registered
    // before startup runs, and a sink attached later cannot see it. That is
    // not an edge case — a CLI-scaffolded project's `createApp()` registers
    // its routes exactly there, through the generated
    // `registerGeneratedRoutes(app.router, …)` setup call and the hello-world
    // route, so the snapshot showed NO routes at all for the default template
    // while the application served them.
    //
    // Composition-time registrations carry no owner, because no plugin's
    // `register()` is running: `#registeringPlugin` is `undefined` and the
    // node is recorded without an `owns` edge. That is the honest answer —
    // the application registered it, not a plugin.
    this.#registry.setDiagnosticsSink((event) => {
      collector.safeObserve('topology', () => {
        collector.capabilityRegistrationObserved(event, this.#registeringPlugin);
        // The runtime capability's OWN registration is the diagnostics
        // epoch: origin and instance UUID start there — the earliest moment
        // they can honestly exist — so every later observation carries
        // timings while earlier ones stay null.
        if (event.token === CAPABILITIES.RUNTIME && event.kind !== 'unregister') {
          const runtime = this.#registry.peekResolved<IRuntimeServices>(CAPABILITIES.RUNTIME);
          if (runtime !== undefined) {
            collector.initializeRuntime(runtime, () =>
              this.#registry.peekResolved<ITelemetryService>(CAPABILITIES.TELEMETRY),
            );
          }
        }
      });
    });
    this.#router.setDiagnosticsSink((event) => {
      collector.safeObserve('topology', () => {
        collector.routeRegistered(event);
      });
    });
  }

  /**
   * The read-only diagnostics reader when diagnostics are enabled; `undefined`
   * — never a stub — when they are not. This member is the consumer's whole
   * access path: pull-only reads, never a registry token, never a writer.
   *
   * Returns a frozen two-method facade rather than the collector, so "never a
   * writer" holds at RUNTIME and not only in the type — see
   * {@linkcode Application.#diagnostics}.
   * @since 0.8.0
   */
  get diagnostics(): IDiagnosticsSource | undefined {
    return this.#diagnostics;
  }
  /**
   * The application's resolved error responder, read from the compiled
   * pipeline's `errorHandler` brand at startup (M70f re-review, findings 1 & 2).
   *
   * `errorHandler` publishes its responder into `ctx.state` per request, but
   * three kernel sites run BEFORE any middleware: the shutdown-drain `503`,
   * the malformed-request `400`, and the request-lifecycle hooks. Those sites
   * cannot read `ctx.state` (no context yet, or the context is fresh), so the
   * kernel seeds the SAME resolved responder into their state from this cache.
   * `undefined` when no `errorHandler` is registered, in which case every site
   * keeps the byte-identical no-handler fallback.
   */
  #errorResponder: IErrorResponder | undefined = undefined;

  get services() {
    return this.#registry;
  }

  get middleware(): IMiddlewareApi {
    return this.#pipeline;
  }

  get router(): IRouterApi {
    return this.#router;
  }

  register(plugin: IPlugin): IApplication {
    if (this.#started) {
      throw new Error('Cannot register plugins after the application has started.');
    }
    // Checked here, where the plugin is received, so `options.plugins` and
    // later `register()` calls refuse the same values before anything is kept.
    // A function that carries a `register` method works and stays accepted.
    if (typeof plugin !== 'function' || !('register' in plugin)) {
      checks.required.object('plugin', plugin);
    }
    checks.number('priority', plugin.priority);
    // A plugin without a `register` method can never run: refuse it here, at
    // registration, rather than at `start()`. Reading the member reaches an
    // inherited one, so a class instance keeps working.
    checks.required.func('plugin.register', plugin.register);
    this.#plugins.push(plugin);
    return this;
  }

  hasPlugin(name: string): boolean {
    return this.#plugins.some((plugin) => plugin.name === name);
  }

  unregister(name: string): boolean {
    // `#registrationStarted`, not `#started`: a FAILED `start()` rolls `#started`
    // back, but the plugins that ran before the failure have already run — their `register()` executed and
    // their services are in the registry. Removing one from the pending list
    // then could not deliver what this method promises, and returning `true`
    // would report a removal that did not happen.
    if (this.#registrationStarted) {
      throw new Error(
        'Cannot unregister plugins once startup has begun. Plugins that already ' +
          'registered cannot be un-run, so build a fresh application instead.',
      );
    }
    // Removes EVERY match, not the first. Two pending plugins may share a name
    // — `assertUniqueNames` refuses that at `start()`, not at `register()` — and
    // removing one would leave the other running while the caller was told the
    // name was dropped. It also converts that loud startup failure into a
    // silently-running plugin, since the duplicate is gone by the time the
    // resolver looks.
    const before = this.#plugins.length;
    for (let index = this.#plugins.length - 1; index >= 0; index--) {
      if (this.#plugins[index]?.name === name) {
        this.#plugins.splice(index, 1);
      }
    }
    return this.#plugins.length !== before;
  }

  /**
   * Explains a lookup the registry could not satisfy, in the cases where
   * the generic advice ("register a plugin that provides it") is wrong:
   *
   * - **Before any plugin has registered.** Plugins register their
   *   capabilities during `start()`, so a lookup at module scope, or anywhere
   *   before `start()`, finds nothing even when the plugin is listed.
   * - **During a plugin's `register()`, for a token a later plugin provides.**
   *   The provider has not run yet; declaring the dependency orders it first.
   * - **After the `register()` of the plugin that lists the token.** That plugin
   *   did not register what it promises.
   *
   * Anything else keeps the generic advice: the capability really is absent.
   *
   * @param token - The token the lookup missed
   * @returns The explanation, or `undefined` for the generic advice
   */
  #explainMissingCapability(token: string): string | undefined {
    if (!this.#registrationStarted) {
      return (
        'The application has not started: plugins register their capabilities during ' +
        'start(), so a lookup before then finds nothing. Resolve it inside a route handler or ' +
        'a lifecycle hook, or after `await app.start()`.'
      );
    }
    const silent = this.#ordered.find(
      (plugin) => this.#finishedPlugins.has(plugin) && plugin.provides?.includes(token) === true,
    );
    if (silent !== undefined) {
      return `Plugin '${silent.name}' lists '${token}' in provides but has not registered it.`;
    }
    const current = this.#registeringPlugin;
    if (current === undefined) {
      return undefined;
    }
    const position = this.#ordered.findIndex((plugin) => plugin.name === current);
    const provider = this.#ordered
      .slice(position + 1)
      .find((plugin) => plugin.provides?.includes(token) === true);
    if (provider === undefined) {
      return undefined;
    }
    // Every plugin implicitly depends on the runtime provider, so a dependency
    // edge from it to a later plugin would be a cycle, not a fix.
    if (this.#ordered[position]?.provides?.includes(CAPABILITIES.RUNTIME) === true) {
      return (
        `Plugin '${provider.name}' provides it, but registers after '${current}', which ` +
        `provides the runtime and so always registers first. Resolve '${token}' in a lifecycle ` +
        `hook such as onInit instead of during register().`
      );
    }
    return (
      `Plugin '${provider.name}' provides it, but registers after '${current}'. Add ` +
      `'${token}' to the dependencies (or optionalDependencies) of '${current}' so it ` +
      `registers first.`
    );
  }

  async start(options?: StartOptions): Promise<void> {
    if (this.#started) {
      throw new Error('Application has already been started.');
    }
    // A failed start is retryable only if it failed before any plugin ran
    // `register()` (plugin resolution: a missing runtime provider, an
    // unsatisfied dependency, a cycle). After that, every plugin that ran left
    // its services in a registry that may already be sealed, its lifecycle
    // hooks, its routes and its middleware behind — and possibly a resource its
    // `onClose` did not release. A second attempt would re-run `register()`
    // against that state and fail on it (`Capability 'runtime' is already
    // registered`), so refuse by name instead of pretending it can be undone.
    if (this.#registrationStarted) {
      throw new Error(
        'Cannot retry start() after plugins have registered: a previous start() failed ' +
          'after plugin registration began, and plugins that already ran cannot be un-run. ' +
          'Create a new application instead.',
      );
    }
    // Refused before any plugin runs, so a wrong value is retryable.
    const startOptions = resolveStartOptions(options);
    this.#drainTimeoutMs = startOptions.drainTimeoutMs;
    this.#hookTimeoutMs = startOptions.hookTimeoutMs;
    // Mark as started up-front so plugins cannot register more plugins during
    // startup, but roll it back if any startup step throws (see the catch
    // below) so a start that failed before any plugin registered can be
    // corrected and retried; later failures are refused above.
    this.#started = true;
    this.#cancelled = false;
    this.#startCommitted = false;
    // The state of an earlier attempt must not reach this one: a close phase
    // it began would route a hook registered during this attempt's unwinding
    // to the detached late-close path instead of the phase this attempt runs.
    this.#lifecycle.beginStart();
    this.#startCancelled = new Promise<never>((_resolve, reject) => {
      this.#cancelStart = () => reject(new StartCancelledError());
    });
    // Never an unhandled rejection: every awaited step races it, and a start
    // that finishes first leaves it pending forever.
    this.#startCancelled.catch(() => undefined);
    // Tracked before any plugin code runs: a plugin that calls `stop()`
    // synchronously from `register()` must find a start to cancel.
    const starting = Promise.resolve().then(() => this.#start(startOptions));
    this.#startPromise = starting;
    await starting;
  }

  async #start(options: ResolvedStartOptions): Promise<void> {
    try {
      await this.#runStartup(options);
      // Startup fully completed (including listen): the application serves.
      this.#collector?.markRunning();
    } catch (error) {
      if (!this.#cancelled) this.#startFailing = true;
      // Plugins may have started work and connected resources before the step
      // that failed. `stop()` does nothing after a failed start, so the hooks
      // registered so far run here, in the order of a normal stop: work finishes
      // before the resources it uses close. The caller gets the startup failure;
      // a failing hook never replaces it or holds back the next phase.
      const report = (failure: unknown): void =>
        this.#logSafely('warn', 'A hook failed after a failed start', {
          error: describeError(failure),
        });
      await this.#lifecycle.runStopping().catch(report);
      await this.#lifecycle.runShutdown().catch(report);
      await this.#lifecycle.runClose().catch(report);
      this.#unsubscribeFatalErrors();
      this.#started = false;
      // Terminal failure state: retained node/edge/event buffers are cleared
      // inside, while the original error below is preserved untouched.
      this.#collector?.markStartupFailed();
      throw error;
    } finally {
      this.#startPromise = null;
      this.#cancelStart = null;
      this.#startFailing = false;
    }
  }

  /**
   * Races one awaited startup step against cancellation, so a plugin hook that
   * never settles cannot hold `stop()`. The abandoned step's own rejection is
   * swallowed: the start has already failed with the cancellation.
   *
   * @param step - The step being awaited
   * @returns What the step resolved to
   * @throws {StartCancelledError} When `stop()` cancelled the start first
   */
  #raceStart<T>(step: Promise<T>): Promise<T> {
    const cancelled = this.#startCancelled;
    if (cancelled === null) return step;
    step.catch(() => undefined);
    // Checked first: a step that has already resolved would otherwise win
    // the race against a cancellation that came before it was awaited.
    if (this.#cancelled) return cancelled;
    // Re-checked after the race: a step can settle first while a `stop()`
    // reached through a promise chain lands before this continuation runs.
    return Promise.race([step, cancelled]).then((value) => (this.#cancelled ? cancelled : value));
  }

  /**
   * Throws the start's cancellation when `stop()` has already been called.
   * Synchronous, and called at each point where startup resumes after an
   * await and would otherwise run further steps (the next plugin's
   * `register`, environment checks, compile, seal, `setHandler`, `listen`),
   * so no yield opens a gap. A bind that resolved before a late cancel is
   * closed after the `listen` await.
   *
   * @throws {StartCancelledError} When the start was cancelled
   */
  #continueStart(): void {
    if (this.#cancelled) throw new StartCancelledError();
  }

  /**
   * Cancels the running start for `stop()`: aborts `ctx.signal`, rejects the
   * awaited step, and puts the lifecycle into its post-cancellation mode
   * before `start()`'s own catch runs the close hooks.
   */
  #cancelRunningStart(): void {
    this.#cancelled = true;
    this.#startAbort?.abort(new StartCancelledError());
    this.#lifecycle.cancelRegistrations((hook) => {
      void Promise.resolve()
        .then(hook)
        .catch((error: unknown) => {
          this.#logSafely('warn', 'Close hook registered after a cancelled start failed', {
            error: describeError(error),
          });
        });
    });
    this.#logSafely('warn', 'Startup cancelled');
    this.#cancelStart?.();
  }

  /** The signal plugins see as `ctx.signal`, created on first read. */
  #startSignal(): AbortSignal {
    if (this.#startAbort === undefined) {
      this.#startAbort = new AbortController();
      if (this.#cancelled) this.#startAbort.abort(new StartCancelledError());
    }
    return this.#startAbort.signal;
  }

  /** Subscribes the fatal-error log once the runtime capability resolves. */
  #subscribeFatalErrors(): void {
    if (this.#unsubscribeFatal !== undefined || !this.#registry.has(CAPABILITIES.RUNTIME)) return;
    const runtime = this.#registry.get<IRuntimeServices>(CAPABILITIES.RUNTIME);
    this.#unsubscribeFatal = runtime.onFatalError?.((error, origin) => {
      this.#logSafely('fatal', 'Process failed', { origin, error: describeError(error) });
    });
  }

  /** Removes the fatal-error log, if subscribed. */
  #unsubscribeFatalErrors(): void {
    const unsubscribe = this.#unsubscribeFatal;
    this.#unsubscribeFatal = undefined;
    try {
      unsubscribe?.();
    } catch {
      // A broken runtime unsubscribe must not change a stop or a failed start.
    }
  }

  /**
   * Writes one kernel line through the registered logger. A missing or
   * itself-broken logger degrades silently: no safe channel remains without
   * violating the no-console rule, and logging must never change the outcome
   * it reports.
   *
   * @param level - Log level
   * @param message - Fixed message
   * @param metadata - Structured fields
   */
  #logSafely(
    level: 'info' | 'warn' | 'error' | 'fatal',
    message: string,
    metadata?: Record<string, unknown>,
  ): void {
    try {
      if (!this.#registry.has(CAPABILITIES.LOGGER)) return;
      guardLogger(this.#registry.get<ILogger>(CAPABILITIES.LOGGER))[level](message, metadata);
    } catch {
      // See above.
    }
  }

  async #runStartup(options: ResolvedStartOptions): Promise<void> {
    this.#collector?.markStarting();
    // 1. Resolve plugin order — throws without runtime provider
    const resolveOperation = this.#collector?.beginOperation();
    let ordered;
    try {
      ordered = resolvePluginOrder(this.#plugins);
      this.#ordered = ordered;
    } catch (error) {
      if (resolveOperation !== undefined) {
        this.#collector?.observeLifecycleEvent(resolveOperation, 'resolve', null, 'error');
      }
      throw error;
    }
    if (resolveOperation !== undefined) {
      this.#collector?.observeLifecycleEvent(resolveOperation, 'resolve', null, 'ok');
    }

    // The optional getters (config/logger/metadata/container) and the
    // mandatory runtime are resolved lazily via a Proxy. Runtime is fetched
    // on first access so the runtime-providing plugin (which registers
    // first) can populate CAPABILITIES.RUNTIME before any other plugin
    // touches ctx.runtime. Arrow functions below capture `this` lexically.
    const registry = this.#registry;
    const envSpecs = this.#envSpecs;
    const registrationOwner = (): string | undefined => this.#registeringPlugin;
    registry.setObserver((kind, token) => {
      this.#reportRegistryMutation(kind, token, this.#registeringPlugin);
    });
    // The diagnostics SINKS are installed in the constructor (see there);
    // this local is the startup path's own handle on the collector.
    const collector = this.#collector;
    // Name of the plugin whose `register()` is currently running — read by
    // `environment.validate` to attribute each env-var declaration. `undefined`
    // outside the registration loop (e.g. a `validate` call from a lifecycle
    // hook), which the fallback message covers.
    const base: Omit<
      IPluginContext,
      'config' | 'logger' | 'metadata' | 'container' | 'runtime' | 'lifecycle'
    > = {
      services: registry,
      middleware: this.#pipeline,
      router: this.#router,
      health: {
        register(
          name: string,
          indicator: HealthIndicatorFn,
          options?: HealthIndicatorOptions,
        ): void {
          checks.object('options', options);
          const readiness = checks.boolean('readiness', options?.readiness);
          registry.register(
            CAPABILITIES.HEALTH_INDICATOR,
            {
              name: checks.required.text('name', name),
              check: checks.required.func('indicator', indicator),
              ...(readiness === undefined ? {} : { readiness }),
            },
            { multi: true },
          );
        },
      },
      metrics: {
        register(name: string, config: MetricConfig): void {
          checks.required.object('config', config);
          checks.required.oneOf('config.type', config.type, METRIC_TYPES);
          checks.textList('config.labels', config.labels);
          checks.numberList('config.buckets', config.buckets, { min: 0, infinity: true });
          registry.register(
            CAPABILITIES.METRIC_REGISTRATION,
            { name: checks.required.text('name', name), config },
            { multi: true },
          );
        },
      },
      openapi: {
        addSchema(name: string, schema: unknown): void {
          registry.register(
            CAPABILITIES.OPENAPI_SCHEMA,
            { name: checks.required.text('name', name), schema },
            { multi: true },
          );
        },
      },
      decorators: {
        register(name: string, handler: DecoratorHandler): void {
          registry.register(
            CAPABILITIES.DECORATOR_HANDLER,
            {
              name: checks.required.text('name', name),
              handler: checks.required.func('handler', handler),
            },
            { multi: true },
          );
        },
      },
      cli: {
        register(name: string, handler: CliCommandHandler): void {
          registry.register(
            CAPABILITIES.CLI_COMMAND,
            {
              name: checks.required.text('name', name),
              handler: checks.required.func('handler', handler),
            },
            { multi: true },
          );
        },
      },
      environment: {
        validate(spec: Readonly<Record<string, EnvVarSpec>>): void {
          // Each specification is checked as it is declared, before it is kept.
          // Attribute the declaration to the plugin currently registering, so a
          // violation message names the plugin that asked for the variable.
          // The registration cursor is shared by every plugin context.
          const given = checks.required.record('spec', spec);
          // Without a prototype, every name is a plain key.
          const checked: Record<string, EnvVarSpec> = Object.create(null);
          for (const key of Object.keys(given)) {
            checked[key] = resolveEnvSpec(key, given[key]);
          }
          envSpecs.push({
            name: registrationOwner() ?? 'the application',
            spec: Object.freeze(checked),
          });
        },
      },
      app: this,
    };

    const lazyGetters: Record<string, () => object> = {
      signal: () => this.#startSignal(),
      runtime: () => registry.get<IRuntimeServices>(CAPABILITIES.RUNTIME),
      config: () => registry.get<IConfig>(CAPABILITIES.CONFIG),
      logger: () => guardLogger(registry.get<ILogger>(CAPABILITIES.LOGGER)),
      metadata: () => registry.get<IMetadataStore>(CAPABILITIES.METADATA_STORE),
      container: () => registry.get<IContainer>(CAPABILITIES.DI_CONTAINER),
    };
    const lazyAvailable: Record<string, () => boolean> = {
      signal: () => true,
      runtime: () => registry.has(CAPABILITIES.RUNTIME),
      config: () => registry.has(CAPABILITIES.CONFIG),
      logger: () => registry.has(CAPABILITIES.LOGGER),
      metadata: () => registry.has(CAPABILITIES.METADATA_STORE),
      container: () => registry.has(CAPABILITIES.DI_CONTAINER),
    };

    const contextTraps: ProxyHandler<Record<string, unknown>> = {
      get(target, prop: string, receiver) {
        if (prop in lazyGetters) {
          return lazyAvailable[prop]() ? lazyGetters[prop]() : undefined;
        }
        return Reflect.get(target, prop, receiver);
      },
      has(target, prop: string) {
        if (prop in lazyGetters) {
          return lazyAvailable[prop]();
        }
        return Reflect.has(target, prop);
      },
      ownKeys(target) {
        const keys = Reflect.ownKeys(target);
        for (const k of Object.keys(lazyGetters)) {
          if (lazyAvailable[k]() && !keys.includes(k)) {
            keys.push(k);
          }
        }
        return keys;
      },
      getOwnPropertyDescriptor(target, prop: string) {
        if (prop in lazyGetters) {
          if (!lazyAvailable[prop]()) {
            return undefined;
          }
          return {
            enumerable: true,
            configurable: true,
            writable: false,
            value: lazyGetters[prop](),
          };
        }
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
    };

    // 3. Register each plugin in resolved order, then run the onRegister
    //    hooks it just added — these run "during the owning plugin's
    //    registration" (after that plugin, before the next), distinct from
    //    the onInit hooks that run once all plugins have registered.
    try {
      for (const plugin of ordered) {
        // Set here, not at the top of `#runStartup`: `resolvePluginOrder` above
        // can throw (an unsatisfied dependency, a cycle, no runtime provider)
        // before any plugin has run, and that is the most correctable startup
        // failure there is — gating `unregister` on it would refuse to let the
        // caller remove the plugin that caused it.
        this.#registrationStarted = true;
        this.#registeringPlugin = plugin.name;
        // Capture the plugin at its registration boundary: node plus DECLARED
        // edges, before `register()` runs and while the owner attribution is
        // unambiguous. Labels are projected through the allowlists here.
        const pluginNodeId = collector?.pluginRegistered({
          name: plugin.name,
          version: plugin.version,
          provides: plugin.provides ?? [],
          requires: plugin.dependencies ?? [],
          optionalDependencies: plugin.optionalDependencies ?? [],
          consumes: plugin.consumes ?? [],
        });
        // The next plugin's register() is a startup step too.
        this.#continueStart();
        const registerOperation = collector?.beginOperation();
        try {
          const lifecycle = this.#lifecycle.forPlugin((phase, hook) =>
            this.#runShutdownHook(plugin.name, phase, hook),
          );
          const ctx = new Proxy({ ...base, lifecycle }, contextTraps) as unknown as IPluginContext;
          await this.#raceStart(Promise.resolve(plugin.register(ctx)));
          this.#finishedPlugins.add(plugin);
          // The runtime provider registers first; observe fatal errors from
          // the moment it exists.
          this.#subscribeFatalErrors();
          await this.#raceStart(this.#lifecycle.runRegister());
        } catch (error) {
          if (registerOperation !== undefined) {
            collector?.observeLifecycleEvent(
              registerOperation,
              'register',
              pluginNodeId ?? null,
              'error',
            );
          }
          throw error;
        }
        if (registerOperation !== undefined) {
          collector?.observeLifecycleEvent(
            registerOperation,
            'register',
            pluginNodeId ?? null,
            'ok',
          );
        }
      }
    } finally {
      this.#registeringPlugin = undefined;
    }

    this.#continueStart();
    // 4. Validate collected env specs against runtime.env
    const runtime = this.#registry.get<IRuntimeServices>(CAPABILITIES.RUNTIME);
    // Fallback initialization for a runtime registered as a LAZY factory,
    // whose registration cannot be observed as a resolved instance at its
    // mutation. `initializeRuntime` is idempotent, so an application whose
    // runtime registered normally was already initialized in the sink above.
    collector?.initializeRuntime(runtime, () =>
      this.#registry.peekResolved<ITelemetryService>(CAPABILITIES.TELEMETRY),
    );
    this.#validateEnvironment(runtime);

    // 5. Run init hooks
    await this.#raceStart(this.#lifecycle.runInit());
    this.#continueStart();

    // 5b. Warn about consumed capabilities that no plugin provides. Checked
    //     here — after all plugins have registered and run their init hooks —
    //     so the live registry reflects every capability, including any
    //     registered imperatively rather than declared in `provides`.
    this.#warnUnsatisfiedConsumers();

    // 6. Compile the middleware pipeline
    const chain = this.#pipeline.compile();
    // Capture the compiled global pipeline once, in execution order — the
    // stable priority sort — so middleware nodes and stage records agree.
    collector?.middlewareCompiled(this.#pipeline.compiledDescriptors());

    // 6b. Resolve the application's error responder from the pipeline (M70f
    //     re-review, findings 1 & 2). `errorHandler` brands its middleware
    //     function with the responder it built at factory time; the kernel
    //     caches that ONE instance so the pre-pipeline sites — the drain 503,
    //     the malformed-request 400, and the request-lifecycle hooks — can
    //     seed it into their state before they run, where `errorHandler`'s own
    //     `ctx.state` publication cannot reach them. The LAST branded stage
    //     in execution order (the innermost, i.e. the highest priority number
    //     among the selected stages) wins, matching the responder that stage
    //     publishes into `ctx.state` for in-pipeline sites.
    this.#errorResponder = this.#resolveErrorResponder(chain);

    // 6c. Publish URL generation for named routes before any hook can consume
    //     it. The router is the implementation: `urlFor` builds from the
    //     pattern registration already parsed.
    registry.register(CAPABILITIES.ROUTE_URLS, this.#router);

    // 7. Run bootstrap hooks
    await this.#raceStart(this.#lifecycle.runBootstrap());
    this.#continueStart();

    // 7b. Compile declared response schemas once, now that every plugin has
    //     registered (and the bootstrap hooks may have added routes). The
    //     compiled shaper is stored on the entry; dispatch only installs it.
    const schemaService = registry.has(CAPABILITIES.RESPONSE_SCHEMA)
      ? registry.get<IResponseSchemaService>(CAPABILITIES.RESPONSE_SCHEMA)
      : undefined;
    const responseLogger = registry.has(CAPABILITIES.LOGGER)
      ? guardLogger(registry.get<ILogger>(CAPABILITIES.LOGGER))
      : undefined;
    // Registration after start() has always been allowed, so a route
    // registered from here on is compiled (and refused when it declares an
    // enforceable schema and no provider exists) at its registration.
    this.#router.setResponseSchemaInstaller((entry) => {
      prepareRouteResponseSchemas([entry], schemaService, responseLogger);
      this.#hasResponseShapers ||= entry.shapeResponse !== undefined;
    });
    const routes = this.#router.getAll();
    prepareRouteResponseSchemas(routes, schemaService, responseLogger);
    warnUnreachableRoutes(routes, responseLogger);
    this.#hasResponseShapers = routes.some((entry) => entry.shapeResponse !== undefined);
    registry.seal();

    // 8. Set the handler (always, so app.fetch works even without listen — CF Workers path)
    if (this.#registry.has(CAPABILITIES.HTTP_ADAPTER)) {
      const adapter = this.#registry.get<IHttpAdapter>(CAPABILITIES.HTTP_ADAPTER);
      adapter.setHandler((request: IRequest) => this.#handleRequest(request));
    }
    this.#continueStart();

    // 9. Listen only if adapter + port are available
    if (options?.port !== undefined) {
      if (!this.#registry.has(CAPABILITIES.HTTP_ADAPTER)) {
        throw new Error(
          `Cannot start HTTP server on port ${options.port}: no 'http-adapter' capability is registered. ` +
            `Register the RuntimePlugin or a custom IHttpAdapter.`,
        );
      }
      const adapter = this.#registry.get<IHttpAdapter>(CAPABILITIES.HTTP_ADAPTER);
      const listenOperation = collector?.beginOperation();
      this.#continueStart();
      const listening = adapter.listen(options.port, options.hostname);
      try {
        this.#serverHandle = await this.#raceStart(listening);
      } catch (error) {
        if (this.#cancelled) {
          // A bind that completes after the cancellation must not stay open.
          listening.then(
            (handle) => adapter.close(handle).catch(() => undefined),
            () => undefined,
          );
        }
        if (listenOperation !== undefined) {
          collector?.observeLifecycleEvent(listenOperation, 'listen', null, 'error');
        }
        throw error;
      }
      if (this.#cancelled) {
        // A stop() that landed after the bind resolved: release the port and
        // report the cancellation, as for a bind that resolved after it.
        const handle = this.#serverHandle;
        this.#serverHandle = null;
        await adapter.close(handle).catch(() => undefined);
        throw new StartCancelledError();
      }
      if (listenOperation !== undefined) {
        collector?.observeLifecycleEvent(listenOperation, 'listen', null, 'ok');
      }
      // Committed before the listening line: a logger that calls stop() from
      // it gets the normal shutdown, not a cancellation that cannot apply.
      this.#startCommitted = true;
      this.#announceListening(options.port, options.hostname);
    }
    // Past the last cancellation check: a stop() from here on waits for the
    // start to settle and shuts down normally rather than reporting a
    // cancellation that can no longer take effect.
    this.#startCommitted = true;
  }

  stop(): Promise<void> {
    // A stop during start cancels the start instead of running a shutdown
    // beside it: the shutdown used to run before a plugin still connecting had
    // registered its close hook, and the start then carried on to `listen`.
    // The returned promise settles once the start has unwound (its own catch
    // runs the stop hooks). A start that finished before the cancellation
    // reached it is stopped normally.
    if (this.#startPromise !== null) {
      // A start that has already failed is unwinding on its own: wait for it,
      // and do not report it as cancelled.
      if (this.#startFailing) {
        return this.#startPromise.then(
          () => undefined,
          () => undefined,
        );
      }
      if (this.#startCommitted) {
        this.#stopPromise ??= this.#startPromise.then(
          () => this.#doStop(),
          () => undefined,
        );
        return this.#stopPromise;
      }
      if (this.#stopPromise === null) {
        const starting = this.#startPromise;
        // Published before the cancellation logs, so a logger that calls
        // stop() from `Startup cancelled` shares it instead of cancelling again.
        this.#stopPromise = starting.then(
          () => this.#doStop(),
          () => undefined,
        );
        this.#cancelRunningStart();
      }
      return this.#stopPromise;
    }
    // No-op if the application never started (e.g. a failed start() or a
    // bare createApplication() used only for inject()). Avoids a confusing
    // "No service registered for capability 'runtime'" from #drainRequests.
    if (!this.#started) {
      return Promise.resolve();
    }
    // Idempotent: a second call — concurrent or later — returns the same
    // shutdown promise instead of re-running the drain and the shutdown/close
    // hooks. Without this, repeated stop() calls fire onShutdown/onClose more
    // than once.
    if (this.#stopPromise !== null) {
      return this.#stopPromise;
    }
    // Published before `#doStop()` runs its first log line, so a logger that
    // calls stop() from it shares this shutdown instead of starting another.
    let settle!: { resolve: () => void; reject: (error: unknown) => void };
    const stopping = new Promise<void>((resolve, reject) => {
      settle = { resolve, reject };
    });
    this.#stopPromise = stopping;
    this.#doStop().then(settle.resolve, settle.reject);
    return stopping;
  }

  async #doStop(): Promise<void> {
    // Diagnostics state flips to `stopping` as the shutdown begins; the
    // terminal `closed` transition and the retained-buffer clear run in the
    // `finally` below, whatever the shutdown outcome — including a rejecting
    // shutdown or close hook.
    this.#collector?.markStopping();
    // Read before the drain: an application that never listened has no
    // listener lines to report, and its stop says so with one line.
    const listened = this.#serverHandle !== null;
    const runtime = this.#registry.get<IRuntimeServices>(CAPABILITIES.RUNTIME);
    const startedAt = runtime.hrtime();
    if (listened) this.#logSafely('info', 'Server stopping', { inFlight: this.#inFlight });
    let shutdownFailed = false;
    try {
      await this.#runShutdownSequence(runtime, listened);
      this.#logSafely('info', 'Server stopped', { durationMs: runtime.hrtime() - startedAt });
    } catch (error) {
      shutdownFailed = true;
      this.#logSafely('warn', 'Server stopped', {
        durationMs: runtime.hrtime() - startedAt,
        error: describeError(error),
      });
      throw error;
    } finally {
      this.#unsubscribeFatalErrors();
      // A stuck stream's stall warning has nothing left to say after stop.
      this.#stallTimersClosed = true;
      for (const clear of [...this.#stallTimers]) clear();
      this.#collector?.markClosed(shutdownFailed);
    }
  }

  async #runShutdownSequence(runtime: IRuntimeServices, listened: boolean): Promise<void> {
    // Runs FIRST, while the application is still serving normally, so a hook
    // can tell the outside world to stop routing here before that becomes
    // true — deregistering from a service registry, for instance.
    //
    // Guarded rather than awaited unconditionally: `await` on an
    // already-resolved promise still defers everything below by a microtask,
    // which would move when `#stopping` flips and hand a 404 to a request that
    // used to get a 503. With no hook registered the flag is still set in the
    // same synchronous turn as before, so opting out costs nothing.
    //
    // A rejection is CAPTURED rather than allowed to propagate from here.
    // Letting it escape would abort the drain, the socket close, and the
    // shutdown/close hooks, leaving an application that keeps serving — and
    // because `#stopPromise` caches the result, one that can never be stopped
    // at all. The error is still surfaced to the caller, but only after the
    // shutdown it must not prevent has finished.
    let stoppingFailure: { readonly cause: unknown } | null = null;
    if (this.#lifecycle.hasStopping()) {
      try {
        await this.#lifecycle.runStopping();
      } catch (error) {
        stoppingFailure = { cause: error };
      }
    }

    // Set before the next await so a request arriving during the drain window
    // sees the shutting-down state and gets a 503.
    this.#stopping = true;
    this.#beginDrain();

    // Wait for in-flight requests to drain, up to `drainTimeoutMs`. A
    // successfully-started application always has a runtime registered
    // (start() requires a runtime provider) and stop() short-circuits before
    // this when never started, so the runtime is always available here.
    const { deadline, ...drain } = await this.#drainRequests(runtime);
    // An application that never listened reports the drain only when it hit
    // its bound; an answered stop of a listener keeps all of its lines.
    if (drain.timedOut || listened) {
      this.#logSafely(drain.timedOut ? 'warn' : 'info', 'Shutdown drain finished', drain);
    }

    // Start closing immediately, but observe its rejection before running
    // shutdown hooks so a fast rejection cannot become unhandled.
    let closePromise: Promise<{ readonly cause: unknown } | null> | undefined;
    if (this.#serverHandle !== null) {
      const adapter = this.#registry.get<IHttpAdapter>(CAPABILITIES.HTTP_ADAPTER);
      const handle = this.#serverHandle;
      this.#serverHandle = null;
      try {
        const graceMs = Math.max(0, deadline - runtime.hrtime());
        closePromise = adapter
          .close(handle, {
            graceMs,
            onCut: () => {
              this.#logSafely('warn', 'Shutdown limit reached before every answer was sent');
            },
          })
          .then(
            () => null,
            (error: unknown) => ({ cause: error }),
          );
      } catch (error) {
        closePromise = Promise.resolve({ cause: error });
      }
    }

    let shutdownFailure: { readonly cause: unknown } | null = null;
    try {
      await this.#lifecycle.runShutdown();
    } catch (error) {
      shutdownFailure = { cause: error };
    }

    let closeFailure: { readonly cause: unknown } | null = null;
    try {
      await this.#lifecycle.runClose();
    } catch (error) {
      closeFailure = { cause: error };
    }

    const adapterCloseFailure = closePromise === undefined ? null : await closePromise;

    const errors: unknown[] = [];
    if (stoppingFailure !== null) errors.push(stoppingFailure.cause);
    if (adapterCloseFailure !== null) errors.push(adapterCloseFailure.cause);
    if (shutdownFailure !== null) errors.push(shutdownFailure.cause);
    if (closeFailure !== null) errors.push(closeFailure.cause);

    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) {
      throw new AggregateError(errors, 'One or more shutdown steps failed.');
    }
  }

  async #runShutdownHook(
    plugin: string,
    phase: 'stopping' | 'shutdown' | 'close',
    hook: () => void | Promise<void>,
  ): Promise<void> {
    const timeoutMs = this.#hookTimeoutMs;
    if (timeoutMs === 0 || !this.#registry.has(CAPABILITIES.RUNTIME)) {
      await hook();
      return;
    }

    const runtime = this.#registry.get<IRuntimeServices>(CAPABILITIES.RUNTIME);
    const deadline = Promise.withResolvers<never>();
    const timer = runtime.setTimeout(() => {
      const error = new Error(`Plugin '${plugin}' ${phase} hook timed out after ${timeoutMs} ms.`);
      deadline.reject(error);
      this.#logSafely('warn', 'Shutdown hook timed out', { plugin, phase, timeoutMs });
    }, timeoutMs);
    try {
      const result = new Promise<void>((resolve) => resolve(hook()));
      await Promise.race([result, deadline.promise]);
    } finally {
      runtime.clearTimeout(timer);
    }
  }

  /** Delegates a web-standard Request to the registered IHttpAdapter. */
  // Declared `async` so the no-adapter case REJECTS rather than throwing
  // synchronously: this method returns a promise, and a sync throw escapes a
  // caller's `.catch(…)` — including the `export default { fetch: app.fetch }`
  // Workers entry point, where it would surface as an unhandled exception
  // instead of a failed request.
  async fetch(request: Request): Promise<Response> {
    if (!this.#registry.has(CAPABILITIES.HTTP_ADAPTER)) {
      // Plugins register their services in `start()`, so before it the adapter
      // is missing even when its plugin was given.
      throw new Error(
        this.#started
          ? 'No HTTP adapter registered. Call register(RuntimePlugin) or provide a custom IHttpAdapter.'
          : 'The application is not started. Await app.start() before app.fetch().',
      );
    }
    const adapter = this.#registry.get<IHttpAdapter>(CAPABILITIES.HTTP_ADAPTER);
    const response = await adapter.fetch(request);
    // A `HEAD` answer carries the `GET`'s headers and no body (RFC 9110 §9.3.2),
    // as `dispatch()` and `inject()` give it; a native server strips it on the
    // wire, but the `Response` handed back here is the caller's to read. A
    // discarded stream is cancelled so its source and cleanups are released.
    if (request.method !== 'HEAD' || response.body === null) return response;
    void response.body.cancel().catch(() => {});
    return new Response(null, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }

  /** Runs a web request through the pipeline, preserving streams and cancellation. */
  async dispatch(request: Request, options?: DispatchOptions): Promise<Response> {
    const response = await this.#handleRequest(new DispatchedRequest(request, options));
    const snapshot = response.snapshot();
    // Match the adapters: the web Response constructor refuses even an empty
    // body at these statuses, and discarding a stream must release its source.
    // A `HEAD` answer carries the `GET`'s headers and no body (RFC 9110 §9.3.2),
    // as a real server sends it.
    if ([204, 205, 304].includes(snapshot.status) || request.method === 'HEAD') {
      if (snapshot.streaming) void snapshot.body.cancel().catch(() => {});
      return new Response(null, { status: snapshot.status, headers: snapshot.headers });
    }
    const body =
      snapshot.body instanceof Uint8Array ? new Uint8Array(snapshot.body) : snapshot.body;
    return new Response(body, { status: snapshot.status, headers: snapshot.headers });
  }

  /** Synthesizes an inject request and runs it through the full pipeline. */
  async inject(request: InjectRequest): Promise<InjectResponse> {
    for (const name of ['method', 'url'] as const) {
      if (typeof (request as Partial<InjectRequest> | undefined)?.[name] !== 'string') {
        const example = name === 'method' ? "'GET'" : "'/users'";
        throw new TypeError(
          `inject() needs a '${name}', for example ${example}; received ` +
            `${describeValueKind((request as Partial<InjectRequest> | undefined)?.[name])}.`,
        );
      }
    }
    // Per-shape coercion (M95c §3.9): bytes verbatim, Blob awaited,
    // URLSearchParams through its own serialisation, JSON only for a plain
    // object — and a named refusal for anything else, since a JavaScript
    // caller can still hand `inject()` a value the type cannot see.
    const { bytes: bodyBytes, defaultContentType } = await coerceInjectBody(request.body);

    // A COPY, never the caller's own `Headers`. The per-shape default below
    // WRITES here, and reusing one `Headers` instance across two injected
    // requests is ordinary in a test: the first request's `content-type` used
    // to stick to the caller's object, so the second silently inherited it and
    // `!headers.has('content-type')` then declined to set the right one — a
    // JSON body following a form body arrived as a form. Same aliasing hazard
    // the byte copy in `coerceInjectBody` guards, one field over; a handler
    // mutating `ctx.request.headers` is now contained too.
    const headers = new Headers(request.headers ?? {});

    // The default is PER SHAPE: a URLSearchParams body defaulting to
    // `application/json` would arrive as a non-form and the form parse would
    // refuse the input this widening exists to carry; a `Uint8Array` or an
    // `ArrayBuffer` gets NO default at all because only the caller knows its
    // encoding; and a `Blob` declares its own through `.type` (M99c), the
    // same header the platform sets for `new Request(url, { body: blob })`.
    if (
      bodyBytes !== undefined &&
      defaultContentType !== undefined &&
      !headers.has('content-type')
    ) {
      headers.set('content-type', defaultContentType);
    }

    // Normalize relative paths to a full URL so createRequestContext can parse
    // query params without throwing.  Only normalize paths starting with `/` —
    // arbitrary strings like `'not-a-valid-url'` should still reach
    // createRequestContext so its URL-parse failure is surfaced as a 400.
    const fullUrl = request.url.startsWith('/') ? `http://localhost${request.url}` : request.url;

    if (!headers.has('host') && URL.canParse(fullUrl)) headers.set('host', new URL(fullUrl).host);
    if (
      bodyBytes !== undefined &&
      !headers.has('content-length') &&
      !headers.has('transfer-encoding')
    ) {
      headers.set('content-length', String(bodyBytes.byteLength));
    }

    // An HTTP adapter attaches the undisturbed web `Request` as `IRequest.raw`,
    // and the terminal handler reads it to decide a WebSocket upgrade or gRPC
    // dispatch. Omitting it here would make `inject()` structurally unable to
    // reach either path — the request would silently fall through to the 404
    // and a test could never tell the difference.
    //
    // Built defensively: a malformed URL must still reach
    // `createRequestContext`, whose parse failure is surfaced as a 400, rather
    // than throwing out of `inject()` here.
    let raw: Request | undefined;
    try {
      // A second copy, deliberately: `coerceInjectBody` already returned bytes
      // the caller cannot alias, and this keeps `ctx.request.raw`'s body
      // independent of the array `bytes()` hands the handler, so a handler that
      // mutates what it read cannot change what `raw` reports. `inject()` is an
      // in-process test entry point and the pre-M95c path re-encoded the body
      // on every call, so the copy is not a regression.
      const requestBody = bodyBytes === undefined ? undefined : new Uint8Array(bodyBytes);
      raw = new Request(fullUrl, {
        method: request.method,
        headers,
        ...(request.signal !== undefined ? { signal: request.signal } : {}),
        ...(requestBody !== undefined && request.method !== 'GET' && request.method !== 'HEAD'
          ? { body: requestBody }
          : {}),
      });
    } catch {
      raw = undefined;
    }

    const syntheticRequest = new InjectedRequest(
      request.method.toUpperCase() as HttpMethod,
      fullUrl,
      headers,
      bodyBytes,
      request.ip,
      raw,
      request.signal,
      this.#registry.has(CAPABILITIES.HTTP_ADAPTER)
        ? this.#registry.get<IHttpAdapter>(CAPABILITIES.HTTP_ADAPTER).maxBodyBytes
        : undefined,
    );

    const response = await this.#handleRequest(syntheticRequest);
    const snapshot = response.snapshot();

    // What a real server sends: a `HEAD` answer has the `GET`'s headers and no
    // body (RFC 9110 §9.3.2), and 204, 205 and 304 never have one.
    if (request.method.toUpperCase() === 'HEAD' || [204, 205, 304].includes(snapshot.status)) {
      // Started, not awaited: a source whose cancel() never settles keeps its
      // request's resources, but must not keep this answer from returning.
      if (snapshot.streaming) void snapshot.body.cancel().catch(() => undefined);
      return {
        statusCode: snapshot.status,
        headers: snapshot.headers,
        body: null,
        bytes: new Uint8Array(0),
        json<T>(): T {
          throw new Error('No JSON body available');
        },
      };
    }

    // A streaming response cannot be presented as a `string` body without
    // draining the live stream, which would consume it. Say so explicitly
    // rather than reporting `body: null`, which reads as "empty response".
    if (snapshot.streaming) {
      // Cancel the unread body first: a response with deferred cleanup settles
      // only when its stream ends or is cancelled, so an abandoned body would
      // never run that cleanup or release its in-flight count.
      await snapshot.body.cancel().catch(() => undefined);
      throw new Error(
        'inject() cannot read a streaming response body. Call app.fetch() with a web Request ' +
          'and read the returned Response body stream instead.',
      );
    }

    // Decode a byte body (from `response.send(bytes)`) rather than dropping it:
    // reporting `null` made a non-empty response look empty, and made `json()`
    // throw "No JSON body available" for a perfectly valid JSON payload sent
    // as bytes.
    const body =
      snapshot.body instanceof Uint8Array ? new TextDecoder().decode(snapshot.body) : snapshot.body;
    const bytes =
      snapshot.body instanceof Uint8Array
        ? new Uint8Array(snapshot.body)
        : new TextEncoder().encode(snapshot.body ?? '');

    return {
      statusCode: snapshot.status,
      headers: snapshot.headers,
      body,
      bytes,
      json<T>(): T {
        if (body === null) {
          throw new Error('No JSON body available');
        }
        return JSON.parse(body);
      },
    };
  }

  // ---------------------------------------------------------------------------
  // Private methods
  // ---------------------------------------------------------------------------

  #handleRequest(request: IRequest): ResponseBuilder | Promise<ResponseBuilder> {
    if (this.#stopping) {
      const builder = new ResponseBuilder();
      // Pre-pipeline: no request context exists yet, so the responder (if any)
      // is seeded from the startup cache — the same instance `errorHandler`
      // would publish into `ctx.state` inside the pipeline — into the fresh
      // state map (M70f re-review, finding 1). With no `errorHandler` the
      // cache is empty and the framework-default shape is written. The status
      // is still written here, so metrics keep seeing 503.
      const state = new Map<string, unknown>();
      if (this.#errorResponder !== undefined) {
        state.set(ERROR_RESPONDER_STATE_KEY, this.#errorResponder);
      }
      respondWithError(
        { state, response: builder, ...this.#safeRequestTarget(request) },
        { status: 503, title: 'Service Unavailable' },
      );
      builder.header(UNPROCESSED_HEADER, UNPROCESSED_SHUTDOWN);
      return builder;
    }

    const runtime = this.#registry.get<IRuntimeServices>(CAPABILITIES.RUNTIME);

    // Build the per-request context BEFORE entering in-flight accounting, so a
    // URL that cannot be parsed is refused here without leaking the counter and
    // stalling the shutdown drain. Reading `path` belongs inside the `try`: an
    // `inject()`-built request parses its URL lazily. A path that parses but
    // cannot be decoded (`%zz`) is refused in `#dispatch`, after the global
    // middleware.
    let handle: RequestContextHandle;
    let path: string;
    try {
      handle = createRequestContext(request, this.#registry, runtime, this.#onRequestAborted);
      path = handle.ctx.request.path;
    } catch {
      return this.#badRequest(request);
    }
    const ctx = handle.ctx;

    // Seed the application's resolved error responder into the fresh context
    // BEFORE the request-lifecycle hooks run (M70f re-review, finding 2). The
    // hooks execute before the middleware pipeline, so `errorHandler`'s own
    // `ctx.state` publication has not happened yet: without this seed, a
    // throwing `onRequest` hook would fall through to the no-handler fallback
    // even when an `errorHandler` is registered. `errorHandler` re-publishes
    // the SAME instance inside the pipeline, so the per-request set is
    // idempotent and in-pipeline sites are unaffected.
    if (this.#errorResponder !== undefined) {
      ctx.state.set(ERROR_RESPONDER_STATE_KEY, this.#errorResponder);
    }

    // The request operation is keyed in the collector's private WeakMap —
    // never in application state, never a caller-supplied id.
    this.#collector?.beginRequestOperation(ctx);

    this.#inFlight++;
    try {
      const pending = this.#runRequest(ctx, handle, path, request);
      if (pending === undefined) {
        return this.#settleAnswered(ctx, handle, request);
      }
      return pending.then(
        () => this.#settleAnswered(ctx, handle, request),
        (error: unknown) => this.#failRequest(error, ctx, handle),
      );
    } catch (error) {
      return this.#failRequest(error, ctx, handle);
    }
  }

  /**
   * Settles a request that ran to completion without throwing. A request that
   * no stage answered fails like a thrown error. This runs after the response
   * hooks, so whatever runs after `next()` can still answer.
   *
   * Two requests need no answer here: an accepted WebSocket upgrade, whose
   * handshake the adapter performs, and one whose client has already left.
   *
   * @param ctx - The live request context
   * @param handle - The context handle, for cleanup and in-flight accounting
   * @param request - The normalized request, for the upgrade intent
   */
  #settleAnswered(
    ctx: IRequestContext,
    handle: RequestContextHandle,
    request: IRequest,
  ): ResponseBuilder | Promise<ResponseBuilder> {
    if (
      !(ctx.response as ResponseBuilder).ended &&
      upgradeIntentOf(request) === undefined &&
      request.signal?.aborted !== true
    ) {
      return this.#failRequest(new UnansweredRequestError(ctx, handle.handlerError), ctx, handle);
    }
    return this.#settleRequest(ctx, handle, 'ok');
  }

  /**
   * Emits the request operation's completion record. Reading the status AFTER
   * the response is final keeps the record honest about what was served; the
   * operation is unkeyed inside the collector, so a double completion cannot
   * occur.
   *
   * @param ctx - The live request context
   * @param outcome - How the request completed
   * @param statusCode - The status that was served, read once when the request settled
   */
  #completeRequest(
    ctx: IRequestContext,
    outcome: DiagnosticsEventOutcome,
    statusCode: number,
  ): void {
    this.#collector?.endRequestOperation(ctx, { outcome, statusCode });
  }

  /**
   * Runs the request body, returning `undefined` when it completed
   * SYNCHRONOUSLY and a promise otherwise (M87).
   *
   * The framework's own layers are the ones being made sync-capable here:
   * an application registering no lifecycle hooks and no global middleware
   * previously still paid the full `async`/`await` machinery of this method,
   * `MiddlewarePipeline.execute` and `executeChain` — several microtask
   * boundaries per request before any user code ran. Returning `undefined`
   * rather than a resolved promise is what lets the caller, and ultimately
   * the HTTP adapter, hand a plain `Response` back to the server: node's
   * `responseViaCache` fast path is gated on the handler NOT returning a
   * promise, so a single eagerly-async link anywhere in the chain forecloses
   * it for every request.
   *
   * @param ctx - The live request context
   * @param handle - The context handle, for installing matched route params
   * @param path - The request path, already resolved; its escapes are checked in `#dispatch`
   * @param request - The normalized request
   * @returns `undefined` when complete, else a promise that settles when it is
   */
  #runRequest(
    ctx: IRequestContext,
    handle: RequestContextHandle,
    path: string,
    request: IRequest,
  ): undefined | Promise<unknown> {
    const requestHooks = this.#lifecycle.getRequestHooks();
    const responseHooks = this.#lifecycle.getResponseHooks();
    // `compile()` caches, so this is a null check after the first request.
    const chain = this.#pipeline.compile();

    // When some route bounds its body, match once HERE — before the request
    // hooks and global middleware — so a hook or middleware that reads the body
    // already sees the route's limit. `Reflect.set` so a frozen hand-made
    // request is left untouched rather than failing the request. An application
    // with no such route does no extra match and no assignment.
    let prematch: BodyLimitMatch | undefined;
    if (this.#router.hasBodyLimits()) {
      const { version } = this.#selectVersion(request);
      const result = this.#router.match(request.method, path, version);
      prematch = { version, method: request.method, result };
      // A request the gRPC service answers never runs the route it matched.
      if (this.#claimingRpc(ctx) === undefined) {
        Reflect.set(request, 'routeMaxBodyBytes', bodyLimitOf(result));
      }
    }

    if (requestHooks.length === 0 && responseHooks.length === 0 && chain.length === 0) {
      return this.#dispatch(ctx, handle, path, request, prematch);
    }
    return this.#runRequestFull(ctx, handle, path, request, requestHooks, responseHooks, prematch);
  }

  /**
   * The general request path: lifecycle hooks and/or global middleware are
   * registered, so at least one `await` is unavoidable.
   *
   * @param ctx - The live request context
   * @param handle - The context handle, for installing matched route params
   * @param path - The request path, already resolved; its escapes are checked in `#dispatch`
   * @param request - The normalized request
   * @param requestHooks - Resolved `onRequest` hooks
   * @param responseHooks - Resolved `onResponse` hooks
   * @param prematch - The early body-limit match, when some route bounds its body
   */
  async #runRequestFull(
    ctx: IRequestContext,
    handle: RequestContextHandle,
    path: string,
    request: IRequest,
    requestHooks: readonly ((ctx: IRequestContext) => void | Promise<void>)[],
    responseHooks: readonly ((ctx: IRequestContext) => void | Promise<void>)[],
    prematch: BodyLimitMatch | undefined,
  ): Promise<void> {
    const parentOperationId = this.#collector?.requestOperationIdOf(ctx);
    for (const hook of requestHooks) {
      await this.#observeRequestStage('request-hook', parentOperationId, () => hook(ctx));
    }

    // Execute pipeline with route dispatch as terminal, observing each global
    // stage's completion when diagnostics are enabled.
    handle.trackHandler = true;
    await this.#pipeline.execute(
      ctx,
      async () => {
        await this.#dispatch(ctx, handle, path, request, prematch);
      },
      this.#chainObserver('global', parentOperationId, undefined),
      this.#hasResponseShapers,
      this.#reportLostError,
    );

    for (const hook of responseHooks) {
      await this.#observeRequestStage('response-hook', parentOperationId, async () => {
        await hook(ctx);
        (ctx.response as ResponseBuilder).assertResponseShape();
      });
    }
  }

  /**
   * Runs one request-scoped hook (`onRequest`/`onResponse`/`onError`),
   * observing its completion when diagnostics are enabled. Absent collector —
   * or no request operation, which cannot happen on a reached path — this is
   * a bare `await`, so the disabled path is unchanged.
   *
   * @param stage - Which hook boundary this is
   * @param parentOperationId - The request operation, when known
   * @param run - The hook invocation
   */
  async #observeRequestStage(
    stage: 'request-hook' | 'response-hook' | 'error-hook',
    parentOperationId: string | undefined,
    run: () => void | Promise<void>,
  ): Promise<void> {
    const collector = this.#collector;
    if (collector === undefined || parentOperationId === undefined) {
      await run();
      return;
    }
    const startedAtMs = collector.monotonicMs();
    try {
      await run();
    } catch (error) {
      collector.observeRequestStage({
        parentOperationId,
        stage,
        outcome: 'error',
        startedAtMs,
        durationMs: collector.elapsedSince(startedAtMs),
      });
      throw error;
    }
    collector.observeRequestStage({
      parentOperationId,
      stage,
      outcome: 'ok',
      startedAtMs,
      durationMs: collector.elapsedSince(startedAtMs),
    });
  }

  /**
   * Builds the chain observer for one chain execution (global or route).
   * `undefined` when diagnostics are disabled, which keeps the executor's
   * instrumented path byte-identical to the original one.
   *
   * @param scope - Which chain the observer instruments
   * @param parentOperationId - The request operation the stages belong to
   * @param routeEntryIndex - The matched route's entry index (route chains)
   */
  #chainObserver(
    scope: 'global' | 'route',
    parentOperationId: string | undefined,
    routeEntryIndex: number | undefined,
    positionOffset = 0,
  ): ChainObserver | undefined {
    const collector = this.#collector;
    if (collector === undefined) {
      return undefined;
    }
    return {
      clock: () => collector.monotonicMs(),
      onStage: (stage) => {
        collector.observeMiddlewareStage({
          parentOperationId: parentOperationId ?? '<unkeyed>',
          scope,
          position: stage.position + positionOffset,
          routeEntryIndex,
          outcome: stage.outcome,
          startedAtMs: stage.startedAtMs,
          durationMs: stage.durationMs,
        });
      },
    };
  }

  /**
   * Terminal dispatch: protocol switch first, then HTTP route matching.
   *
   * Protocol dispatch runs BEFORE route matching, and after the pipeline.
   *
   * "After the pipeline" is the M70a security property: auth, metrics and the
   * shutdown drain apply to an upgrade and to an RPC exactly as they do to a
   * `GET /users`.
   *
   * "Before route matching" is precedence, and it is not optional. A WebSocket
   * upgrade is a protocol switch rather than an HTTP route, and a path inside
   * the gRPC `basePath` belongs to gRPC (M49). Deciding these only when
   * nothing matched lets ANY catch-all shadow both — and `react-router-plugin`
   * mounts exactly that, on all seven verbs, for SSR: a full-stack application
   * would answer a WebSocket client with an HTML page and a gRPC client with
   * the same.
   *
   * Both helpers open with the same two SYNCHRONOUS refusals — no raw
   * `Request`, or the capability is not registered — but both are `async`, so
   * an application registering neither still paid a promise allocation and a
   * microtask apiece on every request (M87). Hoisting those refusals to a
   * synchronous guard preserves the outcome exactly: absent the token, each
   * call returned `false` regardless.
   *
   * @param ctx - The live request context
   * @param handle - The context handle, for installing matched route params
   * @param path - The request path, already resolved; its escapes are checked in `#dispatch`
   * @param request - The normalized request
   * @param prematch - The early body-limit match, when some route bounds its body
   * @returns `undefined` when complete, else a promise that settles when it is
   */
  #dispatch(
    ctx: IRequestContext,
    handle: RequestContextHandle,
    path: string,
    request: IRequest,
    prematch?: BodyLimitMatch,
  ): undefined | Promise<unknown> {
    // No route, upgrade or RPC can match a path that cannot be decoded.
    if (!isPathDecodable(path)) {
      respondWithError(ctx, { status: 400, title: 'Bad Request' });
      return undefined;
    }
    if (
      ctx.raw !== undefined &&
      (this.#registry.has(CAPABILITIES.WEBSOCKET) || this.#registry.has(CAPABILITIES.GRPC))
    ) {
      return this.#dispatchProtocol(ctx, handle, path, request, prematch);
    }
    return this.#dispatchRoute(ctx, handle, path, request, prematch);
  }

  /**
   * Protocol dispatch for an application that registered WebSocket or gRPC,
   * falling through to HTTP route matching when neither claims the request.
   *
   * @param ctx - The live request context
   * @param handle - The context handle, for installing matched route params
   * @param path - The request path, already resolved; its escapes are checked in `#dispatch`
   * @param request - The normalized request
   * @param prematch - The early body-limit match, when some route bounds its body
   */
  async #dispatchProtocol(
    ctx: IRequestContext,
    handle: RequestContextHandle,
    path: string,
    request: IRequest,
    prematch?: BodyLimitMatch,
  ): Promise<void> {
    if (
      this.#registry.has(CAPABILITIES.WEBSOCKET) &&
      (await this.#observeProtocol(ctx, 'websocket-upgrade', () => this.#tryUpgrade(ctx)))
    ) {
      return;
    }
    if (
      this.#registry.has(CAPABILITIES.GRPC) &&
      (await this.#observeProtocol(ctx, 'grpc-dispatch', () => this.#tryGrpc(ctx, handle)))
    ) {
      return;
    }
    await this.#dispatchRoute(ctx, handle, path, request, prematch);
  }

  /**
   * Observes one protocol-dispatch boundary (WebSocket upgrade or gRPC
   * dispatch). A boundary that claims the request records its completion —
   * never a claim about subsequent socket frames or RPC internals — and a
   * thrown boundary records `error` and propagates unchanged.
   *
   * @param ctx - The live request context
   * @param stage - Which protocol boundary is being attempted
   * @param run - The boundary attempt, answering `true` when it claimed the request
   * @returns The attempt's answer, unchanged
   */
  async #observeProtocol(
    ctx: IRequestContext,
    stage: 'websocket-upgrade' | 'grpc-dispatch',
    run: () => Promise<boolean>,
  ): Promise<boolean> {
    const collector = this.#collector;
    if (collector === undefined) {
      return await run();
    }
    const parentOperationId = collector.requestOperationIdOf(ctx) ?? '<unkeyed>';
    const startedAtMs = collector.monotonicMs();
    try {
      const answered = await run();
      if (answered) {
        collector.observeHandlerStage({
          parentOperationId,
          stage,
          nodeId: null,
          outcome: 'ok',
          startedAtMs,
          durationMs: collector.elapsedSince(startedAtMs),
          statusCode: (ctx.response as ResponseBuilder).statusCode,
        });
      }
      return answered;
    } catch (error) {
      collector.observeHandlerStage({
        parentOperationId,
        stage,
        nodeId: null,
        outcome: 'error',
        startedAtMs,
        durationMs: collector.elapsedSince(startedAtMs),
      });
      throw error;
    }
  }

  /**
   * Resolves the request's API version and the header it was read from, for
   * both the early body-limit match and route dispatch. ONE helper so the two
   * selections can never differ. `'uri'` carries no version and varies on
   * nothing; `'header'` and `'media-type'` read their header and fall back to
   * the configured default.
   *
   * @param request - The normalized request
   * @returns The resolved version (or `undefined`) and the `Vary` header name
   */
  #selectVersion(request: IRequest): {
    version: string | undefined;
    vary: string | undefined;
  } {
    const versioning = this.#versioning;
    switch (versioning.strategy) {
      case 'uri':
        return { version: undefined, vary: undefined };
      case 'header':
        return {
          version:
            versionFromHeader(request.headers.get(versioning.header)) ?? versioning.defaultVersion,
          vary: versioning.header,
        };
      case 'media-type':
        return {
          version:
            versionFromAccept(request.headers.get('accept'), versioning.parameter) ??
            versioning.defaultVersion,
          vary: 'Accept',
        };
      default: {
        const unreachable: never = versioning;
        throw new Error(`Unsupported versioning strategy: ${JSON.stringify(unreachable)}.`);
      }
    }
  }

  /**
   * HTTP route matching and handler invocation.
   *
   * Matching reuses the path resolved by the caller rather than parsing the
   * URL a second time (M87): the adapter's mapping already parsed it, and the
   * decodability guard already read it, so `path` is `url.pathname` by
   * construction on the adapter path and on the `inject()` path alike.
   *
   * @param ctx - The live request context
   * @param handle - The context handle, for installing matched route params
   * @param path - The request path, already resolved; its escapes are checked in `#dispatch`
   * @param request - The normalized request
   * @param prematch - The early body-limit match, when some route bounds its body
   * @returns `undefined` when complete, else a promise that settles when it is
   */
  #dispatchRoute(
    ctx: IRequestContext,
    handle: RequestContextHandle,
    path: string,
    request: IRequest,
    prematch?: BodyLimitMatch,
  ): undefined | Promise<unknown> {
    // Resolve the request's API version before matching, so selection sees it.
    // The same helper the early body-limit match used, so the two never differ.
    const { version, vary } = this.#selectVersion(request);

    // Reuse the early match when the version and method it was made under still
    // hold, so a request pays for ONE match. When a middleware changed the
    // version header (or the method), match again and assign the new entry's
    // limit a second time — which can only lower the effective bound.
    let routeResult: RouteMatchResult | null;
    if (
      prematch !== undefined &&
      prematch.version === version &&
      prematch.method === request.method
    ) {
      routeResult = prematch.result;
    } else {
      routeResult = this.#router.match(request.method, path, version);
      if (prematch !== undefined) {
        Reflect.set(request, 'routeMaxBodyBytes', bodyLimitOf(routeResult));
      }
    }

    if (routeResult === null) {
      respondWithError(ctx, { status: 404, title: 'Not Found' });
      return undefined;
    }

    if (routeResult.versionMismatch === true) {
      // The kernel read the request's version from this header, so the refusal
      // varies on it. The body lists only the versions the path supports,
      // never the request's own value (security review item 3).
      if (vary !== undefined) {
        appendVary(ctx.response, vary);
      }
      respondWithError(ctx, {
        status: 400,
        title: 'Bad Request',
        detail:
          version === undefined
            ? 'This endpoint is versioned; send one of the supported versions.'
            : 'The requested API version is not supported.',
        problem: {
          type: `${ERROR_TYPE_BASE}/unsupported-api-version`,
          title: 'Bad Request',
          extensions: { versions: routeResult.versions },
        },
      });
      return undefined;
    }

    // The router reports whether the matched path had ANY versioned candidate:
    // a neutral route that answers for its versioned siblings still varies,
    // because the same URL would answer differently with another header value.
    if (vary !== undefined && routeResult.versioned) {
      appendVary(ctx.response, vary);
    }

    if (
      request instanceof DispatchedRequest &&
      request.expectedRoute !== undefined &&
      routeResult.entry.pattern !== request.expectedRoute
    ) {
      respondWithError(ctx, { status: 404, title: 'Not Found' });
      return undefined;
    }

    // Install matched params via the internal setter (no readonly cast)
    const { params, entry } = routeResult;
    handle.setParams(params);
    handle.setRoute(entry.pattern);
    // The route's response shaper was compiled once at start (never per
    // request); `undefined` clears any earlier value.
    handle.setResponseShaper(entry.shapeResponse);

    // Route middleware uses the same next()-chaining semantics as the global
    // pipeline: a stage that responds without calling next() short-circuits,
    // and the handler does not run. Defense-in-depth in executeChain also
    // stops stages after the response is ended. Positions follow the route's
    // own middleware array; the terminal observes the handler itself.
    // The lists are the ones checked at registration, never the caller's own.
    const routeMiddleware = entry.middleware;
    if (entry.middlewareGroups !== undefined) {
      return this.#dispatchRouteGroups(ctx, handle, entry, entry.middlewareGroups);
    }
    if (routeMiddleware.length > 0) {
      return executeChain(
        routeMiddleware,
        ctx,
        async () => {
          const pending = this.#observeHandler(ctx, entry, async () => {
            await this.#invokeHandler(ctx, entry);
          });
          this.#trackHandler(handle, pending);
          await pending;
        },
        undefined,
        this.#chainObserver('route', this.#collector?.requestOperationIdOf(ctx), entry.index),
        entry.shapeResponse !== undefined,
        this.#reportLostError,
      );
    }

    // Empty-chain bypass (M87). On an empty chain `executeChain` does exactly
    // one thing before the terminal: the defense-in-depth `ended` check, which
    // matters because a global stage may have ended the response AND called
    // `next()`. Keeping that check and invoking the handler directly is
    // behaviourally identical, and it removes the executor's two closures and
    // three microtask boundaries from every route declaring no middleware.
    if ((ctx.response as ResponseBuilder).ended) {
      return undefined;
    }
    return this.#invokeHandlerObserved(ctx, entry, handle);
  }

  /** Runs the optional selected-group path without allocating on the M87 bypass. */
  async #dispatchRouteGroups(
    ctx: IRequestContext,
    handle: RequestContextHandle,
    entry: RouteEntry,
    middlewareGroups: RouteMiddlewareGroups,
  ): Promise<void> {
    // A route stage can answer while next() keeps selector or handler work running.
    // Keep deferred cleanup and shutdown tied to that work on the fast path too.
    handle.trackHandler = true;
    const staticMiddleware = entry.middleware;
    const selectAndRun = async (): Promise<void> => {
      if ((ctx.response as ResponseBuilder).ended) return;
      // The selector is called on the object that declares it; its answer must
      // be a list of group names.
      const keys = checks.required.textList(
        'middlewareGroups.select',
        await middlewareGroups.select(ctx),
      );
      const selected: MiddlewareFunction[] = [];
      // Validate the complete selection before any selected stage executes.
      for (const key of keys) {
        if (!Object.hasOwn(middlewareGroups.groups, key)) {
          throw new Error(`route middleware group '${key}' is not declared`);
        }
        selected.push(...middlewareGroups.groups[key]!);
      }
      if (selected.length === 0) {
        if (!(ctx.response as ResponseBuilder).ended) {
          await this.#invokeHandlerObserved(ctx, entry, handle);
        }
        return;
      }
      await executeChain(
        selected,
        ctx,
        async () => {
          await this.#invokeHandlerObserved(ctx, entry, handle);
        },
        undefined,
        this.#chainObserver(
          'route',
          this.#collector?.requestOperationIdOf(ctx),
          entry.index,
          staticMiddleware.length,
        ),
        entry.shapeResponse !== undefined,
        this.#reportLostError,
      );
    };
    const runSelected = (): Promise<void> => {
      const pending = selectAndRun();
      this.#trackHandler(handle, pending);
      return pending;
    };
    if (staticMiddleware.length === 0) {
      await runSelected();
    } else {
      await executeChain(
        staticMiddleware,
        ctx,
        runSelected,
        undefined,
        this.#chainObserver('route', this.#collector?.requestOperationIdOf(ctx), entry.index),
        entry.shapeResponse !== undefined,
        this.#reportLostError,
      );
    }
  }

  /**
   * Invokes a route's handler on the empty-chain bypass, observing its
   * completion when diagnostics are enabled WITHOUT changing the bypass's
   * synchronous contract: a sync handler still returns `undefined` from this
   * method and an async one still returns its promise.
   *
   * @param ctx - The live request context
   * @param entry - The matched route entry, naming the handler's node
   * @returns `undefined` when complete synchronously, else the handler's promise
   */
  #invokeHandlerObserved(
    ctx: IRequestContext,
    entry: RouteEntry,
    handle: RequestContextHandle,
  ): undefined | Promise<unknown> {
    const collector = this.#collector;
    if (collector === undefined) {
      const result = this.#invokeHandler(ctx, entry);
      // Duck-typed, not `instanceof Promise`: a cross-realm or userland promise
      // satisfies `RouteHandler`'s declared return type structurally but fails
      // `instanceof`, and treating one as "already finished" would send the
      // response while the handler was still running (M87 review).
      // `Promise.resolve` returns a native promise unchanged, so the ordinary
      // async path allocates nothing extra.
      if (!isPromiseLike(result)) return undefined;
      const pending = Promise.resolve(result);
      if (handle.trackHandler) this.#trackHandler(handle, pending);
      return pending;
    }
    const parentOperationId = collector.requestOperationIdOf(ctx) ?? '<unkeyed>';
    const nodeId = collector.routeNodeIdOf(entry.index) ?? null;
    const startedAtMs = collector.monotonicMs();
    let result: ReturnType<RouteDefinition['handler']>;
    try {
      result = this.#invokeHandler(ctx, entry);
    } catch (error) {
      collector.observeHandlerStage({
        parentOperationId,
        stage: 'handler',
        nodeId,
        outcome: 'error',
        startedAtMs,
        durationMs: collector.elapsedSince(startedAtMs),
      });
      throw error;
    }
    if (isPromiseLike(result)) {
      const pending = Promise.resolve(result);
      if (handle.trackHandler) this.#trackHandler(handle, pending);
      // Observation only: the ORIGINAL promise is returned to the caller and
      // its rejection propagates unchanged — this detached chain never
      // swallows or re-routes it.
      void pending.then(
        () => {
          collector.observeHandlerStage({
            parentOperationId,
            stage: 'handler',
            nodeId,
            outcome: 'ok',
            startedAtMs,
            durationMs: collector.elapsedSince(startedAtMs),
            statusCode: (ctx.response as ResponseBuilder).statusCode,
          });
        },
        () => {
          collector.observeHandlerStage({
            parentOperationId,
            stage: 'handler',
            nodeId,
            outcome: 'error',
            startedAtMs,
            durationMs: collector.elapsedSince(startedAtMs),
          });
        },
      );
      return pending;
    }
    collector.observeHandlerStage({
      parentOperationId,
      stage: 'handler',
      nodeId,
      outcome: 'ok',
      startedAtMs,
      durationMs: collector.elapsedSince(startedAtMs),
      statusCode: (ctx.response as ResponseBuilder).statusCode,
    });
    return undefined;
  }

  /** Checks an unreplaced JSON body before the handler returns to middleware. */
  #invokeHandler(ctx: IRequestContext, entry: RouteEntry): ReturnType<RouteDefinition['handler']> {
    const result = entry.definition.handler(ctx);
    if (entry.shapeResponse === undefined) return result;
    const response = ctx.response as ResponseBuilder;
    if (isPromiseLike(result)) {
      return Promise.resolve(result).then((value) => {
        response.assertResponseShape();
        return value;
      });
    }
    response.assertResponseShape();
    return result;
  }

  /**
   * Runs the route chain's terminal handler, observing its completion when
   * diagnostics are enabled. The terminal is already async, so observation
   * adds no new microtask boundary to the disabled path.
   *
   * @param ctx - The live request context
   * @param entry - The matched route entry, naming the handler's node
   * @param run - The handler invocation
   */
  async #observeHandler(
    ctx: IRequestContext,
    entry: RouteEntry,
    run: () => Promise<void>,
  ): Promise<void> {
    const collector = this.#collector;
    if (collector === undefined) {
      await run();
      return;
    }
    const parentOperationId = collector.requestOperationIdOf(ctx) ?? '<unkeyed>';
    const nodeId = collector.routeNodeIdOf(entry.index) ?? null;
    const startedAtMs = collector.monotonicMs();
    try {
      await run();
      collector.observeHandlerStage({
        parentOperationId,
        stage: 'handler',
        nodeId,
        outcome: 'ok',
        startedAtMs,
        durationMs: collector.elapsedSince(startedAtMs),
        statusCode: (ctx.response as ResponseBuilder).statusCode,
      });
    } catch (error) {
      collector.observeHandlerStage({
        parentOperationId,
        stage: 'handler',
        nodeId,
        outcome: 'error',
        startedAtMs,
        durationMs: collector.elapsedSince(startedAtMs),
      });
      throw error;
    }
  }

  /**
   * Failure path: runs `onError` hooks, reports, and writes the opaque 500.
   *
   * Stays synchronous when no `onError` hook is registered, so a throwing
   * handler in a hook-free application does not force the whole request onto
   * the microtask queue (M87).
   *
   * A hook that throws must not stop the remaining hooks from running, but its
   * failure must not vanish either: an audit logger, telemetry collector, or
   * transaction-rollback hook that fails silently leaves security
   * infrastructure blind. Suppressed errors are surfaced through the
   * sanctioned logger channel.
   *
   * @param error - The thrown value
   * @param ctx - The live request context
   * @returns The response, directly or once the hooks have run
   */
  #failRequest(
    error: unknown,
    ctx: IRequestContext,
    handle: RequestContextHandle,
  ): ResponseBuilder | Promise<ResponseBuilder> {
    const err = error instanceof Error ? error : new Error(String(error));
    const hooks = this.#lifecycle.getErrorHooks();
    if (hooks.length === 0) {
      return this.#finishFailure(err, ctx, handle);
    }
    const parentOperationId = this.#collector?.requestOperationIdOf(ctx);
    return (async () => {
      for (const hook of hooks) {
        try {
          await this.#observeRequestStage('error-hook', parentOperationId, () => hook(err, ctx));
        } catch (hookError) {
          this.#reportSuppressedHookError(hookError);
        }
      }
      return this.#finishFailure(err, ctx, handle);
    })();
  }

  /**
   * Reports an unhandled failure, honours client status hints, and closes out the
   * request's in-flight accounting.
   *
   * X11-2: the unhandled error is visible to the operator. Client status hints
   * disclose their explicit detail; every other failure keeps the opaque 500
   * body (M70b's `maskInternalErrors` decision).
   *
   * @param err - The normalized error
   * @param ctx - The live request context
   * @returns The response builder carrying a client refusal or an opaque 500
   */
  #finishFailure(
    err: Error,
    ctx: IRequestContext,
    handle: RequestContextHandle,
  ): ResponseBuilder | Promise<ResponseBuilder> {
    try {
      // The kernel's own failure path never shapes its body: clearing the
      // shaper here answers the masked 500 and the fallback refusal unshaped
      // even when the error handler is absent. (A validation 400 and every
      // responder-written body bypass the shaper through common's shared
      // `writeUnshapedJson` helper, so a shaping failure cannot recur there.)
      handle.setResponseShaper(undefined);
      // One read of the hint decides both the status and the body.
      const hint = fallbackErrorHint(err);
      this.#reportUnhandledError(err, ctx, hint?.status ?? 500);
      respondWithError(
        ctx,
        hint === undefined
          ? { status: 500, title: 'Internal Server Error' }
          : {
              status: hint.status,
              title: hint.title,
              // URL userinfo is masked as errorHandler masks every string it
              // serves: a 4xx HttpError's hint detail is its own message.
              detail: maskUrlUserinfo(hint.detail),
            },
      );
    } catch (failure) {
      // A throwing responder must still release the request — its cleanups
      // and its in-flight count — or the shutdown drain stalls until its
      // deadline. The throw itself still surfaces, as it did before M125.
      const settled = this.#settleRequest(ctx, handle, 'error');
      // Its asynchronous cleanup outlives the throw: kept alive like any other.
      if (settled instanceof Promise) keepAlive(this.#registry, settled);
      throw failure;
    }
    // A handler that nothing awaited, and that is still running, can write to
    // `ctx.response`; its request is answered from a copy.
    const response = ctx.response as ResponseBuilder;
    const running = handle.pendingHandler !== undefined && !handle.handlerSettled;
    if (this.#requestIdHeader) response.addRequestId(ctx.id);
    const answer = running && response.streamingBody === undefined ? response.detach() : undefined;
    const settled = this.#settleRequest(ctx, handle, 'error');
    if (answer === undefined) return settled;
    // Cleanups wait for the running handler, so nothing is left to wait for here.
    return answer;
  }

  /** Retains selector and handler work without changing promises propagated to middleware. */
  #trackHandler(handle: RequestContextHandle, pending: Promise<unknown>): void {
    const previous = handle.pendingHandler;
    const complete = (): void => {
      // An enclosing selector can settle before a handler detached by a group.
      if (handle.pendingHandler === tracked) handle.handlerSettled = true;
    };
    handle.handlerSettled = false;
    const tracked: Promise<void> = (
      previous === undefined ? pending : Promise.allSettled([previous, pending])
    ).then(complete, complete);
    handle.pendingHandler = tracked;
    // A handler that rejected while nobody awaited its chain keeps its error on
    // the handle, so the unanswered request can report it as its `cause`.
    pending.catch((error: unknown) => {
      handle.handlerError = error;
    });
  }

  /** Waits until tracked work settles without a newer promise replacing it. */
  async #drainTracked(handle: RequestContextHandle, first: Promise<void>): Promise<void> {
    let pending = first;
    for (;;) {
      await pending;
      // A group stage that calls next() without awaiting it can track the
      // handler after this wait began; #trackHandler then installs a newer
      // promise that also waits for the earlier work.
      const latest = handle.pendingHandler;
      if (latest === undefined || latest === pending) return;
      pending = latest;
    }
  }

  /** Settles generic cleanup before releasing the request from shutdown drain. */
  #settleRequest(
    ctx: IRequestContext,
    handle: RequestContextHandle,
    outcome: DiagnosticsEventOutcome,
  ): ResponseBuilder | Promise<ResponseBuilder> {
    const response = ctx.response as ResponseBuilder;
    // The status that was served, read once now: a handler still running may
    // change the builder later, after the record has been written.
    const statusCode = response.statusCode;
    if (this.#requestIdHeader) response.addRequestId(ctx.id);
    const pendingHandler = handle.pendingHandler;
    if (pendingHandler !== undefined && !handle.handlerSettled) {
      // The early response is handed back now: an abort from here on is not a
      // client that left before it.
      handle.disarmAbort();
      // Keep the request in the shutdown drain, and leave defer open for work
      // registered by selector or handler work after this early response has been sent.
      const finish = async (): Promise<void> => {
        const cleanups = handle.takeDeferred();
        if (cleanups !== undefined) await runDeferred(cleanups, this.#registry);
        this.#inFlight--;
        this.#completeRequest(ctx, outcome, statusCode);
      };
      const streamed = response.streamingBody;
      if (streamed === undefined) {
        // The buffered response has already been returned. Settle against it:
        // a stream the handler sets later is never read, so cleanup must not
        // wait for it to be consumed. The handler still running and its
        // cleanups are kept alive past the response where the platform would
        // end the invocation with it.
        keepAlive(this.#registry, this.#drainTracked(handle, pendingHandler).then(finish));
      } else {
        const complete = (): void => {
          keepAlive(this.#registry, this.#drainTracked(handle, pendingHandler).then(finish));
        };
        // The signal lets a client that leaves cancel the source even on a
        // runtime that never cancels the body; the cleanups still wait for the
        // running handler.
        response.stream(
          wrapDeferredStream(
            this.#guardStream(ctx, streamed),
            [],
            this.#registry,
            complete,
            ctx.request.signal,
            undefined,
            // A source whose cancel() never settles holds the handler's
            // resources past its settle: report that wait as for any stream.
            this.#stallWatch(ctx),
          ),
          response.streamOptions,
        );
      }
      return response;
    }
    const streamed = response.streamingBody;
    if (streamed !== undefined) {
      // A streamed body watches the signal itself from here on.
      handle.disarmAbort();
      // Every streamed body leaves through here (adapters and dispatch alike), so
      // this is the one place an empty-chunk source can be stopped from starving
      // the event loop.
      response.stream(this.#guardStream(ctx, streamed), response.streamOptions);
    }
    // A streamed RPC reply holds the drain until it ends, so a gRPC server
    // stream in flight at shutdown finishes instead of being cut, and so does
    // a stream whose request registered `ctx.defer` cleanups. Other streams
    // (SSE above all) are released here, as before: SSE closes its
    // connections only in `onClose`, after the drain, so holding them would
    // make every stop wait out the whole bound. They are still wrapped so a
    // client that leaves cancels the source.
    const cleanups =
      handle.takeDeferred() ??
      (streamed !== undefined && this.#rpcStreams.has(ctx) ? [] : undefined);
    if (cleanups === undefined) {
      handle.disarmAbort();
      if (streamed !== undefined) {
        // A plain stream leaves the drain now, as before, but still learns
        // that its client left: on a runtime that never cancels the body
        // (workerd) the signal is the only notice. Its completion is not
        // counted, so drain membership is unchanged.
        response.stream(
          wrapDeferredStream(
            response.streamingBody ?? streamed,
            [],
            this.#registry,
            () => {},
            ctx.request.signal,
          ),
          response.streamOptions,
        );
      }
      this.#inFlight--;
      this.#completeRequest(ctx, outcome, statusCode);
      return response;
    }
    const body = response.streamingBody;
    if (body === undefined) {
      const pending = runDeferred(cleanups, this.#registry);
      if (pending === undefined) {
        handle.disarmAbort();
        this.#inFlight--;
        // A cleanup may still have changed the status of this unsent response.
        this.#completeRequest(ctx, outcome, response.statusCode);
        return response;
      }
      // The buffered response waits for its asynchronous cleanup: a client
      // that leaves meanwhile has not received it, so the abort report stays
      // armed until the hand-back.
      return pending.then(() => {
        handle.disarmAbort();
        this.#inFlight--;
        this.#completeRequest(ctx, outcome, response.statusCode);
        return response;
      });
    }
    const complete = (): void => {
      this.#inFlight--;
      this.#completeRequest(ctx, outcome, statusCode);
    };
    response.stream(
      wrapDeferredStream(
        body,
        cleanups,
        this.#registry,
        complete,
        ctx.request.signal,
        () => {
          // The context's watcher already reported an abort before settle.
          if (!handle.abortReported) this.#onRequestAborted(ctx);
        },
        this.#stallWatch(ctx),
      ),
      response.streamOptions,
    );
    return response;
  }

  /**
   * Wraps a streamed body in the empty-chunk guard, with a source failure
   * logged once against this request before the adapter aborts the response.
   *
   * @param ctx - The request the body answers
   * @param body - The handler's streamed body
   * @returns The guarded body
   */
  #guardStream(ctx: IRequestContext, body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
    // The status sent with this stream: a handler still running may change the
    // builder's status after an early response, which the client never sees.
    const status = ctx.response.snapshot().status;
    return guardEmptyChunks(
      body,
      this.#registry.get<IRuntimeServices>(CAPABILITIES.RUNTIME),
      (error) => {
        // The client has the status already, so the error's own status only says
        // whose fault it is: a client's is a warning, a server's keeps its stack.
        // A stream that ended because its client left is no failure.
        const left = isClientAbort(ctx, error);
        const fault = left ? 499 : fallbackErrorStatus(error);
        const level = left ? 'info' : fault < 500 ? 'warn' : 'error';
        const message = left ? 'Response stream ended: the client left' : 'Response stream failed';
        this.#logSafely(level, message, {
          ...requestErrorFields(ctx, error, fault),
          status,
        });
      },
    );
  }

  /** Logs an error of `next()` that came after its middleware had finished. */
  #reportLostError = (ctx: IRequestContext, error: unknown): void => {
    if (isClientAbort(ctx, error)) return;
    this.#logSafely(
      'error',
      'next() failed after the middleware that did not await it had finished',
      { ...requestErrorFields(ctx, error, fallbackErrorStatus(error)) },
    );
  };

  /**
   * The stall watch for a streamed body's abort, or none without a logger
   * (then no timer is set). Its one line carries only the request id, method,
   * path and the wait — never headers, query, body or error text.
   */
  #stallWatch(ctx: IRequestContext): StallWatch | undefined {
    if (!this.#registry.has(CAPABILITIES.LOGGER)) return undefined;
    return {
      open: () => !this.#stallTimersClosed,
      warn: (waitedMs) => {
        this.#logSafely(
          'warn',
          'Request cleanup still waiting for the response stream to stop; its resources are still held',
          { requestId: ctx.id, method: ctx.request.method, path: ctx.request.path, waitedMs },
        );
      },
      track: (clear) => {
        this.#stallTimers.add(clear);
      },
      untrack: (clear) => {
        this.#stallTimers.delete(clear);
      },
    };
  }

  /**
   * Logs a request whose own signal aborted before its response was sent (a
   * client that left, or a caller's deadline). Its cleanups wait for the
   * handler to settle; only a streamed body's run on the abort. An arrow
   * property so it can be handed to every request context without a bind.
   */
  readonly #onRequestAborted = (ctx: IRequestContext): void => {
    this.#logSafely('info', 'Request aborted before completion', {
      requestId: ctx.id,
      method: ctx.request.method,
      path: ctx.request.path,
    });
  };

  /**
   * Tries a WebSocket upgrade after the middleware pipeline and before route
   * matching when the request carries a raw `Request`. Consults the
   * `IWebSocketService`'s upgrade router; when it accepts, brands the
   * `IRequest` with the intent so the HTTP adapter can perform the handshake
   * after the framework handler returns.
   *
   * The brand goes on the `IRequest`, not `ctx.state`, because the adapter
   * holds the former and never sees the context — see {@linkcode
   * UPGRADE_INTENT}.
   *
   * @param ctx - The live request context
   * @returns `true` when this handler answered (intent recorded, or refused)
   */
  async #tryUpgrade(ctx: IRequestContext): Promise<boolean> {
    const raw = ctx.raw;
    // A custom adapter may omit `raw`; treat that as "no upgrade" and fall
    // through to the 404 rather than throwing.
    if (raw === undefined) {
      return false;
    }

    // Resolved optionally — absent the capability, nothing changes. Probed with
    // `has` rather than a try/catch around `get`, because this now runs on
    // EVERY request rather than only on an unmatched one, and throw-driven
    // control flow on the hot path is what AI_GUIDELINES §14 exists to stop.
    if (!this.#registry.has(CAPABILITIES.WEBSOCKET)) {
      return false;
    }
    const wsService = this.#registry.get<IWebSocketService>(CAPABILITIES.WEBSOCKET);

    if (wsService.routeUpgrade === undefined) {
      return false;
    }

    // Upgrade detection is the ROUTER's job, not the kernel's — it returns
    // `null` for anything that is not an upgrade on a route it owns. Doing the
    // header check here as well would duplicate the rule (§11.1) and, worse,
    // would move a throwing header read outside the service's own reporting
    // wrapper, so a routing failure would be logged nowhere.
    //
    // This backstop is for a third-party service that does not report: before
    // M70a the adapter-side `UpgradeRouterStore` caught here, and letting a
    // routing bug escape into the generic 500 would lose the distinction
    // between "routing failed" and "the handler threw".
    let decision: WebSocketUpgradeDecision | null;
    try {
      // The pipeline has already run (line 643, above), so `ctx.request.user`
      // carries whatever the authentication band produced. The parameter is
      // optional on the contract (M73 §3.7): a service written before the
      // widening simply never receives it.
      //
      // The public origin (honouring one a trusted proxy published) lets the
      // router refuse a cross-site handshake: only the kernel holds `ctx`.
      // It is computed only for an upgrade, because this runs on EVERY request
      // of an app with WebSockets and `requestOriginOf` parses a URL (§14);
      // the router still makes the upgrade decision itself. Both calls are
      // inside this `try`, so a throw is reported like any router failure.
      const publicOrigin = isWebSocketUpgradeRequest(raw.headers)
        ? requestOriginOf(ctx).origin
        : undefined;
      decision = await wsService.routeUpgrade(raw, ctx.request.user, publicOrigin);
    } catch (cause) {
      // Reported, not swallowed. The pre-M70a backstop in the adapter's
      // `UpgradeRouterStore` discarded the cause because the adapter holds no
      // logger; the kernel does, so silence here would be a choice rather than
      // a constraint.
      this.#reportUpgradeRouterFailure(cause);
      respondWithError(ctx, { status: 500, title: 'Internal Server Error' });
      return true;
    }

    if (decision === null) {
      return false;
    }

    if (!decision.accept) {
      respondWithError(ctx, { status: decision.status, title: 'Upgrade rejected' });
      return true;
    }

    // RFC 6455 §4.1 forbids a body on the handshake. Refusing here makes the
    // behaviour one thing on all four adapters rather than a runtime-specific
    // failure inside the upgrade call. Read from the MAPPED body rather than
    // `content-length`, which is absent both on an in-process `Request` and on
    // any chunked upload.
    //
    // This comment previously also claimed the mapping "has already disturbed
    // it via `arrayBuffer()`". That is no longer true and the distinction is
    // load-bearing (M87): the mapping reads the body lazily, and `bytes()`
    // short-circuits a GET/HEAD carrying neither `content-length` nor
    // `transfer-encoding` WITHOUT touching the native request. So an ordinary
    // upgrade now reaches the handshake with its raw `Request` undisturbed —
    // which is exactly what `Deno.upgradeWebSocket` requires, and the hazard
    // M46 originally had to intercept the upgrade inside the adapter to avoid.
    // A handshake that does carry framing headers is disturbed by this read
    // and then refused below, so no upgrade is ever attempted on it.
    //
    // The read itself can REJECT, not merely return a non-empty body:
    // `RuntimePlugin({ maxBodyBytes })` bounds it, and a body past the cap
    // rejects with `RequestBodyTooLargeError`. The read is therefore wrapped in
    // a `try` whose `catch` settles the reserved slot before rethrowing — it is
    // the only call between the router's accept and `setUpgradeIntent` that can
    // throw, so nothing else needs the same treatment. Without it a rejection
    // escapes to the
    // fallback 500 with `onClose` never called, and since the router claims a
    // pending slot at accept time, `maxConnections` malformed requests from an
    // unauthenticated client permanently exhaust the budget — every later
    // conformant upgrade then gets 503. `websocket-service.ts` states that a
    // "refused or malformed upgrade can never leak a slot"; this is what makes
    // that true for a rejecting read as well as a returning one.
    let bodyLength: number;
    try {
      bodyLength = (await ctx.request.bytes()).length;
    } catch (cause) {
      decision.sink.onClose({ code: 1006, reason: 'Upgrade request body could not be read' });
      // Re-thrown rather than answered here: the body-limit refusal carries its
      // own status hint (413), and `errorHandler` is what turns that into a
      // response in the application's configured format. Answering a fixed 400
      // would discard the hint and report the wrong cause.
      throw cause;
    }

    if (bodyLength > 0) {
      // The router already accepted, so it may be holding a reserved
      // connection slot for this socket. RFC 6455 close code 1006 (abnormal
      // closure) is the honest signal that no connection was ever established.
      decision.sink.onClose({ code: 1006, reason: 'Upgrade request carried a body' });
      respondWithError(ctx, { status: 400, title: 'Bad Request' });
      return true;
    }

    setUpgradeIntent(ctx.request, {
      sink: decision.sink,
      ...(decision.protocol !== undefined ? { protocol: decision.protocol } : {}),
    });
    return true;
  }

  /**
   * The gRPC service that will answer this request, when there is one.
   *
   * @param ctx - The live request context
   * @returns The available service claiming the request, or `undefined`
   */
  #claimingRpc(ctx: IRequestContext): IGrpcService | undefined {
    const raw = ctx.raw;
    // Resolved optionally — absent the capability, nothing changes. `has`
    // rather than a try/catch around `get`, for the reason given in
    // `#tryUpgrade`.
    if (raw === undefined || !this.#registry.has(CAPABILITIES.GRPC)) return undefined;
    const grpcService = this.#registry.get<IGrpcService>(CAPABILITIES.GRPC);
    // Prefix guard, BEFORE dispatch. `handleRequest` returns `Promise<Response>`
    // and never `null`, so without this every unmatched route in the
    // application would be answered by gRPC's plain-text 404 instead of the
    // kernel's own JSON one. An implementor that predates `claims` claims
    // nothing, which is the safe default.
    return grpcService.available && grpcService.claims?.(raw) === true ? grpcService : undefined;
  }

  /**
   * Tries gRPC dispatch after the middleware pipeline and before route
   * matching. Resolves `IGrpcService` from the registry, asks whether it
   * claims the path, and dispatches with a reconstructed web `Request`.
   *
   * @param ctx - The live request context
   * @param handle - The context handle, for naming the answering procedure
   * @returns `true` when gRPC answered (handler should return)
   */
  async #tryGrpc(ctx: IRequestContext, handle: RequestContextHandle): Promise<boolean> {
    const raw = ctx.raw;
    if (raw === undefined) {
      return false;
    }

    const grpcService = this.#claimingRpc(ctx);
    if (grpcService === undefined) {
      return false;
    }

    // A refusal decidable from HEADERS is answered BEFORE the body is read,
    // and the ordering is the fix rather than an optimisation (V5-5). A
    // native `application/grpc` request is refused whatever its body holds,
    // but a client-streaming or bidirectional call holds its request stream
    // OPEN — so the read below never resolves and the caller receives no
    // frames at all instead of the refusal. `grpcurl` opens a bidirectional
    // reflection stream first, so it hung on every request, which is why
    // M70i's refusal being correct did not help.
    //
    // The kernel does not decide WHAT is refusable: the content types are the
    // plugin's to know (an exact-match set — `startsWith('application/grpc')`
    // would also claim `application/grpc-web+proto`, the format that works),
    // and §2.2 forbids importing it to find out.
    //
    // What the connection can carry, from the adapter's own flag — never from
    // request input. Native `application/grpc` needs trailers, so the plugin
    // refuses it unless this says they reach the client.
    //
    // The client's `signal` travels here rather than on the dispatched
    // `Request`: following a signal from a freshly built `Request` costs about
    // 8% of unary throughput on Node, and the service hands it straight to the
    // call it cancels.
    const transport: RpcTransport = {
      trailers: ctx.request.responseTrailers === true,
      signal: raw.signal,
    };
    const refusal = grpcService.refuses?.(raw, transport) ?? null;
    if (refusal !== null) {
      this.#sendRpcResponse(ctx, await this.#replyFromResponse(refusal));
      return true;
    }

    const body = await this.#rpcBody(ctx, raw, grpcService);
    const reply: RpcReply =
      grpcService.handleRpc !== undefined
        ? await grpcService.handleRpc(this.#rpcCall(ctx, body), transport)
        : // An implementor that predates `handleRpc` takes a fetch `Request`
          // and says nothing about the procedure kind, so it keeps exactly the
          // write it had: buffered. Streaming it instead would make `inject()`
          // — which refuses a streaming body — throw on calls that answered.
          await this.#replyFromResponse(
            await grpcService.handleRequest(this.#rpcFetchRequest(ctx, body)),
          );
    // The answering procedure names the request before its reply is written,
    // so metrics and the span read it as the route. The plugin sets it only
    // for a path in its dispatch map, so an unknown path under the base path
    // cannot mint a new series.
    if (reply.procedure !== undefined) {
      handle.setRoute(reply.procedure);
    }
    this.#sendRpcResponse(ctx, reply);
    return true;
  }

  /**
   * Reads the body an RPC is dispatched with (M139b §3.2).
   *
   * A client-streaming or bidirectional procedure whose body nothing in the
   * pipeline has read gets the UNREAD body stream, so the call makes progress
   * while the client is still sending — bidi and server reflection need that.
   * `raw.bodyUsed` is the consumed flag: every `IRequest` body read either goes
   * through `raw` (the runtime mapping) or leaves `raw` intact (`inject()`),
   * and on Node it is a flag check that does not materialize the request.
   *
   * Everything else is buffered through `ctx.request.bytes()`, which is what
   * keeps the runtime's `maxBodyBytes` bounding unary and server-streaming
   * bodies; a streamed body is bounded per message by the service instead (a
   * total would end every long-lived stream).
   *
   * @param ctx - The live request context
   * @param raw - The undisturbed native request
   * @param grpcService - The resolved service
   * @returns The whole body, or the unread stream
   */
  #rpcBody(
    ctx: IRequestContext,
    raw: Request,
    grpcService: IGrpcService,
  ): Promise<Uint8Array | ReadableStream<Uint8Array>> {
    if (grpcService.streamsRequest?.(raw) === true && !raw.bodyUsed && raw.body !== null) {
      return Promise.resolve(raw.body);
    }
    const body = ctx.request.bytes();
    if (grpcService.handleRpc === undefined) return body;
    // A refused body, one over the size limit, becomes a stream that fails, so
    // that the service answers in the protocol of the call: a gRPC client
    // reads a plain `413` as `Unknown`.
    return body.catch((error: unknown) => {
      if (httpStatusHintOf(error) === undefined) throw error;
      return new ReadableStream<Uint8Array>({ start: (controller) => controller.error(error) });
    });
  }

  /**
   * The RPC handed to `IGrpcService.handleRpc` (M139b §3.11): plain fields, so
   * no fetch `Request` is built per call — that construction, its header copy
   * and its body stream were the largest share of the RPC path's CPU.
   * `headers` is the mapped request's, so a header a middleware set is seen.
   * The client's `signal` travels on `RpcTransport` (§3.2).
   *
   * @param ctx - The live request context
   * @param body - The body from {@linkcode #rpcBody}
   * @returns The call
   */
  #rpcCall(ctx: IRequestContext, body: Uint8Array | ReadableStream<Uint8Array>): RpcCall {
    const { method, url, path, headers } = ctx.request;
    return { method, url, path, headers, body, context: ctx };
  }

  /**
   * The fetch `Request` for an implementor without `handleRpc`, as before.
   *
   * @param ctx - The live request context
   * @param body - The body from {@linkcode #rpcBody}
   * @returns The request
   */
  #rpcFetchRequest(ctx: IRequestContext, body: Uint8Array | ReadableStream<Uint8Array>): Request {
    const base = { method: ctx.request.method, headers: ctx.request.headers };
    if (body instanceof ReadableStream) {
      // `duplex` is required by fetch for a stream body but absent from the DOM
      // `RequestInit` this package compiles against.
      const init: RequestInit & { duplex: 'half' } = { ...base, body, duplex: 'half' };
      return new Request(ctx.request.url, init);
    }
    return new Request(ctx.request.url, {
      ...base,
      // A `Uint8Array` is a valid `BodyInit`, but its backing `ArrayBufferLike`
      // is not narrowed to `ArrayBuffer` under this compiler configuration.
      ...(body.length > 0 ? { body: body as unknown as BodyInit } : {}),
    });
  }

  /**
   * Turns a fetch `Response` — a header-only refusal, or the reply of an
   * implementor without `handleRpc` — into the buffered reply it always was.
   *
   * @param response - The response
   * @returns The reply
   */
  async #replyFromResponse(response: Response): Promise<RpcReply> {
    return {
      status: response.status,
      headers: response.headers,
      body: response.body === null ? null : new Uint8Array(await response.arrayBuffer()),
    };
  }

  /**
   * Writes an RPC reply onto the framework response (M139b §3.1).
   *
   * One implementation for every exit — a refusal, a legacy reply and a
   * dispatched one — so none can come to carry different headers or a
   * different status mapping from another.
   *
   * A stream body is written as a stream, so each message reaches the client
   * as it is produced (V12-39: this used to read the whole body first, holding
   * a server stream back until it ended and a stream that never ends forever).
   * A single response message arrives whole and is sent as-is, which is the
   * cheaper write on every adapter.
   *
   * @param ctx - The request context whose response is written
   * @param reply - The RPC reply to copy across
   */
  #sendRpcResponse(ctx: IRequestContext, reply: RpcReply): void {
    const { body, trailers } = reply;
    const builder = ctx.response as ResponseBuilder;
    builder.status(reply.status);
    // `appendHeader`, not `header`: `header` delegates to `Headers.set`, and a
    // Trailers-Only refusal or a Connect reply can carry repeated headers —
    // `Set-Cookie` above all, which `Headers.entries()` yields once per value
    // rather than comma-joining. Setting per entry would keep only the last.
    for (const [key, value] of reply.headers.entries()) {
      // A guard that refused the call may have set the type of its own answer.
      if (key === 'content-type') builder.header(key, value);
      else builder.appendHeader(key, value);
    }
    if (body === null) {
      builder.send();
      return;
    }
    if (body instanceof ReadableStream) {
      this.#rpcStreams.add(ctx);
      builder.stream(body, trailers === undefined ? undefined : { trailers });
      return;
    }
    builder.send(body);
  }

  /**
   * Reads the application's resolved error responder off the compiled pipeline
   * (M70f re-review, findings 1 & 2).
   *
   * `errorHandler` brands its middleware function with the responder it built
   * at factory time (see `brandErrorResponder` in `@setu-ts/common`). The
   * kernel caches that instance at startup so the pre-pipeline sites — which
   * run before the pipeline and cannot read `ctx.state` — can seed it into
   * their state. The LAST branded stage in execution order (the innermost,
   * i.e. the highest priority number among the selected stages) wins,
   * because that is the stage whose `ctx.state` publication an in-pipeline
   * site would see last. `undefined`
   * when no `errorHandler` is registered, in which case every site keeps the
   * byte-identical no-handler fallback.
   *
   * @param chain - The compiled middleware chain, in execution order
   */
  #resolveErrorResponder(chain: readonly unknown[]): IErrorResponder | undefined {
    let responder: IErrorResponder | undefined;
    for (const stage of chain) {
      // Every compiled stage is a middleware function; `errorResponderOf`
      // reads a brand off it, so narrow `unknown` to `object` first.
      if (typeof stage !== 'function') {
        continue;
      }
      const branded = errorResponderOf(stage);
      if (branded !== undefined) {
        responder = branded;
      }
    }
    return responder;
  }

  /**
   * Builds a bare `400 Bad Request` response for a request URL that cannot be
   * parsed, before the pipeline runs.
   *
   * Pre-pipeline: no request context exists yet, so the responder is seeded
   * from the startup cache ({@linkcode Application.#errorResponder}) into the
   * fresh state map — the same responder `errorHandler` would publish into
   * `ctx.state` were this site inside the pipeline. With no `errorHandler`
   * registered the cache is empty and the framework-default shape is written.
   *
   * The target carries a SAFE request ({@linkcode Application.#safeRequestTarget}),
   * never the raw one: a malformed request URL keeps a throwing `path` getter
   * on the synthetic `IRequest`, and a Problem Details formatter that reads
   * `ctx.request.path` for the `instance` member would throw the URL parser
   * error again inside the responder — turning the configured 400 back into an
   * unhandled `TypeError: Invalid URL` (M70f re-review round 2, finding 1).
   */
  #badRequest(request: IRequest): ResponseBuilder {
    const builder = new ResponseBuilder();
    const state = new Map<string, unknown>();
    if (this.#errorResponder !== undefined) {
      state.set(ERROR_RESPONDER_STATE_KEY, this.#errorResponder);
    }
    respondWithError(
      { state, response: builder, ...this.#safeRequestTarget(request) },
      { status: 400, title: 'Bad Request' },
    );
    return builder;
  }

  /**
   * Builds the `request` member of a pre-pipeline {@linkcode respondWithError}
   * target from a request whose path may be unreadable.
   *
   * A formatted error response needs the request path for the Problem Details
   * `instance` member, and the target's `request` field is typed to supply it.
   * But a request that failed URL parsing carries a `path` getter that throws
   * (the synthetic `IRequest` in {@linkcode Application.inject} and the
   * adapter-mapped requests both derive `path` from `new URL(...)`), so handing
   * the raw request to the responder would make the formatter re-throw inside
   * the very response that is supposed to report the failure.
   *
   * The safe target therefore carries the path only when it can be read
   * without throwing — captured once, up front — and omits the `request` field
   * entirely otherwise, which is the documented shape of
   * {@linkcode ErrorResponderTarget.request} ("when one exists"). A formatter
   * that receives no request answers without an `instance` member, which is
   * the correct RFC 9457 outcome for a request whose path cannot be known.
   *
   * @param request - The request that failed pre-pipeline validation
   * @returns `{ request: { path } }` when the path is readable, `{}` when it is not
   */
  #safeRequestTarget(request: IRequest): { request?: { readonly path: string } } {
    let path: string | undefined;
    try {
      path = request.path;
    } catch {
      path = undefined;
    }
    return path === undefined ? {} : { request: { path } };
  }

  /**
   * Surfaces an exception thrown by an `IWebSocketService`'s upgrade router.
   *
   * The framework's own service reports its failures at their source, where it
   * has route context to add; this covers a third-party service that does not.
   * Guarded exactly like {@linkcode Application.#reportSuppressedHookError}: a
   * missing or itself-broken logger must not turn a refused upgrade into a
   * crashed request.
   *
   * @param cause - Whatever the router threw
   */
  #reportUpgradeRouterFailure(cause: unknown): void {
    try {
      if (!this.#registry.has(CAPABILITIES.LOGGER)) {
        return;
      }
      const logger = guardLogger(this.#registry.get<ILogger>(CAPABILITIES.LOGGER));
      const err = cause instanceof Error ? cause : new Error(String(cause));
      logger.error('WebSocket upgrade router threw and was refused', {
        error: describeError(err),
        stack: err.stack,
      });
    } catch {
      // No safe channel remains — see #reportSuppressedHookError.
    }
  }

  /** Reports a startup-time registry mutation when logging is available. */
  #reportRegistryMutation(
    kind: 'override' | 'unregister',
    token: string,
    plugin: string | undefined,
  ): void {
    try {
      if (!this.#registry.has(CAPABILITIES.LOGGER)) {
        return;
      }
      const logger = guardLogger(this.#registry.get<ILogger>(CAPABILITIES.LOGGER));
      const owner = plugin ?? 'the application';
      const message = `Capability '${token}' was ${
        kind === 'override' ? 'overridden' : 'unregistered'
      } by ${owner}.`;
      if (kind === 'override') {
        logger.info(message);
      } else {
        logger.warn(message);
      }
    } catch {
      // No safe channel remains — a mutation must not make startup fail.
    }
  }

  /**
   * Surfaces an exception thrown by an `onError` hook. The failure is
   * reported through {@linkcode CAPABILITIES.LOGGER} when a logger is
   * registered — the sanctioned framework logging channel (AI_GUIDELINES
   * §11.6 forbids `console` here). The whole method is guarded so a missing
   * or itself-broken logger can never propagate out of request handling: in
   * that doubly-degraded case there is no safe channel left and the error is
   * dropped rather than crashing the request.
   */
  #reportSuppressedHookError(hookError: unknown): void {
    try {
      if (!this.#registry.has(CAPABILITIES.LOGGER)) {
        return;
      }
      const logger = guardLogger(this.#registry.get<ILogger>(CAPABILITIES.LOGGER));
      const err = hookError instanceof Error ? hookError : new Error(String(hookError));
      logger.error('onError hook threw and was suppressed', {
        error: describeError(err),
        stack: err.stack,
      });
    } catch {
      // The logger could not be resolved, or the error could not be read — no safe channel remains without
      // violating the no-console rule; degrade silently.
    }
  }

  /**
   * Surfaces an unhandled request error through the sanctioned logger channel
   * (X11-2). The response body stays opaque — the message is not disclosed to
   * the client (M70b's `maskInternalErrors` decision applied consistently) —
   * but the operator sees the message and stack, with the request identified.
   *
   * Guarded exactly like {@linkcode Application.#reportSuppressedHookError}: a
   * missing or itself-broken logger must not turn an already-failing request
   * into a crashed one.
   *
   * @param error - The unhandled error
   * @param ctx - The request context it occurred in
   * @param status - The status the client gets
   */
  #reportUnhandledError(error: Error, ctx: IRequestContext, status: number): void {
    try {
      // A client that left before the answer is not an error of the service:
      // the line drops to info with the access-log "client closed request"
      // code, and without a logger nothing is written for it.
      const clientAbort = isClientAbort(ctx, error);
      const level = clientAbort ? 'info' : status < 500 ? 'warn' : 'error';
      const fields = requestErrorFields(ctx, error, clientAbort ? 499 : status);
      if (!this.#registry.has(CAPABILITIES.LOGGER)) {
        if (!clientAbort) {
          this.#registry
            .get<IRuntimeServices>(CAPABILITIES.RUNTIME)
            .reportError?.({ level, msg: 'Unhandled request error', ...fields });
        }
        return;
      }
      const logger = guardLogger(this.#registry.get<ILogger>(CAPABILITIES.LOGGER));
      logger[level]('Unhandled request error', fields);
    } catch {
      // Reporting must never replace the original request failure.
    }
  }

  /**
   * Emits a soft `warn`-level diagnostic for each capability a plugin declares
   * in `consumes` that no registered plugin provides. Unlike a missing
   * `dependencies` entry (which fails plugin resolution), an unsatisfied
   * `consumes` does not stop startup — the plugin resolves the capability
   * lazily at request time — but the deferred `services.get` would then throw
   * per request, so surfacing it once at startup, naming the consumer, is the
   * friendlier failure mode.
   *
   * Reported through {@linkcode CAPABILITIES.LOGGER} when a logger is
   * registered — the sanctioned framework logging channel (AI_GUIDELINES §11.6
   * forbids `console` here). The emission is guarded so a missing or
   * itself-broken logger degrades silently rather than turning an advisory
   * warning into a startup failure.
   */
  #warnUnsatisfiedConsumers(): void {
    const unsatisfied = findUnsatisfiedConsumers(this.#plugins, (token) =>
      this.#registry.has(token),
    );
    if (unsatisfied.length === 0) {
      return;
    }
    try {
      if (!this.#registry.has(CAPABILITIES.LOGGER)) {
        return;
      }
      const logger = guardLogger(this.#registry.get<ILogger>(CAPABILITIES.LOGGER));
      for (const { plugin, capability } of unsatisfied) {
        logger.warn(
          `Plugin '${plugin}' consumes capability '${capability}', but no registered plugin provides it. ` +
            `Calls to services.get('${capability}') will fail at runtime — register a plugin that provides it.`,
          { plugin, capability },
        );
      }
    } catch {
      // The logger could not be resolved — no safe channel remains without
      // violating the no-console rule; degrade silently.
    }
  }

  /**
   * Announces a successful `adapter.listen` through the registered logger.
   *
   * Node and Bun print nothing of their own, so before this a booted project
   * looked the same whether it had bound a socket or was still starting. Deno
   * also prints its native "Listening on" banner; this line is additive there,
   * and both are accurate. A `port: 0` request reports an ephemeral port rather
   * than the literal zero. A missing or itself-broken logger degrades silently:
   * it must never turn a successful start into a failure.
   *
   * The bind address is logged under `host`, not `hostname`: the logger adds its
   * own `hostname` field carrying the machine name, so reusing `hostname` here
   * would put two `hostname` keys on one record.
   *
   * @param port - The port `adapter.listen` was asked for
   * @param hostname - The configured hostname, absent when none was supplied
   */
  #announceListening(port: number, hostname?: string): void {
    try {
      if (!this.#registry.has(CAPABILITIES.LOGGER)) {
        return;
      }
      const logger = guardLogger(this.#registry.get<ILogger>(CAPABILITIES.LOGGER));
      if (port === 0) {
        logger.info('Server listening on an ephemeral port');
        return;
      }
      logger.info('Server listening', hostname === undefined ? { port } : { port, host: hostname });
    } catch {
      // The logger could not be resolved — no safe channel remains without
      // violating the no-console rule; degrade silently.
    }
  }

  #validateEnvironment(runtime: IRuntimeServices): void {
    const violations: string[] = [];
    const declarationsByKey = new Map<
      string,
      { readonly name: string; readonly rules: EnvVarSpec }[]
    >();

    for (const { name, spec } of this.#envSpecs) {
      for (const [key, rules] of Object.entries(spec)) {
        const declarations = declarationsByKey.get(key) ?? [];
        declarations.push({ name, rules });
        declarationsByKey.set(key, declarations);
      }
    }

    const defaultsToWrite: {
      readonly key: string;
      readonly value: string;
      readonly name: string;
    }[] = [];

    for (const [key, declarations] of declarationsByKey) {
      const presentValue = runtime.env[key];
      // An absent variable is missing. One that is present as blank text is
      // missing too when a declaration requires it: its default then applies,
      // and without one it is the missing violation.
      const missing =
        presentValue === undefined ||
        (typeof presentValue === 'string' &&
          presentValue.trim() === '' &&
          declarations.some(({ rules }) => rules.required === true));
      const defaults = declarations
        .filter(({ rules }) => rules.default !== undefined)
        .map(({ name, rules }) => ({ name, value: String(rules.default) }));
      const firstDefault = defaults[0];
      const conflictingDefault =
        firstDefault === undefined
          ? undefined
          : defaults.find(({ value }) => value !== firstDefault.value);

      if (missing && conflictingDefault !== undefined && firstDefault !== undefined) {
        violations.push(
          `Environment variable '${key}' has conflicting defaults: ${firstDefault.value} ` +
            `(declared by ${firstDefault.name}) and ${conflictingDefault.value} ` +
            `(declared by ${conflictingDefault.name}).`,
        );
      }

      if (missing && firstDefault === undefined) {
        const required = declarations.find(({ rules }) => rules.required === true);
        if (required !== undefined) {
          violations.push(
            `Required environment variable '${key}' is missing (declared by ${required.name}).`,
          );
          // No value is present to check against a declared type.
          continue;
        }
      }

      const value = missing
        ? conflictingDefault === undefined
          ? firstDefault?.value
          : undefined
        : presentValue;
      if (value !== undefined) {
        for (const { name, rules } of declarations) {
          // `Number('')`, `Number('   ')`, and other blank strings coerce to
          // 0 (not NaN), so an empty/whitespace value would otherwise pass as
          // a valid number. Reject blanks explicitly, and use `isFinite` so
          // `Infinity`/`-Infinity` are rejected too.
          if (rules.type === 'number') {
            const num = Number(value);
            if (value.trim() === '' || !Number.isFinite(num)) {
              violations.push(
                `Environment variable '${key}' expected a number (declared by ${name}).`,
              );
            }
          } else if (rules.type === 'boolean' && value !== 'true' && value !== 'false') {
            violations.push(
              `Environment variable '${key}' expected 'true' or 'false' (declared by ${name}).`,
            );
          }
        }
      }

      if (missing && firstDefault !== undefined && conflictingDefault === undefined) {
        defaultsToWrite.push({ key, value: firstDefault.value, name: firstDefault.name });
      }
    }

    if (violations.length > 0) {
      throw new Error(
        `Environment validation failed with ${violations.length} violation(s):\n` +
          violations.map((v) => `  - ${v}`).join('\n'),
      );
    }

    const attempted: { readonly key: string; readonly before: string | undefined }[] = [];
    for (const { key, value, name } of defaultsToWrite) {
      let written: boolean;
      let observedValue: string | undefined;
      try {
        attempted.push({ key, before: runtime.env[key] });
        written = Reflect.set(runtime.env, key, value);
        observedValue = runtime.env[key];
      } catch {
        written = false;
      }
      if (written && observedValue === value) continue;

      for (const { key: attemptedKey, before } of attempted) {
        try {
          if (before === undefined) Reflect.deleteProperty(runtime.env, attemptedKey);
          else Reflect.set(runtime.env, attemptedKey, before);
        } catch {
          // Roll back every successful write even if a custom environment refuses one.
        }
      }
      violations.push(
        `Could not write default for environment variable '${key}' (declared by ${name}).`,
      );
      break;
    }

    if (violations.length > 0) {
      throw new Error(
        `Environment validation failed with ${violations.length} violation(s):\n` +
          violations.map((v) => `  - ${v}`).join('\n'),
      );
    }
  }

  /**
   * Tells the adapter the drain has begun (HTTP/2 `GOAWAY`, idle keep-alive
   * connections closed), so clients stop sending here while in-flight work
   * finishes. A throw is logged and never stops the shutdown.
   */
  #beginDrain(): void {
    const handle = this.#serverHandle;
    if (handle === null || !this.#registry.has(CAPABILITIES.HTTP_ADAPTER)) return;
    const adapter = this.#registry.get<IHttpAdapter>(CAPABILITIES.HTTP_ADAPTER);
    if (adapter.beginDrain === undefined) return;
    try {
      adapter.beginDrain(handle);
    } catch (error) {
      this.#logSafely('warn', 'Beginning the shutdown drain failed', {
        error: describeError(error),
      });
    }
  }

  async #drainRequests(runtime: IRuntimeServices): Promise<{
    durationMs: number;
    remaining: number;
    timedOut: boolean;
    deadline: number;
  }> {
    // Monotonic clock: this is a duration budget, so it must not be measured
    // with `now()` (wall clock), which an NTP step can move backwards — cutting
    // the drain short or extending it past the configured bound.
    const startedAt = runtime.hrtime();
    const deadline = startedAt + this.#drainTimeoutMs;
    // Iteration cap: a manual test clock that never advances would otherwise
    // spin forever (the deadline never arrives). One poll per interval of the
    // bound, plus one, is the bound's worth of real polling under a normal
    // clock, and a hard ceiling regardless.
    let polls = 0;
    const maxPolls = Math.ceil(this.#drainTimeoutMs / DRAIN_POLL_MS) + 1;

    while (this.#inFlight > 0 && runtime.hrtime() < deadline && polls < maxPolls) {
      polls++;
      // Never past the deadline: the last poll waits only the time remaining.
      const wait = Math.min(DRAIN_POLL_MS, Math.max(0, deadline - runtime.hrtime()));
      await new Promise<void>((resolve) => {
        runtime.setTimeout(() => resolve(), wait);
      });
    }
    const remaining = this.#inFlight;
    return {
      durationMs: runtime.hrtime() - startedAt,
      remaining,
      timedOut: remaining > 0,
      deadline,
    };
  }
}

/**
 * Creates a new kernel application instance.
 *
 * @param options - Optional application configuration including pre-registered plugins
 * @returns The kernel application instance with inject() capability
 * @example
 * ```typescript
 * import { createApplication } from '@setu-ts/kernel';
 *
 * const app = createApplication({
 *   plugins: [RuntimePlugin()],
 * });
 *
 * await app.start({ port: 3000 });
 * ```
 * @since 0.1.0
 */
export function createApplication(options?: ApplicationOptions): IKernelApplication {
  checks.object('options', options);
  const plugins = options?.plugins;
  if (plugins !== undefined && !Array.isArray(plugins)) {
    throw new TypeError(
      `kernel: 'plugins' must be a list of plugins; received ${describeValueKind(plugins)}.`,
    );
  }
  const app = new Application(options);
  for (const plugin of plugins ?? []) {
    app.register(plugin);
  }
  return app;
}
