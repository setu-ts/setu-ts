/**
 * In-memory database adapter — zero external dependencies, used for
 * testing and lightweight scenarios.
 *
 * Implements {@linkcode IDatabaseAdapter} from `@setu-ts/common` and
 * provides a simple key-value store per entity type with per-transaction
 * overlay semantics (buffered creates, update shadows, delete tombstones).
 *
 * Supports composite keys: when `primaryKey` is a `string[]` the store
 * matches on every named column, and the overlay composes a stable
 * multi-column key from the column values.
 *
 * @module
 */

import { checkedSource, isPlainObject } from '../../query/query-input.ts';
import { KEY_COLUMNS } from '../../encryption/key-columns.ts';
import {
  assertPrimaryKeyUnchanged,
  InvalidCursorError,
  EntityNotFoundError,
} from '@setu-ts/common';

import type {
  CursorPayload,
  EntityKey,
  FilterExpression,
  IAdapterTransaction,
  IDatabaseAdapter,
  PageResult,
  TransactionIsolationLevel,
  TransactionOptions,
  WritePrecondition,
} from '@setu-ts/common';
import {
  checkWritePrecondition,
  decodeCursor,
  DuplicateKeyError,
  assertCursorKinds,
  mintNextCursor,
  resolveKeysetSort,
  sortFingerprint,
} from '@setu-ts/common';
import {
  applyOrderBy,
  compareOrderedRows,
  applyPagination,
  matchesFilter,
  matchesWhere,
  type NormalizedQuery,
  projectFields,
  unknownColumnError,
} from '../../query/query-builder.ts';
import { resolveKeyColumns } from '../../query/key-target.ts';
import type { DataSource } from '../../repositories/base-repository.ts';
import {
  SerializationConflictError,
  UnsupportedIsolationLevelError,
  UnsupportedQueryFeatureError,
  UnsupportedRawQueryError,
} from '../../errors.ts';

/**
 * A single in-memory entity store keyed by entity name.
 *
 * @internal
 */
interface EntityStore {
  /** All entities in insertion order. */
  records: Record<string, unknown>[];
  /**
   * Primary key columns, normalised to a `readonly string[]`.
   * The scalar case is a one-element array; composite keys are multi-element.
   */
  primaryKey: readonly string[];
}

/**
 * Per-transaction overlay that buffers writes so the committed store is not
 * mutated until `commit()` is called.
 *
 * - **Creates** are buffered in `creates` array.
 * - **Update shadows** (`shadows` Map) map primary-key → new row snapshot;
 *   reads see the shadow instead of the committed row. `base` is the stored row
 *   as the transaction first found it, `written` only the columns it set.
 * - **Delete tombstones** (`tombstones` Map) mark primary-keys as deleted
 *   within this transaction.
 *
 * Both keep in `expected` the columns that `updateWhere` and `deleteWhere` put
 * a condition on, with the values first found there. `commit()` refuses the
 * whole transaction when the stored row no longer holds one. Otherwise it writes the changed columns, so two transactions
 * that set the same column without a condition are last-write-wins.
 * `rollback()` discards the overlay entirely.
 *
 * @internal
 */
interface TxOverlay {
  creates: Array<{ entity: string; record: Record<string, unknown> }>;
  shadows: Map<string, OverlayRow & { base: Readonly<Row>; record: Row; written: Row }>;
  tombstones: Map<string, OverlayRow>;
}

/** One record of the store. */
type Row = Record<string, unknown>;

/** A stored row this transaction changes, and what it relies on. */
interface OverlayRow {
  readonly entity: string;
  readonly id: EntityKey;
  /** Values the stored row must hold at the commit; empty without a condition. */
  readonly expected: Readonly<Row>;
}

/** One waiting transaction in the process-local admission queue. */
interface TransactionAdmission {
  readonly exclusive: boolean;
  readonly generation: number;
  readonly grant: () => void;
  readonly reject: (error: Error) => void;
}

/**
 * Encode one component of an overlay key. Text, numbers and missing values have an injective encoding.
 *
 * The component is written `<tag><length>:<text>`, which is self-delimiting —
 * so no value can forge a component boundary and no separator character is
 * needed at all. A date is `d<milliseconds>:`, with no length. The tag
 * distinguishes a `string` from a `number`, because record lookup compares with
 * `===` and therefore treats `'42'` and `42` as different rows; an overlay that
 * conflated them would let one delete hide two
 * records.
 *
 * A length-prefixed encoding is used rather than an escaped separator
 * deliberately: an escape scheme has to be got right in two directions, and a
 * separator embedded in the source has bitten this repository before (M50's
 * ejection key used a raw NUL, which made `grep` skip the file silently).
 *
 * @param value - The component value
 * @returns The self-delimiting encoding
 */
function overlayKeyPart(value: unknown): string {
  if (typeof value === 'string') return `s${value.length}:${value}`;
  if (typeof value === 'number') {
    const text = String(value);
    return `n${text.length}:${text}`;
  }
  // A column absent from the caller's key object. Tagged distinctly so a
  // partial key can never encode to the same string as a complete one.
  if (value === undefined) return 'u0:';
  // Dates encode their time in milliseconds.
  if (value instanceof Date) return `d${value.getTime()}:`;
  if (Array.isArray(value) || isPlainObject(value)) return 'o0:';
  let text: string;
  try {
    text = String(value);
  } catch {
    // Values without usable text share the marker used for plain objects and lists.
    return 'o0:';
  }
  return `x${text.length}:${text}`;
}

