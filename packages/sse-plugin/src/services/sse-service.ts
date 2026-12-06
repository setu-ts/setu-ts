/**
 * SseService — implements `ISseService` under `CAPABILITIES.SSE`.
 *
 * Owns the live connection set, the {@linkcode ChannelRegistry}, and passes an
 * `onClosed` callback into each connection so disconnect auto-prunes membership.
 *
 * @module
 * @since 0.1.0
 */

import type {
  ILogger,
  IRealtimeBackplane,
  IRequestContext,
  IRuntimeServices,
  ISseConnection,
  ISseService as IService,
  RealtimeFrame,
  SseChannel,
  SseMessage,
} from '@setu-ts/common';
import type { SsePluginOptions } from '../interfaces/index.ts';
import { SseConnection } from '../connection/sse-connection.ts';
import { ChannelRegistry } from '../channels/channel-registry.ts';
import { encodeSseMessage } from '../utils/sse-frame.ts';
import {
  attachRealtimeObserver,
  realtimeObserverOf,
} from '../diagnostics/realtime-observations.ts';

/**
 * Implements {@linkcode IService}.
 *
 * @since 0.1.0
 */
export class SseService implements IService {
  #connections = new Set<SseConnection>();
  readonly #registry: ChannelRegistry;
  readonly #heartbeatMs: number | undefined;
  readonly #retryMs: number | undefined;
  readonly #runtime: IRuntimeServices;
  /** The cross-replica transport, when one was registered. */
  readonly #backplane: IRealtimeBackplane | undefined;
  /** Optional logger used to report a failed cross-replica fan-out. */
  readonly #logger: ILogger | undefined;
  /**
   * Whether the backplane transport has been asked to open.
   *
   * Reset on failure so a later connection retries rather than leaving the
   * replica permanently deaf — see {@linkcode SseService.#openBackplane}.
   */
  #backplaneOpening = false;

