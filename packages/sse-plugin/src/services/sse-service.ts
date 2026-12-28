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
import { hasConnectionLinks } from '@setu-ts/common';
import { optionChecks } from '@setu-ts/common';
import type { SsePluginOptions } from '../interfaces/index.ts';
import { SseConnection } from '../connection/sse-connection.ts';
import { ChannelRegistry } from '../channels/channel-registry.ts';
import { encodeSseMessage } from '../utils/sse-frame.ts';
import { SseLinks } from './sse-links.ts';
import {
  attachRealtimeObserver,
  realtimeObserverOf,
} from '../diagnostics/realtime-observations.ts';

/** The least time between two warnings about messages the hub sent and this service refused. */
const REFUSED_WARN_INTERVAL_MS = 60_000;

const checks = optionChecks('sse-plugin');

/** The plugin's options with every default applied. */
export interface ResolvedOptions {
  /** The heartbeat interval; `undefined` when the heartbeat is off. */
  readonly heartbeatMs: number | undefined;
  /** The reconnect delay the first frame advertises; `undefined` sends no `retry:` field. */
  readonly retryMs: number | undefined;
  /** Whether the notice about process-local channels is logged. */
  readonly scalingNotice: boolean;
}

/**
 * Applies the defaults and refuses an option that is not of its documented
 * type. `heartbeatMs` and `retryMs` are whole numbers of milliseconds from 0
 * to 2147483647, and left out means the default (30000 for the heartbeat, no
 * `retry:` field for `retryMs`). The plugin and {@linkcode SseService} both
 * read the options through here, so the two refuse the same values.
 *
 * @param options - The caller's options
 * @returns The resolved options
 * @throws {TypeError} When `scalingNotice` is not a boolean
 * @throws {RangeError} When `heartbeatMs` or `retryMs` is outside its range
 */
