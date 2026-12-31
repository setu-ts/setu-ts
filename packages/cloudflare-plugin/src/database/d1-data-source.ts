import {
  InvalidFieldValueError,
  UnknownPayloadFieldError,
  EntityNotFoundError,
  SerializationConflictError,
} from '@setu-ts/common';
/**
 * The two {@linkcode IDataSource} implementations over a D1 binding.
 *
 * `createD1DataSource` runs each operation immediately. `D1TransactionBuffer`
 * defers writes so they can be flushed as one `batch()`, which is D1's only
 * unit of atomicity — see the transaction discussion on
 * {@linkcode D1Adapter}.
 *
 * @module
 */
import { assertPrimaryKeyUnchanged, InvalidCursorError } from '@setu-ts/common';

import type {
  CursorPayload,
  EntityKey,
  FilterExpression,
  IDataSource,
  NormalizedQuery,
  PageResult,
  WritePrecondition,
} from '@setu-ts/common';
import {
  checkWritePrecondition,
  decodeCursor,
  assertCursorKinds,
  keysetAfter,
  mintNextCursor,
  resolveKeysetSort,
  sortFingerprint,
} from '@setu-ts/common';
import type { ID1Database, ID1PreparedStatement } from '../bindings/facades.ts';
import { CloudflareUnsupportedError } from '../errors.ts';
import type { D1Statement, D1Target } from './d1-sql.ts';
import {
  assertD1Directions,
  assertD1QueryValues,
  assertD1WriteValues,
  buildCount,
  dropD1UndefinedFields,
  foldName,
  quoteIdentifier,
  buildDelete,
  buildDeleteWhere,
  buildInsert,
  buildOwnWriteCheck,
  buildSelect,
  buildSelectById,
  buildSelectWhere,
  buildStoredRowCheck,
  buildUpdate,
  buildUpdateWhere,
  D1_CHECK_PATH,
  D1_COUNT_ALIAS,
  assertD1WriteData,
  assertD1WriteNames,
  updatedRow,
  D1_WRITE_REFUSED_DETAILS,
  assertD1Limit,
  d1CallerRefusal,
} from './d1-sql.ts';

/**
 * Prepare and bind a built statement against the binding.
 *
 * `bind()` is called with no arguments for a parameterless statement rather
 * than being skipped, so every path returns a bound statement and callers
 * never branch on it.
 *
 * @param db - The D1 binding
 * @param statement - The built SQL and its parameters
 * @returns The prepared, bound statement
 */
export function prepareStatement(db: ID1Database, statement: D1Statement): ID1PreparedStatement {
  return db.prepare(statement.sql).bind(...statement.params);
}

/**
 * Read the aggregate produced by {@linkcode buildCount}.
 *
 * @param row - The single row `COUNT(*)` returns
 * @returns The count, or `0` when the row is absent
 */
function readCount(row: Record<string, unknown> | null): number {
  const value = row?.[D1_COUNT_ALIAS];
  return typeof value === 'number' ? value : Number(value ?? 0);
}

/**
 * The one keyset-paging pipeline every D1 data source shares.
 *
 * Validate the anchor, walk the resolved sort using SQLite's null ordering,
 * and mint from the last returned row when the probe finds another row.
 * The internal projection includes the fields needed to mint the cursor.
 *
 * @param db - The D1 binding
 * @param target - The table and primary key this source addresses
 * @param query - The normalized page query, carrying an incoming `cursor`
 * @returns A {@linkcode PageResult} carrying `rows` and the `nextCursor`
 */