/**
 * Compose a stable overlay key from an entity name and an {@linkcode EntityKey}.
 *
 * Record lookup uses {@linkcode findRecordIndex}, which compares each primary-key column with
 * `===` in the mapping's declared order. This reads the same columns in the same order.
 * For text, numbers and missing values, {@linkcode overlayKeyPart} distinguishes types
 * and preserves component boundaries even when a value contains a delimiter.
 *
 * Two `Date` objects with the same time share one key. Plain objects, lists and values without
 * usable text share another marker, and other fallback values can share text. A shadow or
 * tombstone applies to all rows sharing the overlay key. A raw source can address a row
 * by its stored object reference. Repositories can also use accepted class-instance keys
 * by reference. They reject list keys and copy plain key records.
 *
 * The previous encoding (`entity::scalar`, or `col=value` joined with `|`) had
 * both collisions, and both let ONE delete hide TWO rows inside a transaction
 * and then commit a delete for only one — so an in-transaction read reported a
 * state that never existed. Reproduced before the fix:
 *
 * - scalar `'42'` and `42` both encoded to `W::42`;
 * - `{ a: 'x|b=y', b: 'z' }` and `{ a: 'x', b: 'y|b=z' }` both encoded to
 *   `W::a=x|b=y|b=z`.
 *
 * A single-column key is encoded as its value, whatever its type: `create`
 * stores a `bigint` or a `boolean` key as given.
 *
 * @param entity - Entity name
 * @param id - Primary key value (scalar or composite record)
 * @param keyColumns - The store's primary-key columns, in declared order
 * @returns A stable string key for overlay maps/sets
 * @since 0.1.0
 */
function overlayKey(entity: string, id: EntityKey, keyColumns: readonly string[]): string {
  const head = overlayKeyPart(entity);
  if (keyColumns.length === 1) {
    return `${head}${overlayKeyPart(id)}`;
  }
  const record = id as Record<string, string | number>;
  // The mapping's column order, NOT the caller's key order — `findRecordIndex`
  // matches by column, so the two must agree about identity.
  return `${head}${keyColumns.map((column) => overlayKeyPart(record[column])).join('')}`;
}

/**
 * Find the index of a record matching the given {@linkcode EntityKey} in the
 * store's record list. Works for both scalar (one-element) and composite keys.
 *
 * @param store - The entity store to search
 * @param id - The primary key value to match
 * @returns The record index, or `-1` when not found
 * @since 0.2.0
 */
function findRecordIndexForRecords(
  records: readonly Record<string, unknown>[],
  store: EntityStore,
  id: EntityKey,
): number {
  if (store.primaryKey.length === 1) {
    return records.findIndex((r) => r[store.primaryKey[0]] === id);
  }
  // Composite key — id is a record with known columns.
  return records.findIndex((r) => {
    for (const col of store.primaryKey) {
      const idRecord = id as Record<string, string | number>;
      if (r[col] !== idRecord[col]) return false;
    }
    return true;
  });
}

/**
 * Find the index of an {@linkcode EntityKey} in the store's own record list.
 *
 * A thin call through {@linkcode findRecordIndexForRecords} with
 * `store.records`. The two used to be separate copies of the same body,
 * differing only in where the list came from — so a change to matching
 * semantics had to be made twice, and the transaction paths (which pass the
 * overlay's effective records) could silently drift from the committed ones.
 *
 * @param store - The entity store to search
 * @param id - The primary key value to match
 * @returns The record index, or `-1` when not found
 * @since 0.2.0
 */
function findRecordIndex(store: EntityStore, id: EntityKey): number {
  return findRecordIndexForRecords(store.records, store, id);
}

/**
 * A row's own primary key, built from the store's key columns — a scalar for
 * a single-column key, a record for a composite one.
 */
function recordKey(store: EntityStore, record: Record<string, unknown>): EntityKey {
  if (store.primaryKey.length === 1) return record[store.primaryKey[0]] as EntityKey;
  const key: Record<string, string | number> = {};
  for (const col of store.primaryKey) key[col] = record[col] as string | number;
  return key;
}

/**
 * Whether a caller-supplied primary key is already carried by a visible row.
 *
 * The primary key is the one constraint this schema-less adapter KNOWS, and
 * every row lookup (`findById`/`update`/`delete`) addresses the first match,
 * so a duplicate key makes the second row unaddressable and lets a write by
 * id land on a row the caller never checked. A generated key cannot collide,
 * so the scan runs only when the caller supplied a key column.
 */
function duplicatesKey(
  records: readonly Record<string, unknown>[],
  store: EntityStore,
  data: Partial<Record<string, unknown>>,
  record: Record<string, unknown>,
): boolean {
  if (!store.primaryKey.some((col) => data[col] !== undefined)) return false;
  return findRecordIndexForRecords(records, store, recordKey(store, record)) !== -1;
}

/** Preserve stored key types even when a route string and body number compare equal. */
function withoutKey(
  store: EntityStore,
  data: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(data).filter(([column]) => !store.primaryKey.includes(column)),
  );
}

/** The refusal for a duplicate primary key; never echoes the key's value. */
function duplicateKeyError(entity: string): DuplicateKeyError {
  return new DuplicateKeyError(`Entity '${entity}' already has a row with this primary key`, {
    entity,
  });
}

/**
 * In-memory implementation of {@linkcode IDatabaseAdapter}.
 *
 * Stores entities in plain `Map` structures, supporting basic CRUD,
 * filtering, sorting, pagination, and transaction semantics.
 *
 * @since 0.1.0
 */
