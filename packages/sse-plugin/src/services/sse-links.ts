/**
 * One hub link per stream, for a backplane whose sockets belong to one request
 * (Cloudflare Workers). A frame for a stream arrives in the request that opened
 * the stream, so no stream depends on a socket another request opened.
 *
 * Internal; not exported from `src/index.ts`.
 *
 * @module
 * @since 0.15.0
 */

import type {
  ILogger,
  IRealtimeConnectionLink,
  IRealtimeLinkBackplane,
  ISseConnection,
  RealtimeFrame,
} from '@setu-ts/common';
import { describeError } from '@setu-ts/common';

/**
 * The open streams' links.
 *
 * @since 0.15.0
 */
export class SseLinks {
  readonly #backplane: IRealtimeLinkBackplane;
  readonly #deliver: (conn: ISseConnection, frame: RealtimeFrame) => void;
  readonly #logger: ILogger | undefined;
  readonly #links = new Map<ISseConnection, IRealtimeConnectionLink>();

  /**
   * @param backplane - A backplane that gives each connection its own link
   * @param deliver - Receives every frame a stream's link brings; decides
   *   whether the stream should see it
   * @param logger - For the warnings when a link cannot open or close
   */
  constructor(
    backplane: IRealtimeLinkBackplane,
    deliver: (conn: ISseConnection, frame: RealtimeFrame) => void,
    logger?: ILogger,
  ) {
    this.#backplane = backplane;
    this.#deliver = deliver;
    this.#logger = logger;
  }

  /**
   * Opens a stream's link. Called from the request that opened the stream.
   *
   * @param conn - The stream
   * @returns `false` when the backplane threw instead of giving a link; the
   *   caller closes the stream, which would miss everything published
   *   elsewhere. A link whose socket fails to open reopens it itself.
   */
  open(conn: ISseConnection): boolean {
    try {
      this.#links.set(
        conn,
        this.#backplane.openConnectionLink(conn.id, (frame) => {
          this.#deliver(conn, frame);
        }),
      );
      return true;
    } catch (error: unknown) {
      this.#warn('sse: backplane link could not open', error);
      return false;
    }
  }

  /**
   * Publishes a frame to every link through the hub, without a socket, so it
   * works from any request.
   *
   * @param frame - The frame to publish
   * @returns Resolves once the publish attempt has completed, including one
   *   that failed
   */
  publishViaHub(frame: RealtimeFrame): Promise<void> {
    return this.#backplane.publishViaHub(frame);
  }

  /**
   * Closes a stream's link, so the hub's socket count follows live streams.
   *
   * @param conn - The stream
   */
  close(conn: ISseConnection): void {
    const link = this.#links.get(conn);
    if (link === undefined) return;
    this.#links.delete(conn);
    try {
      link.close();
    } catch (error: unknown) {
      this.#warn('sse: backplane link failed to close', error);
    }
  }

  #warn(message: string, error: unknown): void {
    try {
      this.#logger?.warn(message, { error: describeError(error) });
    } catch {
      // Only the log line is lost.
    }
  }
}
