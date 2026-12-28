/**
 * Public option types and injection facades for the realtime backplane plugin.
 *
 * @module
 * @since 0.2.0
 */

import type {
  ConnectionErrorReporter,
  IRealtimeBackplane,
  RealtimeDiagnosticsOptions,
  RealtimeFrame,
} from '@setu-ts/common';

/**
 * The `ioredis`-shaped client surface the Redis transport uses.
 *
 * Declared structurally so `ioredis` is never a hard dependency (§12.2) and an
 * application may inject any compatible client.
 *
 * @since 0.2.0
 */
export interface IRedisBackplaneClient {
  /**
   * Publishes a message to a channel.
   *
   * @param channel - The channel name
   * @param message - The message payload
   * @returns The number of subscribers that received it
   */
  publish(channel: string, message: string): Promise<number>;
  /**
   * Subscribes to a channel.
   *
   * @param channel - The channel name
   * @returns The number of channels this connection is now subscribed to
   */
  subscribe(channel: string): Promise<unknown>;
  /**
   * Unsubscribes from a channel.
   *
   * @param channel - The channel name
   */
  unsubscribe(channel: string): Promise<unknown>;
  /**
   * Registers an event listener. The transport listens for `'message'`.
   *
   * @param event - The event name
   * @param listener - Invoked with the channel and the raw message
   */
  on(event: string, listener: (channel: string, message: string) => void): void;
  /**
   * Removes a previously registered listener.
   *
   * @param event - The event name
   * @param listener - The listener to remove
   */
  off(event: string, listener: (channel: string, message: string) => void): void;
  /** Closes the connection. */
  quit(): Promise<unknown>;
  /**
   * Forcibly closes the connection without waiting for the server and stops
   * reconnecting. Optional; the real `ioredis` client exposes it. `close()`
   * calls it at once on a connection that is not ready, and when `quit()` fails or
   * is not answered within 5 s, because a QUIT that
   * never reached the server does not stop `ioredis` reconnecting: without
   * it the connection comes back and re-subscribes after the application has
   * stopped. An injected client without it is left as `quit()` left it.
   *
   * @since 0.8.0
   */
  disconnect?(): void;
  /**
   * M70c: resolves when this connection is alive. Optional so a minimal
   * injected fake still type-checks; the real `ioredis` client exposes it.
   *
   * @since 0.2.0
   */
  ping?(): Promise<unknown>;
  /**
   * Opens a caller-owned lazy connection. The backplane awaits this at start,
   * before subscribing, only when an injected client's status is `'wait'` or
   * the client has no status.
   *
   * @returns Resolves when the client is connected
   * @since 0.11.0
   */
  connect?(): Promise<unknown>;
  /**
   * M70c: the `ioredis` connection state (`'ready'` when usable). Optional for
   * the same reason as {@linkcode ping}.
   *
   * @since 0.2.0
   */
  readonly status?: string;
}

/**
 * A module exposing an `ioredis`-compatible constructor.
 *
 * @since 0.2.0
 */
export interface IRedisModule {
  /**
   * Constructs a client.
   *
   * @param url - The Redis connection URL
   * @param options - Client options the transport sets. `commandTimeout` is
   * the `ioredis` per-command timeout in milliseconds, present only when
   * {@linkcode RedisBackplaneOptions.commandTimeoutMs} is not `0`. Optional
   * so an existing caller and a module that ignores it both still type-check;
   * such a module's clients are unbounded. Passed by the transport since
   * 0.8.0. `enableOfflineQueue` is `false` on the publisher (since 0.13.0), so
   * a frame published while disconnected is refused rather than delivered
   * late; a module that ignores it type-checks, but its publisher then queues.
   * @returns The client
   */
  create(
    url: string,
    options?: { readonly commandTimeout?: number; readonly enableOfflineQueue?: boolean },
  ): IRedisBackplaneClient;
}

/**
 * Options shared by every transport arm.
 */
