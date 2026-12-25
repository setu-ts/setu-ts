/**
 * The connection one Redis Streams subscription reads on.
 *
 * A blocking read holds its whole connection, so a subscription that read on
 * the broker's client delayed every publish, claim and acknowledgement by up to
 * `blockSizeMs`. Each subscription therefore reads on its own duplicate.
 *
 * Internal: nothing here is exported from the package barrel.
 *
 * @module
 */
import type { DeadlineOptions } from '@setu-ts/common';
import { toBackendFault, withDeadline } from '@setu-ts/common';
import type { IRuntimeServices, TimerHandle } from '@setu-ts/common';
import type { IRedisStreamsClient } from '../interfaces/index.ts';

/** How much longer than its block time a read may take before its connection counts as dead. */
const READ_GRACE_MS = 5000;
/** What `blockSizeMs: 0` is sent as: Redis reads `BLOCK 0` as "wait for ever". */
const UNLIMITED_BLOCK_MS = 5000;
/** The block time of the first read after a failure, so a recovery shows soon. */
const RECOVERY_BLOCK_MS = 100;
/** The first and the longest pause before a lost connection is opened again. */
const REOPEN_MIN_MS = 100;
const REOPEN_MAX_MS = 2000;
/** The largest delay a timer accepts. */
const MAX_TIMER_MS = 2_147_483_647;
/** Bound on closing an idle reader. */
const QUIT_MS = 1000;

/** The logger a Redis Streams broker writes to. */
export interface RedisStreamsLogger {
  /** Records a failure. */
  error(message: string): void;
  /** Records an outage; `error` is used when absent. */
  warn?(message: string): void;
  /** Records a recovery; nothing is written when absent. */
  info?(message: string): void;
}

/** What one read answered. */
export interface StreamRead {
  /** The entries, in stream order; empty when the read ended without any. */
  readonly entries: readonly [string, string[]][];
  /** Whether to read again at once instead of waiting for the next poll tick. */
  readonly again: boolean;
}

/** Issues one read with the block arguments the reader chose. */
export type IssueRead = (
  client: IRedisStreamsClient,
  block: readonly string[],
) => Promise<unknown[][] | null>;

/** One subscription's reading side. */
export interface StreamReader {
  /**
   * Reads once.
   *
   * @param issue - Sends the read on the client it is given
   * @returns The answer, or `undefined` when nothing was read: the read failed
   *   (already reported), the reader stopped, or it is waiting to reconnect
   */
  read(issue: IssueRead): Promise<StreamRead | undefined>;
  /** Whether the last read failed because its connection did. */
  readonly unreachable: boolean;
  /** Ends reading and reporting; the connection stays open for a read in flight. */
  stop(): void;
  /**
   * Closes the connection. With a read still in flight it does not wait: it
   * closes by force, or by `quit()` on a client without `disconnect()`. Never
   * rejects.
   */
  close(): Promise<void>;
}

/** What {@linkcode createStreamReader} needs. */
export interface StreamReaderDeps {
  readonly runtime: Pick<IRuntimeServices, 'hrtime' | 'setTimeout' | 'clearTimeout'>;
  readonly timing: NonNullable<DeadlineOptions['timing']>;
  /** The broker's own client: the source of duplicates, and the fallback without one. */
  readonly main: IRedisStreamsClient;
  /** The longest a read waits for a message. */
  readonly blockMs: number;
  /** Called with the first failure of a failing stretch, never with each one. */
  readonly onFailure: (error: unknown, connectionLost: boolean) => void;
  /** Called with the first success after a failure. */
  readonly onRecovered: () => void;
}

/** A read that outlived its block time and the grace after it. */
class ReadExpiredError extends Error {
  override readonly name = 'ReadExpiredError';
}

/**
 * Ends a client's connection without waiting for its commands.
 *
 * @param client - The client to end
 */
export function forceClose(client: unknown): void {
  const force = (client as { disconnect?: unknown }).disconnect;
  if (typeof force === 'function') (force as () => void).call(client);
}

/**
 * QUIT, and when it rejects (an unreachable server), a forced `disconnect()`:
 * a built ioredis client whose QUIT failed keeps reconnecting, and once its
 * listener is detached each failure reaches the console (M131a audit R3-3).
 *
 * @param client - The client to close
 * @throws The QUIT failure, after the forced disconnect
 */
export async function quitOrForce(client: { quit(): Promise<unknown> }): Promise<void> {
  try {
    await client.quit();
  } catch (error) {
    forceClose(client);
    throw error;
  }
}

/**
 * Lets go of a duplicate that may have a read in flight. One without
 * `disconnect()` can only be asked to quit, which its server answers after the
 * read; nothing waits for it.
 */
function release(client: IRedisStreamsClient): void {
  if (typeof (client as { disconnect?: unknown }).disconnect === 'function') forceClose(client);
  else {
    void Promise.resolve()
      .then(() => client.quit())
      .catch(() => {});
  }
}