async function findD1Page(
  db: ID1Database,
  target: D1Target,
  query: NormalizedQuery,
): Promise<PageResult> {
  assertD1Limit(query.limit, 1);
  assertD1Directions(query.orderBy);
  assertD1QueryValues(query.where, query.filter);
  // §3.10 — offset and cursor are contradictory; refuse before any call.
  if (query.offset !== 0 && query.cursor !== undefined) {
    return Promise.reject(
      new CloudflareUnsupportedError(
        `D1: offset=${query.offset} conflicts with cursor; use one or the other`,
      ),
    );
  }

  // 1. Decode cursor. A missing cursor means start of the walk; a malformed
  //    token is refused by name.
  let decoded: CursorPayload | null = null;
  if (query.cursor !== undefined) {
    decoded = decodeCursor(query.cursor);
    if (decoded === null) {
      return Promise.reject(
        new InvalidCursorError(`Entity '${target.table}': malformed cursor token.`),
      );
    }
  }

  // 2. Sort-fingerprint guard — a cross-sort cursor would return a silently
  //    wrong page.
  const fingerprint = sortFingerprint(query.orderBy, {
    entity: target.entity,
    keyColumns: target.primaryKey,
  });
  if (decoded !== null && decoded.sortFingerprint !== fingerprint) {
    return Promise.reject(
      new InvalidCursorError(`Entity '${target.table}': cursor fingerprint mismatch.`),
    );
  }
  if (
    decoded !== null &&
    (decoded.keyValues.length !== target.primaryKey.length ||
      decoded.orderedValues.length !== Object.keys(query.orderBy).length)
  ) {
    return Promise.reject(
      new InvalidCursorError(`Entity '${target.table}': cursor key shape mismatch.`),
    );
  }

  const keysetSort = resolveKeysetSort(query.orderBy, target.primaryKey);
  const nullable = (): boolean => true;
  if (decoded !== null) {
    assertCursorKinds(decoded, query.orderBy, target.primaryKey, {
      nullable,
      date: false,
      // D1/SQLite stores booleans as 0/1 numbers; a cursor carrying a boolean
      // cannot have come from this source.
      scalar: (_field, value) => typeof value !== 'boolean',
    });
  }
  const keyset =
    decoded === null
      ? undefined
      : keysetAfter(decoded, query.orderBy, target.primaryKey, {
          nulls: 'lowest',
          nullable,
        });

  // 4. The caller's projection is augmented with the key columns and the
  //    ordered fields the minting reads, so they participate in the probe and
  //    are available to mintNextCursor; they are stripped from the returned
  //    rows. An empty select keeps today's `*` path.
  const effectiveSelect =
    query.select.length === 0
      ? []
      : [...new Set([...query.select, ...target.primaryKey, ...Object.keys(query.orderBy)])];
  const probeQuery: NormalizedQuery = {
    ...query,
    orderBy: keysetSort,
    select: effectiveSelect,
    limit: query.limit > 0 ? query.limit + 1 : query.limit,
  };
  const result = await refusedD1Read(
    target,
    () => readFields(query),
    () => prepareStatement(db, buildSelect(target, probeQuery, keyset)).all(),
  );
  const allRows = [...result.results];

  // 5. Probe outcome: more than `limit` rows means a next page exists and the
  //    LAST returned row mints the cursor; otherwise the page is terminal.
  const hasMore = query.limit > 0 && allRows.length > query.limit;
  const pageRows = hasMore ? allRows.slice(0, query.limit) : allRows;
  const nextCursor = mintNextCursor(
    pageRows,
    query.orderBy,
    target.primaryKey,
    fingerprint,
    hasMore,
  );

  // 6. Strip the augmented columns so the caller's projection is what comes
  //    back.
  const rows =
    effectiveSelect.length === 0
      ? pageRows
      : pageRows.map((row) => projectD1Fields(row, query.select));
  return Promise.resolve({ rows, nextCursor });
}

/** Project a full D1 row onto the caller's selected fields. */
function projectD1Fields(
  row: Record<string, unknown>,
  select: readonly string[],
): Record<string, unknown> {
  const projected: Record<string, unknown> = {};
  for (const field of select) {
    if (field in row) projected[field] = row[field];
  }
  return projected;
}