export interface BackplaneCommonOptions {
  /**
   * Receives every subscriber throw or rejection instead of default logging.
   * Hook failures are swallowed; the bounded handlerErrors history is retained.
   * @since 0.11.0
   */
  readonly onHandlerError?: (error: unknown, frame: RealtimeFrame) => void;
  /**
   * M70n X3-4: when the resolved transport is `'memory'`, the plugin logs a
   * process-local notice at `register()` — frames fan out only within this
   * process, which looks like partial delivery behind more than one replica.
   * Default `true`; `false` suppresses the notice, matching the existing
   * `scalingNotice` opt-out shape on the SSE and WebSocket plugins.
   *
   * @since 0.2.0
   */
  readonly localNotice?: boolean;
  /**
   * The broker topic / Redis channel every instance publishes and subscribes
   * on. Defaults to `'setu-ts.realtime'`. Instances must agree on it
   * to see each other.
   */
  readonly topic?: string;
  /**
   * This instance's identity, stamped on published frames so a subscriber can
   * drop its own echoes. Defaults to a fresh `runtime.uuid()`, which is
   * correct for every deployment; override only to make a test deterministic.
   */
  readonly origin?: string;
  /**
   * Opt-in realtime lifecycle observations for the local diagnostics
   * connector (M98l). Absent (the default) registers an inert `disabled`
   * source and observes nothing. Not available on the `'custom'` arm: an
   * application-supplied transport is never observed.
   *
   * When set, the plugin counts, under the one approved `alias`, how many
   * publications resolved or rejected (and how long the last took) and how
   * many arriving frames reached the local handlers, after the transport's
   * own shape and origin filters. Publication completion is transport
   * completion, never delivery to a peer. No frame, room or channel name,
   * payload or origin is ever observed. Validated when
   * `RealtimeBackplanePlugin(...)` is called.
   *
   * @since 0.8.0
   */
  readonly diagnostics?: RealtimeDiagnosticsOptions;
}

/**
 * Options for the `'memory'` arm — a real single-process transport, not a
 * no-op. Instances sharing one process see each other; separate processes do
 * not.
 *
 * @since 0.2.0
 */
export interface MemoryBackplaneOptions extends BackplaneCommonOptions {
  /** Transport discriminant. */
  transport?: 'memory';
  /**
   * The name of the process-wide bus this instance joins. Two backplanes built
   * with the same name exchange frames; different names are isolated, which is
   * what keeps concurrent tests from bleeding into each other.
   * Defaults to `'default'`.
   */
  readonly bus?: string;
}

/**
 * Options for the `'messaging'` arm, which carries frames over whatever broker
 * is registered under `CAPABILITIES.MESSAGING`.
 *
 * @since 0.2.0
 */
export interface MessagingBackplaneOptions extends BackplaneCommonOptions {
  /**
   * Opt-in maximum frame age in milliseconds; default 0 disables filtering.
   * Frames without a finite timestamp remain deliverable.
   * @returns The configured receiver age bound
   * @throws {RangeError} At construction if outside 0..2147483647
   * @since 0.14.0
   */
  readonly maxFrameAgeMs?: number;
  /** Transport discriminant. */
  transport: 'messaging';
}

/**
 * Options for the `'redis'` arm — Redis pub/sub.
 *
 * @since 0.2.0
 */
