/**
 * Request context factory — creates a fresh per-request context whose cold
 * members (identity, child registry, state, query, signal) are resolved on
 * first read rather than eagerly.
 *
 * @module
 */
import { CAPABILITIES, guardLogger, sealRequestIdentity } from '@setu-ts/common';
import type { ILogger, IRequest, IRequestContext, IServiceRegistry } from '@setu-ts/common';
import type { IRuntimeServices } from '@setu-ts/common';

import type { ServiceRegistry } from '../registry/service-registry.ts';
import { ResponseBuilder } from './response.ts';
import type { ResponseShaper } from './response.ts';
import { keepAlive, runDeferred } from './deferred.ts';
import type { DeferredCleanup } from './deferred.ts';

/**
 * Internal result of {@linkcode createRequestContext}: the immutable
 * {@linkcode IRequestContext} plus route and params mutators the kernel uses
 * to install matched route parameters after routing. This shape is NOT
 * exported from the package public API — only the kernel dispatch path
 * uses `setParams`.
 * @since 0.11.0
 * @internal
 */
export interface RequestContextHandle {
  /** The per-request context. */
  readonly ctx: IRequestContext;
  /** Tracks handler promises on middleware paths that can settle early. */
  trackHandler?: boolean;
  /** Always settles successfully after recorded selector and handler work, including rejection. */
  pendingHandler?: Promise<void>;
  /** Whether the latest recorded selector and handler work has settled. */
  handlerSettled?: boolean;
  /**
   * What the tracked handler work rejected with, when it did. A request that
   * ends unanswered reports it as its error's `cause`.
   * @since 0.15.0
   */
  handlerError?: unknown;
  /** Replaces the params exposed by `ctx.params` (used after route match). */
  setParams(params: Record<string, string>): void;
  /** Sets the matched route template before route middleware runs. */
  setRoute(route: string): void;
  /**
   * Installs (or clears) the matched route's precomputed response shaper.
   * @param shaper - The route's shaper, or `undefined` for no shaping
   * @since 0.14.0
   * @internal Called by dispatch only.
   */
  setResponseShaper(shaper: ResponseShaper | undefined): void;
  /**
   * Marks completion and takes ownership of the lazily allocated cleanup list.
   * @returns The registered callbacks, or undefined for an unused context
   * @since 0.11.0
   */
  takeDeferred(): DeferredCleanup[] | undefined;
  /**
   * Stops reporting the request signal's abort, once the response has been
   * handed back.
   * @since 0.14.0
   */
  disarmAbort(): void;
  /**
   * Whether an abort before the response was already reported, so a streamed
   * body that later sees the same abort does not report it twice.
   * @since 0.14.0
   */
  readonly abortReported: boolean;
}

/** Shared empty params — replaced by `setParams` once a route matches. */
const EMPTY_PARAMS: Readonly<Record<string, string>> = Object.freeze({});

/**
 * The per-request context, as a class so that every accessor lives on ONE
 * shared prototype.
 *
 * The class is load-bearing rather than stylistic. An earlier attempt at the
 * same laziness using own-property getters on a fresh object literal per
 * request measured **13% slower** than eager construction, because each
 * request got its own hidden class. Declared once on a prototype, the same
 * getters are monomorphic.
 *
 * Cold members are resolved on first read. The eager versions each cost every
 * request in the application to serve the minority that reads them: a child
 * registry allocation, a `crypto`-backed UUID, a `Map`, a `URL` parse for the
 * query string (the second in the request's life — the adapter already parsed
 * one), and — on Node — an `AbortController`, because
 * `@hono/node-server`'s lightweight Request creates one on first `signal` read.
 */
class RequestContext implements IRequestContext {
  readonly request: IRequest;
  readonly response: ResponseBuilder;
  readonly startTime: number;

  readonly #registry: ServiceRegistry;
  readonly #runtime: IRuntimeServices;
  #params: Readonly<Record<string, string>> = EMPTY_PARAMS;
  #route: string | undefined;
  #id: string | undefined;
  #services: IServiceRegistry | undefined;
  #logger: ILogger | undefined;
  #state: Map<string, unknown> | undefined;
  #query: Readonly<Record<string, string>> | undefined;
  #search: URLSearchParams | undefined;
  #signal: AbortSignal | undefined;
  #deferred: DeferredCleanup[] | undefined;
  #completed = false;
  #slotKey: object | undefined;
  #slotValue: unknown;
  #slotOverflow: { readonly key: object; readonly value: unknown }[] | undefined;
  readonly #onAbort: ((ctx: IRequestContext) => void) | undefined;
  /** The signal listener `#watchAbort` attached, until it is removed. */
  #abortWatch: { readonly signal: AbortSignal; readonly aborted: () => void } | undefined;
  /** Set by `disarmAbort`; once set, no later `defer` attaches a watcher. */
  #abortDisarmed = false;
  /** Set when an abort before the response was reported. */
  #abortReported = false;