/** SQLite's two measured forms for an unknown column of a write's data; internal test data. @since 0.11.0 */
export const D1_UNKNOWN_COLUMN_PATTERNS: readonly RegExp[] = [
  /has no column named ([A-Za-z_][A-Za-z0-9_]*)/,
  /no such column: ([A-Za-z_][A-Za-z0-9_]*)(?![A-Za-z0-9_.])/,
];

/** SQLite's refusal of a column a statement reads, which the builders qualify. */
const UNKNOWN_READ_COLUMN = /no such column: ([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)/;

/** The fields a read names: its projection, sort, conditions and filter. */
function readFields(query: Partial<NormalizedQuery>): Set<string> {
  const fields = new Set([
    ...(query.select ?? []),
    ...Object.keys(query.orderBy ?? {}),
    ...Object.keys(query.where ?? {}),
  ]);
  const open = query.filter === undefined ? [] : [query.filter];
  for (let node = open.pop(); node !== undefined; node = open.pop()) {
    if (node.type !== 'comparison') open.push(...node.filters);
    else if (typeof node.field === 'string') fields.add(node.field);
  }
  return fields;
}

/**
 * Run a statement, and answer SQLite's refusal of a column with the named 400
 * when the caller named that column. A missing key column is the
 * configuration's fault, so that error stays as D1 raised it.
 */
async function refusedD1Read<T>(
  target: D1Target,
  fields: () => ReadonlySet<string>,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    const [, table, field] =
      (error instanceof Error && UNKNOWN_READ_COLUMN.exec(error.message)) || [];
    if (
      field !== undefined &&
      table === target.table &&
      !target.primaryKey.includes(field) &&
      fields().has(field)
    ) {
      throw new UnknownPayloadFieldError(target.entity, field);
    }
    throw error;
  }
}

/** The payload keys of one write, which a SQLite refusal may name. Internal. */
export interface D1WriteContext {
  /** The repository entity the write addresses. */
  readonly entity: string;
  /** Its physical table, as SQLite names it in a STRICT refusal. */
  readonly table: string;
  /** The payload's own keys. */
  readonly keys: readonly string[];
}

/**
 * Map SQLite's refusal of a write to its named 400, or `undefined` when the
 * error is not one. An unknown-column message counts only when it names a key
 * of one of `writes`' payloads (a precondition column is not a payload field);
 * a STRICT-table refusal is attributed by its `table.column`, or to the only
 * write when the message carries none. One implementation for the direct
 * writes and the transaction commit, so the two paths cannot drift.
 *
 * @param error - The rejection D1 raised
 * @param writes - The writes the failed statement or batch carried
 * @returns The named refusal, or `undefined`
 */
export function d1WriteRefusal(
  error: unknown,
  writes: readonly D1WriteContext[],
): Error | undefined {
  if (!(error instanceof Error)) return undefined;
  for (const pattern of D1_UNKNOWN_COLUMN_PATTERNS) {
    const field = pattern.exec(error.message)?.[1];
    if (field === undefined) continue;
    const write = writes.find((candidate) => candidate.keys.includes(field));
    if (write !== undefined) return new UnknownPayloadFieldError(write.entity, field);
  }
  const strict = /cannot store \w+ value in \w+ column(?: (\w+)\.(\w+))?/.exec(error.message);
  if (strict === null) return undefined;
  const [, table, column] = strict;
  const write =
    table === undefined || column === undefined
      ? writes.length === 1
        ? writes[0]
        : undefined
      : writes.find((candidate) => candidate.table === table && candidate.keys.includes(column));
  return write === undefined ? undefined : new InvalidFieldValueError(write.entity);
}

/**
 * Map a failed `batch()` to the error the commit throws: a failed condition
 * check is the 409 every adapter answers when a conditional write loses at the
 * commit, and a refused payload is its named 400. Anything else is unchanged.
 *
 * @param error - The rejection D1 raised
 * @param writes - The writes the batch carried
 * @returns The error to throw
 */
