/**
 * The replica side of the Durable Object realtime backplane.
 *
 * @module
 * @since 0.2.0
 */

import type {
  ILogger,
  IRealtimeConnectionLink,
  IRealtimeHandlerErrorReporter,
  IRealtimeLinkBackplane,
  IRuntimeServices,
  RealtimeFrame,
  RealtimeFrameHandler,
} from '@setu-ts/common';
import {
  createRealtimeHandlerErrorReporter,
  describeError,
  dispatchRealtimeFrame,
  optionChecks,
  withDeadline,
} from '@setu-ts/common';

import type { IDurableObjectNamespace } from '../bindings/facades.ts';
import type {
  DurableObjectMessageEvent,
  IDurableObjectClientSocket,
} from '../durable-objects/do-facades.ts';
import { asUpgradeResponse } from '../durable-objects/do-facades.ts';
import { isRealtimeFrame } from '../durable-objects/frame-guard.ts';
import { ConnectionLink, keepAliveQuietly } from './connection-link.ts';

/** The synthetic URL the stub is fetched with. Only the path is meaningful. */
const CONNECT_URL = 'https://realtime-backplane.internal/connect';

/** The synthetic URL a frame is POSTed to for fan-out without a socket. */
const PUBLISH_URL = 'https://realtime-backplane.internal/publish';

/** How long one `connect()` call waits for the socket to open. */
const CONNECT_TIMEOUT_MS = 10_000;

/** One open attempt, shared by the calls that arrive while it runs. */
interface OpenAttempt {
  readonly done: Promise<void>;
  /** Set when a caller's bound ran out: a socket that still arrives is closed. */
  abandoned: boolean;
}

/**
 * Options for {@linkcode DurableObjectBackplane}.
 *
 * @since 0.2.0
 */
export interface DurableObjectBackplaneOptions {
  /**
   * This instance's identity, stamped on every published frame.
   *
   * Must be unique per replica; `runtime.uuid()` is what the plugin passes.
   */
  readonly origin: string;
  /**
   * The Durable Object binding name, used only in error messages.
   */
  readonly binding: string;
  /**
   * The object name every replica shares, from `idFromName`.
   *
   * Two applications sharing one namespace must use different topics, or each
   * receives the other's frames.
   */
  readonly topic: string;
  /**
   * Logger accessor for reporting a transport failure.
   *
   * A **thunk**, never a captured value: the kernel answers `ctx.logger` as
   * `undefined` until a logger is registered, and a logger may be registered
   * imperatively after this plugin's `register()` runs. Capturing the value
   * would silence every report for that application.
   */
  readonly logger?: () => ILogger | undefined;
  /**
   * Receives every subscriber throw or rejection instead of default logging.
   * The hook may be async; what it throws or rejects with is swallowed.
   * @since 0.11.0
   */
  readonly onHandlerError?: (error: unknown, frame: RealtimeFrame) => void;
  /**
   * Keeps a {@linkcode DurableObjectBackplane.publishViaHub} POST alive after
   * the response it was issued from has been sent, and a connection link's
   * open alive when its connection closes first, so the socket that arrives is
   * still closed at the hub, and a {@linkcode DurableObjectBackplane.connect}
   * open that its request does not wait for. Absent, the POST is awaited by its
   * caller's promise only, and on workerd the hub can keep such a socket open.
   * @since 0.14.0
   */
  readonly waitUntil?: (promise: Promise<unknown>) => void;
  /**
   * Timers for a connection link's reopen delays, required to open links, and
   * for the 10 second bound on {@linkcode DurableObjectBackplane.connect}.
   * @since 0.14.0
   */
  readonly timers?: Pick<IRuntimeServices, 'setTimeout' | 'clearTimeout'>;
}