export class MemoryAdapter implements IDatabaseAdapter {
  private readonly _stores = new Map<string, EntityStore>();
  private _connected = false;
  private _closed = false;
  /** Portable isolation levels this adapter can honestly provide. */
  readonly transactionIsolationLevels: readonly TransactionIsolationLevel[] = ['serializable'];
  /** Number of active default (shared) transactions. */
  private _activeSharedTransactions = 0;
  /** Whether a serializable (exclusive) transaction is active. */
  private _activeExclusiveTransaction = false;
  /** FIFO work waiting behind an active or queued serializable transaction. */
  private readonly _transactionAdmissions: TransactionAdmission[] = [];
  /** Invalidates outstanding transaction handles at each disconnect. */
  private _transactionGeneration = 0;

  /** @inheritdoc */
  connect(): Promise<void> {
    this._connected = true;
    this._closed = false;
    return Promise.resolve();
  }

  /** @inheritdoc */
  disconnect(): Promise<void> {
    this._connected = false;
    this._closed = true;
    this._transactionGeneration += 1;
    const disconnected = new Error('MemoryAdapter disconnected before the transaction could begin');
    for (const admission of this._transactionAdmissions.splice(0)) {
      admission.reject(disconnected);
    }
    this._activeSharedTransactions = 0;
    this._activeExclusiveTransaction = false;
    this._stores.clear();
    return Promise.resolve();
  }

  /** @inheritdoc */
  isReady(): boolean {
    return this._connected && !this._closed;
  }

  /**
   * Liveness probe (M95b §3.5): the process IS the backend, so the store is
   * reachable exactly while this adapter is connected. Honest, not a special
   * case — without it the indicator would omit `reachable` for the one
   * backend it can actually vouch for.
   *
   * It reports {@linkcode MemoryAdapter.isReady} rather than an
   * unconditional `true` (M95b review): "is the backend reachable" and "am I
   * connected to it" are the same question for an in-process store, and a
   * probe that answered `true` for a disconnected adapter would model, for
   * every third-party implementor reading this as the reference, the one
   * pattern that makes a liveness probe lie.
   */
  // eslint-disable-next-line require-await -- reads synchronous lifecycle state
  async isHealthy(): Promise<boolean> {
    return this.isReady();
  }

  /** @inheritdoc */
  beginTransaction(options?: TransactionOptions): Promise<IAdapterTransaction> {
    if (!this.isReady()) {
      throw new Error('MemoryAdapter is not connected — call connect() first');
    }
    if (
      options?.isolation !== undefined &&
      !this.transactionIsolationLevels.includes(options.isolation)
    ) {
      return Promise.reject(new UnsupportedIsolationLevelError('memory', options.isolation));
    }

    const exclusive = options?.isolation === 'serializable';
    const generation = this._transactionGeneration;
    return this.acquireTransactionSlot(exclusive, generation).then((release) =>
      this.createTransaction(release, generation),
    );
  }

  /** Builds one transaction handle after any requested serializable slot is acquired. */
  private createTransaction(
    release: (() => void) | undefined,
    generation: number,
  ): IAdapterTransaction {
    const overlay: TxOverlay = {
      creates: [],
      shadows: new Map(),
      tombstones: new Map(),
    };

    let committed = false;
    let rolledBack = false;

    let released = false;
    const releaseOnce = (): void => {
      if (!released) {
        released = true;
        release?.();
      }
    };
    const assertActiveGeneration = (): void => {
      if (generation !== this._transactionGeneration || !this.isReady()) {
        throw new Error('MemoryAdapter transaction is no longer active');
      }
    };

    return {
      createDataSource: (entity: string): DataSource => {
        assertActiveGeneration();
        return this.createOverlayDataSource(entity, overlay, assertActiveGeneration);
      },

      commit: (): Promise<void> => {
        if (committed || rolledBack) {
          throw new Error('Transaction already finalized');
        }
        assertActiveGeneration();
        // A conditional write was checked against the row as it was then. The
        // row may since have been changed, deleted, or re-created under the
        // same key, by another tenant for example. Nothing has been written
        // yet, so refusing here saves nothing of the transaction.
        for (const row of [...overlay.shadows.values(), ...overlay.tombstones.values()]) {
          const expected = Object.entries(row.expected);
          if (expected.length === 0) continue;
          const store = this.getStore(row.entity);
          const stored = store.records[findRecordIndex(store, row.id)];
          // `Object.is`, so that a stored `NaN` nobody changed still equals itself.
          if (
            stored === undefined ||
            expected.some(([field, value]) => !Object.is(stored[field], value))
          ) {
            rolledBack = true;
            releaseOnce();
            return Promise.reject(
              new SerializationConflictError(
                `Entity '${row.entity}': a row changed after a conditional write of this ` +
                  'transaction checked it; nothing of the transaction was saved.',
              ),
            );
          }
        }
        // A buffered create was checked against THIS transaction's view when it
        // was buffered; a row committed since — by another transaction or a
        // direct create — may now hold the same key. Re-check against the
        // stored rows (ignoring rows this transaction deletes) BEFORE writing
        // anything, and refuse the whole commit on a collision, so a duplicate
        // key can never reach the store (M101c security audit R2-F1).
        for (const entry of overlay.creates) {
          const store = this.getStore(entry.entity);
          const key = recordKey(store, entry.record);
          const deletedHere = overlay.tombstones.has(
            overlayKey(entry.entity, key, store.primaryKey),
          );
          // Two buffered creates never share a key: each is refused at buffer
          // time against the rows this transaction already holds, and an
          // update cannot change a key — so only stored rows are re-checked.
          if (!deletedHere && findRecordIndex(store, key) !== -1) {
            rolledBack = true;
            releaseOnce();
            return Promise.reject(duplicateKeyError(entry.entity));
          }
        }
        committed = true;
        try {
          // Flush update shadows
          for (const shadow of overlay.shadows.values()) {
            const store = this.getStore(shadow.entity);
            const idx = findRecordIndex(store, shadow.id);
            if (idx !== -1) {
              store.records[idx] = { ...store.records[idx], ...shadow.written };
            }
          }
          // Flush delete tombstones. The ORIGINAL key object is replayed, never
          // a value parsed back out of the overlay's map key: that parser
          // coerced any numeric-looking segment with `Number()`, so a string key
          // such as '42' or '0042' came back as a number and matched no record —
          // the delete then survived commit, or removed the wrong row.
          for (const { entity: ent, id } of overlay.tombstones.values()) {
            const store = this.getStore(ent);
            const idx = findRecordIndex(store, id);
            if (idx !== -1) {
              store.records.splice(idx, 1);
            }
          }
          // Flush creates LAST: shadows and tombstones address stored rows only,
          // so applying them first keeps every lookup unambiguous.
          for (const entry of overlay.creates) {
            const store = this.getStore(entry.entity);
            store.records.push({ ...entry.record });
          }
        } finally {
          releaseOnce();
        }
        return Promise.resolve();
      },

      rollback: (): Promise<void> => {
        if (committed || rolledBack) return Promise.resolve();
        rolledBack = true;
        // Discard overlay — committed store untouched.
        releaseOnce();
        return Promise.resolve();
      },
    };
  }

