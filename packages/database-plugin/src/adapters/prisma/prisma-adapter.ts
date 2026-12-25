/**
 * Prisma ORM adapter over an application-injected generated Prisma v7 client.
 *
 * Transaction bridging uses **two deferreds** (`txReady` + `hold`) so that
 * `beginTransaction()` does not return until the Prisma `$transaction`
 * callback has actually received the transaction client, and so that
 * `commit()` / `rollback()` properly await the outer `$transaction` promise
 * (avoiding unhandled rejections in Deno).
 *
 * @module
 */

import { KEY_COLUMNS } from '../../encryption/key-columns.ts';
import {
  assertPrimaryKeyUnchanged,
  InvalidCursorError,
  EntityNotFoundError,
} from '@setu-ts/common';

import type {
  DatabaseAdapterOptions,
  PrismaAdapterOptions,
  PrismaSqlProvider,
} from '../../interfaces/index.ts';
import type {
  CursorPayload,
  EntityKey,
  FilterExpression,
  IAdapterTransaction,
  IDatabaseAdapter,
  NormalizedQuery,
  OrderDirection,
  PageResult,
  TransactionIsolationLevel,
  TransactionOptions,
} from '@setu-ts/common';
import {
  checkWritePrecondition,
  decodeCursor,
  keysetPredicate,
  mintNextCursor,
  resolveKeysetSort,
  sortFingerprint,
} from '@setu-ts/common';
import { isValueTypeRefusal } from '../../errors/classify.ts';
import { refusalErrorOf } from '../../errors/refusal.ts';
import type { DataSource } from '../../repositories/base-repository.ts';
import {
  UnsupportedFilterOperatorError,
  UnsupportedIsolationLevelError,
  UnsupportedQueryFeatureError,
  UnsupportedRelationModeError,
} from '../../errors.ts';
import { escapeLikePattern } from '../../query/like-escape.ts';
import { jsonPathString } from '../../query/json-path.ts';
import { keyValues } from '../../query/key-target.ts';
import {
  normalizePageQuery,
  PageNormalizationError,
  projectFields,
} from '../../query/query-builder.ts';

// ---------------------------------------------------------------------------
// Prisma connector (provider) — decides how `contains` is translated.
// ---------------------------------------------------------------------------

/** The connectors whose `LIKE` defaults the escape character to backslash. */
const ESCAPING_PROVIDERS: ReadonlySet<string> = new Set([
  'postgresql',
  'postgres',
  'mysql',
  'sqlserver',
  'cockroachdb',
]);

/**
 * Connectors whose `contains` is not `LIKE`-based, so the value is already a
 * literal substring and escaping it would be actively wrong.
 *
 * MongoDB is the case: Prisma compiles `contains` to a `$regex` match, in which
 * `%` and `_` carry no special meaning at all. Escaping them to `\%` / `\_`
 * would search for a backslash that is not in the data — the same class of
 * wrong answer escaping produces on SQLite, reached from the other direction.
 */
const PASSTHROUGH_PROVIDERS: ReadonlySet<string> = new Set(['mongodb']);

/** Every connector the adapter recognises, for structural detection. */
const PROVIDERS: ReadonlySet<string> = new Set<string>([
  ...ESCAPING_PROVIDERS,
  ...PASSTHROUGH_PROVIDERS,
  'sqlite',
]);

/** Only PostgreSQL's single-statement conditional path has a guarded race proof. */
function conditionalPathFor(provider: PrismaSqlProvider | undefined): 'single' | 'count' {
  return provider === 'postgresql' || provider === 'postgres' ? 'single' : 'count';
}

/**
 * Why the count path's conditional writes are refused: the schema reads
 * `relationMode = "prisma"`, or the mode could not be read and the application
 * did not assert `relationMode: 'foreignKeys'`. `undefined` means allowed.
 */
type RelationModeRefusal = 'prisma' | 'unread' | 'mongodb' | undefined;

/**
 * Decides the refusal for one client. The single-statement path is never
 * refused. A read `"prisma"` is refused even under the assertion, which only
 * vouches for a schema the adapter cannot read.
 *
 * @param conditionalPath - The connector's conditional-write path
 * @param client - The root, transaction or extended client
 * @param asserted - The application's `relationMode` option
 * @returns The refusal, or `undefined` when conditional writes may run
 * @internal
 */
function relationModeRefusalFor(
  conditionalPath: 'single' | 'count',
  client: unknown,
  asserted: 'foreignKeys' | undefined,
  provider?: string,
): RelationModeRefusal {
  if (conditionalPath === 'single') return undefined;
  // Prisma on MongoDB allows only emulated relations, so no assertion can lift it.
  if (provider === 'mongodb') return 'mongodb';
  const mode = relationModeOf(client);
  if (mode === 'prisma') return 'prisma';
  if (mode === undefined && asserted !== 'foreignKeys') return 'unread';
  return undefined;
}

/**
 * Reads `relationMode` from the datasource block of a generated client's
 * inline schema, `client._engineConfig.inlineSchema`.
 *
 * Prisma does not expose the mode on any public surface, and its runtime data
 * model omits it; the generated client carries the schema text it was built
 * from. The root, `$transaction` and `$extends` clients all reach the same
 * `_engineConfig`. The field is underscore-prefixed, so it is read
 * structurally and an absent or unrecognisable one is `undefined` (the
 * caller warns), never a guess. Only lines inside `datasource <name> { … }`
 * are read, so a model field or a comment naming `relationMode` cannot answer.
 * The deprecated `referentialIntegrity` name counts the same. A header or line
 * it cannot read, or a key outside Prisma's datasource keys, answers
 * `undefined`, so the caller warns rather than trusting a guess.
 * A datasource block without the setting answers Prisma's default for the SQL
 * connectors, `'foreignKeys'`.
 *
 * @param client - The injected Prisma client
 * @returns The mode, or `undefined` when the schema cannot be read
 * @internal
 */
