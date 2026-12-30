import { FrameAge, type BackplaneReporter } from './frame-age.ts';
/**
 * Redis pub/sub backplane transport.
 *
 * @module
 * @since 0.2.0
 */

import {
  BackendUnavailableError,
  closeOwnedRedisClient,
  closesGivenRedisClient,
  dispatchRealtimeFrame,
  BackendOutcomeUnknownError,
  observeCallback,
  openGivenRedisClient,
  toBackendFault,
  watchConnection,
  withDeadline,
} from '@setu-ts/common';
import type { ConnectionWatch } from '@setu-ts/common';
import type {
  IRealtimeBackplane,
  IRealtimeHandlerErrorReporter,
  RealtimeFrame,
  RealtimeFrameHandler,
  RealtimeLinkChange,
} from '@setu-ts/common';
import type { IRedisBackplaneClient, RedisBackplaneOptions } from '../interfaces/index.ts';
import { checks, resolveRedisOptions } from '../options.ts';

import { realtimeObserverOf } from '../diagnostics/realtime-observations.ts';
import { createTransportHandlerReporter } from './handler-errors.ts';
import { isRealtimeFrame } from './messaging-backplane.ts';
import { loadRedisModule } from './redis-module.ts';

/** How long UNSUBSCRIBE may take while closing, in milliseconds; QUIT has the same limit. */
const UNSUBSCRIBE_TIMEOUT_MS = 5_000;

/**
 * Carries frames over Redis pub/sub.
 *
 * **Two connections, deliberately.** A Redis connection in subscriber mode
 * refuses every command other than (un)subscribe, so publishing over the
 * subscribed connection fails at runtime. That is a property of the Redis
 * protocol rather than of `ioredis`, and it is invisible to any test driven
 * with a single fake — hence the constructor refuses an injected client that
 * arrives without its subscriber.
 *
 * @example
 * ```typescript
 * app.register(RealtimeBackplanePlugin({
 *   transport: 'redis',
 *   url: 'redis://localhost:6379',
 * }));
 * ```
 * @since 0.2.0
 */
export class RedisBackplane implements IRealtimeBackplane {
  readonly origin: string;
  readonly #topic: string;
  readonly #options: RedisBackplaneOptions;
  /** The resolved per-command timeout; `0` means unbounded. */
  readonly #commandTimeoutMs: number;
  readonly #handlers = new Set<RealtimeFrameHandler>();
  /** The most recent 100 errors thrown by subscribers during delivery, oldest first. */
  readonly #handlerErrors: Error[] = [];
  readonly #handlerReporter: IRealtimeHandlerErrorReporter;
  readonly #frameAge: FrameAge;

  #publisher: IRedisBackplaneClient | undefined;
  #subscriber: IRedisBackplaneClient | undefined;
  #owned = false;
  /** Watches on the publisher (first) and subscriber; detached on close. */
  #watches: ConnectionWatch[] = [];
  #listener: ((channel: string, message: string) => void) | undefined;
  /**
   * The in-flight (or settled) open, so overlapping `connect()` calls join one
   * attempt instead of each building its own client pair. Cleared on failure so
   * a retry is possible, and on `close()` so a reopen actually reopens.
   */
  #opening: Promise<void> | undefined;
  /**
   * Bumped by `close()`. An open attempt captures this on entry and compares
   * before publishing its connections, so a close that lands mid-attempt retires
   * them instead of letting them arrive on a closed backplane with nothing left
   * holding a reference to shut them down.
   */
  #generation = 0;
  /**
   * Ends injected connect, SUBSCRIBE or publisher-ready waits when `close()` lands.
   * These waits are sequential, so one field holds
   * whichever is in flight.
   */
  #openWait: AbortController | undefined;
  /** Handlers registered through {@linkcode RedisBackplane.onLinkChange}. */
  readonly #linkHandlers = new Set<(change: RealtimeLinkChange) => void>();
  /** Whether the subscriber's link is currently reported as lost. */
  #linkLost = false;
  /**
   * Bumped on every lost event, every fresh watch and `close()`. A link
   * resubscribe attempt captures the value on entry and is ignored when it
   * changed while the SUBSCRIBE was in flight.
   */
  #linkEpoch = 0;
  /** Ends the in-flight link resubscribe wait when `close()` lands. */
  #linkWait: AbortController | undefined;
  /** Removes the subscriber's lifecycle listeners; set once a watch is armed. */
  #detachLinkEvents: (() => void) | undefined;

  /**
   * M70c: present only when both connections expose `status` and `ping`; the
   * indicator reads absence as *unknown* (a minimal fake that lacks the
   * surface has not told us the backend is dead). A subscriber-mode connection
   * refuses every command but (un)subscribe, so the pair is probed separately
   * (M47's two-connection requirement).
   *
   * @since 0.2.0
   */
  isHealthy?: () => Promise<boolean>;

