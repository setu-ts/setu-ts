/**
 * Real-time backplane contract — the port that lets in-process broadcast
 * groups (WebSocket rooms, SSE channels) reach peers on other replicas.
 *
 * Both the WebSocket and the SSE plugin hold their membership in ordinary
 * in-process sets, which is correct and fast for one instance and invisible to
 * every other instance. The backplane is the seam that closes that gap: a local
 * broadcast is also published here, every replica subscribes, and each delivers
 * arriving frames to its own local members.
 *
 * The port lives in `common` because two plugins consume it and no plugin may
 * import another. The transports that implement it live in
 * `@setu-ts/realtime-backplane-plugin`, which registers one under
 * `CAPABILITIES.REALTIME_BACKPLANE`; a consumer resolves that token optionally
 * and falls back to purely in-process behavior when it is absent.
 *
 * @module
 * @since 0.2.0
 */

/**
 * Which kind of broadcast group a {@linkcode RealtimeFrame} addresses.
 *
 * One backplane topic carries both, so a consumer must ignore the other kind
 * rather than assume every frame is its own — a WebSocket room and an SSE
 * channel may legitimately share a name.
 *
 * The two `-close` kinds ask the receivers to close a group's members; an
 * `sse-channel-close` frame carries `data: ''`. A server of an older version
 * drops a frame of a kind it does not know, so its members stay open until
 * every server has been upgraded.
 *
 * @since 0.2.0
 */
export type RealtimeFrameKind = 'ws-room' | 'sse-channel' | 'ws-room-close' | 'sse-channel-close';

/**
 * One broadcast crossing the backplane.
 *
 * Every field is JSON-serializable, because the transports agree on nothing
 * richer: a message broker hands the payload to a serializer, and Redis
 * pub/sub carries strings.
 *
 * @since 0.2.0
 */
export interface RealtimeFrame {
  /** Which consumer the frame belongs to. */
  readonly kind: RealtimeFrameKind;
  /**
   * The publishing instance's identity.
   *
   * A subscriber drops frames carrying its own origin. Without this a
   * two-node cluster would echo every broadcast back and forth forever.
   */
  readonly origin: string;
  /** The room or channel name the frame addresses. */
  readonly name: string;
  /**
   * The payload, always a string.
   *
   * A WebSocket binary frame is base64-encoded and flagged by
   * {@linkcode RealtimeFrame.binary}; an SSE message is its JSON encoding.
   */
  readonly data: string;
  /** True when {@linkcode RealtimeFrame.data} is base64-encoded binary. */
  readonly binary?: boolean;
  /**
   * The connection excluded from this broadcast, by ID.
   *
   * `RoomBroadcastOptions.except` names a live connection object, which has no
   * meaning in another process — but connection IDs come from `runtime.uuid()`
   * and are therefore globally unique, so carrying the ID is what lets the
   * exclusion survive the wire. A receiving replica skips the member whose `id`
   * matches; ordinarily none does, since the excluded peer is connected to the
   * originating replica.
   *
   * Absent for SSE channels, whose `publish` has no exclusion option.
   *
   * @since 0.2.0
   */
  readonly exceptId?: string;
  /**
   * Further connections excluded from this broadcast, by ID, beside
   * {@linkcode RealtimeFrame.exceptId}. A receiver skips a member whose `id`
   * equals `exceptId` or appears here.
   *
   * Set only when a sender must be excluded as well as the caller's `except`:
   * on Workers, a sender whose own link refused its broadcast is sent its copy
   * directly when it is an open member of the room (a send that throws on a
   * closing socket is dropped), and is listed here so the hub's copy never
   * reaches it a second time. A transport that rebuilds frames field by field must carry it.
   *
   * At most {@linkcode REALTIME_FRAME_EXCEPT_IDS_LIMIT} entries: the shipped
   * guards drop a longer list as malformed, since every receiver checks each
   * member against it.
   *
   * @since 0.14.0
   */
  readonly exceptIds?: readonly string[];
}

/**
 * The most entries a {@linkcode RealtimeFrame.exceptIds} may carry. The
 * shipped backplane guards drop a frame with more, as malformed; the plugin
 * itself never sends more than one.
 *
 * @since 0.14.0
 */
export const REALTIME_FRAME_EXCEPT_IDS_LIMIT = 16;

/**
 * One change of a transport's link to its backend.
 *
 * @since 0.15.0
 */
export interface RealtimeLinkChange {
  /**
   * `true` when the link came back and the transport delivers again, `false`
   * when the link was lost.
   */
  readonly connected: boolean;
}

/**
 * Receives frames published by other instances.
 * Returned promises and thenables are observed by dispatchRealtimeFrame:
 * rejection is reported per subscriber without escaping the transport callback.
 *
 * @param frame - The arriving frame, already filtered of own-origin echoes
 * @since 0.2.0
 */
export type RealtimeFrameHandler = (frame: RealtimeFrame) => void;

/**
 * A publish/subscribe transport carrying {@linkcode RealtimeFrame}s between
 * application instances.
 *
 * @example
 * ```typescript
 * const backplane = ctx.services.get<IRealtimeBackplane>(
 *   CAPABILITIES.REALTIME_BACKPLANE,
 * );
 * await backplane.subscribe((frame) => {
 *   if (frame.kind === 'sse-channel') {
 *     hub.channel(frame.name).publishLocal(JSON.parse(frame.data));
 *   }
 * });
 * ```
 * @since 0.2.0
 */
export interface IRealtimeBackplane {
  /**
   * This instance's identity, stamped onto every frame it publishes.
   *
   * Stable for the lifetime of the instance and distinct from every peer's.
   */
  readonly origin: string;
  /**
   * Opens the underlying transport. Idempotent.
   */
  connect(): Promise<void>;
  /**
   * Publishes a frame to every other subscribed instance.
   *
   * The frame is not delivered back to this instance's own handlers — a local
   * broadcast has already reached local members directly, and redelivering it
   * would double-send.
   *
   * @param frame - The frame to publish
   */
  publish(frame: RealtimeFrame): Promise<void>;
  /**
   * Registers a handler for frames arriving from other instances.
   *
   * May be called more than once; each consumer plugin registers its own.
   *
   * @param handler - Invoked per arriving frame
   * @returns A function that removes this handler
   */
  subscribe(handler: RealtimeFrameHandler): Promise<() => void>;
  /**
   * Closes the underlying transport and drops every handler.
   */
  close(): Promise<void>;
  /**
   * Reports whether the transport's backend is reachable right now, for the
   * plugin's health indicator.
   *
   * Optional: a transport with no meaningful liveness check omits it, and the
   * indicator then reports only the lifecycle state.
   *
   * This answers a fact (reachability), not a policy: the indicator that
   * consumes it owns the `up`/`degraded`/`down` mapping.
   *
   * @returns `true` when the backend is reachable
   * @since 0.2.0
   */
  isHealthy?(): Promise<boolean>;
  /**
   * Registers a handler for changes of the transport's link to its backend.
   *
   * Messages sent while the link was lost are gone, so on a change with
   * `connected: true` an application can close its streams and let the
   * clients reconnect, or tell them to load their data again. A transport
   * that cannot know its link omits this member.
   *
   * @param handler - Invoked on each change of the link state
   * @returns The function that removes this handler
   * @since 0.15.0
   */
  onLinkChange?(handler: (change: RealtimeLinkChange) => void): () => void;
}