export function d1CommitError(error: unknown, writes: readonly D1WriteContext[]): unknown {
  if (error instanceof Error && error.message.includes(D1_CHECK_PATH)) {
    return new SerializationConflictError(
      'D1: a row changed after a conditional write of this transaction checked it; ' +
        'nothing of the transaction was saved.',
      { cause: error },
    );
  }
  return d1WriteRefusal(error, writes) ?? error;
}

/** The refusal context of one write against `target`. */
function writeContext(target: D1Target, data: Readonly<Record<string, unknown>>): D1WriteContext {
  return { entity: target.entity, table: target.table, keys: Object.keys(data) };
}

/** Refuse payload fields and STRICT-table values without exposing values. */
async function refusedD1Write<T>(
  target: D1Target,
  data: Readonly<Record<string, unknown>>,
  write: () => Promise<T>,
): Promise<T> {
  try {
    return await write();
  } catch (error) {
    throw d1WriteRefusal(error, [writeContext(target, data)]) ?? error;
  }
}

/** Reads the declared column names from the resolved D1 table. */
export async function readTableColumns(db: ID1Database, table: string): Promise<readonly string[]> {
  const { results } = await prepareStatement(db, {
    sql: `PRAGMA table_xinfo(${quoteIdentifier(table, 'table name')})`,
    params: [],
  }).all();
  return results.flatMap(({ name }) => (typeof name === 'string' ? [name] : []));
}

/** SQLite resolves these names to the hidden row number unless a column shadows them. */
const ROW_NUMBER_NAMES: ReadonlySet<string> = new Set(['rowid', 'oid', '_rowid_']);

function rowNumberCheck(db: ID1Database, target: D1Target) {
  const found = new Set<string>();
  return (data: Readonly<Record<string, unknown>>): Promise<void> | undefined => {
    const names = Object.keys(data).filter((name) => {
      const folded = foldName(name);
      return (
        ROW_NUMBER_NAMES.has(folded) && !found.has(folded) && !target.primaryKey.includes(name)
      );
    });
    if (names.length === 0) return undefined;
    return readTableColumns(db, target.table).then((columns) => {
      if (columns.length === 0) return;
      for (const name of columns) {
        const folded = foldName(name);
        if (ROW_NUMBER_NAMES.has(folded)) found.add(folded);
      }
      for (const name of names) {
        if (!found.has(foldName(name))) throw new UnknownPayloadFieldError(target.entity, name);
      }
    });
  };
}

/**
 * Build a data source that executes every operation immediately against the
 * binding.
 *
 * @param db - The D1 binding
 * @param target - The table and primary key this source addresses
 * @returns A data source for that entity
 */