  /**
   * Acquires one transaction slot from a FIFO shared/exclusive queue.
   *
   * Existing default transactions share a slot. Once serializable work is
   * queued, later defaults wait behind it; serializable work therefore begins
   * only after earlier defaults finish and excludes every other transaction.
   */
  private acquireTransactionSlot(exclusive: boolean, generation: number): Promise<() => void> {
    if (
      !this._activeExclusiveTransaction &&
      this._transactionAdmissions.length === 0 &&
      (!exclusive || this._activeSharedTransactions === 0)
    ) {
      this.activateTransaction(exclusive);
      return Promise.resolve(this.releaseTransaction.bind(this, exclusive, generation));
    }

    return new Promise<() => void>((resolve, reject) => {
      this._transactionAdmissions.push({
        exclusive,
        generation,
        grant: (): void => {
          if (generation !== this._transactionGeneration || !this.isReady()) {
            reject(new Error('MemoryAdapter disconnected before the transaction could begin'));
            return;
          }
          this.activateTransaction(exclusive);
          resolve(this.releaseTransaction.bind(this, exclusive, generation));
        },
        reject,
      });
    });
  }

  /** Marks one admitted transaction active. */
  private activateTransaction(exclusive: boolean): void {
    if (exclusive) {
      this._activeExclusiveTransaction = true;
    } else {
      this._activeSharedTransactions += 1;
    }
  }

  /** Releases one completed transaction and grants the next compatible work. */
  private releaseTransaction(exclusive: boolean, generation: number): void {
    if (generation !== this._transactionGeneration) return;
    if (exclusive) {
      this._activeExclusiveTransaction = false;
    } else {
      this._activeSharedTransactions -= 1;
    }
    this.grantWaitingTransactions();
  }

  /** Grants one exclusive waiter or the contiguous shared waiters at the head. */
  private grantWaitingTransactions(): void {
    if (
      this._activeExclusiveTransaction ||
      this._activeSharedTransactions > 0 ||
      this._transactionAdmissions.length === 0
    )
      return;

    const first = this._transactionAdmissions.shift();
    if (first === undefined) return;
    first.grant();
    if (first.exclusive) return;

    while (this._transactionAdmissions[0]?.exclusive === false) {
      this._transactionAdmissions.shift()?.grant();
    }
  }