/**
 * Carries {@linkcode RealtimeFrame}s between replicas through one Durable
 * Object per topic (the hub).
 *
 * Two paths, because workerd ties every I/O object to the request that
 * created it and touching it from another request throws:
 *
 * - **Per-connection links** ({@linkcode DurableObjectBackplane.openConnectionLink},
 *   {@linkcode DurableObjectBackplane.publishViaHub}) are what WebSocket rooms
 *   and SSE streams use on Workers. Each client connection opens its own link from its own
 *   request, so every frame for it is delivered in the request that owns its
 *   connection; a broadcast from any other request is POSTed to the hub, which
 *   needs no socket. Client sockets are request-bound, never isolate-wide, so
 *   a room cannot write to all its members from one request.
 * - **The isolate socket** (`connect`/`subscribe`) receives frames for an
 *   application that subscribes itself. Only `connect` opens it, and it is
 *   retired when it reports a close or an error, so the next `connect` reopens
 *   it. `publish` sends through the hub's HTTP publish rather than this socket,
 *   so publishes from different requests never touch a socket another request
 *   owns; the frame's `origin` is what drops this replica's own echo. The
 *   socket itself still belongs to the request that opened it. On local
 *   workerd it keeps receiving after that request has answered; on the
 *   platform that is unverified. A replica hears a frame only once its socket
 *   has joined the hub, so frames published before then are not delivered.
 *   Each publish is its own call to the hub, and the platform orders calls
 *   only within one stub, which (like the socket) cannot be kept across
 *   requests, so other replicas may receive one replica's frames out of order.
 *
 * @example
 * ```typescript
 * app.register(CloudflarePlugin({
 *   env,
 *   waitUntil,
 *   durableObject: { binding: 'REALTIME', topic: 'chat' },
 * }));
 * // websocket-plugin and sse-plugin resolve it themselves; nothing else to wire.
 * ```
 * @since 0.2.0
 */
export class DurableObjectBackplane implements IRealtimeLinkBackplane {
  readonly origin: string;
  readonly #namespace: IDurableObjectNamespace;
  readonly #options: DurableObjectBackplaneOptions;
  readonly #handlers = new Set<RealtimeFrameHandler>();
  readonly #handlerReporter: IRealtimeHandlerErrorReporter;

  #socket: IDurableObjectClientSocket | undefined;
  /**
   * The in-flight (or settled) open, so overlapping calls join one attempt
   * instead of each opening its own socket. Cleared on failure, on close, and
   * whenever the socket drops, so the next `connect()` genuinely reopens.
   */
  #opening: OpenAttempt | undefined;
  /** Set by `close()`, cleared by `connect()`; nothing is published while set. */
  #closed = false;
  /**
   * Bumped by `close()`. An attempt captures this on entry and compares before
   * publishing its socket, so a close landing mid-attempt retires the socket
   * rather than letting it arrive on a closed backplane with nothing holding a
   * reference to shut it down.
   */
  #generation = 0;
  /** Set by a hub publish that failed for the hub's reason, cleared by one that succeeds. */
  #publishFailing = false;

