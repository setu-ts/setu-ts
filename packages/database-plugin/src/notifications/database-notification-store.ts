/**
 * The notification store bridge over `IDatabaseService` (M149).
 *
 * `INotificationStore` is declared in `@setu-ts/common` so this package can
 * implement it by name without importing `@setu-ts/notification-plugin`
 * (AI_GUIDELINES §2.2) — the M108 `createDatabaseInboxStore` shape. The
 * notification plugin's store channel resolves the factory in `onInit` and
 * inserts and reads through it; it never resolves `CAPABILITIES.DATABASE`
 * itself.
 *
 * **Every call is scoped by `recipient`.** Every read, count and write
 * conjoins the recipient to its query, so an id that belongs to another
 * recipient is ignored and never read, changed or deleted — the port's
 * promise, kept in the query rather than in a post-filter.
 * A `recipient` that is not a non-empty, well-formed string is refused with a
 * `TypeError` before any query, so an object from request input never reaches a
 * `where`.
 *
 * **The cursor is opaque and bound to its recipient.** A page cursor carries an
 * unkeyed SHA-256 digest of the recipient plus the last row's `createdAt` and
 * `id`. The digest does not reveal the recipient, but whoever holds the cursor
 * can test a guessed recipient (a tenant id or an email) against it. A cursor
 * is refused with `RangeError` for any other recipient, and when malformed. The format is private to this file: cursors are not portable
 * between stores.
 *
 * **Absent optional columns are written as `null`** and read back as absent
 * (the M107 rule: a SQL column has no "absent" state). `data` is stored as the
 * JSON string it was written from, so every backend round-trips it the same
 * way, and a row whose `createdAt`, `readAt` or `data` this store did not
 * write is refused by name rather than guessed at.
 *
 * **A row deleted between a read and a write is "not changed", never a
 * rejection.** `markRead`/`markAllRead` write through the repository's
 * conditional update when the source has one — it answers `null` for a missing
 * key — and otherwise take the unconditional write, whose failure counts the
 * same way once a second read confirms the row is gone. A row moved to another
 * recipient between the read and the write is left alone on both paths, and a
 * row an eventually consistent source returns as unread again within one
 * `markAllRead` is skipped, never counted or re-stamped twice. A concurrent
 * retention sweep therefore counts fewer marks instead of failing the call.
 *
 * @module
 */
import type {
  EntityKey,
  FilterExpression,
  INotificationStore,
  IRuntimeServices,
  IServiceRegistry,
  JsonValue,
  NotificationListOptions,
  NotificationPage,
  RegistryFactory,
  StoredNotification,
} from '@setu-ts/common';
import {
  CAPABILITIES,
  createCapabilityToken,
  decodeCursor,
  describeValueKind,
  encodeCursor,
  keysetPredicate,
  SerializationConflictError,
} from '@setu-ts/common';
import type { IDatabaseService, IRepository } from '../interfaces/index.ts';
import { conditionalUpdate } from '../repositories/conditional-write.ts';
import { NotificationStoreUnavailableError } from './errors.ts';

/**
 * Options for {@linkcode createDatabaseNotificationStore}.
 *
 * @since 0.14.1
 */
export interface DatabaseNotificationStoreOptions {
  /** The notification entity (table or collection). Default `'Notification'`. */
  readonly entity?: string;
  /**
   * The named database connection to use — `DatabasePlugin({ name })`, so the
   * store resolves `database.<name>`. Omitted (or `'default'`) resolves
   * `CAPABILITIES.DATABASE`.
   */
  readonly database?: string;
}

/** The default notification entity. */
const DEFAULT_ENTITY = 'Notification';

/** Page size when `NotificationListOptions.limit` is absent. */
const DEFAULT_LIST_LIMIT = 20;

/** The largest page size `list` accepts. */
const MAX_LIST_LIMIT = 100;

/**
 * The rows one `markAllRead` batch reads at a time — the same bound `list`
 * pages by, so an unbounded unread backlog is never an unbounded read.
 */
const MARK_ALL_BATCH = 100;