  constructor(
    request: IRequest,
    registry: ServiceRegistry,
    runtime: IRuntimeServices,
    onAbort?: (ctx: IRequestContext) => void,
  ) {
    this.#onAbort = onAbort;
    this.request = request;
    this.#registry = registry;
    this.#runtime = runtime;
    this.response = new ResponseBuilder();
    // Monotonic, and read eagerly on purpose: it is the request's start, so a
    // lazy read would time the first access rather than the request.
    this.startTime = runtime.hrtime();
    // `raw` is OMITTED, not set to undefined, when the adapter supplied none:
    // `IRequestContext.raw` is optional and the workspace compiles under
    // `exactOptionalPropertyTypes`, so a getter returning `undefined` is not
    // assignable. This reproduces the pre-M87 conditional-spread behaviour.
    if (request.raw !== undefined) {
      (this as unknown as { raw: Request }).raw = request.raw;
    }
  }

  /** Unique request ID. */
  get id(): string {
    this.#id ??= this.#runtime.uuid();
    return this.#id;
  }

  /** @inheritdoc */
  get logger(): ILogger | undefined {
    if (this.#logger === undefined && this.#registry.has(CAPABILITIES.LOGGER)) {
      const logger = guardLogger(this.#registry.get<ILogger>(CAPABILITIES.LOGGER));
      this.#logger = logger.child({ requestId: this.id });
    }
    return this.#logger;
  }

  /** The request-scoped child service registry. */
  get services(): IServiceRegistry {
    this.#services ??= this.#registry.createChild();
    return this.#services;
  }

  /** Matched route parameters — empty until the kernel calls `setParams`. */
  get params(): Readonly<Record<string, string>> {
    return this.#params;
  }

  /** Parsed query-string parameters. */
  get query(): Readonly<Record<string, string>> {
    if (this.#query === undefined) {
      const query: Record<string, string> = {};
      for (const [key, value] of this.#searchParams().entries()) {
        query[key] = value;
      }
      this.#query = query;
    }
    return this.#query;
  }

  /** Every value the query string sends under one name, in order; empty when it sends none. */
  queries(name: string): readonly string[] {
    return this.#searchParams().getAll(name);
  }

  /** The query string, parsed once per request. */
  #searchParams(): URLSearchParams {
    this.#search ??= new URL(this.request.url).searchParams;
    return this.#search;
  }

  /** Per-request scratch state. */
  get state(): Map<string, unknown> {
    this.#state ??= new Map();
    return this.#state;
  }

  /**
   * An abort signal that is live for the life of the request.
   *
   * Falls back to a never-aborting sentinel when the incoming request carries
   * no signal (an injected or test-constructed request), so handlers always
   * have something to listen on.
   *
   * The sentinel is constructed **per request**, never once at module scope:
   * Cloudflare Workers refuses `new AbortController()` in global scope
   * ("Disallowed operation called within global scope"), because an
   * AbortController is bound to an I/O context. A module-scope one made every
   * application fail to boot on workerd. Caching a single instance lazily is
   * not a fix either — workerd would then refuse to use a controller created
   * for one request on behalf of another.
   */
  get signal(): AbortSignal {
    this.#signal ??= this.request.signal ?? new AbortController().signal;
    return this.#signal;
  }

  /** Installs matched route parameters after routing. */
  setParams(params: Record<string, string>): void {
    this.#params = params;
  }

  /** The matched route template; `undefined` before routing and on a 404. */
  get route(): string | undefined {
    return this.#route;
  }

  /** Installs the matched route template before route middleware runs. */
  setRoute(route: string): void {
    this.#route = route;
  }

  /**
   * Installs (or clears) the matched route's precomputed response shaper.
   *
   * @param shaper - The route's shaper, or `undefined` for no shaping
   * @since 0.14.0
   */
  setResponseShaper(shaper: ResponseShaper | undefined): void {
    this.response.setResponseShaper(shaper);
  }