  /**
   * @param namespace - The Durable Object namespace binding
   * @param options - Identity, topic, and the logger thunk
   */
  constructor(namespace: IDurableObjectNamespace, options: DurableObjectBackplaneOptions) {
    const checks = optionChecks('cloudflare-plugin');
    const config = checks.required.object('options', options);
    const logger = checks.func('logger', config.logger)?.bind(config);
    const waitUntil = checks.func('waitUntil', config.waitUntil)?.bind(config);
    const onHandlerError = checks.func('onHandlerError', config.onHandlerError)?.bind(config);
    this.#namespace = namespace;
    this.origin = checks.required.text('origin', config.origin);
    this.#options = {
      origin: this.origin,
      binding: checks.required.text('binding', config.binding),
      topic: checks.required.text('topic', config.topic),
      ...(logger === undefined ? {} : { logger }),
      ...(waitUntil === undefined ? {} : { waitUntil }),
      ...(config.timers === undefined ? {} : { timers: config.timers }),
    };
    this.#handlerReporter = createRealtimeHandlerErrorReporter({
      source: 'cloudflare: backplane',
      logger: () => logger?.(),
      ...(onHandlerError === undefined ? {} : { onHandlerError }),
    });
  }

  /**
   * Opens the socket to the Durable Object, for an application that calls
   * {@linkcode DurableObjectBackplane.subscribe} itself. Idempotent and
   * concurrency-safe. With `timers` it waits 10 seconds, then rejects, and the
   * next call opens again: an open whose request ended never settles, and
   * joining it would wait forever.
   *
   * @throws {CloudflareUnsupportedError} When the object answers an upgrade
   * with no `webSocket` member
   * @throws {Error} When the hub does not answer within 10 seconds
   */
  async connect(): Promise<void> {
    this.#closed = false;
    let attempt = this.#opening;
    if (attempt === undefined) {
      attempt = this.#startOpen();
      this.#opening = attempt;
    }
    const joined = attempt;
    const waited = this.#withinBound(joined);
    keepAliveQuietly(
      this.#options.waitUntil,
      waited.catch(() => {}),
    );
    try {
      await waited;
    } catch (error) {
      // Only retract the attempt this call awaited; clearing unconditionally
      // would let a late waiter on an old failure wipe a newer attempt's memo.
      if (this.#opening === joined) {
        this.#opening = undefined;
      }
      throw error;
    }
  }

  /** Waits for an attempt, abandoning it once this call's own bound runs out. */
  #withinBound(attempt: OpenAttempt): Promise<void> {
    const timers = this.#options.timers;
    if (timers === undefined) return attempt.done;
    return withDeadline(() => attempt.done, {
      timeoutMs: CONNECT_TIMEOUT_MS,
      onTimeout: () => {
        attempt.abandoned = true;
        return openTimeout(this.#options.binding);
      },
      timing: {
        setTimer: (fn, ms) => timers.setTimeout(fn, ms),
        clearTimer: (handle) => {
          timers.clearTimeout(handle);
        },
      },
    });
  }

  /** Starts one attempt; the caller shares it through the memo. */
  #startOpen(): OpenAttempt {
    const { promise, resolve } = Promise.withResolvers<void>();
    const attempt: OpenAttempt = { done: promise, abandoned: false };
    resolve(this.#open(attempt));
    // The open itself, not only the bounded wait: a socket that arrives after
    // the bound is closed here, in the request that owns it.
    keepAliveQuietly(
      this.#options.waitUntil,
      promise.catch(() => {}),
    );
    return attempt;
  }

  /**
   * Performs one open attempt, publishing the socket only once it is live.
   *
   * @param attempt - This attempt, read after the socket arrives
   * @throws {CloudflareUnsupportedError} When the upgrade carries no socket
   */
  async #open(attempt: OpenAttempt): Promise<void> {
    const generation = this.#generation;
    const stub = this.#namespace.get(this.#namespace.idFromName(this.#options.topic));
    const response = await stub.fetch(CONNECT_URL, {
      headers: { Upgrade: 'websocket' },
    });
    const socket = asUpgradeResponse(response, this.#options.binding).webSocket;
    socket.accept();

    if (generation !== this.#generation || attempt.abandoned) {
      // A close() landed mid-attempt, or its caller stopped waiting. Publishing
      // now would hand a live socket to a closed backplane, or beside a newer
      // attempt's, where nothing holds a reference to shut it down.
      this.#closeQuietly(socket);
      // Another call may still be waiting on this attempt; it must not take an
      // attempt that kept no socket for an open one.
      if (attempt.abandoned) throw openTimeout(this.#options.binding);
      return;
    }

    socket.addEventListener('message', (event) => {
      // A socket closed from another request can stay open on workerd; it must
      // not deliver beside the one a later connect() opens.
      if (this.#socket !== socket) return;
      this.#receive(event);
    });
    // A dropped socket must not leave the memo pointing at a resolved attempt,
    // or a later connect() would join it and open nothing.
    socket.addEventListener('close', () => {
      this.#retire(socket);
    });
    socket.addEventListener('error', () => {
      this.#retire(socket);
    });

    this.#socket = socket;
  }

  /**
   * Publishes a frame to every other subscribed replica, through the hub's
   * HTTP publish. Never opens or uses a socket, so it works from any request;
   * call {@linkcode DurableObjectBackplane.connect} to receive. A failed POST is
   * logged, never thrown. After {@linkcode DurableObjectBackplane.close} it
   * sends nothing until `connect()` is called again.
   *
   * @param frame - The frame to publish
   */
  publish(frame: RealtimeFrame): Promise<void> {
    // An open here once held every publish back: a socket belongs to the
    // request that opened it, and an open cancelled with its request never
    // settles (V14-111). The hub fans a POST out to every socket, this
    // replica's own included, and the origin check in #receive drops that echo.
    if (this.#closed) return Promise.resolve();
    return this.publishViaHub(frame);
  }

  /**
   * Opens one connection's own link to the hub, from the request that owns
   * the connection.
   * @param connectionId - The connection's own id: excluded from the frames its
   *   link queues, and named in log lines
   * @param deliver - Receives every frame the hub sends the link
   * @returns The link
   * @throws {Error} When the backplane was built without `timers`
   * @since 0.14.0
   */
  openConnectionLink(
    connectionId: string,
    deliver: (frame: RealtimeFrame) => void,
  ): IRealtimeConnectionLink {
    const timers = this.#options.timers;
    if (timers === undefined) {
      throw new Error('DurableObjectBackplane: openConnectionLink needs the timers option');
    }
    return new ConnectionLink({
      hub: () => this.#namespace.get(this.#namespace.idFromName(this.#options.topic)),
      binding: this.#options.binding,
      topic: this.#options.topic,
      connectionId,
      deliver,
      timers,
      ...(this.#options.logger === undefined ? {} : { logger: this.#options.logger }),
      ...(this.#options.waitUntil === undefined ? {} : { waitUntil: this.#options.waitUntil }),
      handToHub: (frame) => {
        void this.publishViaHub(frame);
      },
    });
  }

  /**
   * Publishes a frame to every link and socket through the hub with an HTTP
   * POST, which needs no socket and so works from any request. Handed to
   * `waitUntil` when one was given, so a route that answers first does not cut
   * it off. A failure is logged, never thrown.
   * @param frame - The frame to publish
   * @returns Resolves once the hub answered (or the POST failed)
   * @since 0.14.0
   */
  publishViaHub(frame: RealtimeFrame): Promise<void> {
    const posted = this.#post(frame);
    keepAliveQuietly(this.#options.waitUntil, posted);
    return posted;
  }

  /** The POST itself, with its failure reported. */
  async #post(frame: RealtimeFrame): Promise<void> {
    let status: number;
    try {
      const stub = this.#namespace.get(this.#namespace.idFromName(this.#options.topic));
      const response = await stub.fetch(PUBLISH_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(frame),
      });
      status = response.status;
    } catch (error) {
      this.#reportOutage({ error: failureText(error) });
      return;
    }
    if (status >= 200 && status < 300) {
      this.#publishFailing = false;
      return;
    }
    // The hub refuses a frame above its cap with 413 and a body that is not
    // UTF-8 with 400: that frame's fault, reported each time. Any other answer
    // is the hub's (or the binding's), reported once per run of failures.
    if (status === 413 || status === 400) this.#reportPublishFailure({ status });
    else this.#reportOutage({ status });
  }

  /** Reports a hub failure once per run of them: while a hub is down every broadcast lands here. */
  #reportOutage(detail: { readonly status: number } | { readonly error: string }): void {
    if (this.#publishFailing) return;
    // Marked only once the warning reached a logger, so an outage that began
    // before one was registered is still reported once it is.
    this.#publishFailing = this.#reportPublishFailure(detail);
  }

  /**
   * Logs one failed hub publish, without frame content; a logger that throws
   * is ignored.
   *
   * @returns Whether a logger took the line
   */
  #reportPublishFailure(detail: { readonly status: number } | { readonly error: string }): boolean {
    try {
      const logger = this.#options.logger?.();
      if (logger === undefined) return false;
      logger.warn('cloudflare: backplane publish failed', {
        topic: this.#options.topic,
        ...detail,
      });
      return true;
    } catch {
      // Only the log line is lost.
      return false;
    }
  }

  /**
   * Registers a handler for frames arriving from other replicas.
   *
   * @param handler - Invoked per arriving frame
   * @returns A function that removes this handler
   */
  subscribe(handler: RealtimeFrameHandler): Promise<() => void> {
    this.#handlers.add(handler);
    return Promise.resolve(() => {
      this.#handlers.delete(handler);
    });
  }

  /**
   * Closes the socket, drops every handler, and makes `publish()` send nothing
   * until the next `connect()`. Connection links are closed by their owners,
   * and keep sending through the hub until then.
   */
  close(): Promise<void> {
    this.#closed = true;
    // Invalidate any open still in flight before reading the field below: it
    // has not published its socket yet, so this is what tells it to retire.
    this.#generation++;
    this.#handlers.clear();
    const socket = this.#socket;
    this.#socket = undefined;
    this.#opening = undefined;
    if (socket !== undefined) {
      this.#closeQuietly(socket);
    }
    return Promise.resolve();
  }

  /**
   * Drops a socket that is no longer usable, so the next `connect()` reopens.
   *
   * Guarded on identity: a late `close` event from an already-replaced socket
   * must not retire the live one.
   *
   * @param socket - The socket reporting itself dead
   */
  #retire(socket: IDurableObjectClientSocket): void {
    if (this.#socket !== socket) return;
    this.#socket = undefined;
    this.#opening = undefined;
    // Closed, not only dropped: an unreferenced socket stays open at the hub,
    // which keeps fanning every frame out to it.
    this.#closeQuietly(socket);
  }

  /**
   * Closes a socket without letting a failure escape.
   *
   * @param socket - The socket to close
   */
  #closeQuietly(socket: IDurableObjectClientSocket): void {
    try {
      socket.close(1000, 'backplane closed');
    } catch {
      // Already closed, or closing — either way there is no caller to inform
      // and nothing left to clean up.
      return;
    }
  }

  /**
   * Parses one arriving message and hands it to the handlers.
   *
   * A Durable Object namespace is shared infrastructure, so unparseable or
   * foreign traffic is dropped rather than allowed to throw inside a socket
   * event listener, where nothing would catch it.
   *
   * @param event - The socket message event
   */
  #receive(event: DurableObjectMessageEvent): void {
    if (typeof event.data !== 'string') return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(event.data);
    } catch {
      return;
    }
    // The own-origin check is what keeps a replica from hearing itself: its
    // publishes go through the hub's HTTP publish, which fans out to every
    // socket, this replica's own included.
    if (!isRealtimeFrame(parsed) || parsed.origin === this.origin) {
      return;
    }
    dispatchRealtimeFrame(this.#handlers, parsed, this.#handlerReporter);
  }
}

/** The rejection of a `connect()` whose bound ran out. */
function openTimeout(binding: string): Error {
  return new Error(
    `cloudflare: backplane did not open within ${CONNECT_TIMEOUT_MS} ms (binding ${binding})`,
  );
}

/**
 * A failure's text for a log line: an `Error`'s message or `String(value)`,
 * either of which can throw (a null-prototype object, a revoked proxy).
 */
function failureText(value: unknown): string {
  try {
    return value instanceof Error ? value.message : String(value);
  } catch {
    // A revoked proxy or a throwing getter: `describeError` never throws.
    return describeError(value);
  }
}