  /**
   * @param options - The Redis arm's options
   * @param origin - This instance's identity
   * @param topic - The Redis channel every instance shares
   * @param reporter - Optional subscriber and transport diagnostic sink; history is always retained
   * @param now - Optional wall clock for timestamps and frame age checks
   * @returns The Redis transport
   * @since 0.14.0
   * @throws {Error} When exactly one of `client` and `subscriber` is injected,
   * or when neither those nor a `url` is configured
   * @throws {TypeError} When an option has the wrong type, a client lacks a method, or
   * `origin` or `topic` is blank
   * @throws {RangeError} When `commandTimeoutMs` is not a number from `0` to
   * `2147483647` (the largest timer delay; beyond it the timer overflows to 1 ms)
   * or maxFrameAgeMs is outside that finite range
   */
  constructor(
    options: RedisBackplaneOptions,
    origin: string,
    topic: string,
    reporter?: BackplaneReporter,
    now?: () => number,
  ) {
    const commandTimeoutMs = resolveRedisOptions(options);
    checks.required.text('origin', origin);
    checks.required.text('topic', topic);
    this.#options = options;
    this.#commandTimeoutMs = commandTimeoutMs;
    this.origin = origin;
    this.#topic = topic;
    this.#handlerReporter = createTransportHandlerReporter(this.#handlerErrors, reporter);
    this.#frameAge = new FrameAge(options.maxFrameAgeMs ?? 0, now, reporter?.warn?.bind(reporter));
  }

  /** The most recent 100 errors thrown by subscribers during delivery, oldest first. */
  get handlerErrors(): readonly Error[] {
    return this.#handlerErrors;
  }

  /**
   * Watches the subscriber connection's lifecycle events and reports the link
   * state through them, so an application learns when frames it publishes
   * reach nobody.
   *
   * The link is reported lost on the first of the subscriber's `close`,
   * `reconnecting` and `end` events — one `ioredis` outage emits several of
   * them, and `node-redis` emits the last two, so the loss is reported once
   * per outage. It is reported back only when, after the client is `ready`
   * again, a SUBSCRIBE of the topic has been answered: `ioredis` emits `ready`
   * before its own resubscription is answered, so the transport subscribes
   * again itself and awaits the acknowledgement. If the connection drops
   * again while that acknowledgement is awaited, or the call fails or passes
   * its bound, the link stays lost and the next `ready` tries again.
   *
   * Nothing is reported after {@linkcode close} or for the transport's own
   * closing, and the lifecycle listeners are removed again there.
   *
   * @param handler - Invoked on each change of the link state
   * @returns The function that removes this handler
   * @since 0.15.0
   */
  onLinkChange(handler: (change: RealtimeLinkChange) => void): () => void {
    this.#linkHandlers.add(handler);
    return () => {
      this.#linkHandlers.delete(handler);
    };
  }

