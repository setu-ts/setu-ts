/**
 * The `NO_BACKSLASH_ESCAPES` guard for Drizzle over mysql2 (internal).
 *
 * Drizzle's mysql2 session sends `client.query(sql, params)`, so mysql2 writes
 * every bound string into the statement text. Before 3.25.0 it escaped `'` as
 * `\'` whatever the session's mode (GHSA-f763-mv98-7rv9). Under
 * `NO_BACKSLASH_ESCAPES` the server reads that backslash as a literal
 * character and the quote as the end of the string, so a bound value can
 * close its literal and append SQL. The application supplies mysql2, so the
 * adapter refuses while a session reports the mode, whatever its version.
 *
 * mysql2 exposes the server's `SERVER_STATUS_NO_BACKSLASH_ESCAPES` flag only
 * on the handshake (the GLOBAL mode at connect, not `init_connect`) and on OK
 * packets, never on a `SELECT` result, so a per-statement check would cost a
 * round trip per statement. The guard instead reads `@@SESSION.sql_mode` once
 * at `connect()` and, for a pool, on every connection the pool opens later.
 *
 * @module
 */
import { UnsupportedSqlModeError } from '../../errors.ts';

/** The `sql_mode` flag the guard refuses. */
export const NO_BACKSLASH_ESCAPES = 'NO_BACKSLASH_ESCAPES';

/** Reads the session's mode; also the connect-time check. */
export const READ_SESSION_MODE = 'SELECT @@SESSION.sql_mode AS mode';

/**
 * Removes the flag from a new pooled connection's session. The server runs
 * one connection's statements in order, so this runs before the statement the
 * pool is about to send for its caller, which mysql2 has already formatted;
 * reading the mode and destroying the connection would be too late for it.
 * The literal holds no backslash, so it parses under the mode it removes.
 */
export const STRIP_SESSION_MODE =
  "SET SESSION sql_mode = TRIM(BOTH ',' FROM REPLACE(CONCAT(',', @@SESSION.sql_mode, ','), ',NO_BACKSLASH_ESCAPES,', ','))";

/** The callback-style connection a mysql2 pool emits with `'connection'`. */
interface Mysql2CoreConnection {
  query(sql: string, callback: (error: unknown, rows?: unknown) => void): unknown;
  destroy(): void;
}

/** The part of a mysql2 pool (callback or promise) the guard uses. */
interface Mysql2PoolLike {
  getConnection: unknown;
  on(event: 'connection', listener: (connection: Mysql2CoreConnection) => void): unknown;
  removeListener(
    event: 'connection',
    listener: (connection: Mysql2CoreConnection) => void,
  ): unknown;
}

/** How long `connect()` waits for each `sql_mode` read: the readiness probe's bound. */
export const READ_SESSION_MODE_TIMEOUT_MS = 2000;

/** A Drizzle mysql2 database the guard reads and watches. */
export interface Mysql2Target {
  execute(statement: unknown): Promise<unknown>;
  readonly $client?: unknown;
}

/**
 * Whether a Drizzle database runs on the `drizzle-orm/mysql2` driver.
 *
 * Read from the session's `entityKind` brand rather than the database's
 * class: `withReplicas()` returns a plain object spread from its primary, so
 * only the session it carries still names the driver. Detection imports
 * nothing from `drizzle-orm/mysql2`, which loads `mysql2` and fails without it.
 *
 * @param database - The configured Drizzle database
 * @param entityKind - Drizzle's `entityKind` symbol
 * @returns `true` when the session is a `MySql2Session`
 */
export function isMysql2Database(database: unknown, entityKind: unknown): boolean {
  const session = (database as { session?: { constructor?: Record<PropertyKey, unknown> } } | null)
    ?.session;
  return typeof entityKind === 'symbol' && session?.constructor?.[entityKind] === 'MySql2Session';
}

/**
 * The mysql2 databases behind a configured instance: the instance itself, or,
 * for a `withReplicas()` wrapper, the mysql2 databases behind its `$primary`
 * and every `$replicas` entry, each of which holds its own `$client`.
 *
 * A wrapper is recognised by its shape (`$primary` or `$replicas` present),
 * not by its brand: it spreads its primary, so a primary on another driver
 * hides mysql2 replicas behind a brand that is not mysql2. Nested wrappers are
 * walked, and only members that pass {@link isMysql2Database} are returned.
 *
 * @param database - The configured Drizzle database
 * @param entityKind - Drizzle's `entityKind` symbol
 * @returns The databases to read and watch; empty off mysql2
 * @throws {UnsupportedSqlModeError} For a replicas wrapper whose primary or
 * replicas cannot be read, when the wrapper or any member it holds is on
 * mysql2
 */
