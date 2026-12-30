/**
 * `D1Adapter` — Cloudflare D1 as a first-class database backend.
 *
 * Implements the {@linkcode IDatabaseAdapter} port that M52c promoted into
 * `@setu-ts/common`. Before that promotion the seam a backend has to
 * satisfy lived inside `database-plugin` and was never exported, so a D1
 * backend could not be written anywhere except inside that package —
 * AI_GUIDELINES §2.2 forbids one plugin importing another.
 *
 * @module
 */

import { describeValueKind, optionChecks } from '@setu-ts/common';
import type {
  IAdapterTransaction,
  IDatabaseAdapter,
  IDataSource,
  TransactionIsolationLevel,
  TransactionOptions,
} from '@setu-ts/common';
import type { ID1Database } from '../bindings/facades.ts';
import { isD1Database } from '../bindings/facades.ts';
import { CloudflareBindingMissingError, CloudflareUnsupportedError } from '../errors.ts';
import { D1_COLUMN_TYPE_NAMES, wrapD1ColumnTypes } from './d1-column-types.ts';
import type { D1Target } from './d1-sql.ts';
import { foldName } from './d1-sql.ts';
import {
  createD1DataSource,
  createD1TransactionDataSource,
  D1TransactionBuffer,
  d1CommitError,
  prepareStatement,
  readTableColumns,
} from './d1-data-source.ts';

const TABLE_COLUMNS: unique symbol = Symbol.for('setu.database.table-columns');

/** The primary-key column assumed for an entity with no explicit mapping. */
const DEFAULT_PRIMARY_KEY = 'id';

/**
 * Describe a rejected binding for the constructor's error message, without
 * interpolating a whole object into it.
 *
 * @param value - Whatever was passed in place of a D1 binding
 * @returns A short phrase naming what arrived
 */
function describeBinding(value: unknown): string {
  if (value === undefined) return '`undefined`';
  if (value === null) return '`null`';
  if (typeof value !== 'object') return `a ${typeof value}`;
  const missing = ['prepare', 'batch'].filter(
    (m) => typeof (value as Record<string, unknown>)[m] !== 'function',
  );
  return `an object missing ${missing.join(' and ')}`;
}

/**
 * Normalise a public primary-key shape to the internal `readonly string[]`
 * form a statement builder reads. A scalar name yields a one-element array;
 * an array passes through unchanged.
 *
 * @param primaryKey - The public mapping shape: a single column name or a list
 * @returns The normalised column list
 */
function normalisePrimaryKey(primaryKey: string | readonly string[]): readonly string[] {
  if (Array.isArray(primaryKey)) return primaryKey;
  return [primaryKey] as readonly string[];
}

/**
 * How one entity name maps onto a physical D1 table.
 *
 * @since 0.2.0
 */
export interface D1EntityMapping {
  /**
   * The table name. Defaults to the entity name itself, so
   * `getRepository('users')` needs no mapping at all.
   */
  readonly table?: string;
  /**
   * The primary-key column(s). A scalar name keeps today's single-column
   * behaviour; an array enables a composite key whose columns are matched
   * in declaration order. Defaults to `['id']`.
   */
  readonly primaryKey?: string | readonly string[];
  /**
   * The storage type declared for a column, by column name: `boolean` turns
   * `true`/`false` into the `1`/`0` D1 stores and back; `date` writes a
   * `Date`, an ISO date text or a number of milliseconds as one ISO text so
   * ordering works on it, and reads it back as a `Date`; `json` writes with
   * `JSON.stringify` and reads with `JSON.parse`. Names match without regard
   * to ASCII case, and a key column takes no declared type.
   *
   * @example
   * ```typescript
   * new D1Adapter(env.DB as ID1Database, {
   *   tables: {
   *     User: { table: 'users', types: { active: 'boolean', joinedAt: 'date', meta: 'json' } },
   *   },
   * });
   * ```
   * @since 0.15.0
   */
  readonly types?: Readonly<Record<string, 'boolean' | 'date' | 'json'>>;
}