export interface RedisBackplaneOptions extends BackplaneCommonOptions {
  /**
   * Opt-in maximum frame age in milliseconds; default 0 disables filtering.
   * Frames without a finite timestamp remain deliverable.
   * @returns The configured receiver age bound
   * @throws {RangeError} At construction if outside 0..2147483647
   * @since 0.14.0
   */
  readonly maxFrameAgeMs?: number;
  /** Transport discriminant. */
  transport: 'redis';
  /**
   * The publishing client. Must be supplied together with
   * {@linkcode RedisBackplaneOptions.subscriber}: a Redis connection in
   * subscriber mode refuses every other command, so one connection cannot do
   * both jobs.
   *
   * The transport opens it only while its `status` is `'wait'`, or when it has
   * a `connect` method and no `status`; one connecting
   * or ready is left to the connection the application started. The application
   * owns it: the transport never quits or disconnects it, on any path, and only
   * removes the listener it added and leaves the topic. The exception is an
   * adapter built from `fromNodeRedis(() => ...)`, which creates its client
   * itself — the transport opens and closes that one as if it had built it.
   */
  readonly client?: IRedisBackplaneClient;
  /**
   * The dedicated subscriber client. Opened and owned exactly as
   * {@linkcode RedisBackplaneOptions.client}; judged per client, so a pair that
   * is the same client twice is closed at most once.
   */
  readonly subscriber?: IRedisBackplaneClient;
  /**
   * Connection URL used to build both clients on the lazy `ioredis` path.
   * Read only when no clients are injected.
   */
  readonly url?: string;
  /** A module exposing an `ioredis`-compatible constructor, for testing. */
  readonly module?: IRedisModule;
  /**
   * Bounds every command on the two connections this transport builds, in
   * milliseconds, through the `ioredis` `commandTimeout` option. Defaults to
   * {@linkcode DEFAULT_REDIS_COMMAND_TIMEOUT_MS}; `0` disables the bound.
   *
   * Without it, a connection that stays open while the server stops answering
   * (a paused or partitioned host that sends no reset) never settles a
   * publish: the caller's promise hangs, the WebSocket and SSE consumers never
   * log the failure, and an observed publish is never recorded. A
   * disconnected server is unaffected: since 0.13.0 the publisher this
   * transport builds has no offline queue, so a publish while it reconnects is
   * refused at once. A command already written can still arrive late after a
   * timeout; maxFrameAgeMs opts the receiver into dropping stamped late frames.
   *
   * The same bound limits how long `connect()` waits for the built publisher
   * to become ready (since 0.13.0); with `0` that wait ends only when the
   * publisher is ready or `close()` is called.
   *
   * Since 0.14.0 it also bounds an injected pair's connect and first subscribe
   * together. Injected clients keep their own per-command timeout afterwards.
   * Every connect/subscribe wait is cancellable by close(), including at 0.
   *
   * @throws {RangeError} At construction, when not a number from `0` to
   * `2147483647` — above that, the runtime's timer overflows to 1 ms and every
   * command would time out almost at once
   * @since 0.8.0
   */
  readonly commandTimeoutMs?: number;
  /**
   * Receives the connection errors (`ioredis` `'error'` events) of the two
   * built or injected connections, instead of `ioredis` printing each
   * reconnect failure to the console. Defaults, through
   * `RealtimeBackplanePlugin`, to one backed by the application's logger;
   * supply your own to route them elsewhere.
   *
   * Watches attach to both built and injected pairs and detach on close.
   * An injected pair keeps its caller's own listeners and connection settings.
   *
   * @since 0.8.0
   */
  readonly connectionErrorReporter?: ConnectionErrorReporter;
}

/**
 * The default {@linkcode RedisBackplaneOptions.commandTimeoutMs}: above the
 * roughly 10 s `ioredis` spends retrying a disconnected server, so it bounds
 * only a connection that is open but silent.
 *
 * @since 0.8.0
 */
export const DEFAULT_REDIS_COMMAND_TIMEOUT_MS = 15_000;

/**
 * Options for the `'custom'` arm — a caller-supplied transport.
 *
 * @since 0.2.0
 */
export interface CustomBackplaneOptions {
  /** Transport discriminant. */
  transport: 'custom';
  /** The transport to register, used as-is. */
  readonly instance: IRealtimeBackplane;
}

/**
 * Options for {@linkcode RealtimeBackplanePlugin}, discriminated on
 * `transport`.
 *
 * @since 0.2.0
 */
export type RealtimeBackplanePluginOptions =
  | MemoryBackplaneOptions
  | MessagingBackplaneOptions
  | RedisBackplaneOptions
  | CustomBackplaneOptions;

/** The default topic when none is configured. */
export const DEFAULT_TOPIC = 'setu-ts.realtime';