export function mysql2Targets(database: unknown, entityKind: unknown): readonly Mysql2Target[] {
  const wrapper = database as { $primary?: unknown; $replicas?: unknown } | null | undefined;
  if (wrapper?.$primary === undefined && wrapper?.$replicas === undefined) {
    return isMysql2Database(database, entityKind) ? [database as Mysql2Target] : [];
  }
  const members = [
    wrapper.$primary,
    ...(Array.isArray(wrapper.$replicas) ? wrapper.$replicas : []),
  ];
  if (
    !Array.isArray(wrapper.$replicas) ||
    members.some(
      (member) => typeof (member as { execute?: unknown } | null)?.execute !== 'function',
    )
  ) {
    if (
      !isMysql2Database(database, entityKind) &&
      !members.some((member) => isMysql2Database(member, entityKind))
    ) {
      return [];
    }
    throw new UnsupportedSqlModeError({
      reason: 'a withReplicas() wrapper whose $primary and $replicas cannot all be read',
    });
  }
  return members.flatMap((member) => mysql2Targets(member, entityKind));
}

/**
 * Reads one database's `@@SESSION.sql_mode`, bounded so a stalled server
 * cannot hang `connect()`.
 *
 * @param target - The database to read through its own `execute()`
 * @param statement - The `READ_SESSION_MODE` statement as Drizzle SQL
 * @param timeoutMs - The bound
 * @returns The mode
 * @throws {UnsupportedSqlModeError} When the read fails, expires or returns no
 * mode; a driver error or the expiry is its `cause`
 */
export async function readSessionModeWithin(
  target: Mysql2Target,
  statement: unknown,
  timeoutMs: number,
): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs} ms`)), timeoutMs);
  });
  let result: unknown;
  try {
    result = await Promise.race([target.execute(statement), expired]);
  } catch (cause) {
    throw new UnsupportedSqlModeError({ reason: 'the read failed', cause });
  } finally {
    clearTimeout(timer);
  }
  const mode = sessionModeOf(result);
  if (mode === undefined) {
    throw new UnsupportedSqlModeError({ reason: 'the result held no sql_mode' });
  }
  return mode;
}

/**
 * Whether a `sql_mode` value includes `NO_BACKSLASH_ESCAPES`.
 *
 * @param mode - The `@@SESSION.sql_mode` value
 * @returns `true` when the flag is set
 */
export function hasNoBackslashEscapes(mode: string): boolean {
  return mode.split(',').some((flag) => flag.trim().toUpperCase() === NO_BACKSLASH_ESCAPES);
}

/**
 * Reads the mode from a mysql2 `SELECT` result: `[rows, fields]` through
 * Drizzle's `execute()`, or the bare rows a callback connection returns.
 *
 * @param result - The driver result
 * @returns The mode, or `undefined` when the result holds none
 */
export function sessionModeOf(result: unknown): string | undefined {
  const rows: unknown = Array.isArray(result) && Array.isArray(result[0]) ? result[0] : result;
  const mode = Array.isArray(rows) ? (rows[0] as { mode?: unknown } | undefined)?.mode : undefined;
  return typeof mode === 'string' ? mode : undefined;
}

/**
 * Guards every connection a mysql2 pool opens from now on: reads its mode,
 * reporting the flag through `onRefused`, and strips the flag before the
 * pool's caller's statement runs. A strip the server refuses destroys the
 * connection. A plain connection is not a pool and gets no listener.
 *
 * @param client - Drizzle's `$client`
 * @param onRefused - Called when a new connection reported the flag
 * @returns A function that removes the listener, or `undefined` for a non-pool
 */
export function guardMysql2Pool(client: unknown, onRefused: () => void): (() => void) | undefined {
  const pool = client as Partial<Mysql2PoolLike> | null | undefined;
  if (
    typeof pool?.getConnection !== 'function' ||
    typeof pool.on !== 'function' ||
    typeof pool.removeListener !== 'function'
  ) {
    return undefined;
  }
  const guarded = pool as Mysql2PoolLike;
  const listener = (connection: Mysql2CoreConnection): void => {
    connection.query(READ_SESSION_MODE, (error, rows) => {
      const mode = error == null ? sessionModeOf(rows) : undefined;
      if (mode !== undefined && hasNoBackslashEscapes(mode)) onRefused();
    });
    connection.query(STRIP_SESSION_MODE, (error) => {
      if (error != null) connection.destroy();
    });
  };
  guarded.on('connection', listener);
  return () => {
    guarded.removeListener('connection', listener);
  };
}