export function relationModeOf(client: unknown): string | undefined {
  const config = (client as { _engineConfig?: unknown } | null | undefined)?._engineConfig;
  const schema = (config as { inlineSchema?: unknown } | null | undefined)?.inlineSchema;
  if (typeof schema !== 'string') return undefined;
  let inDatasource = false;
  let found = false;
  let mode: string | undefined;
  let provider: string | undefined;
  for (const raw of schema.split('\n')) {
    // A trailing `//` comment is not part of the setting.
    const line = raw.replace(/\/\/.*$/, '').trim();
    if (!inDatasource) {
      if (/^datasource\s+\w+\s*\{$/.test(line)) inDatasource = found = true;
      else if (/^datasource\b/.test(line)) return undefined;
      continue;
    }
    if (line === '') continue;
    if (line.startsWith('}')) {
      inDatasource = false;
      continue;
    }
    const setting = /^(\w+)\s*=\s*(.*)$/.exec(line);
    // An unreadable line or an unknown key fails toward the warning, never a guess.
    if (setting === null || !DATASOURCE_KEYS.has(setting[1]!)) return undefined;
    if (setting[1] === 'provider') provider = /^"(\w+)"$/.exec(setting[2]!.trim())?.[1];
    if (setting[1] === 'relationMode' || setting[1] === 'referentialIntegrity') {
      const value = /^"(\w+)"$/.exec(setting[2]!.trim())?.[1];
      if (value === undefined) return undefined;
      mode = value;
    }
  }
  if (!found) return undefined;
  // On MongoDB Prisma allows only "prisma" emulation, so that is its default.
  return mode ?? (provider === 'mongodb' ? 'prisma' : 'foreignKeys');
}

/**
 * The datasource keys Prisma's schema accepts. `referentialIntegrity` is the
 * deprecated name of `relationMode`, which Prisma still maps to the same mode.
 */
const DATASOURCE_KEYS: ReadonlySet<string> = new Set([
  'provider',
  'url',
  'directUrl',
  'shadowDatabaseUrl',
  'relationMode',
  'referentialIntegrity',
  'extensions',
  'schemas',
]);

function prismaIsolationLevel(
  level: TransactionIsolationLevel | undefined,
): 'ReadUncommitted' | 'ReadCommitted' | 'RepeatableRead' | 'Serializable' | undefined {
  switch (level) {
    case 'read-uncommitted':
      return 'ReadUncommitted';
    case 'read-committed':
      return 'ReadCommitted';
    case 'repeatable-read':
      return 'RepeatableRead';
    case 'serializable':
      return 'Serializable';
    case undefined:
      return undefined;
  }
}

const PRISMA_ALL_ISOLATION_LEVELS: readonly TransactionIsolationLevel[] = [
  'read-uncommitted',
  'read-committed',
  'repeatable-read',
  'serializable',
];
const PRISMA_SERIALIZABLE_ONLY: readonly TransactionIsolationLevel[] = ['serializable'];
const PRISMA_NO_ISOLATION_LEVELS: readonly TransactionIsolationLevel[] = [];

// ---------------------------------------------------------------------------
// Prisma client type — resolved from the application at connect() time.
// ---------------------------------------------------------------------------

/**
 * Structural shape of the Prisma client used by this adapter.
 *
 * The client is injected via `options.prismaClient`. Prisma v7 generates its
 * client into an application-selected output path, which this package cannot
 * discover safely.
 */
type PrismaClient = {
  $connect(): Promise<void>;
  $disconnect(): Promise<void>;
  $transaction<T>(
    fn: (tx: PrismaClient) => Promise<T>,
    options?: {
      maxWait?: number;
      timeout?: number;
      isolationLevel?: 'ReadUncommitted' | 'ReadCommitted' | 'RepeatableRead' | 'Serializable';
    },
  ): Promise<T>;
  $queryRawUnsafe<T>(sql: string, ...params: unknown[]): Promise<T[]>;
};

/**
 * Model delegate — what each Prisma model exposes on the client.
 *
 * Convention: entity name `'User'` maps to `client.user` (first letter
 * lowercased). Documented because application code controls the entity name
 * passed to `getRepository()` / `createPrismaDataSource()`.
 */
type ModelDelegate = {
  findUnique(args: { where: Record<string, unknown> }): Promise<Record<string, unknown> | null>;
  findMany(args?: {
    where?: Record<string, unknown>;
    /**
     * An ARRAY of single-key sort objects, in precedence order. Prisma 7
     * rejects a multi-key object outright, so this facade declares only the
     * shape {@linkcode buildFindManyArgs} emits.
     */
    orderBy?: readonly Record<string, unknown>[];
    take?: number;
    skip?: number;
    select?: Record<string, unknown>;
  }): Promise<Record<string, unknown>[]>;
  create(args: { data: Record<string, unknown> }): Promise<Record<string, unknown>>;
  update(args: {
    where: Record<string, unknown>;
    data: Record<string, unknown>;
  }): Promise<Record<string, unknown>>;
  delete(args: { where: Record<string, unknown> }): Promise<Record<string, unknown>>;
  updateMany(args: {
    where: Record<string, unknown>;
    data: Record<string, unknown>;
  }): Promise<{ count: number }>;
  deleteMany(args: { where: Record<string, unknown> }): Promise<{ count: number }>;
  count(args?: { where?: Record<string, unknown> }): Promise<number>;
};

/**
 * Deferred promise — resolves or rejects exactly once.
 *
 * @internal
 */
class Deferred<T> {
  readonly promise: Promise<T>;
  private _resolve: (value: T) => void = () => {};
  private _reject: (reason: unknown) => void = () => {};
  private settled = false;

  constructor() {
    this.promise = new Promise<T>((resolve, reject) => {
      this._resolve = resolve;
      this._reject = reject;
    });
  }

  resolve(value: T): void {
    if (!this.settled) {
      this.settled = true;
      this._resolve(value);
    }
  }

  reject(reason: unknown): void {
    if (!this.settled) {
      this.settled = true;
      this._reject(reason);
    }
  }
}

// ---------------------------------------------------------------------------
// Prisma adapter
// ---------------------------------------------------------------------------

/**
 * Prisma adapter wrapping the official Prisma client.
 *
 * The application injects a generated Prisma v7 client through
 * `options.prismaClient`.
 *
 * @since 0.1.0
 */
export class PrismaAdapter implements IDatabaseAdapter {
  private _client: PrismaClient | null = null;
  private _connected = false;
  private readonly _options: DatabaseAdapterOptions | PrismaAdapterOptions | undefined;
  /** The resolved connector, or `undefined` when it could not be determined. */
  private _provider: PrismaSqlProvider | undefined;
  private _conditionalPath: 'single' | 'count' = 'count';
  /** Set at `connect()` when the count path refuses conditional writes. */
  private _relationModeRefusal: RelationModeRefusal;
  private readonly _warn: ((message: string) => void) | undefined;
  private _relationModeWarned = false;

  /** Portable levels available from the resolved Prisma connector. */
  get transactionIsolationLevels(): readonly TransactionIsolationLevel[] {
    if (this._provider === 'sqlite' || this._provider === 'cockroachdb') {
      return PRISMA_SERIALIZABLE_ONLY;
    }
    if (this._provider === 'mongodb' || this._provider === undefined) {
      return PRISMA_NO_ISOLATION_LEVELS;
    }
    return PRISMA_ALL_ISOLATION_LEVELS;
  }

  /**
   * Creates an adapter over the application's generated client and entity key mappings.
   *
   * @param options - The injected client and its per-entity key mappings
   * @param warn - Receives the one `warn` logged at `connect()` when the
   *   client's `relationMode` cannot be read on the count path
   * @throws {UnsupportedQueryFeatureError} When an entity names a
   *   `compositeKeyName` without its `keyColumns`: the key would default to
   *   `['id']`, so a conditional write on the affected-row count would address
   *   every row sharing that `id` (another tenant's row, for one). Also when
   *   an entity sets an empty `keyColumns`: a conditional write would then
   *   match rows by its predicate alone.
   */
  constructor(
    options?: DatabaseAdapterOptions | PrismaAdapterOptions,
    warn?: (message: string) => void,
  ) {
    this._warn = warn;
    const entities = (options as PrismaAdapterOptions | undefined)?.entities ?? {};
    for (const [entity, key] of Object.entries(entities)) {
      if (key.compositeKeyName !== undefined && (key.keyColumns?.length ?? 0) === 0) {
        throw new UnsupportedQueryFeatureError(
          'composite-key',
          'prisma',
          `Prisma entity '${entity}' names compositeKeyName '${key.compositeKeyName}' without ` +
            `keyColumns. Set entities.${entity}.keyColumns to the @@id columns in schema ` +
            `declaration order (for example ['tenantId', 'id']).`,
        );
      }
      if (key.keyColumns !== undefined && key.keyColumns.length === 0) {
        throw new UnsupportedQueryFeatureError(
          'composite-key',
          'prisma',
          `Prisma entity '${entity}' sets an empty entities.${entity}.keyColumns: a conditional write would match ` +
            `rows by its predicate alone. Name the key columns, or omit keyColumns for an 'id' key.`,
        );
      }
    }
    this._options = options ?? undefined;
  }

  /**
   * @inheritdoc
   *
   * On the count path (every connector except `postgresql` / `postgres`) this
   * also reads the client's `relationMode`: under `"prisma"` every later
   * conditional write throws `UnsupportedRelationModeError`. When the mode
   * cannot be read, they throw it too, unless the options assert
   * `relationMode: 'foreignKeys'`; an unreadable mode also logs one `warn`.
   */
  async connect(): Promise<void> {
    this._client = await this.resolveClient();
    this._provider = this.resolveProvider();
    this._conditionalPath = conditionalPathFor(this._provider);
    const asserted = (this._options as PrismaAdapterOptions | undefined)?.relationMode;
    this._relationModeRefusal = relationModeRefusalFor(
      this._conditionalPath,
      this._client,
      asserted,
      this._provider,
    );
    if (
      this._conditionalPath === 'count' &&
      relationModeOf(this._client) === undefined &&
      !this._relationModeWarned
    ) {
      this._relationModeWarned = true;
      this._warn?.(
        "Prisma conditional writes could not read the client's relationMode (client._engineConfig.inlineSchema); " +
          'under relationMode = "prisma" Prisma drops the write\'s predicate, so a lost race reads as success. ' +
          (asserted === 'foreignKeys'
            ? "They run because the options assert relationMode: 'foreignKeys'."
            : "They are refused until the options assert relationMode: 'foreignKeys' for a schema confirmed to use that mode."),
      );
    }
    await this._client.$connect();
    this._connected = true;
  }

  /** @inheritdoc */
  async disconnect(): Promise<void> {
    if (this._client) {
      await this._client.$disconnect();
    }
    this._connected = false;
  }

  /** @inheritdoc */
  isReady(): boolean {
    return this._connected && this._client !== null;
  }

  /**
   * @inheritdoc
   *
   * Uses a two-deferred bridge:
   * - `txReady` — resolves when `$transaction` hands back the `tx` client.
   * - `hold` — kept open until `commit()` / `rollback()` settles it.
   *
   * `commit()` resolves `hold` then awaits the outer `$transaction` promise
   * so commit failures surface. `rollback()` rejects `hold` with a private
   * sentinel, then awaits the outer promise swallowing **only** that sentinel
   * to prevent a Deno-fatal unhandled rejection.
   *
   * Prisma interactive transactions have a ~5s default timeout — the bridge
   * holds the callback open for the entire Unit of Work. A custom timeout can
   * be passed through `options.transactionTimeout`.
   */
  async beginTransaction(options?: TransactionOptions): Promise<IAdapterTransaction> {
    if (!this.isReady()) {
      throw new Error('PrismaAdapter is not connected — call connect() first');
    }
    if (
      options?.isolation !== undefined &&
      !this.transactionIsolationLevels.includes(options.isolation)
    ) {
      throw new UnsupportedIsolationLevelError('prisma', options.isolation);
    }
    const client = this._client!;
    // Capture for the returned transaction's data-source factory, whose `this`
    // is the transaction object, not this adapter.
    const provider = this._provider;
    const conditionalPath = this._conditionalPath;
    const relationModeRefusal = this._relationModeRefusal;
    const transactionTimeout = this._options?.transactionTimeout ?? 30_000;
    const entities = (this._options as PrismaAdapterOptions | undefined)?.entities;

    const txReady = new Deferred<PrismaClient>();
    const hold = new Deferred<void>();
    const isolationLevel = prismaIsolationLevel(options?.isolation);
    const outer = client.$transaction(
      async (tx) => {
        txReady.resolve(tx);
        await hold.promise;
      },
      {
        maxWait: 2000,
        timeout: this._options?.transactionTimeout ?? 30_000,
        ...(isolationLevel === undefined ? {} : { isolationLevel }),
      },
    );
    // If $transaction rejects before handing back `tx` (e.g. it fails to open
    // the interactive transaction), unblock the waiter so beginTransaction
    // rejects instead of hanging on a promise that never settles.
    outer.catch((err: unknown) => txReady.reject(err));

    // Wait for the tx client to be handed to us; if $transaction fails first,
    // beginTransaction rejects with that error.
    let tx: PrismaClient;
    try {
      tx = await txReady.promise;
    } catch (error) {
      await outer.catch(() => {}); // suppress unhandled rejection on early fail
      throw error;
    }

    // Private sentinel so rollback can swallow only its own rejection.
    const rollbackSentinel = { code: 'ROLLBACK_SENTINEL' };

    return {
      createDataSource(entity: string): DataSource {
        return createPrismaDataSourceInner(
          tx,
          entity,
          provider,
          entities?.[entity]?.keyColumns ?? ['id'],
          entities?.[entity]?.compositeKeyName,
          'transaction',
          conditionalPath,
          transactionTimeout,
          relationModeRefusal,
        );
      },

      async commit(): Promise<void> {
        hold.resolve();
        await outer;
      },

      async rollback(): Promise<void> {
        hold.reject(rollbackSentinel);
        try {
          await outer;
        } catch (err) {
          // Swallow only our sentinel — rethrow anything else.
          if (err !== rollbackSentinel) {
            throw err;
          }
        }
      },
    };
  }

  /**
   * Liveness probe (M95b §3.5): one `SELECT 1` through the injected
   * client's `$queryRawUnsafe` — the same funnel `rawQuery` uses, so the
   * probe cannot diverge from the query path. `false` for an adapter that
   * never connected; `false` when the round trip fails or is refused, so
   * an outage reads as a fact.
   */
  async isHealthy(): Promise<boolean> {
    if (!this.isReady()) {
      return false;
    }
    try {
      await this._client!.$queryRawUnsafe('SELECT 1');
      return true;
    } catch {
      return false;
    }
  }

  /** @inheritdoc */
  rawQuery<T>(sql: string, params?: unknown[]): Promise<T[]> {
    if (!this.isReady()) {
      throw new Error('PrismaAdapter is not connected — call connect() first');
    }
    return this._client!.$queryRawUnsafe<T>(sql, ...(params ?? []));
  }

  /**
   * @inheritdoc
   *
   * Builds a non-transactional data source over the main client.
   */
  createDataSource(entity: string): DataSource {
    if (!this._client) {
      throw new Error('PrismaAdapter is not connected — call connect() first');
    }
    const entities = (this._options as PrismaAdapterOptions | undefined)?.entities;
    return createPrismaDataSourceInner(
      this._client,
      entity,
      this._provider,
      entities?.[entity]?.keyColumns ?? ['id'],
      entities?.[entity]?.compositeKeyName,
      'root',
      this._conditionalPath,
      this._options?.transactionTimeout ?? 30_000,
      this._relationModeRefusal,
    );
  }

  /**
   * Create a DataSource for the named entity using the main client.
   *
   * @deprecated Use {@linkcode PrismaAdapter.createDataSource} instead — it is
   * the promoted {@linkcode IDatabaseAdapter} member, so the plugin reaches it
   * without casting to this concrete class. Will be removed in the next major
   * version.
   * @param entity - Entity name
   * @returns DataSource bound to the entity
   */
  createDataSourceForEntity(entity: string): DataSource {
    return this.createDataSource(entity);
  }

  /**
   * The key of the model `entity` reaches: Prisma finds a model's delegate
   * by lowercasing the entity name's first letter, so `'Post'` and `'post'`
   * are one model here and `'Post'` and `'Comment'` are not. The same rule
   * {@linkcode createPrismaDataSourceInner} applies — the delegate key is
   * computed once, by {@linkcode prismaDelegateKey}, so this member and the
   * data-source factory can never disagree.
   *
   * @param entity - The entity name passed to `getRepository()`
   * @returns The Prisma delegate key for that name
   * @since 0.14.0
   */
  entityKey(entity: string): string {
    return prismaDelegateKey(entity);
  }

  /**
   * Resolve the application-generated Prisma v7 client from options.
   *
   * @returns Prisma client instance
   * @throws {Error} If no generated Prisma client was injected
   */
  private resolveClient(): PrismaClient {
    if (this._options?.prismaClient) {
      return this.validateClient(this._options.prismaClient);
    }
    throw new Error(
      'PrismaAdapter requires options.prismaClient: construct and generate a Prisma v7 client in ' +
        'the application, then inject it into DatabasePlugin.',
    );
  }

  /**
   * Structural validation: injected client must have $connect / $disconnect /
   * $transaction functions.
   */
  private validateClient(client: unknown): PrismaClient {
    const ns = client as Record<string, unknown>;
    if (
      typeof ns.$connect !== 'function' ||
      typeof ns.$disconnect !== 'function' ||
      typeof ns.$transaction !== 'function'
    ) {
      throw new Error(
        'Injected prismaClient does not look like a Prisma client ' +
          '(missing $connect / $disconnect / $transaction).',
      );
    }
    return client as PrismaClient;
  }

  /**
   * Resolve the connector the client is bound to.
   *
   * An explicit `options.provider` always wins. Otherwise the client's active
   * provider is read structurally — `{ _activeProvider?: unknown }` narrowed
   * with `typeof === 'string'`, never a cast to `any` — and accepted only when
   * it is one of the known connectors. The field is underscore-prefixed and
   * therefore not a stability promise, which is exactly why an unrecognised or
   * absent value is `undefined` (refuse) rather than a guess, and why the
   * explicit option exists.
   *
   * @returns The resolved connector, or `undefined` when undetermined
   */
  private resolveProvider(): PrismaSqlProvider | undefined {
    const explicit = this._options?.provider;
    if (explicit !== undefined) {
      return explicit;
    }
    const client = this._client as unknown as Record<string, unknown>;
    const active = client._activeProvider;
    if (typeof active === 'string' && (PROVIDERS as ReadonlySet<string>).has(active)) {
      return active as PrismaSqlProvider;
    }
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Prisma data-source factory (used both for the service path and inside the
// transaction bridge where `tx` replaces the main client).
// ---------------------------------------------------------------------------

/**
 * Build a Prisma key `where` from an {@linkcode EntityKey} and the
 * resolved column values.
 *
 * For a scalar key the shape is `{ <keyColumn>: value }`, where the column is
 * the entity's resolved key column rather than a hardcoded `'id'` — a
 * single-column entity configured with `keyColumns: ['user_id']` must address
 * `user_id`, not `id`. The default `['id']` makes this byte-identical to the
 * pre-M79 path. For a composite key the shape is
 * `{ <compoundField>: { col1: val1, col2: val2 } }` — Prisma's compound-key
 * syntax, order-insensitive (P3).
 *
 * `operation` is threaded through rather than hardcoded so a refusal names the
 * method the caller actually invoked; reporting `findById` from `update` sent
 * the reader to the wrong call site.
 *
 * This THROWS on a key-shape mismatch (via {@linkcode keyValues}). Every caller
 * is an `async` method, so the throw surfaces as a rejection — a synchronous
 * throw out of a `Promise`-typed method bypasses a caller using `.catch()`,
 * which is the M52b/M52c/M70j defect class.
 *
 * @param id - The primary key value
 * @param entity - Entity name (used for error messages)
 * @param columns - The resolved key columns
 * @param compoundKeyField - The compound-key field name, or `undefined` for a scalar key
 * @param operation - The repository operation, for the diagnostic
 * @returns The `where` argument for `findUnique`/`update`/`delete`
 * @throws {Error} When the key shape does not match the resolved columns
 */
function buildKeyWhere(
  id: EntityKey,
  entity: string,
  columns: readonly string[],
  compoundKeyField: string | undefined,
  operation: string,
): Record<string, unknown> {
  const values = keyValues(id, columns, `${operation} on '${entity}'`);
  if (compoundKeyField === undefined) {
    // Single-column key: address the resolved column by name.
    return { [columns[0]]: values[0] };
  }
  const record: Record<string, unknown> = {};
  for (let i = 0; i < columns.length; i++) {
    record[columns[i]] = values[i];
  }
  return { [compoundKeyField]: record };
}

/**
 * Translate a normalized query into a Prisma `findMany` argument object.
 *
 * The ONE argument builder behind both entry points — {@linkcode DataSource.findAll}
 * and {@linkcode DataSource.findPage} — so the two cannot drift about how a
 * where clause, a sort, a limit, a skip or a projection reach the delegate.
 * `take` is set only for a positive limit (Prisma treats an absent `take` as
 * unbounded) and `skip` only for a positive offset.
 *
 * @param where - The translated Prisma `where` input, or `undefined` for none
 * @param orderBy - Field-to-direction sort specification (empty for no sort)
 * @param limit - Maximum rows, or a non-positive value for unbounded
 * @param offset - Leading rows to skip, or `0` for none
 * @param select - Projected fields (empty means all fields)
 * @returns The `findMany` argument object
 */
function buildFindManyArgs(
  where: Record<string, unknown> | undefined,
  orderBy: Record<string, OrderDirection>,
  limit: number,
  offset: number,
  select: readonly string[],
): Parameters<ModelDelegate['findMany']>[0] {
  const args: Parameters<ModelDelegate['findMany']>[0] = {};
  if (where !== undefined) {
    args.where = where;
  }
  const sortFields = Object.entries(orderBy);
  if (sortFields.length > 0) {
    // Translate { a: 'asc', b: 'desc' } → Prisma [{ a: 'asc' }, { b: 'desc' }].
    // An ARRAY of single-key objects, never one multi-key object: measured
    // against Prisma 7.10 on live PostgreSQL, a two-key object is REJECTED
    // outright (`Expected …OrderByWithRelationInput[], provided Object`) while
    // an array of any length is accepted and honours element order as sort
    // precedence. The single-key object arm Prisma does accept is not used, so
    // one shape covers every sort and the two entry points cannot diverge at
    // the arity boundary.
    args.orderBy = sortFields.map(([field, dir]) => ({ [field]: dir }));
  }
  if (limit > 0) {
    args.take = limit;
  }
  if (offset > 0) {
    args.skip = offset;
  }
  if (select.length > 0) {
    args.select = {} as Record<string, unknown>;
    for (const field of select) {
      (args.select as Record<string, unknown>)[field] = true;
    }
  }
  return args;
}

/**
 * Conjoin two optional portable filters, preferring the single expression when
 * only one is present — an `and` node with one child would be a shape the
 * caller never wrote and every backend translates differently.
 *
 * @param base - The caller's own filter, or `undefined`
 * @param extra - The keyset predicate, or `undefined` on the first page
 * @returns The conjoined expression, or `undefined` when neither is present
 */
function conjoinFilters(
  base: FilterExpression | undefined,
  extra: FilterExpression | undefined,
): FilterExpression | undefined {
  if (base === undefined) return extra;
  if (extra === undefined) return base;
  return { type: 'and', filters: [base, extra] };
}

/**
 * Core `findPage` for the Prisma data source — the §3.8 keyset pipeline, one
 * implementation shared with the transaction data source (both are built by
 * {@linkcode createPrismaDataSourceInner}).
 *
 * Pipeline:
 * 1. `normalizePageQuery` — a non-zero `offset` beside a `cursor` is refused
 *    by name before any backend call (§3.10).
 * 2. Decode the incoming cursor. Malformed is refused by name; absent starts
 *    the walk at page one.
 * 3. Verify the sort fingerprint, so a cursor minted under one sort and
 *    presented under another is refused rather than served a silently wrong
 *    page.
 * 4. Build the portable keyset predicate with {@linkcode keysetPredicate} and
 *    conjoin it with the caller's `where` and `filter` — the predicate is a
 *    `FilterExpression`, so it translates through the existing
 *    {@linkcode prismaFilter} path with no new translation code.
 * 5. `findMany` with `take: limit + 1` (the one-extra-row probe): more than
 *    `limit` rows means a next page exists and the LAST returned row mints the
 *    next cursor; otherwise the page is terminal and `nextCursor` is `null`.
 * 6. When a projection is present, the key columns (and the ordered fields the
 *    cursor minting reads) join the internal select so they participate in the
 *    probe and cursor minting, and are stripped from the returned rows so the
 *    caller's projection is what comes back — plan §8 risk.
 *
 * @param delegate - The Prisma model delegate for the entity
 * @param query - The normalized page query, carrying an optional `cursor`
 * @param entity - Entity name, quoted in every refusal
 * @param provider - The Prisma SQL provider (connector)
 * @param keyColumns - The resolved primary-key columns
 * @returns A {@linkcode PageResult} carrying `rows` and the `nextCursor`
 * @throws {UnsupportedQueryFeatureError} When the token is malformed or the
 *   fingerprint does not match the current sort (rejected, never a synchronous
 *   throw)
 */
async function findPrismaPage(
  delegate: ModelDelegate,
  query: NormalizedQuery,
  entity: string,
  provider: PrismaSqlProvider | undefined,
  keyColumns: readonly string[],
): Promise<PageResult> {
  // 1. §3.10 — offset and cursor are contradictory; refuse before any call.
  const normalized = normalizePageQuery(query);
  if (normalized instanceof PageNormalizationError) {
    return Promise.reject(normalized);
  }

  // 2. Decode cursor. A missing cursor means start of the walk; a malformed
  //    token is refused by name.
  let decoded: CursorPayload | null = null;
  if (normalized.cursor !== undefined) {
    decoded = decodeCursor(normalized.cursor);
    if (decoded === null) {
      return Promise.reject(new InvalidCursorError(`Entity '${entity}': malformed cursor token.`));
    }
  }

  // 3. Sort-fingerprint guard — a cross-sort cursor would return a silently
  //    wrong page.
  const fingerprint = sortFingerprint(normalized.orderBy, { entity, keyColumns });
  if (decoded !== null && decoded.sortFingerprint !== fingerprint) {
    return Promise.reject(
      new InvalidCursorError(`Entity '${entity}': cursor fingerprint mismatch.`),
    );
  }
  if (
    decoded !== null &&
    (decoded.keyValues.length !== keyColumns.length ||
      decoded.orderedValues.length !== Object.keys(normalized.orderBy).length)
  ) {
    return Promise.reject(new InvalidCursorError(`Entity '${entity}': cursor key shape mismatch.`));
  }

  // 4. Keyset predicate through the shared builder; it is a FilterExpression,
  //    so it reaches the delegate through the existing prismaFilter path.
  // The sort the keyset comparison is expanded over — the caller's `orderBy`
  // plus the key columns it lacks. ORDER BY must use THIS, not `orderBy`:
  // ordering by the caller's fields alone leaves tied rows in an order the
  // database picks freely, and the predicate then skips or repeats them.
  const keysetSort = resolveKeysetSort(normalized.orderBy, keyColumns);
  const keyset =
    decoded === null
      ? undefined
      : keysetPredicate(decoded.orderedValues, decoded.keyValues, normalized.orderBy, keyColumns);

  // 5. One-extra-row probe. A non-zero skip is never applied: the keyset
  //    position replaces offset (and §3.10 refused the two together).
  const probeLimit = normalized.limit > 0 ? normalized.limit + 1 : normalized.limit;
  const internalSelect =
    normalized.select.length > 0
      ? [...new Set([...normalized.select, ...keyColumns, ...Object.keys(normalized.orderBy)])]
      : [];
  let found: Record<string, unknown>[];
  try {
    found = await delegate.findMany(
      buildFindManyArgs(
        prismaWhere(normalized.where, conjoinFilters(normalized.filter, keyset), provider),
        keysetSort,
        probeLimit,
        // A cursor replaces the offset outright (§3.10 refuses the two
        // together), but a cursor-LESS page must still honour it — passing a
        // literal 0 silently served page one for `findPage({ offset: 20 })`.
        decoded === null ? normalized.offset : 0,
        internalSelect,
      ),
    );
  } catch (error) {
    // A well-formed cursor carrying a value of the wrong type for its sort
    // column: Prisma refuses it before any SQL (PrismaClientValidationError)
    // and PostgreSQL with a class 22 code. Either way it is the client's
    // cursor, answered 400 (M113g, plan §3.5a). No cause is kept: Prisma's
    // validation message renders the whole query, values included.
    // drops-cause: Prisma's validation message renders the query's values.
    if (decoded !== null && isValueTypeRefusal(error)) {
      throw new InvalidCursorError(`Entity '${entity}': cursor value rejected by the database.`);
    }
    throw error;
  }

  // 6. Probe outcome: more than `limit` rows means a next page exists and the
  //    LAST returned row mints the cursor; otherwise the page is terminal.
  const hasMore = normalized.limit > 0 && found.length > normalized.limit;
  const pageRows = hasMore ? found.slice(0, normalized.limit) : found;
  const nextCursor = mintNextCursor(pageRows, normalized.orderBy, keyColumns, fingerprint, hasMore);

  // 7. The caller's projection is what comes back — the key columns and the
  //    ordered fields joined the internal select only for the probe and the
  //    cursor minting, and are stripped here.
  const rows =
    internalSelect.length > 0
      ? pageRows.map((row) => projectFields(row, normalized.select) as Record<string, unknown>)
      : pageRows;
  return { rows, nextCursor };
}

/**
 * Creates a {@linkcode DataSource} backed by a Prisma client for the given
 * entity name.
 *
 * **Convention**: entity name `'User'` → delegate accessed as `client.user`
 * (first letter lowercased). If the delegate is absent on the client, the
 * error names the entity and the convention so the caller can fix the entity
 * name.
 *
 * On a connector other than `postgresql` / `postgres`, a client whose schema
 * sets `relationMode = "prisma"` gets a source whose `updateWhere` and
 * `deleteWhere` throw `UnsupportedRelationModeError`, as through
 * {@linkcode PrismaAdapter}; so does a client whose mode cannot be read,
 * unless `options.relationMode` asserts `'foreignKeys'`.
 *
 * @param client - The Prisma client (or transaction client) instance
 * @param entity - Entity / model name (e.g. `'User'`)
 * @param provider - The Prisma SQL provider (connector)
 * @param keyColumns - The resolved primary-key columns (defaults to `['id']`)
 * @param compoundKeyField - The compound-key field name, or `undefined` for scalar keys
 * @param options - `relationMode: 'foreignKeys'` asserts the mode of a schema
 *   the source cannot read (since 0.14.0); see {@linkcode PrismaAdapterOptions.relationMode}
 * @returns A data source bound to the Prisma model
 * @since 0.1.0
 */
export function createPrismaDataSource(
  client: PrismaClient,
  entity: string,
  provider?: PrismaSqlProvider,
  keyColumns?: readonly string[],
  compoundKeyField?: string,
  options?: Pick<PrismaAdapterOptions, 'relationMode'>,
): DataSource {
  const conditionalPath = conditionalPathFor(provider);
  return createPrismaDataSourceInner(
    client,
    entity,
    provider,
    keyColumns ?? ['id'],
    compoundKeyField,
    'root',
    conditionalPath,
    30_000,
    relationModeRefusalFor(conditionalPath, client, options?.relationMode, provider),
  );
}

/**
 * The Prisma delegate key for an entity name: Prisma accesses each model's
 * delegate by lowercasing the model name's first letter (`'User'` →
 * `client.user`), so `'Post'` and `'post'` name one delegate. The ONE
 * computation of that rule — {@linkcode PrismaAdapter.entityKey} and
 * {@linkcode createPrismaDataSourceInner} both call this, so the key an
 * entity is matched by and the delegate its data source reads can never
 * disagree.
 *
 * @param entity - Entity / model name (e.g. `'User'`)
 * @returns The delegate key the client carries the model under
 * @internal
 */
function prismaDelegateKey(entity: string): string {
  return entity.charAt(0).toLowerCase() + entity.slice(1);
}

/**
 * Internal factory used by both the public surface and the transaction bridge.
 *
 * @param client - The Prisma client (or transaction client) instance
 * @param entity - Entity / model name (e.g. `'User'`)
 * @param provider - The Prisma SQL provider (connector)
 * @param keyColumns - The resolved primary-key columns
 * @param compoundKeyField - The compound-key field name, or `undefined` for scalar keys
 * @param scope - Whether `client` is the root client or a transaction client
 * @param conditionalPath - The conditional-write strategy chosen for the connector
 * @param transactionTimeout - The root client's short-transaction timeout
 * @param relationModeRefusal - Why conditional writes throw `UnsupportedRelationModeError`, if they do
 * @returns A data source bound to the Prisma model
 * @internal
 */
function createPrismaDataSourceInner(
  client: PrismaClient,
  entity: string,
  provider?: PrismaSqlProvider,
  keyColumns: readonly string[] = ['id'],
  compoundKeyField?: string,
  scope: 'root' | 'transaction' = 'root',
  conditionalPath: 'single' | 'count' = conditionalPathFor(provider),
  transactionTimeout = 30_000,
  relationModeRefusal: RelationModeRefusal = undefined,
): DataSource {
  // Resolve delegate: 'User' → client.user (the ONE rule, via
  // `prismaDelegateKey`, shared with `PrismaAdapter.entityKey`).
  const delegateKey = prismaDelegateKey(entity);
  const delegate = (client as unknown as Record<string, ModelDelegate>)[delegateKey];
  if (!delegate) {
    throw new Error(
      `Prisma client has no model '${entity}' (delegate accessed as '${delegateKey}'); ` +
        `ensure a model ${entity} exists in schema.prisma and \`prisma generate\` was run.`,
    );
  }

  // An accepted key column (equal to the addressed key, compared as a string)
  // is removed after the check: it changes nothing, and Prisma type-checks
  // `data` against the model, so `{ id: 5 }` on a `String @id` would be
  // refused even though the key is unchanged.
  const withoutKeyColumns = (
    id: EntityKey,
    data: Partial<Record<string, unknown>>,
  ): Partial<Record<string, unknown>> => {
    const payload = { ...data };
    assertPrimaryKeyUnchanged(entity, keyColumns, id, payload);
    for (const column of keyColumns) delete payload[column];
    return payload;
  };

  const assertPreconditionFields = (where: Readonly<Record<string, string | number>>): void => {
    if (
      Object.keys(where).some(
        (field) =>
          field === 'AND' || field === 'OR' || field === 'NOT' || field === compoundKeyField,
      )
    ) {
      throw new UnsupportedQueryFeatureError(
        'write-precondition',
        'prisma',
        'Prisma write preconditions may not name operators or the compound-key field.',
      );
    }
  };

  const countedWrite = async (
    operation: 'updateWhere' | 'deleteWhere',
    id: EntityKey,
    where: Readonly<Record<string, string | number>>,
    data?: Record<string, unknown>,
  ): Promise<Record<string, unknown> | null | boolean> => {
    const values = keyValues(id, keyColumns, `${operation} on '${entity}'`);
    const columnsWhere = Object.fromEntries(
      keyColumns.map((column, index) => [column, values[index]]),
    );
    const args = { where: { ...columnsWhere, AND: [where] } };
    // Built from the SAME values the write filter uses, read from the key once:
    // a caller that changes its key object while the write is in flight, or a
    // getter that answers differently on a second read, cannot make the
    // read-back address a different row than the one the write matched.
    const readBack =
      compoundKeyField === undefined
        ? { [keyColumns[0]]: values[0] }
        : { [compoundKeyField]: columnsWhere };
    const run = async (tx: PrismaClient): Promise<Record<string, unknown> | null | boolean> => {
      const model = (tx as unknown as Record<string, ModelDelegate>)[delegateKey]!;
      const { count } =
        operation === 'updateWhere'
          ? await model.updateMany({ ...args, data: data! })
          : await model.deleteMany(args);
      if (count > 1) {
        throw new Error(
          `Prisma ${operation} on '${entity}' matched ${count} rows for one key; keyColumns do not name the table's key`,
        );
      }
      if (operation === 'deleteWhere') return count === 1;
      if (count === 0) return null;
      return await model.findUnique({ where: readBack });
    };
    return scope === 'transaction'
      ? await run(client)
      : await client.$transaction(run, { maxWait: 2000, timeout: transactionTimeout });
  };

  return {
    [KEY_COLUMNS]: keyColumns,
    async findById(id) {
      if (typeof id === 'object' && compoundKeyField === undefined) {
        throw new UnsupportedQueryFeatureError(
          'composite-key',
          'prisma',
          `composite-key: PrismaAdapter.findById (adapter 'prisma') requires a composite key configuration; got ${typeof id}. ` +
            `Pass entities.\`${entity}\`.compositeKeyName and entities.\`${entity}\`.keyColumns via PrismaAdapterOptions to enable.`,
        );
      }
      return await delegate.findUnique({
        where: buildKeyWhere(id, entity, keyColumns, compoundKeyField, 'findById'),
      });
    },

    findAll: (query) => {
      return delegate.findMany(
        buildFindManyArgs(
          prismaWhere(query.where, query.filter, provider),
          query.orderBy,
          query.limit,
          query.offset,
          query.select,
        ),
      );
    },

    findPage: (query) => findPrismaPage(delegate, query, entity, provider, keyColumns),

    create: (data) => delegate.create({ data }),

    async update(id, data) {
      data = withoutKeyColumns(id, data);
      if (typeof id === 'object' && compoundKeyField === undefined) {
        throw new UnsupportedQueryFeatureError(
          'composite-key',
          'prisma',
          `composite-key: PrismaAdapter.update (adapter 'prisma') requires a composite key configuration; got ${typeof id}. ` +
            `Pass entities.\`${entity}\`.compositeKeyName and entities.\`${entity}\`.keyColumns via PrismaAdapterOptions to enable.`,
        );
      }
      const where = buildKeyWhere(id, entity, keyColumns, compoundKeyField, 'update');
      return await delegate.update({ where, data }).catch(async (err: unknown) => {
        // Prisma raises P2025 for a missing related row in a nested write too,
        // so only a second read says which row was missing. When that read
        // fails, Prisma's own error stands.
        if ((err as { code?: string } | null)?.code !== 'P2025') throw err;
        const missing = await delegate.findUnique({ where }).then(
          (row) => row === null,
          () => false,
        );
        throw missing
          ? new EntityNotFoundError(`The '${entity}' record does not exist.`, { entity })
          : err;
      });
    },

    async delete(id) {
      if (typeof id === 'object' && compoundKeyField === undefined) {
        throw new UnsupportedQueryFeatureError(
          'composite-key',
          'prisma',
          `composite-key: PrismaAdapter.delete (adapter 'prisma') requires a composite key configuration; got ${typeof id}. ` +
            `Pass entities.\`${entity}\`.compositeKeyName and entities.\`${entity}\`.keyColumns via PrismaAdapterOptions to enable.`,
        );
      }
      try {
        await delegate.delete({
          where: buildKeyWhere(id, entity, keyColumns, compoundKeyField, 'delete'),
        });
        return true;
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (code === 'P2025') {
          return false;
        }
        throw err;
      }
    },

    async updateWhere(id, where, data) {
      if (relationModeRefusal !== undefined)
        throw new UnsupportedRelationModeError(
          'updateWhere',
          entity,
          provider,
          relationModeRefusal,
        );
      const checked = checkWritePrecondition(where, data);
      if (!checked.ok) {
        throw new UnsupportedQueryFeatureError('write-precondition', 'prisma', checked.problem);
      }
      where = checked.where;
      data = withoutKeyColumns(id, checked.data);
      assertPreconditionFields(where);
      try {
        if (conditionalPath === 'count') {
          return (await countedWrite('updateWhere', id, where, data)) as Record<
            string,
            unknown
          > | null;
        }
        return await delegate.update({
          where: {
            ...buildKeyWhere(id, entity, keyColumns, compoundKeyField, 'updateWhere'),
            AND: [where],
          },
          data,
        });
      } catch (error) {
        if ((error as { code?: string } | null)?.code === 'P2025') return null;
        // A direct call bypasses the service classifier; Prisma's message
        // renders the whole query, so the refusal is named here too.
        throw refusalErrorOf(error, entity) ?? error;
      }
    },
    async deleteWhere(id, where) {
      if (relationModeRefusal !== undefined)
        throw new UnsupportedRelationModeError(
          'deleteWhere',
          entity,
          provider,
          relationModeRefusal,
        );
      const checked = checkWritePrecondition(where);
      if (!checked.ok) {
        throw new UnsupportedQueryFeatureError('write-precondition', 'prisma', checked.problem);
      }
      where = checked.where;
      assertPreconditionFields(where);
      try {
        if (conditionalPath === 'count')
          return (await countedWrite('deleteWhere', id, where)) as boolean;
        await delegate.delete({
          where: {
            ...buildKeyWhere(id, entity, keyColumns, compoundKeyField, 'deleteWhere'),
            AND: [where],
          },
        });
        return true;
      } catch (error) {
        if ((error as { code?: string } | null)?.code === 'P2025') return false;
        throw refusalErrorOf(error, entity) ?? error;
      }
    },
    count: (where, filter) => {
      const predicate = prismaWhere(where, filter, provider);
      return delegate.count(predicate === undefined ? {} : { where: predicate });
    },
  };
}

function prismaWhere(
  where: Record<string, unknown>,
  filter?: FilterExpression,
  provider?: PrismaSqlProvider,
): Record<string, unknown> | undefined {
  const equality = Object.keys(where).length === 0 ? undefined : where;
  if (filter === undefined) return equality;
  const expression = prismaFilter(filter, provider);
  if (equality === undefined) return expression;
  return { AND: [equality, expression] };
}

/**
 * The connectors whose JSON path filters this adapter emits, and the path form
 * each one takes.
 *
 * PostgreSQL-family connectors take the path as a **string array**; MySQL
 * requires the `$.a.b` **string** form. Every other connector is absent on
 * purpose: SQLite and SQL Server have no JSON path filter in Prisma's query
 * API, and the `'mongodb'` arm is unreachable on Prisma v7 (M78). A nested
 * path on those is refused by name rather than emitted in a form the connector
 * will reject at execution time.
 */
const JSON_PATH_FORM: Readonly<Record<string, 'array' | 'string'>> = {
  postgresql: 'array',
  postgres: 'array',
  cockroachdb: 'array',
  mysql: 'string',
};

/**
 * Build a Prisma JSON path filter.
 *
 * The operator names are Prisma's own, not the portable ones, and the mapping
 * was measured against a live PostgreSQL 16 with a generated Prisma 7.10
 * client rather than read from documentation:
 *
 * - `eq` → `equals`, and `gt`/`gte`/`lt`/`lte` keep their names — all verified.
 * - `contains` → **`string_contains`**. Passing the portable name straight
 *   through is REJECTED by Prisma; `contains` is not a JSON path operator.
 * - `in` has **no JSON path form at all** (also rejected), so it is expanded
 *   into an `OR` of `equals` legs — which is what it means.
 *
 * @param field - The full field path, first segment the column
 * @param operator - The portable operator
 * @param value - The comparison value
 * @param provider - The resolved connector, or `undefined` when unknown
 * @returns The Prisma `where` fragment
 * @throws {UnsupportedQueryFeatureError} When the connector has no JSON path filter
 */
function pathOperator(
  field: readonly string[],
  operator: string,
  value: unknown,
  provider: PrismaSqlProvider | undefined,
): Record<string, unknown> {
  const form = provider === undefined ? undefined : JSON_PATH_FORM[provider];
  if (form === undefined) {
    throw new UnsupportedQueryFeatureError(
      'nested-path',
      'prisma',
      `Nested filter path '${field.join('.')}' is not expressible on connector ` +
        `'${provider ?? 'unknown'}'. Prisma offers JSON path filters on ` +
        'PostgreSQL, CockroachDB and MySQL only; pass `provider` if the ' +
        'connector could not be determined.',
    );
  }
  const root = field[0];
  const segments = field.slice(1);
  const path = form === 'array' ? segments : jsonPathString(segments);

  // `in` is not a JSON path operator on any connector — expanded to the OR of
  // equality legs it denotes. An empty list matches nothing, and a `null`
  // member becomes its own `equals` leg.
  if (operator === 'in') {
    const members = value as readonly unknown[];
    if (members.length === 0) {
      return { AND: [{ [root]: { path, equals: '' } }, { NOT: { [root]: { path, equals: '' } } }] };
    }
    const legs = members.map((member) => ({ [root]: { path, equals: member } }));
    return legs.length === 1 ? legs[0] : { OR: legs };
  }
  return { [root]: { path, [operator]: value } };
}

function prismaFilter(
  filter: FilterExpression,
  provider?: PrismaSqlProvider,
): Record<string, unknown> {
  if (filter.type !== 'comparison') {
    return filter.type === 'and'
      ? { AND: filter.filters.map((f) => prismaFilter(f, provider)) }
      : { OR: filter.filters.map((f) => prismaFilter(f, provider)) };
  }
  const field = Array.isArray(filter.field) ? filter.field : [filter.field];
  switch (filter.operator) {
    case 'eq':
      return field.length === 1
        ? { [field[0]]: filter.value }
        : pathOperator(field, 'equals', filter.value, provider);
    case 'contains':
      return field.length === 1
        ? { [field[0]]: { contains: prismaContainsValue(filter.value, provider) } }
        : pathOperator(
            field,
            'string_contains',
            prismaContainsValue(filter.value, provider),
            provider,
          );
    case 'gt':
      return field.length === 1
        ? { [field[0]]: { gt: filter.value } }
        : pathOperator(field, 'gt', filter.value, provider);
    case 'gte':
      return field.length === 1
        ? { [field[0]]: { gte: filter.value } }
        : pathOperator(field, 'gte', filter.value, provider);
    case 'lt':
      return field.length === 1
        ? { [field[0]]: { lt: filter.value } }
        : pathOperator(field, 'lt', filter.value, provider);
    case 'lte':
      return field.length === 1
        ? { [field[0]]: { lte: filter.value } }
        : pathOperator(field, 'lte', filter.value, provider);
    case 'in': {
      const nonNullValues = filter.value.filter((value) => value !== null);
      if (field.length === 1) {
        if (!filter.value.includes(null)) {
          return { [field[0]]: { in: nonNullValues } };
        }
        if (nonNullValues.length === 0) {
          return { [field[0]]: null };
        }
        return {
          OR: [{ [field[0]]: null }, { [field[0]]: { in: nonNullValues } }],
        };
      }
      // Multi-segment path: build the OR-based null/in predicate under the path object.
      const pathEq = pathOperator(field, 'equals', null, provider);
      if (!filter.value.includes(null)) {
        return pathOperator(field, 'in', nonNullValues, provider);
      }
      if (nonNullValues.length === 0) {
        return pathEq;
      }
      return {
        OR: [pathEq, pathOperator(field, 'in', nonNullValues, provider)],
      };
    }
  }
}

/**
 * Translate a `contains` filter value for Prisma, honouring the connector.
 *
 * - Escaping connectors (`postgresql`, `postgres`, `mysql`, `sqlserver`,
 *   `cockroachdb`): escape `\`, `%` and `_` so the value is a literal
 *   substring. Their `LIKE` defaults the escape character to backslash, so the
 *   escaping is effective without an `ESCAPE` clause.
 * - Passthrough connectors (`mongodb`): return the value unchanged. `contains`
 *   compiles to a `$regex` match there, so `%` and `_` are already literal and
 *   escaping them would search for a backslash the data does not contain.
 * - `sqlite`: **refuse**. Prisma emits no `ESCAPE` clause and SQLite defines
 *   no default escape character, so a literal `contains` is not expressible
 *   through Prisma's filter API there. Returning wrong rows quietly is the
 *   defect; returning a named error is the repair.
 * - Connector not determined: refuse, naming the `provider` option as the fix.
 *
 * The refusal is at translation time, not at `connect()`: an application that
 * never uses `contains` must not be blocked from starting because its
 * connector could not be identified.
 *
 * @param value - The raw search value
 * @param provider - The resolved connector, or `undefined` when undetermined
 * @returns The (escaped) value to pass to Prisma's `contains`
 * @throws {UnsupportedFilterOperatorError} When the connector is `sqlite` or
 *   could not be determined
 */
function prismaContainsValue(value: string, provider: PrismaSqlProvider | undefined): string {
  if (provider === 'sqlite') {
    throw new UnsupportedFilterOperatorError(
      'contains',
      'sqlite',
      "The 'contains' filter operator is not supported by the Prisma adapter on SQLite: " +
        'Prisma emits no ESCAPE clause and SQLite defines no default escape character, so a ' +
        "literal substring match is not expressible through Prisma's filter API there. Use a raw " +
        "query, or the memory/drizzle adapter (both honour 'contains' as a literal substring).",
    );
  }
  if (provider === undefined) {
    throw new UnsupportedFilterOperatorError(
      'contains',
      undefined,
      "The 'contains' filter operator requires a known Prisma connector, and it could not be " +
        "determined. Pass `provider` (e.g. `provider: 'postgresql'`) in the database adapter " +
        "options so the adapter knows how to translate 'contains'.",
    );
  }
  // Not `LIKE`-based: the value is already a literal substring, so escaping it
  // would be the wrong answer rather than a safer one.
  if (PASSTHROUGH_PROVIDERS.has(provider)) {
    return value;
  }
  // Every remaining recognised connector defaults its LIKE escape character to
  // backslash, so the escaping is effective.
  if (!ESCAPING_PROVIDERS.has(provider)) {
    // Defensive: an unrecognised provider that slipped through detection.
    throw new UnsupportedFilterOperatorError(
      'contains',
      provider,
      `The 'contains' filter operator is not supported by the Prisma adapter on connector ` +
        `'${provider}'.`,
    );
  }
  return escapeLikePattern(value);
}