/**
 * Options for {@linkcode D1Adapter}.
 *
 * @since 0.2.0
 */
export interface D1AdapterOptions {
  /**
   * Per-entity table and primary-key overrides, keyed by the entity name
   * passed to `getRepository()`.
   *
   * An entity with no entry uses its own name as the table and `'id'` as the
   * key, which is why the zero-config path works for a schema whose table
   * names already match.
   *
   * @example
   * ```typescript
   * new D1Adapter(env.DB as ID1Database, {
   *   tables: { User: { table: 'users', primaryKey: 'user_id' } },
   * });
   * ```
   */
  readonly tables?: Readonly<Record<string, D1EntityMapping>>;
}

/**
 * A database backend over a Cloudflare D1 binding.
 *
 * Constructed by the **application** from its own binding and handed to
 * `DatabasePlugin({ type: 'custom', adapter })` — the same wiring
 * `KvSessionStore` uses, and for the same reason: `DatabasePlugin`'s options
 * are read when the plugin is constructed, which happens before any
 * application exists, so an adapter published in the service registry could
 * never reach it.
 *
 * ## Transactions
 *
 * D1 has **no interactive transaction**. `BEGIN TRANSACTION` is rejected by
 * the platform outright, and `batch()` — which runs a pre-declared list of
 * statements as one SQL transaction, rolling the whole sequence back if any
 * statement fails — is its only unit of atomicity.
 *
 * `beginTransaction()` therefore **buffers** every write and flushes the whole
 * buffer as one `batch()` at `commit()`; `rollback()` discards the buffer and
 * sends nothing. Three consequences, all deliberate and all under test:
 *
 * - **No read-your-own-writes inside a transaction.** Reads run immediately
 *   against committed state, so a row written earlier in the same transaction
 *   is not visible to a later read in it.
 * - **`create()` inside a transaction requires an explicit primary key**, and
 *   throws naming the constraint when one is absent. A deferred `INSERT`
 *   cannot report a generated key to a caller that awaits `create()` before
 *   the flush. Outside a transaction `create()` uses `RETURNING *` and returns
 *   the real persisted row, generated columns included.
 * - **`updateWhere` and `deleteWhere` check their condition twice**, at the
 *   call and again at the commit, which throws `SerializationConflictError`
 *   and saves nothing when a row no longer matches.
 *
 * @example
 * ```typescript
 * import { env } from 'cloudflare:workers';
 * import { DatabasePlugin } from '@setu-ts/database-plugin';
 * import { D1Adapter, type ID1Database } from '@setu-ts/cloudflare-plugin';
 *
 * app.register(DatabasePlugin({
 *   type: 'custom',
 *   adapter: new D1Adapter(env.DB as ID1Database, {
 *     tables: { User: { table: 'users' } },
 *   }),
 * }));
 * ```
 * @see https://developers.cloudflare.com/d1/worker-api/d1-database/
 * @since 0.2.0
 */
export class D1Adapter implements IDatabaseAdapter {
  /** D1's deferred batch transaction has no isolation-level surface. */
  readonly transactionIsolationLevels: readonly TransactionIsolationLevel[] = [];
  readonly #db: ID1Database;
  readonly #tables: Readonly<Record<string, D1EntityMapping>>;
  #ready = false;