/**
 * The listing sort: newest first, with `id` descending as the tie-break, so
 * two notifications created in the same instant still page exactly once each.
 * `keysetPredicate` and the query's `orderBy` both read this one constant.
 */
const ORDER_BY = { createdAt: 'desc', id: 'desc' } as const;

/** The entity's key column — the keyset walk's tie-break, already ordered. */
const KEY_COLUMNS = ['id'] as const;

/**
 * The prefix every notification cursor's sort fingerprint carries. The rest is
 * a SHA-256 digest of the recipient, so the digest — not the recipient — binds
 * a cursor to the inbox it was issued for.
 */
const CURSOR_FINGERPRINT_PREFIX = 'notification-inbox:';

/**
 * The portable "unread" filter: every row this store writes stores `readAt`
 * as `null` while unread and as an ISO string once read, so `eq null` is the
 * one condition that reads the same on every backend (`IS NULL` in SQL).
 */
const UNREAD_FILTER: FilterExpression = {
  type: 'comparison',
  field: 'readAt',
  operator: 'eq',
  value: null,
};

/** A row as the adapter hands it back. */
type Row = Record<string, unknown>;

/** Where the previous page ended: its last row's creation time and id. */
interface Anchor {
  readonly createdAt: string;
  readonly id: string;
}

/**
 * The cursor's sort fingerprint, which binds a cursor to its recipient: a
 * cursor presented for another recipient carries a different one. It holds an
 * unkeyed SHA-256 digest of the recipient rather than the recipient itself:
 * the digest does not reveal the recipient, but whoever holds a cursor from a
 * URL or a log can test a guessed recipient (a tenant id or an email) against
 * it.
 *
 * @param recipient - The recipient the cursor was issued for
 * @returns The fingerprint
 */
async function cursorBinding(recipient: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(recipient));
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0'));
  return `${CURSOR_FINGERPRINT_PREFIX}${hex.join('')}`;
}

/**
 * Resolves `NotificationListOptions.limit`: absent means
 * {@linkcode DEFAULT_LIST_LIMIT}; otherwise it must be a whole number from 1
 * to {@linkcode MAX_LIST_LIMIT}.
 *
 * @param limit - The requested page size
 * @returns The page size to use
 * @throws {RangeError} When `limit` is not a whole number from 1 to 100; the
 *   message does not repeat the value
 */
function resolveListLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_LIST_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
    throw new RangeError(
      `Notification list limit must be a whole number from 1 to ${MAX_LIST_LIMIT}; received ${describeValueKind(limit)}`,
    );
  }
  return limit;
}

/**
 * The refusal for a `recipient` that is not a non-empty, well-formed string,
 * checked before the recipient reaches a query: an object parsed from request
 * input (`{ "$ne": null }`) would otherwise reach a document store's `where` as
 * an operator and match every recipient, and a driver that stores U+FFFD for an
 * unpaired surrogate would match another recipient. The refusal does not repeat
 * the value.
 *
 * @param recipient - The recipient the caller passed
 * @param method - The refusing method, named in the message
 * @returns The `TypeError` to reject with, or `undefined` when `recipient` is
 *   a non-empty, well-formed string
 */
function recipientRefusal(recipient: unknown, method: string): TypeError | undefined {
  if (typeof recipient !== 'string' || recipient === '') {
    return new TypeError(
      `DatabaseNotificationStore.${method}: recipient must be a non-empty string; received ${describeValueKind(recipient)}`,
    );
  }
  if (recipient.isWellFormed()) return undefined;
  return new TypeError(
    `DatabaseNotificationStore.${method}: recipient must be well-formed text; it holds an unpaired surrogate`,
  );
}

/**
 * Encodes where a page ended as an opaque cursor bound to the recipient.
 *
 * @param last - The page's last notification
 * @param binding - The recipient's {@linkcode cursorBinding}
 * @returns The cursor
 */
function writeCursor(last: StoredNotification, binding: string): string {
  return encodeCursor({
    orderedValues: [last.createdAt.toISOString(), last.id],
    keyValues: [],
    sortFingerprint: binding,
  });
}