  /**
   * @param options - Plugin options (heartbeatMs, retryMs); may be undefined
   * @param runtime - Runtime services (injected from plugin registration)
   * @param backplane - Optional cross-replica transport. When present, every
   *   channel publish is also sent to it; when absent, channels stay purely
   *   in-process, which is the behavior before the backplane existed.
   * @param logger - Optional logger used to report a failed fan-out
   * @throws {Error} If `heartbeatMs` or `retryMs` is not a whole number of milliseconds from 0 to 2^31-1 (both accept `0`; for `heartbeatMs` it disables the heartbeat); the plugin constructs this service when it registers
   * @since 0.1.0
   */
  constructor(
    options: SsePluginOptions | undefined,
    runtime: IRuntimeServices,
    backplane?: IRealtimeBackplane,
    logger?: ILogger,
  ) {
    const heartbeatMs = options?.heartbeatMs ?? 30_000;
    // A NaN, negative or over-2^31-1 interval would become a ~1 ms timer per
    // connection (timers clamp an out-of-range delay to 1 ms).
    if (!Number.isSafeInteger(heartbeatMs) || heartbeatMs < 0 || heartbeatMs > 2_147_483_647) {
      throw new Error(
        'SsePlugin: heartbeatMs must be a whole number of milliseconds up to 2147483647, 0 to disable.',
      );
    }
    const retryMs = options?.retryMs;
    if (
      retryMs !== undefined &&
      !(Number.isSafeInteger(retryMs) && retryMs >= 0 && retryMs <= 2_147_483_647)
    ) {
      throw new Error(
        'SsePlugin: retryMs must be a whole number of milliseconds from 0 to 2147483647.',
      );
    }
    this.#heartbeatMs = heartbeatMs === 0 ? undefined : heartbeatMs;
    this.#retryMs = retryMs;
    this.#runtime = runtime;
    this.#backplane = backplane;
    this.#logger = logger;
    this.#registry = new ChannelRegistry(
      backplane === undefined
        ? undefined
        : (name, msg): void => {
            const frame: RealtimeFrame = {
              kind: 'sse-channel',
              origin: backplane.origin,
              name,
              // An SseMessage is already JSON-serializable, so its JSON encoding is
              // the wire form; no base64 is involved on this path.
              data: JSON.stringify(msg),
            };
            // Fire-and-forget: a transport failure must never make a local publish
            // throw for the application that issued it. It is reported rather than
            // swallowed, because the degradation — local-only delivery — is
            // otherwise completely invisible to an operator.
            void backplane.publish(frame).catch((error: unknown) => {
              this.#logger?.warn('sse: backplane publish failed', {
                channel: name,
                error: error instanceof Error ? error.message : String(error),
              });
            });
          },
    );
  }

  /**
   * Delivers a message that arrived from another replica to this replica's
   * local channel members.
   *
   * Called only by the plugin's backplane subscription. It uses the registry's
   * local-only delivery path, so an arriving message is never re-published —
   * which would echo it around the cluster forever.
   *
   * Frames of another kind, and frames this instance published itself, are
   * ignored: one backplane topic carries both SSE channels and WebSocket rooms,
   * and a channel may legitimately share a name with a room.
   *
   * A frame whose message cannot be encoded is refused — logged at `warn`
   * (the reason only, never the message content) and delivered to nobody.
   *
   * @param frame - The arriving frame
   * @since 0.2.0
   */
  deliverRemoteFrame(frame: RealtimeFrame): void {
    if (frame.kind !== 'sse-channel' || frame.origin === this.#backplane?.origin) {
      return;
    }
    let msg: unknown;
    try {
      msg = JSON.parse(frame.data);
    } catch {
      return;
    }
    if (typeof msg !== 'object' || msg === null || !('data' in msg)) {
      return;
    }
    try {
      encodeSseMessage(msg as SseMessage);
    } catch (error) {
      // An arriving message that cannot be encoded is refused, not delivered:
      // the failure would surface as an unhandled throw inside a transport
      // callback. The reason is logged, never the message content.
      try {
        this.#logger?.warn('sse: refused backplane message', {
          channel: frame.name,
          reason: error instanceof Error ? error.message : String(error),
        });
      } catch {
        // A throwing logger must not break the delivery path.
      }
      return;
    }
    this.#registry.deliverRemote(frame.name, msg as SseMessage);
  }

  /** Open a new SSE connection for the given request context. */
  open(ctx: IRequestContext): ISseConnection {
    // This replica is about to hold a subscriber that must RECEIVE
    // cross-replica publishes, so the transport has to be open — subscribing
    // alone does not open it. Done here rather than at `register()` because a
    // Cloudflare Worker runs `register()` at module scope, where the platform
    // prohibits the I/O a transport's `connect()` performs.
    this.#openBackplane();

    // M98l: an open is counted once the connection is registered; a
    // constructor that throws is counted as a failed open and rethrown
    // unchanged. The connection is attached after construction, so the
    // initial `retry:` frame it writes while constructing is not counted.
    const observer = realtimeObserverOf(this);
    let conn: SseConnection;
    try {
      conn = new SseConnection(ctx, this.#runtime, this.#heartbeatMs, this.#retryMs, () =>
        this.#onClosed(conn),
      );
    } catch (error) {
      observer?.observe('open', false);
      throw error;
    }

    this.#connections.add(conn);
    if (observer !== undefined) {
      attachRealtimeObserver(conn, observer);
      observer.observe('open', true);
    }
    return conn;
  }

  /** Return a reusable named channel handle; membership is allocated on add. */
  channel(name: string): SseChannel {
    return this.#registry.get(name);
  }

  /** Return the named channel when it has members, without creating an entry. */
  peek(name: string): SseChannel | undefined {
    return this.#registry.peek(name);
  }

  /** Current number of open connections. */
  get connectionCount(): number {
    return this.#connections.size;
  }

  /**
   * Number of channels with members. The registry reclaims a channel's entry
   * when its last member leaves; held handles continue to work by name.
   */
  get channelCount(): number {
    return this.#registry.size;
  }

  /**
   * Opens the backplane transport, once, on first local use.
   *
   * `IRealtimeBackplane.connect()` is contracted as idempotent, and a
   * subscriber cannot receive anything until it has been called — `subscribe()`
   * only registers a handler. Until this existed the only caller was
   * `RealtimeBackplanePlugin.register()`, so a transport whose provider could
   * not connect at registration (a Cloudflare Durable Object, where
   * `register()` runs at module scope and the platform forbids I/O there) left
   * every listen-only replica silently receiving nothing.
   *
   * Fire-and-forget: opening a stream must not wait on the transport. The flag
   * is cleared on failure so the next connection retries.
   */
  #openBackplane(): void {
    if (this.#backplane === undefined || this.#backplaneOpening) {
      return;
    }
    this.#backplaneOpening = true;
    void this.#backplane.connect().catch((error: unknown) => {
      this.#backplaneOpening = false;
      this.#logger?.warn('sse: backplane connect failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  /** Internal callback invoked when a connection closes. */
  #onClosed(conn: SseConnection): void {
    this.#connections.delete(conn);
    this.#registry.removeFromAll(conn);
  }

  /**
   * Close all live connections (used during shutdown).
   *
   * @since 0.1.0
   */
  closeAll(): void {
    for (const conn of this.#connections) {
      conn.close();
    }
    this.#registry.clear();
  }
}