/** Opens a lazy duplicate; a client that is already connecting is left to it. */
async function openClient(client: IRedisStreamsClient): Promise<void> {
  if (typeof client.connect !== 'function') return;
  try {
    await client.connect();
  } catch (error) {
    if (!(error instanceof Error && /already connect/i.test(error.message))) throw error;
  }
}

/**
 * Creates one subscription's reader. The duplicate is made here, so a client
 * whose `duplicate()` throws fails the subscription instead of its first read.
 *
 * @param deps - The broker's client, clocks and reporting
 * @returns The reader
 */
export function createStreamReader(deps: StreamReaderDeps): StreamReader {
  const { runtime, timing, main } = deps;
  /** Runs a report; a logger that throws must not cost the entries just read. */
  const report = (say: () => void): void => {
    try {
      say();
    } catch {
      // Nothing to tell it to.
    }
  };
  const blockMs = deps.blockMs === 0 ? UNLIMITED_BLOCK_MS : deps.blockMs;

  const duplicate = (): IRedisStreamsClient => {
    const client = main.duplicate!({ lazyConnect: true });
    // The broker's own watch reports the outage. A client with no listener
    // would print or throw each of its errors.
    (client as { on?: (event: string, listener: () => void) => unknown }).on?.('error', () => {});
    return client;
  };
  const own = typeof main.duplicate === 'function';
  let client: IRedisStreamsClient | undefined = own ? duplicate() : undefined;
  let opened = false;
  let pending = false;
  let stopped = false;
  let failing = false;
  let unreachable = false;
  let reopenMs = REOPEN_MIN_MS;
  let reopenTimer: TimerHandle | undefined;

  const drop = (): void => {
    if (client !== undefined) release(client);
    client = undefined;
    opened = false;
    if (stopped) return;
    reopenTimer = runtime.setTimeout(() => {
      reopenTimer = undefined;
    }, reopenMs);
    reopenMs = Math.min(reopenMs * 2, REOPEN_MAX_MS);
  };

  const failed = (error: unknown): void => {
    const lost =
      own &&
      (!opened ||
        error instanceof ReadExpiredError ||
        toBackendFault(error, 'messaging-plugin: redis-streams reader') !== undefined);
    unreachable = lost;
    if (lost) drop();
    if (stopped || failing) return;
    failing = true;
    report(() => deps.onFailure(error, lost));
  };

  const readOwn = (issue: IssueRead, block: number): Promise<unknown[][] | null> =>
    withDeadline(
      async () => {
        client ??= duplicate();
        const current = client;
        if (!opened) {
          await openClient(current);
          // The bound can expire while the connection opens: the client is then
          // already dropped, and a read on it would open it again.
          if (client !== current) throw new ReadExpiredError('The connection was given up');
          opened = true;
        }
        return issue(current, ['BLOCK', String(block)]);
      },
      {
        timeoutMs: Math.min(block + READ_GRACE_MS, MAX_TIMER_MS),
        onTimeout: () => new ReadExpiredError(`No answer within ${block + READ_GRACE_MS} ms`),
        timing,
      },
    );

  return {
    get unreachable(): boolean {
      return unreachable;
    },

    async read(issue): Promise<StreamRead | undefined> {
      if (stopped || reopenTimer !== undefined) return undefined;
      const block = failing ? Math.min(blockMs, RECOVERY_BLOCK_MS) : blockMs;
      const startedAt = runtime.hrtime();
      let streams: unknown[][] | null;
      pending = true;
      try {
        streams = own ? await readOwn(issue, block) : await issue(main, []);
      } catch (error) {
        failed(error);
        return undefined;
      } finally {
        pending = false;
      }
      unreachable = false;
      reopenMs = REOPEN_MIN_MS;
      if (failing) {
        failing = false;
        if (!stopped) report(deps.onRecovered);
      }
      const entries = (streams ?? []).flatMap((stream) => stream[1] as [string, string[]][]);
      // An empty answer that came back early means the client did not wait:
      // reading again at once would spin.
      const waited = own && runtime.hrtime() - startedAt >= block / 2;
      return { entries, again: entries.length > 0 || waited };
    },

    stop(): void {
      stopped = true;
      if (reopenTimer !== undefined) runtime.clearTimeout(reopenTimer);
      reopenTimer = undefined;
    },

    async close(): Promise<void> {
      const closing = client;
      client = undefined;
      if (closing === undefined) return;
      // QUIT would queue behind a read in flight, and a client that never
      // opened would connect only to quit.
      if (pending || !opened) {
        (pending ? release : forceClose)(closing);
        return;
      }
      try {
        await withDeadline(() => quitOrForce(closing), {
          timeoutMs: QUIT_MS,
          onTimeout: () => new ReadExpiredError('QUIT was not answered'),
          timing,
        });
      } catch {
        forceClose(closing);
      }
    },
  };
}