  /**
   * Build a data source that reads through the overlay (committed rows with
   * shadows/tombstones/creates applied) and buffers writes into the overlay.
   *
   * @param entity - Entity name
   * @param overlay - The transaction overlay to buffer writes into
   * @returns DataSource bound to the overlay
   */
  private createOverlayDataSource(
    entity: string,
    overlay: TxOverlay,
    assertActiveGeneration: () => void,
  ): DataSource {
    /**
     * Resolve the effective records for a transaction read: committed rows
     * with update shadows applied, rows under a tombstoned or created key
     * removed, buffered creates appended.
     */
    const effectiveRecords = (): Record<string, unknown>[] => {
      assertActiveGeneration();
      const store = this.getStore(entity);
      // The overlay's own key for a row, derived from the row's key columns.
      const keyOf = (row: Record<string, unknown>): string =>
        overlayKey(entity, recordKey(store, row), store.primaryKey);
      // Shadows and tombstones describe STORED rows only. A buffered create is
      // its own record: an update edits it in place and a delete removes it
      // from `overlay.creates` (see `update`/`delete` below), so a row created
      // and then updated reads back updated, and one created and then deleted
      // disappears. A tombstone used to hide buffered creates carrying its key
      // as well, so after `delete(K)` every later `create(K)` passed the
      // duplicate check and one transaction could commit two rows keyed `K`
      // (M101c security audit R3-F1).
      const created = overlay.creates.filter((c) => c.entity === entity).map((c) => c.record);
      const createdKeys = new Set(created.map(keyOf));
      const applyOverlay = (row: Record<string, unknown>): Record<string, unknown> | null => {
        const key = keyOf(row);
        if (overlay.tombstones.has(key)) return null; // deleted
        // Another request stored a row under a key this transaction created.
        // The commit refuses that duplicate; until then the transaction sees
        // its own row, so no condition is judged by the other one. The text
        // key only narrows the search because different keys can share an encoding.
        if (
          createdKeys.has(key) &&
          findRecordIndexForRecords(created, store, recordKey(store, row)) !== -1
        )
          return null;
        return overlay.shadows.get(key)?.record ?? row;
      };
      return store.records
        .map(applyOverlay)
        .filter((r): r is Record<string, unknown> => r !== null)
        .concat(created);
    };

    /**
     * What the stored row must still hold at the commit: in every column a
     * condition named, the value this transaction first found there. A later
     * condition may name a value the transaction wrote itself, which the
     * stored row never held. The stored row of now is no guide either: another
     * request may have changed it.
     */
    const reliedOn = (
      key: string,
      target: Readonly<Row>,
      where: WritePrecondition | undefined,
    ): Pick<OverlayRow, 'expected'> & { readonly base: Readonly<Row> } => {
      const shadow = overlay.shadows.get(key);
      const base = shadow?.base ?? { ...target };
      const found = Object.keys(where ?? {}).map((field) => [field, base[field]]);
      return { base, expected: { ...shadow?.expected, ...Object.fromEntries(found) } };
    };

    /**
     * A copy of a composite key: the commit reads it later, when the caller
     * may have reused its object. A single-column key is the value itself.
     */
    const ownKey = (id: EntityKey): EntityKey =>
      this.getStore(entity).primaryKey.length > 1 && typeof id === 'object' ? { ...id } : id;

    /** Buffers one update; `null` when no visible row has the key and matches `where`. */
    const bufferUpdate = (
      id: EntityKey,
      data: Partial<Row>,
      where?: WritePrecondition,
    ): Row | null => {
      const store = this.getStore(entity);
      const effective = effectiveRecords();
      const target = effective[findRecordIndexForRecords(effective, store, id)];
      if (target === undefined || (where !== undefined && !matchesWhere(target, where)))
        return null;
      const changes = withoutKey(store, data);
      const record = { ...target, ...changes };
      const buffered = bufferedCreateIndex(id);
      if (buffered !== -1) {
        // A row this transaction created is edited in place, never shadowed.
        overlay.creates[buffered] = { entity, record };
      } else {
        const key = overlayKey(entity, id, store.primaryKey);
        overlay.shadows.set(key, {
          entity,
          id: ownKey(id),
          record,
          ...reliedOn(key, target, where),
          written: { ...overlay.shadows.get(key)?.written, ...changes },
        });
      }
      return { ...record };
    };

    /** Buffers one delete; `false` when no visible row has the key and matches `where`. */
    const bufferDelete = (id: EntityKey, where?: WritePrecondition): boolean => {
      const store = this.getStore(entity);
      const effective = effectiveRecords();
      const target = effective[findRecordIndexForRecords(effective, store, id)];
      if (target === undefined || (where !== undefined && !matchesWhere(target, where)))
        return false;
      const buffered = bufferedCreateIndex(id);
      if (buffered !== -1) {
        // A row this transaction created is simply dropped from the buffer.
        overlay.creates.splice(buffered, 1);
        return true;
      }
      const key = overlayKey(entity, id, store.primaryKey);
      const { expected } = reliedOn(key, target, where);
      overlay.tombstones.set(key, { entity, id: ownKey(id), expected });
      overlay.shadows.delete(key);
      return true;
    };

    /** The index in `overlay.creates` of this entity's buffered row keyed `id`, or `-1`. */
    const bufferedCreateIndex = (id: EntityKey): number => {
      const store = this.getStore(entity);
      return overlay.creates.findIndex(
        (c) => c.entity === entity && findRecordIndexForRecords([c.record], store, id) === 0,
      );
    };

    return checkedSource({
      [KEY_COLUMNS]: this.getStore(entity).primaryKey,
      findAll: (query) => {
        let results = effectiveRecords();
        // Checked against the rows this transaction can see, so a column
        // created inside the transaction counts as known.
        const columnError = unknownColumnError(entity, results, query);
        if (columnError) return Promise.reject(columnError);
        if (query.where && Object.keys(query.where).length > 0) {
          results = results.filter((row) => matchesWhere(row, query.where));
        }
        if (query.filter !== undefined) {
          const filter = query.filter;
          results = results.filter((row) => matchesFilter(row, filter));
        }
        results = applyOrderBy(results, query.orderBy);
        results = applyPagination(results, query.offset, query.limit);
        // `select` is applied HERE, like every other adapter: the DataSource is
        // the single place a query is evaluated, so BaseRepository does not need
        // to re-project (and must not re-paginate).
        if (query.select.length > 0) {
          return Promise.resolve(
            results.map((r) => projectFields(r, query.select) as Record<string, unknown>),
          );
        }
        return Promise.resolve(results.map((r) => ({ ...r })));
      },

      findPage: (query) => this.findPageInternal(entity, query, effectiveRecords),

      findById: (id) => {
        const records = effectiveRecords();
        const store = this.getStore(entity);
        const idx = findRecordIndexForRecords(records, store, id);
        if (idx === -1) return Promise.resolve(null);
        return Promise.resolve({ ...records[idx] });
      },

      create: (data) => {
        assertActiveGeneration();
        const store = this.getStore(entity);
        const record: Record<string, unknown> = { ...data };
        // Generate missing key columns.
        for (const col of store.primaryKey) {
          if (record[col] === undefined) {
            record[col] = crypto.randomUUID();
          }
        }
        if (duplicatesKey(effectiveRecords(), store, data, record)) {
          return Promise.reject(duplicateKeyError(entity));
        }
        overlay.creates.push({ entity, record });
        return Promise.resolve({ ...record });
      },

      // eslint-disable-next-line require-await -- atomic memory mutation; validation errors must reject.
      update: async (id, data) => {
        assertActiveGeneration();
        const store = this.getStore(entity);
        data = { ...data };
        assertPrimaryKeyUnchanged(entity, store.primaryKey, id, data);
        const updated = bufferUpdate(id, data);
        if (updated === null) {
          throw new EntityNotFoundError(`The '${entity}' record does not exist.`, { entity });
        }
        return updated;
      },

      delete: (id) => {
        assertActiveGeneration();
        return Promise.resolve(bufferDelete(id));
      },

      // eslint-disable-next-line require-await -- atomic memory mutation; errors must reject.
      updateWhere: async (id, where, data) => {
        const checked = checkWritePrecondition(where, data);
        if (!checked.ok) {
          throw new UnsupportedQueryFeatureError('write-precondition', 'memory', checked.problem);
        }
        assertActiveGeneration();
        assertPrimaryKeyUnchanged(entity, this.getStore(entity).primaryKey, id, checked.data);
        return bufferUpdate(id, checked.data, checked.where);
      },

      // eslint-disable-next-line require-await -- atomic memory mutation; errors must reject.
      deleteWhere: async (id, where) => {
        const checked = checkWritePrecondition(where);
        if (!checked.ok) {
          throw new UnsupportedQueryFeatureError('write-precondition', 'memory', checked.problem);
        }
        assertActiveGeneration();
        return bufferDelete(id, checked.where);
      },

      count: (where, filter) => {
        let results = effectiveRecords();
        if (Object.keys(where).length > 0) {
          results = results.filter((row) => matchesWhere(row, where));
        }
        if (filter !== undefined) {
          results = results.filter((row) => matchesFilter(row, filter));
        }
        return Promise.resolve(results.length);
      },
    });
  }