  /**
   * @param db - The D1 binding, from the Worker's `env`
   * @param options - Entity mapping overrides
   * @throws {CloudflareBindingMissingError} When `db` is not D1-shaped. An
   * absent binding reads as `undefined`, and without this check the adapter
   * would register cleanly, report `up` from the `database` health indicator,
   * and fail every query with a bare `TypeError` — the failure mode
   * {@linkcode isD1Database} exists to prevent.
   * @throws {TypeError} When the options or a mapping is not of its documented
   *   form, or a configured name is empty or has an unclean edge
   */
  constructor(db: ID1Database, options?: D1AdapterOptions) {
    const checks = optionChecks('cloudflare-plugin');
    const config = checks.object('options', options);
    const tables = checks.record('tables', config?.tables);
    this.#tables = Object.fromEntries(
      Object.entries(tables ?? {}).map(([name, mapping]) => {
        const value = checks.required.object(`tables.${name}`, mapping);
        const table = checks.text(`tables.${name}.table`, value.table);
        const primaryKey = Array.isArray(value.primaryKey)
          ? checks.required.textList(`tables.${name}.primaryKey`, value.primaryKey)
          : checks.text(`tables.${name}.primaryKey`, value.primaryKey);
        if (primaryKey?.length === 0) {
          throw new TypeError(
            `cloudflare-plugin: 'tables.${name}.primaryKey' must name at least one column`,
          );
        }
        const keyColumns = normalisePrimaryKey(primaryKey ?? DEFAULT_PRIMARY_KEY);
        const types = checks.record(`tables.${name}.types`, value.types);
        const spellings = new Map<string, string>();
        for (const [column, type] of Object.entries(types ?? {})) {
          checks.required.oneOf(`tables.${name}.types.${column}`, type, D1_COLUMN_TYPE_NAMES);
          const key = foldName(column);
          const seen = spellings.get(key);
          if (seen !== undefined) {
            throw new TypeError(
              `cloudflare-plugin: 'tables.${name}.types' declares '${seen}' and '${column}' ` +
                'for one column; declare each column once',
            );
          }
          if (keyColumns.some((keyColumn) => foldName(keyColumn) === key)) {
            throw new TypeError(
              `cloudflare-plugin: 'tables.${name}.types.${column}' declares a type for ` +
                `key column '${column}'; a key column takes no declared type`,
            );
          }
          spellings.set(key, column);
        }
        return [
          name,
          {
            ...(table === undefined ? {} : { table }),
            ...(primaryKey === undefined ? {} : { primaryKey }),
            ...(types === undefined ? {} : { types }),
          },
        ];
      }),
    );
    if (!isD1Database(db)) {
      throw new CloudflareBindingMissingError(
        `D1Adapter needs a D1 binding exposing prepare() and batch(), but received ${describeBinding(
          db,
        )}. An absent binding reads as \`undefined\` — check the binding name you ` +
          'read from `env` against the `d1_databases` stanza in wrangler.toml.',
      );
    }
    this.#db = db;
    (
      this as unknown as {
        [TABLE_COLUMNS]: (entity: string) => Promise<readonly string[]>;
      }
    )[TABLE_COLUMNS] = (entity) => readTableColumns(this.#db, this.resolveTarget(entity).table);
  }

  /**
   * @inheritdoc
   *
   * A D1 binding is already live, so there is no pool to open. The flag still
   * matters: the plugin's health indicator reads `isReady()`, and without it a
   * closed application would keep reporting `up` and keep serving queries.
   */
  connect(): Promise<void> {
    this.#ready = true;
    return Promise.resolve();
  }

  /** @inheritdoc */
  disconnect(): Promise<void> {
    this.#ready = false;
    return Promise.resolve();
  }

  /** @inheritdoc */
  isReady(): boolean {
    return this.#ready;
  }

