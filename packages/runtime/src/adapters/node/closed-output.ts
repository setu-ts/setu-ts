/**
 * Keeps a server running when nobody reads its output any more.
 *
 * @module
 */

/** The part of `process.stdout` this needs. */
export interface OutputStream {
  prependListener(event: 'error', listener: (error: unknown) => void): unknown;
  listenerCount(event: 'error'): number;
}

/** The streams that already have the listener. */
const guarded = new WeakSet<OutputStream>();

/**
 * Ignores the error Node raises for a write to a pipe whose reader has gone,
 * as when `node server.js | head` ends. Without a listener that error ends the
 * process with the next log line. Any other output error still does, unless the
 * application listens for them itself.
 *
 * @param stream - The process's standard output or error stream
 */
export function ignoreClosedOutput(stream: OutputStream): void {
  if (guarded.has(stream)) return;
  guarded.add(stream);
  // First in line: Node removes a `once` listener before it calls it, so a later
  // guard would not count one that was added earlier.
  stream.prependListener('error', (error) => {
    const code = (error as { readonly code?: unknown } | null)?.code;
    if (code === 'EPIPE' || stream.listenerCount('error') > 1) return;
    throw error;
  });
}