  /**
   * Gets an owner-keyed request value without allocating storage for the first key.
   * `create` must not call `slot` with its own key.
   * @param key - The owner's private identity key
   * @param create - Factory used when the key is absent
   * @returns The value held for this key
   * @throws {Error} If creation fails; no entry is stored
   * @since 0.11.0
   */
  slot<T>(key: object, create: () => T): T {
    if (this.#slotKey === key) return this.#slotValue as T;
    if (this.#slotOverflow !== undefined) {
      for (const entry of this.#slotOverflow) {
        if (entry.key === key) return entry.value as T;
      }
    }
    const value = create();
    if (this.#slotKey === undefined) {
      this.#slotKey = key;
      this.#slotValue = value;
    } else {
      (this.#slotOverflow ??= []).push({ key, value });
    }
    return value;
  }

  /**
   * Registers cleanup lazily; late registrations run immediately. Asynchronous
   * cleanup is bounded at 5000 ms; expiry warns once and continues, ignoring
   * later settlement. Synchronous cleanup stays synchronous and untimed.
   */
  defer(cleanup: DeferredCleanup): void {
    if (this.#completed) {
      // After the response: on a platform that ends the invocation with it,
      // an asynchronous cleanup is kept alive through the runtime's waitUntil.
      const pending = runDeferred([cleanup], this.#registry);
      if (pending !== undefined) keepAlive(this.#registry, pending);
      return;
    }
    if (this.#deferred === undefined) {
      // Stored before the watch attaches: an already-aborted signal is
      // reported at once, and a failing report must not lose this cleanup.
      this.#deferred = [cleanup];
      this.#watchAbort();
      return;
    }
    this.#deferred.push(cleanup);
  }

  /**
   * Reports, once, a request whose own signal aborts before the response
   * settled: the client (or a caller's deadline) went away. It runs no
   * cleanup: those wait for the handler to settle, since a request scope or
   * a concurrency slot released under a running handler is still in use
   * (security audit, §3.12 revised). Attached only on the first `defer`, and
   * only when the adapter's request carries a signal: the `signal` getter is
   * never read here, because it allocates a controller for a request with
   * none.
   */
  #watchAbort(): void {
    if (this.#abortDisarmed) return;
    const signal = this.request.signal;
    if (signal === undefined) return;
    const aborted = (): void => {
      if (this.#abortWatch === undefined) return;
      this.disarmAbort();
      this.#abortReported = true;
      try {
        this.#onAbort?.(this);
      } catch {
        // A broken reporter must not reach the handler that called defer().
      }
    };
    this.#abortWatch = { signal, aborted };
    // Already aborted: reported now, before a synchronous settle in the same
    // turn could disarm the watch.
    if (signal.aborted) {
      aborted();
      return;
    }
    signal.addEventListener('abort', aborted, { once: true });
  }

  /**
   * Stops watching the request's signal: the response has been handed back,
   * so a later abort is not a client that left before it. Deno's legacy
   * `request.signal` aborts after every successful response, which would
   * otherwise run cleanups under a handler that is still running behind an
   * early middleware response. Sticky: a first `defer` made after this call
   * attaches no watcher.
   */
  disarmAbort(): void {
    this.#abortDisarmed = true;
    const watch = this.#abortWatch;
    if (watch === undefined) return;
    this.#abortWatch = undefined;
    watch.signal.removeEventListener('abort', watch.aborted);
  }

  /** Whether an abort before the response was reported. */
  get abortReported(): boolean {
    return this.#abortReported;
  }

  /**
   * Internal completion handoff; no list is allocated for an unused request.
   * Takes the cleanups only: the abort report stays armed until the kernel
   * hands the response back (`disarmAbort`), which a buffered response's
   * asynchronous cleanup can delay.
   */
  takeDeferred(): DeferredCleanup[] | undefined {
    this.#completed = true;
    const cleanups = this.#deferred;
    this.#deferred = undefined;
    return cleanups;
  }
}

/**
 * The handle, as a class so that its accessor lives on one shared prototype.
 *
 * An accessor on an object literal is a new function for each object. When that
 * function closes over the request, V8 keeps the finished request alive past the
 * quick garbage collections; one installed with `Object.defineProperty` does the
 * same. As a literal, this handle cost about 12% of the requests a second on a
 * route without a database. ESLint refuses the literal form in this package.
 */
class ContextHandle implements RequestContextHandle {
  readonly ctx: RequestContext;
  trackHandler?: boolean;
  pendingHandler?: Promise<void>;
  handlerSettled?: boolean;
  handlerError?: unknown;

  constructor(ctx: RequestContext) {
    this.ctx = ctx;
  }

  setParams(params: Record<string, string>): void {
    this.ctx.setParams(params);
  }

  setRoute(route: string): void {
    this.ctx.setRoute(route);
  }

  setResponseShaper(shaper: ResponseShaper | undefined): void {
    this.ctx.setResponseShaper(shaper);
  }

  takeDeferred(): DeferredCleanup[] | undefined {
    return this.ctx.takeDeferred();
  }

  disarmAbort(): void {
    this.ctx.disarmAbort();
  }

  get abortReported(): boolean {
    return this.ctx.abortReported;
  }
}

/**
 * Creates a per-request {@linkcode IRequestContext}.
 *
 * The returned `ctx.params` is a readonly getter over an internal slot;
 * use {@linkcode RequestContextHandle.setParams} on the returned handle
 * to update it after routing (the kernel does this in its dispatch
 * terminal). This avoids mutating a `readonly` field via a cast.
 *
 * @param request - The incoming request
 * @param registry - The application-scoped service registry (a child is created
 *   on first `ctx.services` read)
 * @param runtime - Runtime services for uuid and hrtime
 * @param onAbort - Called once when the request's signal aborts before the
 *   response is handed back (it runs no cleanup)
 * @returns The request context handle
 * @since 0.11.0
 * @internal
 */
export function createRequestContext(
  request: IRequest,
  registry: ServiceRegistry,
  runtime: IRuntimeServices,
  onAbort?: (ctx: IRequestContext) => void,
): RequestContextHandle {
  sealRequestIdentity(request);
  return new ContextHandle(new RequestContext(request, registry, runtime, onAbort));
}
