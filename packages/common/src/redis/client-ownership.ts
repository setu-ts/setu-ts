/** Who opens and closes a Redis client that was passed to a plugin. @module */
import { withDeadline } from '../health/deadline.ts';
import type { DeadlineOptions } from '../health/deadline.ts';

/**
 * Marks an adapter whose client is created by a factory. Registered globally, so
 * the mark is read across two installed copies of this package.
 */
const CREATED_BY_FACTORY = Symbol.for('@setu-ts/common.redis.created-by-factory');

/** How long an open client may take to answer QUIT by default, in milliseconds. */
const QUIT_TIMEOUT_MS = 5_000;

/** The states of an ioredis client that is not ready for commands. */
const NOT_OPEN: readonly unknown[] = ['wait', 'connecting', 'connect', 'reconnecting'];

/** The members of a Redis client that opening it reads. */
type OpenableRedisClient = {
  readonly status?: unknown;
  connect?: unknown;
};

/**
 * Marks an adapter built from a client factory.
 *
 * @internal
 * @param adapter - The adapter to mark
 */
export function markCreatedByFactory(adapter: object): void {
  Object.defineProperty(adapter, CREATED_BY_FACTORY, { value: true });
}

/**
 * Whether the component a Redis client was given to must close it.
 *
 * Whoever creates a client closes it. A client the application created — an
 * ioredis instance, or `fromNodeRedis(client)` — may be shared with other parts
 * of the application, so the answer is `false`. `fromNodeRedis(() => client)`
 * creates its client when a component first uses it, so that component closes it
 * and the answer is `true`.
 *
 * @param client - The client given through a plugin's options
 * @returns `true` when the receiving component closes the client
 * @since 0.15.0
 */
export function closesGivenRedisClient(client: object): boolean {
  return (client as Record<symbol, unknown>)[CREATED_BY_FACTORY] === true;
}

/**
 * Opens a Redis client given through a plugin's options, unless it is open or
 * opening already.
 *
 * `connect()` is called only while the client's `status` is `'wait'`, the state
 * of a client created with `lazyConnect: true`: ioredis rejects a second
 * `connect()`. In any other state the client is left alone and its commands wait
 * for the connection the application started. A client without a `status` is
 * opened when it has a `connect` method.
 *
 * One exception: a client a factory made, which the receiving component closes,
 * is refused through its own `connect()` when its status is `'end'` — the state
 * a `disconnect()` leaves it in — so a later `connect()` of the component
 * rejects instead of resolving over a client that can never open again. A
 * client the application made itself is never reopened, whatever its status.
 *
 * @param client - The client given through a plugin's options
 * @returns A promise that settles once a needed `connect()` has settled
 * @throws Whatever the client's own `connect()` rejects with
 * @since 0.15.0
 */
export async function openGivenRedisClient(client: object): Promise<void> {
  const { status, connect } = client as OpenableRedisClient;
  if (typeof connect !== 'function') return;
  if (status === undefined || status === 'wait') {
    await (connect as () => Promise<unknown>).call(client);
    return;
  }
  // The component's `disconnect()` ended this one; its own `connect()` rejects
  // with "The client is closed", which is the answer the component reports.
  if (closesGivenRedisClient(client) && status === 'end') {
    await (connect as () => Promise<unknown>).call(client);
  }
}

/**
 * Closes a Redis client that belongs to the calling component.
 *
 * An open client gets QUIT, which lets the commands already sent finish. One
 * that rejects QUIT, or does not answer it in time, is ended with its
 * `disconnect()`, or ioredis would go on reconnecting. A client that is not
 * ready for commands is ended with `disconnect()` at once: its QUIT would wait
 * for a connection that may never come. ioredis leaves commands that wait for a
 * connection without an answer when it is closed while reconnecting. A client
 * without `disconnect()` gets QUIT in either case.
 *
 * @param client - The client to close
 * @param opened - `false` for a client that was never opened. Its `status` tells
 *   too: `'wait'`, `'connecting'`, `'connect'` and `'reconnecting'` mean that it is
 *   not ready for commands
 * @param bound - How long to wait for the answer to QUIT, 5000 ms by default (`0` waits without an
 *   end), and the timers to measure it with
 * @throws What QUIT rejected with, or an error naming the time limit, after the client was ended
 * @since 0.15.0
 */
export async function closeOwnedRedisClient(
  client: { quit(): Promise<unknown> },
  opened?: boolean,
  bound: Partial<Pick<DeadlineOptions, 'timeoutMs' | 'timing'>> = {},
): Promise<void> {
  const timeoutMs = bound.timeoutMs ?? QUIT_TIMEOUT_MS;
  const { disconnect, status } = client as { disconnect?: unknown; status?: unknown };
  const open = opened !== false && !NOT_OPEN.includes(status);
  const end =
    typeof disconnect === 'function'
      ? (): void => void (disconnect as () => unknown).call(client)
      : undefined;
  if (!open && end !== undefined) {
    end();
    return;
  }
  try {
    await withDeadline(() => client.quit(), {
      timeoutMs,
      onTimeout: () => new Error(`Redis did not answer QUIT within ${timeoutMs} ms`),
      ...(bound.timing === undefined ? {} : { timing: bound.timing }),
    });
  } catch (error) {
    try {
      end?.();
    } catch {
      // The QUIT failure is the one to report.
    }
    throw error;
  }
}
