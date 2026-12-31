/**
 * Replaces a connection that has gone silent: a firewall that drops an open
 * connection tells neither side, and every later call on it would wait until
 * its time limit. Internal.
 *
 * A call that ended without any answer makes the client ask the connection
 * itself with one HTTP/2 PING. A server that is only slow answers that at
 * once. After that PING the next one waits until a call has been answered,
 * because servers close a connection that is pinged often between answers.
 *
 * @module
 * @since 0.15.0
 */

/** How long the PING may take before the connection counts as lost. */
export const SILENT_PING_TIMEOUT_MS = 3000;

/** The parts of a `node:http2` session that are used. */
interface PingableSession {
  readonly closed?: boolean;
  readonly destroyed?: boolean;
  ping?(callback: (error: Error | null) => void): boolean;
  destroy?(error: Error): void;
}

/** The parts of a `node:http2` client stream that are used. */
interface ObservableStream {
  readonly session?: PingableSession | null | undefined;
  once?(event: 'response' | 'close', listener: () => void): unknown;
}

/** A session manager, seen structurally. */
interface RequestingManager {
  request(...args: never[]): Promise<unknown>;
}

/**
 * Makes a session manager give up a connection that stopped answering, so that
 * the next call opens a new one.
 *
 * @param manager - The session manager
 * @param lost - Builds the error for the calls still open on the connection
 */
export function replaceSilentConnections(manager: RequestingManager, lost: () => Error): void {
  const request = manager.request.bind(manager);
  // The connections asked since a call on them was last answered.
  const asked = new WeakSet<PingableSession>();
  manager.request = async (...args: never[]): Promise<unknown> => {
    const stream = (await request(...args)) as ObservableStream;
    // Read now: Node detaches the session before it reports the close.
    const session = stream.session;
    if (session?.ping === undefined || stream.once === undefined) return stream;
    let answered = false;
    stream.once('response', () => {
      answered = true;
      asked.delete(session);
    });
    stream.once('close', () => {
      if (answered || session.closed || session.destroyed || asked.has(session)) return;
      asked.add(session);
      const timer = setTimeout(() => session.destroy?.(lost()), SILENT_PING_TIMEOUT_MS);
      (timer as { unref?: () => void }).unref?.();
      const settled = (): void => clearTimeout(timer);
      try {
        session.ping?.(settled);
      } catch {
        // The connection ended by itself.
        settled();
      }
    });
    return stream;
  };
}
