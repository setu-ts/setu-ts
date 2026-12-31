/**
 * Registry of the subscription sources that are currently streaming, so
 * shutdown can end every live subscription and bound how long it waits.
 *
 * Both transports register the source they are pumping and remove it when the
 * pump finishes; the plugin's `onShutdown` hook closes the registry.
 *
 * @module
 * @since 0.15.0
 */

import type { IRuntimeServices } from '@setu-ts/common';

/**
 * One live subscription source a transport is pumping.
 *
 * @since 0.15.0
 */
export interface ActiveSource {
  /**
   * Ends what the client reads, when the protocol needs a frame: an SSE
   * stream gets its `complete` frame. A WebSocket subscription stops waiting
   * for its client here.
   * Optional.
   */
  end?(): void;
  /**
   * Releases the subscription source. The promise is the contract: it settles
   * when the release did — a failed release counts as settled, the transport
   * reports it — and never rejects.
   */
  release(): Promise<void>;
}

/**
 * The set of live subscription sources both transports share.
 *
 * @since 0.15.0
 */
export interface ActiveSources {
  /** Starts tracking a source. */
  add(source: ActiveSource): void;
  /** Stops tracking a source whose pump has finished. */
  remove(source: ActiveSource): void;
  /**
   * Ends and releases every tracked source, and resolves when all the
   * releases have settled or after `timeoutMs`, whichever comes first.
   *
   * @param timeoutMs - How long to wait for the releases, in milliseconds
   * @returns The number of sources whose release did not settle in time
   */
  closeAll(timeoutMs: number): Promise<number>;
}

/**
 * Creates the registry the SSE and WebSocket transports share.
 *
 * @param runtime - Runtime services, for the bounded shutdown wait
 * @returns The registry
 * @since 0.15.0
 */
export function createActiveSources(runtime: IRuntimeServices): ActiveSources {
  const active = new Set<ActiveSource>();
  let closed = false;
  return {
    add(source: ActiveSource): void {
      if (closed) {
        // Shutdown has already run: a stream opened now ends at once and its
        // source is released on the spot rather than joining a set nobody
        // will close again. The promise cannot reject.
        source.end?.();
        void source.release();
        return;
      }
      active.add(source);
    },
    remove(source: ActiveSource): void {
      active.delete(source);
    },
    async closeAll(timeoutMs: number): Promise<number> {
      closed = true;
      const sources = [...active];
      active.clear();
      // The streams the client reads end with their protocol terminator; the
      // pumps observe the closed stream and finish on their own.
      for (const source of sources) {
        source.end?.();
      }
      if (sources.length === 0) {
        return 0;
      }
      // The release PROMISE is what counts, not the call: each source's
      // release is awaited as a settled promise, so a release in flight at
      // call time is awaited to its end.
      const settled = sources.map(() => false);
      const releases = sources.map((source, index) => {
        const mark = (): void => {
          settled[index] = true;
        };
        try {
          return source.release().then(mark, mark);
        } catch {
          mark();
          return Promise.resolve();
        }
      });
      const expired = Promise.withResolvers<void>();
      const timeout = runtime.setTimeout(expired.resolve, timeoutMs);
      try {
        await Promise.race([Promise.all(releases), expired.promise]);
      } finally {
        runtime.clearTimeout(timeout);
      }
      return settled.filter((done) => !done).length;
    },
  };
}