export function createD1DataSource(db: ID1Database, target: D1Target): IDataSource {
  const checkRowNumber = rowNumberCheck(db, target);
  return {
    async findAll(query: NormalizedQuery): Promise<Record<string, unknown>[]> {
      assertD1QueryValues(query.where, query.filter);
      const result = await refusedD1Read(
        target,
        () => readFields(query),
        () => prepareStatement(db, buildSelect(target, query)).all(),
      );
      return [...result.results];
    },

    async findById(id: EntityKey): Promise<Record<string, unknown> | null> {
      return await prepareStatement(db, buildSelectById(target, id)).first();
    },

    async create(data: Partial<Record<string, unknown>>): Promise<Record<string, unknown>> {
      data = assertD1WriteData(target, data);
      assertD1WriteValues(target, data);
      const check = checkRowNumber(data);
      if (check !== undefined) await check;
      const row = await refusedD1Write(target, data, () =>
        prepareStatement(db, buildInsert(target, data)).first(),
      );
      if (row === null) {
        throw new Error(
          `D1: insert into '${target.table}' returned no row. ` +
            'The table may be missing, or a trigger may have suppressed the insert.',
        );
      }
      return row;
    },

    async update(
      id: EntityKey,
      data: Partial<Record<string, unknown>>,
    ): Promise<Record<string, unknown>> {
      data = assertD1WriteData(target, data);
      assertD1WriteValues(target, data);
      assertPrimaryKeyUnchanged(target.table, target.primaryKey, id, data);
      const check = checkRowNumber(data);
      if (check !== undefined) await check;
      const row = await refusedD1Write(target, data, () =>
        prepareStatement(db, buildUpdate(target, id, data)).first(),
      );
      if (row === null) {
        throw new EntityNotFoundError(`The '${target.entity}' record does not exist.`, {
          entity: target.entity,
        });
      }
      return row;
    },

    async delete(id: EntityKey): Promise<boolean> {
      const result = await prepareStatement(db, buildDelete(target, id)).all();
      return result.results.length > 0;
    },

    async updateWhere(id, where, data) {
      const checked = checkWritePrecondition(where, data);
      if (!checked.ok) throw new CloudflareUnsupportedError(checked.problem);
      where = checked.where;
      data = dropD1UndefinedFields(checked.data);
      assertD1WriteNames(target, data);
      assertD1WriteValues(target, data);
      assertPrimaryKeyUnchanged(target.table, target.primaryKey, id, data);
      const check = checkRowNumber(data);
      if (check !== undefined) await check;
      return await refusedD1Write(target, data, () =>
        refusedD1Read(
          target,
          () => readFields({ where }),
          () => prepareStatement(db, buildUpdateWhere(target, id, where, data)).first(),
        ),
      );
    },
    async deleteWhere(id, where) {
      const checked = checkWritePrecondition(where);
      if (!checked.ok) throw new CloudflareUnsupportedError(checked.problem);
      where = checked.where;
      const result = await refusedD1Read(
        target,
        () => readFields({ where }),
        () => prepareStatement(db, buildDeleteWhere(target, id, where)).all(),
      );
      return result.results.length > 0;
    },

    async count(where: Record<string, unknown>, filter?: FilterExpression): Promise<number> {
      assertD1QueryValues(where, filter);
      const read = filter === undefined ? { where } : { where, filter };
      const row = await refusedD1Read(
        target,
        () => readFields(read),
        () => prepareStatement(db, buildCount(target, where, filter)).first(),
      );
      return readCount(row);
    },

    async findPage(query: NormalizedQuery): Promise<PageResult> {
      return await findD1Page(db, target, query);
    },
  };
}

/**
 * Collects the writes made inside one transaction so they can be flushed as a
 * single `batch()`.
 *
 * Shared by every data source opened from the same transaction handle, which
 * is what makes a Unit of Work spanning several entities atomic.
 *
 * @since 0.2.0
 */
export class D1TransactionBuffer {
  readonly #checks: D1Statement[] = [];
  readonly #statements: D1Statement[] = [];
  readonly #writes: D1WriteContext[] = [];
  #finalized = false;

  /**
   * Buffer one statement.
   *
   * @param statement - The built statement to apply at commit
   * @param write - The payload it carries, for mapping a commit-time refusal
   * @throws {Error} When the transaction has already been committed or rolled back
   */
  add(statement: D1Statement, write?: D1WriteContext): void {
    this.assertOpen();
    this.#statements.push(statement);
    if (write !== undefined) this.#writes.push(write);
  }