  /** @inheritdoc */
  createDataSource(entity: string): IDataSource {
    this.assertReady();
    return this.withDeclaredTypes(entity, createD1DataSource(this.#db, this.resolveTarget(entity)));
  }

  /**
   * Hands a data source out with its declared column types applied, so reads
   * and writes convert in one place whether or not a transaction is open.
   *
   * @param entity - The entity name passed to `getRepository()`
   * @param source - The data source the backend built
   * @returns The wrapped source, or `source` when the entity declares no types
   */
  private withDeclaredTypes(entity: string, source: IDataSource): IDataSource {
    const types = this.#tables[entity]?.types;
    return types === undefined ? source : wrapD1ColumnTypes(source, entity, types);
  }

  /**
   * The key of the table `entity` reaches: the mapping's `table` override,
   * else the entity name, with ASCII `A`–`Z` lowercased — SQLite folds only
   * ASCII case in table names, so `'Post'`, `'post'` and `'POST'` are one
   * table, and a mapped `Post` → `posts` is reached by `posts` and `POSTS`
   * too. Reads the tables option directly, never the ready check
   * `createDataSource` asserts: the key must work before `connect()` and
   * after `disconnect()`.
   *
   * @param entity - The entity name passed to `getRepository()`
   * @returns The key of the table that entity resolves to
   * @since 0.14.0
   */
  entityKey(entity: string): string {
    const table = this.#tables[entity]?.table ?? entity;
    if (typeof table !== 'string') return entity;
    return foldName(table);
  }

  /**
   * The key of the column `field` reaches: its name with ASCII `A`–`Z`
   * lowercased, since SQLite ignores ASCII case in a column name.
   *
   * @param field - The field name of a write or a query
   * @returns The key of the column that name reaches
   * @since 0.15.0
   */
  fieldKey(field: string): string {
    return foldName(field);
  }

  /**
   * @inheritdoc
   *
   * Returns a handle that buffers writes and flushes them as one `batch()`.
   * See the transaction discussion on {@linkcode D1Adapter}.
   */
  // eslint-disable-next-line require-await -- must reject, not throw synchronously
  async beginTransaction(options?: TransactionOptions): Promise<IAdapterTransaction> {
    this.assertReady();
    const isolation = options?.isolation;
    if (isolation !== undefined) {
      const shown = typeof isolation === 'string' ? `'${isolation}'` : describeValueKind(isolation);
      throw new CloudflareUnsupportedError(
        `D1 does not support ${shown} transaction isolation. ` +
          'Its deferred batch transaction has no isolation-level surface.',
      );
    }
    const db = this.#db;
    const buffer = new D1TransactionBuffer();

    return {
      createDataSource: (entity: string): IDataSource =>
        this.withDeclaredTypes(
          entity,
          createD1TransactionDataSource(db, this.resolveTarget(entity), buffer),
        ),

      commit: async (): Promise<void> => {
        buffer.assertOpen();
        const statements = buffer.drain();
        buffer.finalize();
        // An empty transaction is a no-op rather than an empty batch() —
        // there is nothing to make atomic, and no round trip worth paying for.
        if (statements.length === 0) return;
        const writes = buffer.writes();
        try {
          await db.batch(statements.map((s) => prepareStatement(db, s)));
        } catch (error) {
          // A row that no longer meets a conditional write's condition is a 409.
          // The batch also carries the buffered payloads: a refusal naming one
          // of their keys, or a STRICT-table value, is the client's 400 here too.
          throw d1CommitError(error, writes);
        }
      },

      rollback: (): Promise<void> => {
        // Nothing was ever sent, so discarding the buffer IS the rollback.
        // Unlike commit(), this is idempotent: DatabaseService rolls back in a
        // catch block, which can run after a failed commit already finalized.
        buffer.finalize();
        return Promise.resolve();
      },
    };
  }

  /** @inheritdoc */
  async rawQuery<T>(sql: string, params?: unknown[]): Promise<T[]> {
    this.assertReady();
    const result = await this.#db
      .prepare(sql)
      .bind(...(params ?? []))
      .all<T>();
    return [...result.results];
  }

  /**
   * Resolve an entity name to its table and primary key.
   *
   * @param entity - The entity name passed to `getRepository()`
   * @returns The resolved target
   */
  private resolveTarget(entity: string): D1Target {
    const mapping = this.#tables[entity];
    return {
      entity,
      table: mapping?.table ?? entity,
      primaryKey: normalisePrimaryKey(mapping?.primaryKey ?? DEFAULT_PRIMARY_KEY),
    };
  }

  /**
   * Refuse data access before `connect()` and after `disconnect()`.
   *
   * @throws {CloudflareUnsupportedError} When the adapter is not ready
   */
  private assertReady(): void {
    if (!this.#ready) {
      throw new CloudflareUnsupportedError(
        'D1Adapter is not connected — call connect() first. ' +
          'DatabasePlugin does this during register(), and disconnects on shutdown.',
      );
    }
  }
}
