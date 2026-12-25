/**
 * Per-connection links for a backplane whose sockets belong to one request.
 *
 * On Cloudflare Workers every I/O object (a client WebSocket, an outbound
 * socket) belongs to the request that created it, and touching it from another
 * request throws. A room cannot then hold its members in one isolate-wide set
 * and write to all of them from whichever request broadcasts. A backplane that
 * implements {@linkcode IRealtimeLinkBackplane} gives each connection its own
 * link to the hub instead, opened in that connection's own request: frames for
 * the connection arrive on its link and are delivered there, and a broadcast
 * travels over the sender's link or, from any other request, over an HTTP
 * publish that needs no socket.
 *
 * Additive: {@linkcode IRealtimeBackplane} is unchanged, and the backplane is
 * still registered under `CAPABILITIES.REALTIME_BACKPLANE`; a consumer narrows
 * it with {@linkcode hasConnectionLinks}.
 *
 * @module
 * @since 0.14.0
 */

import type { IRealtimeBackplane, RealtimeFrame } from './realtime.ts';

/**
 * One connection's link to the backplane hub.
 *
 * @since 0.14.0
 */
export interface IRealtimeConnectionLink {
  /**
   * Sends a frame over this link. Frames sent while the first open is in
   * flight are queued (bounded) and sent once it opens. With no socket yet,
   * an implementation cannot tell which request is calling, so it may queue a
   * frame from a request that does not own the link; if that open fails it
   * must then send the frame another way (the Durable Object backplane hands
   * it to its hub).
   * An implementation may refuse frames once that open has settled without a
   * socket (while it waits to reopen), and drop what it queued during a
   * lasting outage, so other replicas never receive it late.
   *
   * The hub delivers a link's own frame to every other link, never back to
   * this one, so the caller delivers to its own connection itself when it
   * should.
   *
   * @param frame - The frame to publish
   * @returns `false` when the frame could not be handed to the link (it is
   *   closed, the call came from a request that does not own an open socket,
   *   the implementation's queue or frame bound refuses it, or the link is
   *   waiting to reopen); the caller then publishes another way
   */
  publish(frame: RealtimeFrame): boolean;
  /**
   * Closes the link. Idempotent; a closed link delivers nothing more. When an
   * open (the first or a reopen) is in flight, frames queued before it are
   * sent once it opens and the link then closes, so a connection that leaves
   * quickly does not lose what it already broadcast (an implementation keeps
   * that flush alive where its platform allows). Frames a failed first open
   * queued are sent another way, as {@linkcode IRealtimeLinkBackplane.publishViaHub}
   * would (the Durable Object backplane hands them to its hub).
   */
  close(): void;
}

/**
 * A backplane that can give each connection its own link.
 *
 * @since 0.14.0
 */
export interface IRealtimeLinkBackplane extends IRealtimeBackplane {
  /**
   * Opens a link for one connection. Must be called from the request that owns
   * the connection; `deliver` then runs in that request too.
   *
   * @param connectionId - The connection's own id (`IWebSocketConnection.id` or
   *   `ISseConnection.id`), not a label: an implementation may exclude it from frames it sends on
   *   the connection's behalf, and it names the link in diagnostics
   * @param deliver - Receives every frame the hub sends this link, unfiltered;
   *   the caller decides whether its connection should see it
   * @returns The link
   */
  openConnectionLink(
    connectionId: string,
    deliver: (frame: RealtimeFrame) => void,
  ): IRealtimeConnectionLink;
  /**
   * Publishes a frame to every link through the hub without a socket, so it
   * works from any request (a route handler, a timer). The hub sends it to
   * every link, the caller's own connection's link included.
   *
   * @param frame - The frame to publish
   * @returns Resolves once the publish attempt has completed, including one
   *   that failed (an implementation logs that); resolving does not prove the
   *   hub accepted the frame
   */
  publishViaHub(frame: RealtimeFrame): Promise<void>;
}

/**
 * Whether a backplane gives each connection its own link.
 *
 * @param backplane - The registered backplane
 * @returns `true` when it implements {@linkcode IRealtimeLinkBackplane}
 * @example
 * ```typescript
 * if (hasConnectionLinks(backplane)) {
 *   const link = backplane.openConnectionLink(conn.id, (frame) => {});
 *   link.close();
 * }
 * ```
 * @since 0.14.0
 */
export function hasConnectionLinks(
  backplane: IRealtimeBackplane,
): backplane is IRealtimeLinkBackplane {
  const candidate = backplane as Partial<IRealtimeLinkBackplane>;
  return (
    typeof candidate.openConnectionLink === 'function' &&
    typeof candidate.publishViaHub === 'function'
  );
}