  /**
   * The key of the table `entity` reaches: the entity name itself, because
   * the memory adapter stores every entity under its exact name — `'Post'`
   * and `'post'` are two stores here, never one.
   *
   * @param entity - The entity name passed to `getRepository()`
   * @returns The entity name unchanged
   * @since 0.14.0
   */
  entityKey(entity: string): string {
    return entity;
  }

  /**
   * @inheritdoc
   *
   * Builds a non-transactional data source reading and writing the committed
   * store directly. Initializing the store here (rather than on first read)
   * is what fixes the primary key for the entity before any query runs.
   *
   * @param entity - Entity name
   * @param primaryKey - Primary key field(s), defaults to `['id']`
   */
  createDataSource(entity: string, primaryKey: string | readonly string[] = 'id'): DataSource {
    const store = this.getStore(entity, primaryKey); // Ensure the store (and its key) exists.
    return checkedSource({
      [KEY_COLUMNS]: store.primaryKey,
      findAll: (query) => this.queryEntities(entity, query),
      findById: (id) => this.findEntityById(entity, id),
      create: (data) => this.insertEntity(entity, data),
      update: (id, data) => this.updateEntity(entity, id, data),
      delete: (id) => this.deleteEntity(entity, id),
      // eslint-disable-next-line require-await -- atomic store mutation; errors must reject.
      updateWhere: async (id, where, data) => {
        const checked = checkWritePrecondition(where, data);
        if (!checked.ok) {
          throw new UnsupportedQueryFeatureError('write-precondition', 'memory', checked.problem);
        }
        where = checked.where;
        data = checked.data;
        const store = this.getStore(entity);
        assertPrimaryKeyUnchanged(entity, store.primaryKey, id, data);
        const index = findRecordIndex(store, id);
        if (index === -1 || !matchesWhere(store.records[index], where)) return null;
        // No await between lookup, predicate and write: the committed store is
        // changed in one synchronous turn, including the key-immutability check.
        store.records[index] = { ...store.records[index], ...withoutKey(store, data) };
        return { ...store.records[index] };
      },
      // eslint-disable-next-line require-await -- atomic store mutation; errors must reject.
      deleteWhere: async (id, where) => {
        const checked = checkWritePrecondition(where);
        if (!checked.ok) {
          throw new UnsupportedQueryFeatureError('write-precondition', 'memory', checked.problem);
        }
        where = checked.where;
        const store = this.getStore(entity);
        const index = findRecordIndex(store, id);
        if (index === -1 || !matchesWhere(store.records[index], where)) return false;
        store.records.splice(index, 1);
        return true;
      },
      count: (where, filter) => this.countEntities(entity, where, filter),
      findPage: (query) =>
        this.findPageInternal(entity, query, () => this.getStore(entity).records),
    });
  }