/**
 * Decodes a cursor issued by {@linkcode writeCursor} for this recipient.
 *
 * @param cursor - The cursor the caller passed
 * @param binding - The listed recipient's {@linkcode cursorBinding}
 * @returns Where the previous page ended
 * @throws {RangeError} When the cursor is malformed or bound to another
 *   recipient
 */
function readCursor(cursor: string, binding: string): Anchor {
  const payload = decodeCursor(cursor);
  if (payload === null) {
    throw new RangeError('Notification list cursor is malformed');
  }
  if (payload.sortFingerprint !== binding) {
    throw new RangeError('Notification list cursor was not issued for this recipient');
  }
  const [createdAt, id] = payload.orderedValues;
  if (
    payload.orderedValues.length !== 2 ||
    typeof createdAt !== 'string' ||
    typeof id !== 'string'
  ) {
    throw new RangeError('Notification list cursor is malformed');
  }
  return { createdAt, id };
}

/**
 * Reads a stored timestamp as a `Date`. Only the ISO string this store writes
 * is accepted; anything else — including a `Date` or a number a foreign writer
 * left behind — is refused rather than guessed at.
 *
 * @param entity - The notification entity, named in the refusal
 * @param field - The offending column, named in the refusal
 * @param value - The stored value
 * @returns The timestamp
 * @throws {Error} When the value is not a readable ISO string — a
 *   data-integrity fault on rows this store did not write
 */