  /**
   * Builds the client pair when needed, then subscribes.
   *
   * Idempotent and safe to call concurrently: the open is memoized, so two
   * overlapping calls join one attempt rather than each building — and leaking —
   * its own pair of connections. A failed attempt leaves the instance
   * unconnected with any connection it created already quit, and clears the memo
   * so a later call retries. A `close()` arriving mid-attempt wins: the attempt
   * retires whatever it built rather than publishing it.
   *
   * @throws {Error} Whatever the module load, connection construction, or
   * SUBSCRIBE rejected with
   * @throws {BackendUnavailableError} If the injected pair exceeds commandTimeoutMs
   */
  async connect(): Promise<void> {
    let attempt = this.#opening;
    if (attempt === undefined) {
      const generation = this.#generation;
      const pending = this.#open();
      attempt =
        this.#options.client === undefined
          ? pending
          : withDeadline(() => pending, {
              timeoutMs: this.#commandTimeoutMs,
              onTimeout: () => {
                if (generation === this.#generation) this.#openWait?.abort();
                return new BackendUnavailableError('realtime-backplane-plugin: redis transport', {
                  cause: new Error(
                    `the injected client pair did not connect and subscribe within ${this.#commandTimeoutMs} ms`,
                  ),
                });
              },
            });
      // #open() runs client calls before it first yields, and an injected
      // client can call close() from inside one. That close() found no memo to
      // clear, so memoizing the retired attempt now would make every later
      // connect() reuse it and never reconnect.
      if (generation === this.#generation && this.#opening === undefined) {
        this.#opening = attempt;
      }
    }
    try {
      await attempt;
    } catch (error) {
      // Only retract the attempt this call awaited. Clearing unconditionally
      // would let a late waiter on an old failure wipe a newer attempt's memo,
      // and the next connect() would then open a second, concurrent one.
      if (this.#opening === attempt) {
        this.#opening = undefined;
      }
      throw error;
    }
  }

  /**
   * Performs one open attempt, publishing its clients to the instance only once
   * the subscription is live.
   *
   * Nothing is assigned to `#publisher`/`#subscriber` until every step has
   * succeeded, so a half-built attempt cannot be mistaken for a connection by
   * `connect()`'s memo or leak a live socket past its own failure.
   *
   * @throws {Error} Whatever the module load, connection construction, or
   * SUBSCRIBE rejected with
   */
  async #open(): Promise<void> {
    const generation = this.#generation;
    let publisher: IRedisBackplaneClient;
    let subscriber: IRedisBackplaneClient;
    // Injected connections belong to the caller: on failure they are left as
    // they arrived, while connections built here are ours to clean up.
    let owned = false;
    const reporter = this.#options.connectionErrorReporter;
    // Publisher first: its watch decides a lost-connection publish (X88-5).
    // Detached on every path that does not keep the connections.
    const watches: ConnectionWatch[] = [];
    const detachAll = (): void => {
      retireWatches(
        watches,
        owned ? [publisher, subscriber].filter((client) => client !== undefined) : [],
      );
    };

    if (this.#options.client !== undefined && this.#options.subscriber !== undefined) {
      publisher = this.#options.client;
      subscriber = this.#options.subscriber;
      // One reporter for both: the pair fails together, so an outage's
      // identical errors from the two connections de-duplicate into one warn.
      // (M131a X88-3) an injected client's outages must be as visible as a
      // built one's; the attach is structural, so a client without `on` is
      // left alone.
      watches.push(watchConnection(publisher, reporter), watchConnection(subscriber, reporter));
      const wait = new AbortController();
      this.#openWait = wait;
      try {
        for (const client of [publisher, subscriber]) {
          if (generation !== this.#generation) {
            detachAll();
            return;
          }
          // Opens only a waiting client; one connecting or ready is left to the
          // connection the application started. The wait stays cancellable.
          const connected = await settledUnlessCancelled(openGivenRedisClient(client), wait.signal);
          if (!connected) {
            detachAll();
            return;
          }
        }
      } catch (error) {
        // The injected pair stays the caller's; only our listeners come off (N-3).
        detachAll();
        throw error;
      } finally {
        if (this.#openWait === wait) this.#openWait = undefined;
      }
    } else {
      const module = this.#options.module ?? (await loadRedisModule());
      const url = this.#options.url as string;
      owned = true;
      const clientOptions =
        this.#commandTimeoutMs === 0 ? {} : { commandTimeout: this.#commandTimeoutMs };
      // M139f X3-3: no offline queue on the publisher, so a frame published
      // while disconnected is refused at once (and warned about by the
      // consumer) instead of being held and delivered seconds late — or lost
      // anyway to the reconnect race. The subscriber keeps the default: it must
      // queue SUBSCRIBE until ready, and ioredis resubscribes it on reconnect.
      publisher = module.create(url, { ...clientOptions, enableOfflineQueue: false });
      watches.push(watchConnection(publisher, reporter));
      try {
        subscriber = module.create(url, clientOptions);
      } catch (error) {
        // The publisher is already live and no field references it yet, so this
        // is the only chance to close it.
        await this.#discard([publisher]);
        detachAll();
        throw error;
      }
      // One reporter for both: the pair fails together, so an outage's
      // identical errors from the two connections de-duplicate into one warn.
      watches.push(watchConnection(subscriber, reporter));
    }

    const listener = (channel: string, message: string): void => {
      if (channel !== this.#topic) {
        return;
      }
      this.#dispatch(message);
    };

    subscriber.on('message', listener);
    try {
      // Every SUBSCRIBE wait is cancellable, including a borrowed client's
      // wait when the whole-open deadline expires. Only owned sockets close.
      if (!(await this.#subscribe(subscriber, generation, owned))) {
        // The host has not answered SUBSCRIBE, so it would not answer
        // UNSUBSCRIBE or QUIT either: force-close what we own, and leave an
        // injected pair to its owner with only our listeners removed (and its
        // subscription undone if SUBSCRIBE answers later).
        subscriber.off('message', listener);
        if (owned) forceClose([subscriber, publisher]);
        detachAll();
        return;
      }
      // A publisher without an offline queue refuses every command until it is
      // ready, so the pair is not handed out before then.
      // A close() that landed while SUBSCRIBE was in flight has already moved
      // the generation; the check below retires the pair, so do not start a
      // wait nothing can cancel (M139f re-audit N2).
      if (owned && generation === this.#generation) {
        const readyWait = new AbortController();
        this.#openWait = readyWait;
        try {
          await waitForReady(publisher, this.#commandTimeoutMs, readyWait.signal);
        } finally {
          if (this.#openWait === readyWait) this.#openWait = undefined;
        }
      }
    } catch (error) {
      subscriber.off('message', listener);
      // Detached only after the owned connections are discarded, as close()
      // does: their QUIT can emit an error that must still reach a listener
      // (CodeRabbit #543).
      if (owned) {
        await this.#discard([subscriber, publisher]);
      }
      detachAll();
      throw error;
    }

    if (generation !== this.#generation) {
      // A close() landed while this attempt was in flight. Publishing now would
      // hand two live connections to a closed backplane, where nothing holds a
      // reference to shut them down — so retire them here instead.
      subscriber.off('message', listener);
      if (this.#commandTimeoutMs === 0) {
        // Nothing bounds UNSUBSCRIBE or QUIT, and a host that went silent
        // during the ready wait would hold this open forever (V12-53): close
        // what we own at once, and do not wait on the caller's connection.
        if (owned) forceClose([subscriber, publisher]);
        else if (this.#opening === undefined && this.#subscriber === undefined) {
          void this.#unsubscribeQuietly(subscriber);
        }
        detachAll();
        return;
      }
      // A newer open can already be reusing the borrowed subscriber.
      if (owned || (this.#opening === undefined && this.#subscriber === undefined)) {
        await this.#unsubscribeQuietly(subscriber);
      }
      if (owned) {
        await this.#discard([subscriber, publisher]);
      }
      detachAll();
      return;
    }

    this.#publisher = publisher;
    this.#subscriber = subscriber;
    this.#owned = owned;
    this.#listener = listener;
    this.#watches = watches;
    this.#installProbe(publisher, subscriber);
    this.#watchLink(subscriber);
  }

  /**
   * Sends SUBSCRIBE; close or the injected-open deadline cancels the wait.
   *
   * A `close()` that already landed sends nothing, and one that
   * lands during the wait cancels it. An injected subscriber whose SUBSCRIBE
   * answers after that is unsubscribed again, unless a newer open is using it,
   * so the caller's connection is not left subscribed to the topic.
   *
   * @param subscriber - The subscriber-mode connection
   * @param generation - The open attempt's generation
   * @param owned - Whether this backplane built the connection
   * @returns `false` when close or the injected-open deadline cancelled the subscription,
   * `true` otherwise
   * @throws Whatever SUBSCRIBE rejected with, when it settles first
   */
  async #subscribe(
    subscriber: IRedisBackplaneClient,
    generation: number,
    owned: boolean,
  ): Promise<boolean> {
    if (generation !== this.#generation) return false;
    const subscribeWait = new AbortController();
    this.#openWait = subscribeWait;
    let pending: Promise<unknown>;
    let subscribed: boolean;
    try {
      pending = subscriber.subscribe(this.#topic);
      subscribed = await settledUnlessCancelled(pending, subscribeWait.signal);
    } finally {
      if (this.#openWait === subscribeWait) this.#openWait = undefined;
    }
    if (!subscribed && !owned) {
      void pending.then(
        () =>
          this.#opening === undefined && this.#subscriber === undefined
            ? this.#unsubscribeQuietly(subscriber)
            : undefined,
        () => undefined,
      );
    }
    return subscribed;
  }

  /**
   * Arms the link watch on the subscriber of a fresh open. State from an
   * earlier watch is dropped: nothing was lost as far as this open is
   * concerned, so the next `ready` must not report a return nobody was told
   * about.
   *
   * @param subscriber - The subscriber-mode connection now serving the topic
   */
  #watchLink(subscriber: IRedisBackplaneClient): void {
    this.#linkLost = false;
    if (typeof subscriber.on !== 'function') {
      // A client without events cannot tell us anything: the handler stays
      // registered and simply never reports.
      return;
    }
    const onLost = (): void => {
      this.#onLinkLost();
    };
    const onReady = (): void => {
      void this.#onSubscriberReady(subscriber);
    };
    const listeners: ReadonlyArray<readonly [string, () => void]> = [
      ['close', onLost],
      ['reconnecting', onLost],
      ['end', onLost],
      ['ready', onReady],
    ];
    for (const [event, listener] of listeners) subscriber.on(event, listener);
    this.#linkEpoch++;
    this.#detachLinkEvents = (): void => {
      // `off` or `removeListener`, whichever the client has; neither may exist.
      const target = subscriber as {
        off?: (event: string, listener: () => void) => unknown;
        removeListener?: (event: string, listener: () => void) => unknown;
      };
      const remove = typeof target.off === 'function' ? target.off : target.removeListener;
      if (typeof remove !== 'function') return;
      for (const [event, listener] of listeners) remove.call(subscriber, event, listener);
    };
  }

  /**
   * Reports the link lost on the first lost event of an outage; the further
   * events of the same outage change nothing. The epoch is bumped on every
   * event, so a resubscribe attempt whose SUBSCRIBE was in flight while the
   * connection dropped again cannot report a return.
   */
  #onLinkLost(): void {
    this.#linkEpoch++;
    if (this.#linkLost) return;
    this.#linkLost = true;
    this.#reportLink({ connected: false });
  }

  /**
   * After a `ready` on a lost link, subscribes to the topic again and reports
   * the link back once the server answered. A drop during the wait, a failed
   * call, the bound or a `close()` leave the link lost for the next `ready`.
   *
   * @param subscriber - The subscriber-mode connection that turned ready
   */
  async #onSubscriberReady(subscriber: IRedisBackplaneClient): Promise<void> {
    if (!this.#linkLost) return;
    const epoch = this.#linkEpoch;
    const wait = new AbortController();
    this.#linkWait = wait;
    try {
      const subscribed = await withDeadline(
        () => settledUnlessCancelled(subscriber.subscribe(this.#topic), wait.signal),
        {
          timeoutMs: this.#commandTimeoutMs,
          onTimeout: () =>
            new Error(
              `Redis did not answer SUBSCRIBE within ${this.#commandTimeoutMs} ms; ` +
                'the link stays reported lost until a SUBSCRIBE is answered',
            ),
        },
      );
      if (!subscribed || epoch !== this.#linkEpoch || !this.#linkLost) return;
      this.#linkLost = false;
      this.#reportLink({ connected: true });
    } catch {
      // The subscribe failed or the bound passed: stay lost and wait for the
      // next `ready`.
    } finally {
      if (this.#linkWait === wait) this.#linkWait = undefined;
    }
  }

  /**
   * Hands a link change to the handlers, isolated per handler: this runs
   * inside a client event listener, where a throw would be unhandled, and one
   * throwing or rejecting handler must not stop the others.
   *
   * @param change - The change to report
   */
  #reportLink(change: RealtimeLinkChange): void {
    for (const handler of [...this.#linkHandlers]) {
      observeCallback(
        () => handler(change),
        () => undefined,
      );
    }
  }

  /**
   * M70c: installs the two-connection probe when both connections expose the
   * `status`/`ping` surface; leaves `isHealthy` absent (unknown) otherwise.
   *
   * @param publisher - The publishing connection
   * @param subscriber - The subscriber-mode connection
   */
  #installProbe(publisher: IRedisBackplaneClient, subscriber: IRedisBackplaneClient): void {
    if (
      typeof publisher.ping !== 'function' ||
      typeof subscriber.ping !== 'function' ||
      publisher.status === undefined ||
      subscriber.status === undefined
    ) {
      delete this.isHealthy;
      return;
    }
    this.isHealthy = async (): Promise<boolean> => {
      // A subscriber-mode connection refuses every command but (un)subscribe,
      // so each half is checked on its own connection (M47).
      const halves = [publisher, subscriber];
      for (const client of halves) {
        if (client.status !== 'ready') {
          return false;
        }
        const ping = client.ping;
        if (typeof ping !== 'function') {
          return false;
        }
        try {
          // ioredis `ping` reads `this.options` — an unbound call throws
          // `TypeError: Cannot read properties of undefined (reading 'options')`
          // and the probe would report `false` forever against a healthy server.
          await ping.call(client);
        } catch {
          return false;
        }
      }
      return true;
    };
  }

  /**
   * Leaves the topic, waiting at most {@linkcode UNSUBSCRIBE_TIMEOUT_MS}: a given client may have no
   * command timeout, and nor has a built one with `commandTimeoutMs: 0`.
   *
   * @param subscriber - The connection to unsubscribe
   * @throws What UNSUBSCRIBE rejected with, or an error naming the time limit
   */
  #leave(subscriber: IRedisBackplaneClient): Promise<unknown> {
    return withDeadline(() => subscriber.unsubscribe(this.#topic), {
      timeoutMs: UNSUBSCRIBE_TIMEOUT_MS,
      onTimeout: () =>
        new Error(`Redis did not answer UNSUBSCRIBE within ${UNSUBSCRIBE_TIMEOUT_MS} ms`),
    });
  }

  /**
   * Leaves the topic without letting a failure escape.
   *
   * @param subscriber - The connection to unsubscribe
   */
  async #unsubscribeQuietly(subscriber: IRedisBackplaneClient): Promise<void> {
    try {
      await this.#leave(subscriber);
    } catch {
      // Best-effort on a retired subscription: the borrowed connection stays
      // the caller's, and there is no active subscription caller to inform.
      return;
    }
  }

  /**
   * Closes connections abandoned by a failed or superseded open, through the
   * same QUIT-then-`disconnect()` path as {@linkcode close}: a SUBSCRIBE that
   * timed out is usually followed by a QUIT that fails the same way, and
   * without the fallback those connections would keep reconnecting after
   * `connect()` had rejected.
   *
   * @param clients - The connections to close
   */
  async #discard(clients: readonly IRedisBackplaneClient[]): Promise<void> {
    // Best-effort: the open's own failure is what the caller needs to see, so
    // rollback failures are collected and dropped rather than rethrown.
    const ignored: unknown[] = [];
    for (const client of clients) {
      await this.#release(client, ignored);
    }
  }

  publish(frame: RealtimeFrame): Promise<void> {
    // M98l: counted as `backplane-publish` when observed. Completion means
    // `publish()` resolved, never that a peer received the frame.
    const observer = realtimeObserverOf(this);
    return observer === undefined
      ? this.#publish(frame)
      : observer.observePublish(() => this.#publish(frame));
  }

  /**
   * The publication itself, always on the publishing connection.
   *
   * Rejects when there is no connection — before `connect()` or after
   * `close()` — rather than resolving: a publish that reached nothing is a
   * failure the WebSocket and SSE consumers log and an observed publish
   * records, never a success.
   *
   * @throws {Error} When the transport is not connected
   */
  async #publish(frame: RealtimeFrame): Promise<void> {
    const publisher = this.#publisher;
    if (publisher === undefined) {
      throw new Error(
        'realtime-backplane: the redis transport is not connected (publish before ' +
          'connect() or after close()); the frame was not sent',
      );
    }
    // Always the publisher: the subscriber connection would reject this.
    try {
      await publisher.publish(this.#topic, JSON.stringify(this.#frameAge.stamp(frame)));
    } catch (error) {
      // M131a X88-5: a backend fault says whether the frame was applied. An
      // outcome-unknown fault (a timeout, a reset after the write) means the
      // PUBLISH may still reach Redis and arrive late (X3-3).
      const fault = toBackendFault(error, 'realtime-backplane-plugin: redis transport');
      this.#frameAge.publishFailed(fault instanceof BackendOutcomeUnknownError);
      if (fault !== undefined) throw fault;
      throw error;
    }
    this.#frameAge.publishSucceeded();
  }

  subscribe(handler: RealtimeFrameHandler): Promise<() => void> {
    this.#handlers.add(handler);
    return Promise.resolve(() => {
      this.#handlers.delete(handler);
    });
  }

  /**
   * Leaves the topic, removes the listener this transport added, and ends the
   * clients it owns: with QUIT, or with disconnect when QUIT fails or the
   * connection is not ready.
   *
   * A client the application passed in stays open for the application on every
   * path — normal stop, a failed or cancelled open, a timeout — unless a factory
   * created it (`fromNodeRedis(() => ...)`), in which case this transport closes
   * it as if it had built it. Ownership is judged per client, and a pair that is
   * the same client twice is ended at most once. A factory-created client is
   * ended even when no open ever succeeded; a pair built from the URL is always
   * ended. Every watch this transport attached is detached.
   *
   * @throws The first failure among applicable UNSUBSCRIBE, QUIT and disconnect
   * steps, after all cleanup has been attempted
   */
  async close(): Promise<void> {
    // Invalidate any open still in flight before reading the fields below: it
    // has not published its connections yet, so this is what tells it to retire
    // them rather than arrive after the shutdown.
    this.#generation++;
    // A pending SUBSCRIBE or publisher-ready wait ends now, so the open retires
    // the pair — even with `commandTimeoutMs: 0` (V12-53, M139f audit L1).
    this.#openWait?.abort();
    // The link watch goes with the connections: nothing is reported for the
    // transport's own closing, and a link resubscribe still in flight is
    // ignored through the epoch bumped here.
    this.#linkEpoch++;
    this.#linkWait?.abort();
    this.#linkWait = undefined;
    this.#detachLinkEvents?.();
    this.#detachLinkEvents = undefined;
    this.#handlers.clear();
    const subscriber = this.#subscriber;
    const publisher = this.#publisher;
    const built = this.#owned;
    this.#owned = false;
    const listener = this.#listener;
    this.#subscriber = undefined;
    this.#publisher = undefined;
    this.#listener = undefined;
    // Both pairs retain their watches until release below: an ioredis client
    // without an error listener prints QUIT's EPIPE (M131a re-audit N-4).
    const watches = this.#watches;
    this.#watches = [];
    // Drop the memoized open, or a connect() after this close would await the
    // already-resolved attempt and return without reconnecting.
    this.#opening = undefined;
    // A closed backplane has no live connections to probe; report unknown.
    delete this.isHealthy;

    // Every step runs even when an earlier one fails. During an outage the
    // UNSUBSCRIBE and QUIT commands can reject. Stopping at the first rejection
    // would leave connections reconnecting after shutdown.
    // The first failure is still reported, once everything is released.
    const failures: unknown[] = [];
    // Leave the topic on the connection that subscribed, and remove our
    // listener — for a borrowed connection too, so it is not left subscribed.
    if (subscriber !== undefined) {
      if (listener !== undefined) {
        subscriber.off('message', listener);
      }
      try {
        await this.#leave(subscriber);
      } catch (error) {
        failures.push(error);
      }
    }
    // End each client this transport owns, once per distinct client. The given
    // pair is read from the options too, so a factory-created client is ended
    // even when no open ever succeeded.
    const ended = new Set<IRedisBackplaneClient>();
    for (const client of [subscriber, publisher, this.#options.client, this.#options.subscriber]) {
      if (client === undefined || ended.has(client) || !this.#closes(client, built)) {
        continue;
      }
      ended.add(client);
      // Without a subscriber no open succeeded, so nothing waits to be sent, and a QUIT would wait
      // for a connection that may never come.
      await this.#release(client, failures, subscriber !== undefined);
    }
    // Ended clients keep only a quiet sink until their final end event.
    retireWatches(watches, [...ended]);
    if (failures.length > 0) {
      throw failures[0];
    }
  }

  /**
   * Whether this transport ends a client: one it built from the URL, or a given
   * client a factory created. A client the application created stays open.
   *
   * @param client - The client to judge
   * @param built - Whether the pair was built from the URL
   * @returns `true` when this transport closes the client
   * @since 0.15.0
   */
  #closes(client: IRedisBackplaneClient, built: boolean): boolean {
    return built || closesGivenRedisClient(client);
  }

  /**
   * Closes one connection: a graceful QUIT, and when that fails or goes
   * unanswered for 5 s, a forced `disconnect()`. The fallback is load-bearing:
   * with `ioredis` a QUIT marks the client as closing only when it is written
   * to a live socket, so while the server is unreachable the QUIT sits in the
   * offline queue, is discarded with it, and the client reconnects and
   * re-subscribes once the server returns (measured after a 25 s outage). Such
   * a client, and one that was never opened, is disconnected without a QUIT.
   * Against a silent but connected server, `disconnect()` also closes the
   * socket at once rather than leaving it open until the server answers. A
   * client without `disconnect` is left as QUIT left it.
   *
   * @param client - The connection to close
   * @param failures - Collects the failure, if any
   * @param opened - `false` for a client that was never opened
   */
  async #release(
    client: IRedisBackplaneClient,
    failures: unknown[],
    opened?: boolean,
  ): Promise<void> {
    try {
      await closeOwnedRedisClient(client, opened);
    } catch (error) {
      failures.push(error);
    }
  }

  /**
   * Parses a raw Redis message and hands it to the handlers.
   *
   * A channel is shared infrastructure, so unparseable or foreign traffic is
   * dropped rather than allowed to throw inside the driver's event listener,
   * where nothing would catch it.
   *
   * @param message - The raw message
   */
  #dispatch(message: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(message);
    } catch {
      return;
    }
    if (!isRealtimeFrame(parsed) || parsed.origin === this.origin) {
      return;
    }
    const frame = this.#frameAge.receive(parsed);
    if (frame === null) return;
    // Isolated per handler: this runs inside ioredis's `message` listener,
    // where a throw would be unhandled, and the WebSocket and SSE plugins share
    // this subscription so one must not starve the other.
    const delivered = dispatchRealtimeFrame(this.#handlers, frame, this.#handlerReporter);
    // M98l: counted only after the parse, shape and own-origin filters.
    realtimeObserverOf(this)?.observe('backplane-receive', delivered);
  }
}

/** The ioredis statuses of a connection that is on its way to `ready`. */
const CONNECTING_STATUSES: ReadonlySet<string> = new Set(['connecting', 'connect', 'reconnecting']);

/**
 * Waits for an owned publisher, created without an offline queue, to reach
 * `ready` (M139f X3-3).
 *
 * Only a client that is on its way to `ready` — ioredis's `connecting`,
 * `connect` or `reconnecting` — is waited on, for its first `'ready'` event,
 * bounded by `timeoutMs` (`0` is unbounded, as for `commandTimeoutMs`). Any
 * other status resolves at once: `ready`; no `status` at all (a custom
 * module's client cannot be observed); `wait`, which never becomes ready
 * unless something calls `connect()`; and `close`, whose publish then fails on
 * its own. An `end`ed publisher will never be ready, so it rejects — already
 * `end` when the wait would start, or emitting `'end'` during it. An aborted
 * `cancel` signal (a `close()`) also resolves the wait, so the open's
 * generation check retires the pair (M139f audit L1).
 *
 * @param client - The owned publisher
 * @param timeoutMs - The bound, in milliseconds
 * @param cancel - Aborted by `close()`
 * @returns Resolves once the client is ready, or once `cancel` is aborted
 * @throws {BackendUnavailableError} (as a rejection) when the bound passes
 *   first, or when the publisher is or becomes `end`
 */
function waitForReady(
  client: IRedisBackplaneClient,
  timeoutMs: number,
  cancel: AbortSignal,
): Promise<void> {
  const status = client.status;
  if (status === 'end') return Promise.reject(publisherEnded());
  if (status === undefined || !CONNECTING_STATUSES.has(status)) return Promise.resolve();
  return withDeadline(
    (signal) =>
      new Promise<void>((resolve, reject) => {
        const detach = (): void => {
          client.off('ready', onReady);
          client.off('end', onEnd);
          cancel.removeEventListener('abort', onReady);
        };
        const onReady = (): void => {
          detach();
          resolve();
        };
        // A publisher whose retries are exhausted ends and never becomes ready:
        // fail the open now instead of waiting out the bound (or forever at 0).
        const onEnd = (): void => {
          detach();
          reject(publisherEnded());
        };
        client.on('ready', onReady);
        client.on('end', onEnd);
        signal.addEventListener('abort', detach, { once: true });
        cancel.addEventListener('abort', onReady, { once: true });
        // `withDeadline` runs this body a microtask later: a close() may already
        // have aborted `cancel` (M139f re-audit N3), and the status may have
        // moved since `waitForReady` read it.
        if (cancel.aborted || client.status === 'ready') onReady();
        else if (client.status === 'end') onEnd();
      }),
    {
      timeoutMs,
      onTimeout: () =>
        new BackendUnavailableError('realtime-backplane-plugin: redis transport', {
          cause: new Error(`the publisher was not ready within ${timeoutMs} ms`),
        }),
    },
  );
}

/**
 * The refusal for a publisher that ended before it was ready: its retries are
 * spent, so it never will be (M139f).
 *
 * @returns The error the open rejects with
 */
/**
 * Waits for `pending` unless `cancel` aborts first (V12-53).
 *
 * The signal can already be aborted on entry: the caller sends SUBSCRIBE
 * first, and an injected client's `subscribe()` may run a `close()` before it
 * returns. So `cancel.aborted` is read after the listener is attached, and an
 * abort at any point wins. A rejection that arrives after the abort is handled here
 * (settling an already-settled promise is a no-op), so it never surfaces as an
 * unhandled rejection.
 *
 * @param pending - The command in flight
 * @param cancel - Aborted by `close()`
 * @returns `true` when `pending` resolved, `false` when `cancel` aborted first
 * @throws Whatever `pending` rejected with, when it settles first
 */
function settledUnlessCancelled(pending: Promise<unknown>, cancel: AbortSignal): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    const onAbort = (): void => resolve(false);
    cancel.addEventListener('abort', onAbort, { once: true });
    pending.then(
      () => {
        cancel.removeEventListener('abort', onAbort);
        resolve(true);
      },
      (error: unknown) => {
        cancel.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
    if (cancel.aborted) onAbort();
  });
}

/**
 * Closes owned connections at once, without the QUIT a host that never answered
 * SUBSCRIBE would not answer either (V12-53). `disconnect()` is ioredis's
 * synchronous close, which also rejects the pending SUBSCRIBE; a client
 * without it gets a QUIT that nothing waits on.
 *
 * @param clients - Connections this backplane built
 */
function forceClose(clients: readonly IRedisBackplaneClient[]): void {
  for (const client of clients) {
    try {
      if (typeof client.disconnect === 'function') client.disconnect();
      else client.quit().catch(() => undefined);
    } catch {
      // Best-effort: the backplane is closing and has no caller to inform.
    }
  }
}

/** Keeps retiring owned clients quiet until their final end event, then removes the sink. */
function retireWatches(
  watches: readonly ConnectionWatch[],
  ownedClients: readonly IRedisBackplaneClient[],
): void {
  for (const watch of watches) watch.detach();
  for (const client of ownedClients) {
    if (client.status === 'end' || typeof client.on !== 'function') continue;
    const ignoreError = (): void => {};
    const onEnd = (): void => {
      const target = client as {
        off?: (event: string, listener: () => void) => unknown;
        removeListener?: (event: string, listener: () => void) => unknown;
      };
      const remove = typeof target.off === 'function' ? target.off : target.removeListener;
      if (typeof remove !== 'function') return;
      remove.call(client, 'error', ignoreError);
      remove.call(client, 'end', onEnd);
    };
    client.on('error', ignoreError);
    client.on('end', onEnd);
  }
}

function publisherEnded(): BackendUnavailableError {
  return new BackendUnavailableError('realtime-backplane-plugin: redis transport', {
    cause: new Error('the publisher connection ended before it was ready'),
  });
}