  /**
   * Buffer one conditional write with its checks. `storedCheck` runs at the
   * start of the batch, against the rows as they are stored then. `ownCheck`
   * runs right before the write, and only when an earlier write of this
   * transaction could have changed the row.
   *
   * @param write - The built write, carrying the condition itself
   * @param storedCheck - Fails when the stored row no longer matches
   * @param ownCheck - Fails when the row exists and no longer matches
   * @param context - The payload it carries, for mapping a commit-time refusal
   * @throws {Error} When the transaction has already been committed or rolled back
   */
  addConditional(
    write: D1Statement,
    storedCheck: D1Statement,
    ownCheck: D1Statement,
    context?: D1WriteContext,
  ): void {
    this.assertOpen();
    this.#checks.push(storedCheck);
    if (this.#statements.length > 0) this.#statements.push(ownCheck);
    this.add(write, context);
  }

  /**
   * Refuse any further use of a finalized transaction.
   *
   * @throws {Error} When already committed or rolled back
   */
  assertOpen(): void {
    if (this.#finalized) {
      throw new Error('Transaction already finalized');
    }
  }

  /** Mark the transaction finalized, so a second commit or rollback throws. */
  finalize(): void {
    this.#finalized = true;
  }

  /**
   * Hand over every buffered statement: the checks against the stored rows
   * first, then the writes in insertion order.
   *
   * @returns The buffered statements
   */
  drain(): readonly D1Statement[] {
    return [...this.#checks, ...this.#statements];
  }

  /**
   * The payload-carrying writes buffered so far, in insertion order.
   *
   * @returns Each write's refusal context
   */
  writes(): readonly D1WriteContext[] {
    return [...this.#writes];
  }
}

/**
 * The condition with each text value as the row stores it, so the check at the
 * commit is exact even on a column whose collation ignores case. A value that
 * is not text stays the caller's: D1 returns an integer above 2^53 rounded.
 */
function storedValues(
  where: WritePrecondition,
  row: Readonly<Record<string, unknown>>,
): WritePrecondition {
  // SQLite ignores ASCII case in a column name; the row carries the schema's.
  const stored = new Map(Object.entries(row).map(([name, value]) => [name.toLowerCase(), value]));
  return Object.fromEntries(
    Object.entries(where).map(([field, value]) => {
      const current = stored.get(field.toLowerCase());
      return [field, typeof current === 'string' ? current : value];
    }),
  );
}

/**
 * Build a data source whose reads run immediately but whose writes are
 * buffered into `buffer` for the transaction's single `batch()`.
 *
 * Reads therefore observe **committed** state and never the transaction's own
 * pending writes. `update` and `delete` still read first, so both can honor
 * their committed return contracts (`update` throws when the row is missing;
 * `delete` reports whether anything matched) — the value they report reflects
 * committed state at call time, consistent with every other read here.
 *
 * `updateWhere` and `deleteWhere` check their condition against the committed
 * row at the call, where a miss buffers nothing, and again at the commit: a row
 * that is gone or no longer matches by then fails the whole `batch()` with
 * `SerializationConflictError`.
 *
 * @param db - The D1 binding
 * @param target - The table and primary key this source addresses
 * @param buffer - The shared statement buffer for this transaction
 * @returns A transaction-scoped data source
 */
export function createD1TransactionDataSource(
  db: ID1Database,
  target: D1Target,
  buffer: D1TransactionBuffer,
): IDataSource {
  const committed = createD1DataSource(db, target);
  const checkRowNumber = rowNumberCheck(db, target);

  // Every member is `async` so a refusal REJECTS rather than throwing
  // synchronously. The declared return type is a promise, and a caller using
  // `.catch()` instead of `await` must not be bypassed.
  return {
    async findAll(query: NormalizedQuery): Promise<Record<string, unknown>[]> {
      buffer.assertOpen();
      return await committed.findAll(query);
    },

    async findById(id: EntityKey): Promise<Record<string, unknown> | null> {
      buffer.assertOpen();
      return await committed.findById(id);
    },

    async create(data: Partial<Record<string, unknown>>): Promise<Record<string, unknown>> {
      buffer.assertOpen();
      data = assertD1WriteData(target, data);
      assertD1WriteValues(target, data);
      const check = checkRowNumber(data);
      if (check !== undefined) await check;
      // A deferred INSERT cannot report a generated key back to a caller that
      // awaits create() before the flush. Rather than return a row whose id is
      // missing, or invent a client-side value that would be the wrong type for
      // an INTEGER key, refuse and name the constraint.
      //
      // One loop covers both key shapes: a scalar key is a one-column list, so
      // the previous scalar branch was the loop's single iteration written out
      // again — with the identical message, which is how the two came to sit
      // under a comment that had itself been pasted twice.
      for (const pk of target.primaryKey) {
        if (data[pk] === undefined) {
          // The caller's write is the fault, so it answers 400 with a fixed
          // detail: this message names the table and the platform's transaction
          // model, which are the developer's to read in the log, not the
          // caller's to be served.
          throw d1CallerRefusal(
            new CloudflareUnsupportedError(
              `D1: create() inside a transaction requires an explicit ` +
                `'${pk}' for '${target.table}'. D1 has no interactive ` +
                'transaction, so writes are buffered and flushed as one batch() at commit, ' +
                'and a generated key is not known until then. Supply the key, or create ' +
                'outside the transaction where RETURNING * provides it.',
            ),
            D1_WRITE_REFUSED_DETAILS.missingKey,
          );
        }
      }
      buffer.add(buildInsert(target, data), writeContext(target, data));
      return { ...data } as Record<string, unknown>;
    },

    async update(
      id: EntityKey,
      data: Partial<Record<string, unknown>>,
    ): Promise<Record<string, unknown>> {
      data = assertD1WriteData(target, data);
      assertD1WriteValues(target, data);
      assertPrimaryKeyUnchanged(target.table, target.primaryKey, id, data);
      buffer.assertOpen();
      const check = checkRowNumber(data);
      if (check !== undefined) await check;
      const current = await committed.findById(id);
      if (current === null) {
        throw new EntityNotFoundError(`The '${target.entity}' record does not exist.`, {
          entity: target.entity,
        });
      }
      buffer.add(buildUpdate(target, id, data), writeContext(target, data));
      return updatedRow(current, data);
    },

    async delete(id: EntityKey): Promise<boolean> {
      buffer.assertOpen();
      const current = await committed.findById(id);
      if (current === null) return false;
      buffer.add(buildDelete(target, id));
      return true;
    },

    async updateWhere(id, where, data) {
      const checked = checkWritePrecondition(where, data);
      if (!checked.ok) throw new CloudflareUnsupportedError(checked.problem);
      const { where: condition } = checked;
      const patch = dropD1UndefinedFields(checked.data);
      assertD1WriteNames(target, patch);
      assertD1WriteValues(target, patch);
      assertPrimaryKeyUnchanged(target.table, target.primaryKey, id, patch);
      buffer.assertOpen();
      const check = checkRowNumber(patch);
      if (check !== undefined) await check;
      const current = await refusedD1Read(
        target,
        () => readFields({ where: condition }),
        () => prepareStatement(db, buildSelectWhere(target, id, condition)).first(),
      );
      if (current === null) return null;
      buffer.addConditional(
        buildUpdateWhere(target, id, condition, patch),
        buildStoredRowCheck(target, id, storedValues(condition, current)),
        buildOwnWriteCheck(target, id, condition),
        writeContext(target, patch),
      );
      return updatedRow(current, patch);
    },

    async deleteWhere(id, where) {
      const checked = checkWritePrecondition(where);
      if (!checked.ok) throw new CloudflareUnsupportedError(checked.problem);
      const condition = checked.where;
      buffer.assertOpen();
      const current = await refusedD1Read(
        target,
        () => readFields({ where: condition }),
        () => prepareStatement(db, buildSelectWhere(target, id, condition)).first(),
      );
      if (current === null) return false;
      buffer.addConditional(
        buildDeleteWhere(target, id, condition),
        buildStoredRowCheck(target, id, storedValues(condition, current)),
        buildOwnWriteCheck(target, id, condition),
      );
      return true;
    },

    async count(where: Record<string, unknown>, filter?: FilterExpression): Promise<number> {
      buffer.assertOpen();
      return await committed.count(where, filter);
    },

    async findPage(query: NormalizedQuery): Promise<PageResult> {
      // Reads observe committed state inside the transaction — the cursor walk
      // must honour it, so the shared pipeline runs against the committed
      // data source, not the deferred buffer.
      buffer.assertOpen();
      return await committed.findPage!(query);
    },
  };
}