function toDate(entity: string, field: string, value: unknown): Date {
  const parsed = new Date(typeof value === 'string' ? value : Number.NaN);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Notification entity '${entity}' holds a row whose ${field} cannot be read.`);
  }
  return parsed;
}

/**
 * Reads a stored `data` column as the JSON record it was written from.
 *
 * @param entity - The notification entity, named in the refusal
 * @param value - The stored value
 * @returns The record
 * @throws {Error} When the value is not the JSON object this store wrote — a
 *   data-integrity fault on rows this store did not write
 */
function parseData(entity: string, value: unknown): Record<string, JsonValue> {
  const refusal = `Notification entity '${entity}' holds a row whose data cannot be read.`;
  if (typeof value !== 'string') throw new Error(refusal);
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch (cause) {
    throw new Error(refusal, { cause });
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(refusal);
  }
  return parsed as Record<string, JsonValue>;
}

/**
 * Reads a stored row out as a `StoredNotification`: the columns this store
 * writes as `null` when absent read back as absent, `data` is parsed back as
 * the record it was written from, and both timestamps become `Date`s. The
 * scalar columns (`id`, `recipient`, `body`, `subject`) are passed through as
 * stored, the way the outbox and inbox bridges pass their rows through.
 *
 * @param entity - The notification entity, named in a refusal
 * @param row - The stored row
 * @returns The notification
 * @throws {Error} When a row this store did not write carries a `createdAt`,
 *   `readAt` or `data` it cannot read
 */
function toStored(entity: string, row: Row): StoredNotification {
  const createdAt = toDate(entity, 'createdAt', row.createdAt);
  const hasReadAt = row.readAt !== null && row.readAt !== undefined;
  const readAt = hasReadAt ? toDate(entity, 'readAt', row.readAt) : undefined;
  const hasData = row.data !== null && row.data !== undefined;
  const data = hasData ? parseData(entity, row.data) : undefined;
  const subject = row.subject === null || row.subject === undefined ? undefined : row.subject;
  return {
    id: row.id as string,
    recipient: row.recipient as string,
    body: row.body as string,
    createdAt,
    ...(subject === undefined ? {} : { subject: subject as string }),
    ...(data === undefined ? {} : { data }),
    ...(readAt === undefined ? {} : { readAt }),
  };
}

/**
 * The `INotificationStore` over `IDatabaseService`. Constructed by
 * {@linkcode createDatabaseNotificationStore}; internal, so the column
 * mapping and the cursor format have one implementation.
 *
 * @since 0.14.1
 */
export class DatabaseNotificationStore implements INotificationStore {
  readonly #service: IDatabaseService;
  readonly #entity: string;
  readonly #runtime: Pick<IRuntimeServices, 'now' | 'uuid'>;

  /**
   * Binds the store to the database service and entity it reads and writes.
   *
   * @param service - The database service the notifications live in
   * @param entity - The notification entity
   * @param runtime - The runtime services, read for `now()` (creation and read
   *   times) and `uuid()` (the row id)
   */
  constructor(
    service: IDatabaseService,
    entity: string,
    runtime: Pick<IRuntimeServices, 'now' | 'uuid'>,
  ) {
    this.#service = service;
    this.#entity = entity;
    this.#runtime = runtime;
  }

  /** The repository over the notification entity. */
  #repo(): IRepository<Row, EntityKey> {
    return this.#service.getRepository<Row, EntityKey>(this.#entity);
  }

  /**
   * Writes `readAt` on each unread row and counts the writes. An already-read
   * row changes nothing and is not counted, so its `readAt` keeps its first
   * value: within one call, a row an eventually consistent source returns as
   * unread again on a later page is skipped by the id set, never counted or
   * re-stamped twice. A row deleted between this store's read and this write
   * counts as "not changed" instead of rejecting the call: the conditional
   * write answers `null` for a missing key, or, on an entity with data-change
   * listeners, can fail at its own commit; and a source without conditional
   * writes takes the unconditional write, whose failure counts the same way
   * once a second read confirms the row is gone. A row moved to another
   * recipient between the read and the write is left alone on both paths — by
   * the conditional write's precondition, and by the fallback's recipient
   * re-read, which still races the write (a source without conditional
   * writes cannot make the two atomic).
   *
   * @param rows - The candidate rows, each already scoped to its recipient
   * @param recipient - The recipient the rows were read for; the equality
   *   precondition of every write, and the value the fallback re-checks on
   *   the row before writing it
   * @param marked - The ids this call has already marked; a later page of an
   *   eventually consistent read skips them
   * @returns How many changed
   */
  async #markRowsRead(
    rows: readonly Row[],
    recipient: string,
    marked: Set<EntityKey>,
  ): Promise<number> {
    if (rows.length === 0) return 0;
    const readAt = new Date(this.#runtime.now()).toISOString();
    const repo = this.#repo();
    let changed = 0;
    for (const row of rows) {
      if (row.readAt !== null && row.readAt !== undefined) continue;
      const id = row.id as EntityKey;
      // An eventually consistent source can return a row this call already
      // marked on a later page; never write or count it twice.
      if (marked.has(id)) continue;
      let result: Awaited<ReturnType<typeof conditionalUpdate<Row, EntityKey>>>;
      try {
        result = await conditionalUpdate(repo, id, { recipient }, { readAt });
      } catch (error) {
        if (await this.#lostRow(error, repo, id, recipient)) continue;
        throw error;
      }
      if (result.outcome === 'applied') {
        marked.add(id);
        changed += 1;
        continue;
      }
      if (result.outcome === 'not-matched') continue;
      // The source has no native conditional writes: the unconditional write
      // is the fallback. Re-read the row first so one that moved to another
      // recipient between this store's read and this write is not marked by
      // this call; the check still races the write, which no source without
      // conditional writes can prevent. A row deleted under the write counts
      // as "not changed" too — confirmed with a second read, because a
      // custom adapter may still throw a plain `Error` for a missing key.
      const current = await repo.findById(id);
      // A row another writer already marked keeps its first `readAt`.
      if (current === null || current.recipient !== recipient) continue;
      if (current.readAt !== null && current.readAt !== undefined) continue;
      try {
        await repo.update(id, { readAt });
        marked.add(id);
        changed += 1;
      } catch (error) {
        try {
          if (!(await repo.exists(id))) continue;
        } catch {
          // The confirmation could not be made; the write's own error stands.
        }
        throw error;
      }
    }
    return changed;
  }

  /**
   * Whether a refused write has nothing left to do: a listener's transaction
   * checks the recipient again at the commit, so a row that is gone or moved by
   * then fails there. A row another request has marked needs no write either.
   * Any other error, or a read that fails, is not that.
   */
  async #lostRow(
    error: unknown,
    repo: IRepository<Row, EntityKey>,
    id: EntityKey,
    recipient: string,
  ): Promise<boolean> {
    if (!(error instanceof SerializationConflictError)) return false;
    try {
      const row = await repo.findById(id);
      return row === null || row.recipient !== recipient || (row.readAt ?? null) !== null;
    } catch {
      return false;
    }
  }

  /** @inheritdoc */
  async insert(notification: {
    readonly recipient: string;
    readonly subject?: string;
    readonly body: string;
    readonly data?: Readonly<Record<string, JsonValue>>;
  }): Promise<StoredNotification> {
    const refusal = recipientRefusal(notification.recipient, 'insert');
    if (refusal !== undefined) throw refusal;
    const row: Row = {
      id: this.#runtime.uuid(),
      recipient: notification.recipient,
      subject: notification.subject ?? null,
      body: notification.body,
      data: notification.data === undefined ? null : JSON.stringify(notification.data),
      createdAt: new Date(this.#runtime.now()).toISOString(),
      readAt: null,
    };
    return toStored(this.#entity, await this.#repo().create(row));
  }

  /** @inheritdoc */
  async list(
    recipient: string,
    options?: NotificationListOptions | null,
  ): Promise<NotificationPage> {
    const refusal = recipientRefusal(recipient, 'list');
    if (refusal !== undefined) throw refusal;
    // `?? {}` rather than a parameter default: a JavaScript caller's `null`
    // means "no options" too.
    const { unreadOnly, limit: requested, cursor } = options ?? {};
    const limit = resolveListLimit(requested);
    const binding = await cursorBinding(recipient);
    const anchor = cursor === undefined ? undefined : readCursor(cursor, binding);
    const clauses: FilterExpression[] = [];
    if (unreadOnly) clauses.push(UNREAD_FILTER);
    if (anchor !== undefined) {
      clauses.push(keysetPredicate([anchor.createdAt, anchor.id], [], ORDER_BY, KEY_COLUMNS));
    }
    const filter =
      clauses.length === 0
        ? undefined
        : clauses.length === 1
          ? clauses[0]
          : { type: 'and' as const, filters: clauses };
    // One row past the page: its presence is what makes `nextCursor` minted.
    const rows = await this.#repo().findAll({
      where: { recipient },
      ...(filter === undefined ? {} : { filter }),
      orderBy: ORDER_BY,
      limit: limit + 1,
    });
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    const items = page.map((row) => toStored(this.#entity, row));
    return {
      items,
      ...(hasMore ? { nextCursor: writeCursor(items[items.length - 1], binding) } : {}),
    };
  }

  /** @inheritdoc */
  countUnread(recipient: string): Promise<number> {
    const refusal = recipientRefusal(recipient, 'countUnread');
    if (refusal !== undefined) return Promise.reject(refusal);
    return this.#repo().count({ where: { recipient }, filter: UNREAD_FILTER });
  }

  /** @inheritdoc */
  async markRead(recipient: string, ids: readonly string[]): Promise<number> {
    const refusal = recipientRefusal(recipient, 'markRead');
    if (refusal !== undefined) throw refusal;
    if (ids.length === 0) return 0;
    const rows = await this.#repo().findAll({
      where: { recipient },
      filter: { type: 'comparison', field: 'id', operator: 'in', value: ids },
    });
    return this.#markRowsRead(rows, recipient, new Set<EntityKey>());
  }

  /** @inheritdoc */
  async markAllRead(recipient: string): Promise<number> {
    const refusal = recipientRefusal(recipient, 'markAllRead');
    if (refusal !== undefined) throw refusal;
    let changed = 0;
    // One id set for the whole call: an eventually consistent source can
    // return a row this call already marked on a later page, and it must be
    // skipped rather than counted or re-stamped again.
    const marked = new Set<EntityKey>();
    // Bounded batches: every pass reads at most MARK_ALL_BATCH unread rows —
    // `id` and `readAt` only — and marks them read, which removes them from
    // the filter the next pass reads. A pass that fills the batch therefore
    // removes a full batch of rows from the unread set (marked, or deleted or
    // reassigned between the read and the write, so gone from the set either
    // way), and a pass that reads fewer than a batch has found the set
    // exhausted. The set is finite, so the loop ends.
    while (true) {
      const rows = await this.#repo().findAll({
        where: { recipient },
        filter: UNREAD_FILTER,
        select: ['id', 'readAt'],
        limit: MARK_ALL_BATCH,
      });
      changed += await this.#markRowsRead(rows, recipient, marked);
      if (rows.length < MARK_ALL_BATCH) return changed;
    }
  }

  /** @inheritdoc */
  async delete(recipient: string, ids: readonly string[]): Promise<number> {
    const refusal = recipientRefusal(recipient, 'delete');
    if (refusal !== undefined) throw refusal;
    if (ids.length === 0) return 0;
    const repo = this.#repo();
    const rows = await repo.findAll({
      where: { recipient },
      filter: { type: 'comparison', field: 'id', operator: 'in', value: ids },
      select: ['id'],
    });
    let deleted = 0;
    for (const row of rows) {
      if (await repo.delete(row.id as EntityKey)) deleted += 1;
    }
    return deleted;
  }
}

/**
 * Builds the notification store bridge as a {@linkcode RegistryFactory}, for
 * the notification plugin's `{ provider: 'store', store }` channel.
 *
 * The factory resolves `CAPABILITIES.DATABASE` (or `database.<name>`) from the
 * registry it is handed — typed as `IDatabaseService`, the token's documented
 * interface — and returns an `INotificationStore` over it. The notification
 * plugin resolves it in `onInit`, so `DatabasePlugin` may be registered before
 * or after the notification plugin. Unlike the outbox and inbox factories,
 * this one refuses a registry without the database by name, with a
 * {@linkcode NotificationStoreUnavailableError}, instead of letting the
 * registry's own "missing service" error surface.
 *
 * @param options - The notification entity and the database connection
 * @returns A factory the notification plugin resolves in `onInit`
 * @throws {TypeError} When `entity` is empty or `database` is not a legal
 *   connection name — at the call, before any application starts
 * @throws {NotificationStoreUnavailableError} When the registry handed to the
 *   factory holds neither `CAPABILITIES.DATABASE` nor the named
 *   `database.<name>` connection
 *
 * @example
 * ```typescript
 * import { createDatabaseNotificationStore, DatabasePlugin } from '@setu-ts/database-plugin';
 * import { NotificationPlugin } from '@setu-ts/notification-plugin';
 *
 * const app = createApplication({
 *   plugins: [
 *     DatabasePlugin({ type: 'memory' }),
 *     NotificationPlugin({
 *       channels: {
 *         inbox: { provider: 'store', store: createDatabaseNotificationStore() },
 *       },
 *     }),
 *   ],
 * });
 * ```
 * @since 0.14.1
 */
export function createDatabaseNotificationStore(
  options?: DatabaseNotificationStoreOptions,
): RegistryFactory<INotificationStore> {
  const entity = options?.entity ?? DEFAULT_ENTITY;
  if (typeof entity !== 'string' || entity.trim() === '') {
    throw new TypeError('createDatabaseNotificationStore: entity must be a non-empty string');
  }
  const database = options?.database;
  const isDefault = database === undefined || database === 'default';
  const databaseName = isDefault ? 'database' : `database.${database}`;
  const token = isDefault ? CAPABILITIES.DATABASE : createCapabilityToken(databaseName);
  const reason: NotificationStoreUnavailableError['reason'] = isDefault
    ? 'database-unavailable'
    : 'named-database-unregistered';
  return (services: IServiceRegistry): INotificationStore => {
    if (!services.has(token)) {
      throw new NotificationStoreUnavailableError(databaseName, reason);
    }
    const runtime = services.get<IRuntimeServices>(CAPABILITIES.RUNTIME);
    return new DatabaseNotificationStore(services.get<IDatabaseService>(token), entity, runtime);
  };
}