  /**
   * Returns the internal store for an entity, creating it lazily.
   *
   * @param entity - Entity name
   * @param primaryKey - Primary key field(s), defaults to `['id']`
   * @returns The entity store
   */
  getStore(entity: string, primaryKey: string | readonly string[] = 'id'): EntityStore {
    const columns = resolveKeyColumns(primaryKey);
    let store = this._stores.get(entity);
    if (!store) {
      store = { records: [], primaryKey: columns };
      this._stores.set(entity, store);
    }
    return store;
  }

  /**
   * Query entities with full filtering, sorting, and pagination.
   *
   * @param entity - Entity name
   * @param query - Normalized query options
   * @returns Matching entities
   */
  queryEntities(entity: string, query: NormalizedQuery): Promise<Record<string, unknown>[]> {
    const store = this.getStore(entity);
    const columnError = unknownColumnError(entity, store.records, query);
    if (columnError) return Promise.reject(columnError);
    let results = store.records;

    // Filter.
    if (query.where && Object.keys(query.where).length > 0) {
      results = results.filter((row) => matchesWhere(row, query.where));
    }
    if (query.filter !== undefined) {
      const filter = query.filter;
      results = results.filter((row) => matchesFilter(row, filter));
    }

    // Sort.
    results = applyOrderBy(results, query.orderBy);

    // Paginate.
    results = applyPagination(results, query.offset, query.limit);

    // Project. The DataSource is the single place a query is evaluated, so
    // `select` is honored here rather than re-projected by BaseRepository
    // (which must not re-apply any of these steps — re-applying `offset` made
    // every page after the first come back empty).
    if (query.select.length > 0) {
      return Promise.resolve(
        results.map((r) => projectFields(r, query.select) as Record<string, unknown>),
      );
    }

    return Promise.resolve(results.map((r) => ({ ...r })));
  }

  /**
   * Find a single entity by its primary key value.
   *
   * @param entity - Entity name
   * @param id - Primary key value (scalar or composite record)
   * @returns The entity or `null`
   */
  findEntityById(entity: string, id: EntityKey): Promise<Record<string, unknown> | null> {
    const store = this.getStore(entity);
    const idx = findRecordIndex(store, id);
    if (idx === -1) return Promise.resolve(null);
    return Promise.resolve({ ...store.records[idx] });
  }

  /**
   * Insert a new entity. Generates key values if absent.
   *
   * @param entity - Entity name
   * @param data - Entity data
   * @returns The inserted entity; rejects when a caller-supplied primary key
   *   is already carried by a stored row
   */
  insertEntity(
    entity: string,
    data: Partial<Record<string, unknown>>,
  ): Promise<Record<string, unknown>> {
    const store = this.getStore(entity);
    const record: Record<string, unknown> = { ...data };
    // Generate missing key columns.
    for (const col of store.primaryKey) {
      if (record[col] === undefined) {
        record[col] = crypto.randomUUID();
      }
    }
    if (duplicatesKey(store.records, store, data, record)) {
      return Promise.reject(duplicateKeyError(entity));
    }
    store.records.push(record);
    return Promise.resolve({ ...record });
  }

  /**
   * Update an existing entity by primary key, merging fields.
   *
   * @param entity - Entity name
   * @param id - Primary key value (scalar or composite record)
   * @param data - Fields to merge
   * @returns The updated entity
   * @throws {EntityNotFoundError} If the entity does not exist
   */
  // eslint-disable-next-line require-await -- atomic memory mutation; validation errors must reject.
  async updateEntity(
    entity: string,
    id: EntityKey,
    data: Partial<Record<string, unknown>>,
  ): Promise<Record<string, unknown>> {
    const store = this.getStore(entity);
    data = { ...data };
    assertPrimaryKeyUnchanged(entity, store.primaryKey, id, data);
    const index = findRecordIndex(store, id);
    if (index === -1) {
      return Promise.reject(
        new EntityNotFoundError(`The '${entity}' record does not exist.`, { entity }),
      );
    }
    store.records[index] = { ...store.records[index], ...withoutKey(store, data) };
    return Promise.resolve({ ...store.records[index] });
  }

  /**
   * Delete an entity by primary key.
   *
   * @param entity - Entity name
   * @param id - Primary key value (scalar or composite record)
   * @returns `true` when deleted, `false` if not found
   */
  deleteEntity(entity: string, id: EntityKey): Promise<boolean> {
    const store = this.getStore(entity);
    const index = findRecordIndex(store, id);
    if (index === -1) return Promise.resolve(false);
    store.records.splice(index, 1);
    return Promise.resolve(true);
  }

  /**
   * Count entities matching a filter.
   *
   * @param entity - Entity name
   * @param where - Filter conditions
   * @returns Matching count
   */
  countEntities(
    entity: string,
    where: Record<string, unknown>,
    filter?: FilterExpression,
  ): Promise<number> {
    const store = this.getStore(entity);
    if (Object.keys(where).length === 0 && filter === undefined) {
      return Promise.resolve(store.records.length);
    }
    return Promise.resolve(
      store.records.filter(
        (row) => matchesWhere(row, where) && (filter === undefined || matchesFilter(row, filter)),
      ).length,
    );
  }