export function resolveOptions(options: SsePluginOptions | undefined): ResolvedOptions {
  options = checks.object('options', options);
  const heartbeatMs = checks.timerMs('heartbeatMs', options?.heartbeatMs, { zero: true }) ?? 30_000;
  const retryMs = checks.timerMs('retryMs', options?.retryMs, { zero: true });
  const scalingNotice = checks.boolean('scalingNotice', options?.scalingNotice) ?? true;
  return { heartbeatMs: heartbeatMs === 0 ? undefined : heartbeatMs, retryMs, scalingNotice };
}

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
  /** One hub link per stream, for a backplane whose sockets belong to one request. */
  readonly #links: SseLinks | undefined;
  /** Refused messages since the last warning, and when that warning was made. */
  #refused = 0;
  #refusedWarnedAt: number | undefined;

  /**
   * @param options - Plugin options (heartbeatMs, retryMs); may be undefined
   * @param runtime - Runtime services (injected from plugin registration)
   * @param backplane - Optional cross-replica transport. When present, every
   *   channel publish is also sent to it; when absent, channels stay purely
   *   in-process, which is the behavior before the backplane existed.
   * @param logger - Optional logger used to report a failed fan-out
   * @throws {TypeError} When `scalingNotice` is not a boolean
   * @throws {RangeError} When `heartbeatMs` or `retryMs` is not a whole number
   *   of milliseconds from 0 to 2147483647 (both accept `0`; for `heartbeatMs`
   *   it disables the heartbeat)
   * @since 0.1.0
   */
  constructor(
    options: SsePluginOptions | undefined,
    runtime: IRuntimeServices,
    backplane?: IRealtimeBackplane,
    logger?: ILogger,
  ) {
    const { heartbeatMs, retryMs } = resolveOptions(options);
    this.#heartbeatMs = heartbeatMs;
    this.#retryMs = retryMs;
    this.#runtime = runtime;
    this.#backplane = backplane;
    this.#logger = logger;
    const linked = backplane !== undefined && hasConnectionLinks(backplane) ? backplane : undefined;
    this.#links =
      linked === undefined
        ? undefined
        : new SseLinks(
            linked,
            (conn, frame) => {
              this.#deliverToStream(conn, frame);
            },
            logger,
          );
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
            // A backplane with links publishes through its hub, which needs no
            // socket and so works from any request.
            const sent =
              linked === undefined ? backplane.publish(frame) : linked.publishViaHub(frame);
            void sent.catch((error: unknown) => {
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
   * A frame whose message cannot be encoded is refused — logged at `warn` at
   * most once a minute (a reason and a count, never the message content) and
   * delivered to nobody.
   *
   * @param frame - The arriving frame
   * @since 0.2.0
   */
  deliverRemoteFrame(frame: RealtimeFrame): void {
    const msg = this.#readFrame(frame);
    if (msg !== undefined) this.#registry.deliverRemote(frame.name, msg);
  }

  /**
   * Delivers a frame from a stream's own link to that stream, when it is a
   * member of the channel. This isolate's own frames are dropped: a publish
   * reaches this isolate's streams directly.
   */
  #deliverToStream(conn: ISseConnection, frame: RealtimeFrame): void {
    if (!conn.isOpen || !this.#registry.has(frame.name, conn)) return;
    const msg = this.#readFrame(frame);
    if (msg !== undefined) conn.send(msg);
  }

  /** The message in a frame this service should deliver, or `undefined`. */
  #readFrame(frame: RealtimeFrame): SseMessage | undefined {
    if (frame.kind !== 'sse-channel' || frame.origin === this.#backplane?.origin) {
      return undefined;
    }
    let msg: unknown;
    try {
      msg = JSON.parse(frame.data);
    } catch {
      return undefined;
    }
    if (typeof msg !== 'object' || msg === null || !('data' in msg)) {
      return undefined;
    }
    try {
      encodeSseMessage(msg as SseMessage);
    } catch (error) {
      // An arriving message that cannot be encoded is refused, not delivered:
      // the failure would surface as an unhandled throw inside a transport
      // callback. The reason is logged, never the message content.
      this.#warnRefused(frame.name, error);
      return undefined;
    }
    return msg as SseMessage;
  }

  /**
   * Warns at most once a minute, with the refusals since the last warning: one
   * bad publisher would otherwise write a line per message, per stream.
   */
  #warnRefused(channel: string, error: unknown): void {
    this.#refused++;
    const now = this.#runtime.hrtime();
    if (
      this.#refusedWarnedAt !== undefined &&
      now - this.#refusedWarnedAt < REFUSED_WARN_INTERVAL_MS
    )
      return;
    const refused = this.#refused;
    this.#refused = 0;
    this.#refusedWarnedAt = now;
    try {
      this.#logger?.warn('sse: refused backplane message', {
        channel,
        reason: error instanceof Error ? error.message : String(error),
        refused,
      });
    } catch {
      // A throwing logger must not break the delivery path.
    }
  }

  /** Open a new SSE connection for the given request context. */
  open(ctx: IRequestContext): ISseConnection {
    // This replica is about to hold a subscriber that must RECEIVE
    // cross-replica publishes, so the transport has to be open — subscribing
    // alone does not open it. Done here rather than at `register()` because a
    // transport may be unable to connect while the application starts. A
    // backplane with links needs none: each stream opens its own below.
    if (this.#links === undefined) this.#openBackplane();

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
    // A backplane that cannot give the stream a link at all: it would miss
    // everything published elsewhere, so it is closed. A link that opens and
    // fails is not this case; it reopens for as long as the stream is open.
    if (this.#links?.open(conn) === false) conn.close();
    return conn;
  }

  /** Return a reusable named channel handle; membership is allocated on add. */
  channel(name: string): SseChannel {
    // The registry refuses a name that is not a non-blank string.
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
   * only registers a handler. A transport whose provider did not connect at
   * registration would otherwise leave every listen-only replica silently
   * receiving nothing. Not used with a backplane that gives each stream a link.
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
    this.#links?.close(conn);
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