  /**
   * Core `findPage` implementation shared between the non-transactional data
   * source and the transaction overlay. The `getRecords` thunk lets the two
   * callers — the committed store and the per-tx overlay — each supply their
   * visible row set without duplicating the cursor-handling logic.
   *
   * The sort and cursor use the same row comparator, including absent fields.
   *
   * @param entity - Entity name
   * @param query - Normalized page query (carries `cursor`, `filter`,
   *   `orderBy`, `limit`, and `select`)
   * @param getRecords - Thunk supplying the visible rows at call time
   * @returns A {@linkcode PageResult} carrying `rows` and the `nextCursor`
   * @throws {InvalidCursorError} When the cursor cannot continue the resolved sort
   * @since 0.15.0
   */
  findPageInternal(
    entity: string,
    query: NormalizedQuery,
    getRecords: () => Record<string, unknown>[],
  ): Promise<PageResult> {
    const store = this.getStore(entity);
    const keyColumns = store.primaryKey;

    // 0. Column check, as in `findAll`, against the rows this call sees.
    const records = getRecords();
    const columnError = unknownColumnError(entity, records, query);
    if (columnError !== undefined) return Promise.reject(columnError);

    // 1. Decode cursor. A missing cursor means start of the walk.
    let decoded: CursorPayload | null = null;
    if (query.cursor !== undefined) {
      decoded = decodeCursor(query.cursor);
      if (decoded === null) {
        return Promise.reject(
          new InvalidCursorError(`Entity '${entity}': malformed cursor token.`),
        );
      }
    }

    // 2. Sort fingerprint guard. A cursor minted under a different sort must be
    //    refused by name rather than served a silently wrong page.
    const fingerprint = sortFingerprint(query.orderBy, { entity, keyColumns });
    if (decoded !== null && decoded.sortFingerprint !== fingerprint) {
      return Promise.reject(
        new InvalidCursorError(`Entity '${entity}': cursor fingerprint mismatch.`),
      );
    }
    if (
      decoded !== null &&
      (decoded.keyValues.length !== this.getStore(entity).primaryKey.length ||
        decoded.orderedValues.length !== Object.keys(query.orderBy).length)
    ) {
      return Promise.reject(
        new InvalidCursorError(`Entity '${entity}': cursor key shape mismatch.`),
      );
    }

    // 3. Filter. The caller's `where` FIRST, then the keyset predicate, then
    //    the caller's `filter` — the same three the other read paths apply.
    //
    //    `where` was omitted here while `findAll` applied it, so
    //    `findPage({ where: { role: 'admin' } })` returned every row: a caller
    //    scoping a page by tenant, owner or role received rows outside its own
    //    criteria. Reproduced before the fix, on the public surface.
    let results = records;
    if (query.where && Object.keys(query.where).length > 0) {
      results = results.filter((row) => matchesWhere(row, query.where));
    }
    const sort = resolveKeysetSort(query.orderBy, keyColumns);
    if (decoded !== null) {
      try {
        assertCursorKinds(decoded, query.orderBy, keyColumns, {
          nullable: () => true,
          missing: true,
        });
      } catch (error) {
        return Promise.reject(error);
      }
      const anchor = Object.fromEntries([
        ...keyColumns.map((field, index) => [field, decoded.keyValues[index]] as const),
        ...Object.keys(query.orderBy).map((field, index) => {
          const value = decoded.orderedValues[index];
          return [
            field,
            value !== null && typeof value === 'object' && !(value instanceof Date)
              ? undefined
              : value,
          ] as const;
        }),
      ]);
      const fields = Object.entries(sort);
      results = results.filter((row) => compareOrderedRows(row, anchor, fields) > 0);
    }

    if (query.filter !== undefined) {
      const filter = query.filter;
      results = results.filter((row) => matchesFilter(row, filter));
    }
    results = applyOrderBy(results, sort);

    // 4. One-extra-row probe. `limit + 1` rows tells us whether a next page
    //    exists: more than `limit` means there is, and the LAST row mints the
    //    next cursor; otherwise the page is terminal.
    const probeLimit = query.limit > 0 ? query.limit + 1 : -1;
    results = applyPagination(results, 0, probeLimit);

    const hasMore = query.limit > 0 && results.length > query.limit;
    const pageRows = hasMore ? results.slice(0, query.limit) : results;

    // 5. Mint from the UNPROJECTED page rows, then project.
    //
    // The cursor is minted before projection deliberately: `pageRows` still
    // carry every field, so the ordered and key columns are always present
    // even when the caller's `select` names neither. A previous build instead
    // re-ran the whole pipeline with `select` augmented by the key columns, so
    // that a projected row would still carry them — which produced an
    // identical page by construction (in an in-memory store `select` affects
    // only the final projection, never filtering, ordering or pagination) and
    // duplicated every step above. That duplicate is how the keyset-sort fix
    // reached one branch and not the other: the projected path kept ordering
    // by `query.orderBy` while its predicate was expanded over the resolved
    // sort, so a tied page silently skipped or repeated rows whenever the
    // caller passed a non-empty `select`. One path now, so the two cannot
    // disagree again.
    const nextCursor = mintNextCursor(
      hasMore ? pageRows : [],
      query.orderBy,
      keyColumns,
      fingerprint,
      hasMore,
      (row, field) => (row[field] === undefined ? { t: 'U' } : row[field]),
    );

    return Promise.resolve({
      rows:
        query.select.length > 0
          ? pageRows.map((r) => projectFields(r, query.select) as Record<string, unknown>)
          : pageRows.map((r) => ({ ...r })),
      nextCursor,
    });
  }

  /** @inheritdoc — raw query not supported on memory adapter. */
  rawQuery<T>(_sql: string, _params?: unknown[]): Promise<T[]> {
    return Promise.reject(
      new UnsupportedRawQueryError(
        'memory',
        'The memory adapter does not support raw SQL queries.',
      ),
    );
  }
}
