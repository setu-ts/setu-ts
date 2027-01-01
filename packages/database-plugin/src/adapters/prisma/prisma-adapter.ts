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

import { renderDiagnosticName } from '../../errors/diagnostic-name.ts';
import { FIELD_FOR_COLUMN, type FieldForColumn } from '../drizzle/field-for-column.ts';
import { OWN_COLUMNS_ONLY } from '../../query/field-names.ts';
import {
  checkValueCount,
  checkedSource,
  checkExpandedPathLists,
  PRISMA_RESERVED_NAME,
  isWellFormedText,
} from '../../query/query-input.ts';
import { KEY_COLUMNS } from '../../encryption/key-columns.ts';
import {
  dataForm,
  DECIMAL_TEXT,
  planCacheWarning,
  staysInPlan,
  hasFourDigitYear,
  valueForm,
} from './prisma-forms.ts';
import { inlineSchemaOf, plainSchemaOf } from './prisma-schema.ts';
import {
  assertPrimaryKeyUnchanged,
  InvalidCursorError,
  EntityNotFoundError,
  InvalidFieldValueError,
  UnknownPayloadFieldError,
} from '@setu-ts/common';

import type {
  DatabaseAdapterOptions,
  PrismaAdapterOptions,
  PrismaSqlProvider,
} from '../../interfaces/index.ts';
import type {
  CursorPayload,
  KeysetClause,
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
  assertCursorKinds,
  checkWritePrecondition,
  decodeCursor,
  encodeCursor,
  keysetAfter,
  mintNextCursor,
  resolveKeysetSort,
  sortFingerprint,
} from '@setu-ts/common';
import {
  CALL_CONTEXT,
  type CallContextConsumer,
  transactionOutcome,
} from '../../query/transaction-outcome.ts';
import { endsMysqlTransaction, isValueTypeRefusal } from '../../errors/classify.ts';
import { refusalErrorOf } from '../../errors/refusal.ts';
import { DATABASE_PROBE_ERROR } from '../../health/database-capacity.ts';
import type { IDataSource } from '@setu-ts/common';
import {
  InvalidQueryError,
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
  const schema = inlineSchemaOf(client);
  if (schema === undefined) return undefined;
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
 * The line of the schema that declares `field` of `model`, without comments and
 * the text in quotes, or `undefined` when the schema shows none.
 */
function fieldLineOf(client: unknown, model: unknown, field: string): string | undefined {
  if (typeof model !== 'string') return undefined;
  const schema = plainSchemaOf(client);
  let open = false;
  for (const line of schema?.split('\n') ?? []) {
    if (!open) open = /^\s*(?:model|view)\s+(\w+)\s*\{/.exec(line)?.[1] === model;
    else if (/^\s*\}/.test(line)) return undefined;
    else if (/^\s*(\w+)\s+\w/.exec(line)?.[1] === field) return line;
  }
  return undefined;
}

/**
 * Whether the schema declares `field` of `model` as `Json[]`. Prisma's own field
 * references name the type `Json` for a list too.
 */
function isJsonList(client: unknown, model: unknown, field: string): boolean {
  return /^\s*\w+\s+Json\s*\[/.test(fieldLineOf(client, model, field) ?? '');
}

/** The type of a column, such as `Timestamp` with 0 decimals, as far as the schema shows it. */
interface IColumnType {
  readonly name?: string;
  readonly decimals?: number;
}

/** The column types read so far, per configuration of a client: its transactions share it. */
const COLUMN_TYPES = new WeakMap<object, Map<string, IColumnType>>();

/** The column type `field` of `model` declares. The schema is read once for each column. */
function columnTypeOf(client: unknown, model: unknown, field: string): IColumnType {
  const config = (client as { _engineConfig?: unknown } | null | undefined)?._engineConfig;
  if (typeof config !== 'object' || config === null) return {};
  let types = COLUMN_TYPES.get(config);
  if (types === undefined) COLUMN_TYPES.set(config, (types = new Map()));
  const column = `${String(model)}.${field}`;
  let type = types.get(column);
  if (type === undefined) types.set(column, (type = declaredType(client, model, field)));
  return type;
}

/** The column type the schema shows for `field` of `model`. */
function declaredType(client: unknown, model: unknown, field: string): IColumnType {
  const [, name, decimals] =
    /@\w+\.(\w+)(?:\s*\(\s*(\d+)\s*\))?/.exec(fieldLineOf(client, model, field) ?? '') ?? [];
  if (name === undefined) return {};
  return decimals === undefined ? { name } : { name, decimals: Number(decimals) };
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
  /** Prisma's field references, by field name. */
  readonly fields?: PrismaFields;
  findFirst(args: {
    where: Record<string, unknown>;
    select: Record<string, true>;
  }): Promise<Record<string, unknown> | null>;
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
    cursor?: Record<string, unknown>;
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
  private readonly _pagingNullability = new Map<string, boolean>();
  private _conditionalPath: 'single' | 'count' = 'count';
  /** Set at `connect()` when the count path refuses conditional writes. */
  private _relationModeRefusal: RelationModeRefusal;
  private readonly _warn: ((message: string) => void) | undefined;
  private _relationModeWarned = false;
  private _planCacheWarned = false;
  /** The error the last liveness probe answered `false` for, kept for the plugin's log. */
  private _lastProbeError: unknown = undefined;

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
    if (options != null && 'transactionTimeout' in Object(options)) {
      throw new TypeError(
        "PrismaAdapter: 'transactionTimeout' was renamed to 'transactionTimeoutMs'.",
      );
    }
    this._warn = warn;
    const entities = (options as PrismaAdapterOptions | undefined)?.entities ?? {};
    for (const [entity, key] of Object.entries(entities)) {
      if (key.compositeKeyName !== undefined && (key.keyColumns?.length ?? 0) === 0) {
        throw new UnsupportedQueryFeatureError(
          'composite-key',
          'prisma',
          `Prisma entity '${entity}' names compositeKeyName ${renderDiagnosticName(key.compositeKeyName)} without ` +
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
    (this as unknown as Record<symbol, unknown>)[DATABASE_PROBE_ERROR] = () => this._lastProbeError;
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
    const planCache = this._planCacheWarned ? undefined : planCacheWarning(this._client);
    if (planCache !== undefined) {
      this._planCacheWarned = true;
      this._warn?.(planCache);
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
   * be passed through `options.transactionTimeoutMs`.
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
    const pagingNullability = this._pagingNullability;
    const conditionalPath = this._conditionalPath;
    const relationModeRefusal = this._relationModeRefusal;
    const transactionTimeoutMs = this._options?.transactionTimeoutMs ?? 30_000;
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
        timeout: this._options?.transactionTimeoutMs ?? 30_000,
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

    const checkAborted =
      provider === undefined ||
      provider === 'postgresql' ||
      provider === 'postgres' ||
      provider === 'cockroachdb';
    const outcome = transactionOutcome(
      checkAborted ? () => tx.$queryRawUnsafe('select 1') : undefined,
      async () => {
        hold.resolve();
        await outer;
      },
      async () => {
        hold.reject(rollbackSentinel);
        try {
          await outer;
        } catch (err) {
          if (err !== rollbackSentinel) throw err;
        }
      },
      provider === undefined || provider === 'mysql' ? endsMysqlTransaction : undefined,
    );

    const handle: IAdapterTransaction & CallContextConsumer = {
      createDataSource: (entity: string) =>
        outcome.observe(
          createPrismaDataSourceInner(
            tx,
            entity,
            provider,
            entities?.[entity]?.keyColumns ?? ['id'],
            entities?.[entity]?.compositeKeyName,
            'transaction',
            conditionalPath,
            transactionTimeoutMs,
            relationModeRefusal,
            pagingNullability,
          ),
        ),
      commit: outcome.commit,
      rollback: outcome.rollback,
      [CALL_CONTEXT]: outcome[CALL_CONTEXT],
    };
    return handle;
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
      this._lastProbeError = undefined;
      return true;
    } catch (error) {
      this._lastProbeError = error;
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
  createDataSource(entity: string): IDataSource {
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
      this._options?.transactionTimeoutMs ?? 30_000,
      this._relationModeRefusal,
      this._pagingNullability,
    );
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
   * Whether the generated client has this model.
   *
   * @param entity - The entity name passed to `getRepository()`
   * @returns `true` for a model of the client; `false` before `connect()`
   * @since 0.15.0
   */
  hasEntity(entity: string): boolean {
    const client = this._client as unknown as Record<string, unknown> | null;
    // A model is an object with queries; `$connect` or `toString` is none.
    const delegate = client?.[prismaDelegateKey(entity)] as Partial<ModelDelegate> | undefined;
    return typeof delegate === 'object' && typeof delegate?.findMany === 'function';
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
 * @param fields - The model's field references, to know an `Int` or `Decimal` column
 * @returns The `where` argument for `findUnique`/`update`/`delete`
 * @throws {Error} When the key shape does not match the resolved columns
 */
function buildKeyWhere(
  id: EntityKey,
  entity: string,
  columns: readonly string[],
  compoundKeyField: string | undefined,
  operation: string,
  fields: PrismaFields | undefined,
): Record<string, unknown> {
  const values = keyValues(id, columns, `${operation} on '${entity}'`).map((value, index) =>
    conditionValue(entity, fields, columns[index], value),
  );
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
 * The largest `take` and `skip` Prisma keeps whole; it stores both in 32 bits. A
 * larger offset skips this many rows, so it finds nothing unless more rows match.
 */
const PRISMA_MAX_ROWS = 2_147_483_647;

/**
 * Translate a normalized query into a Prisma `findMany` argument object.
 *
 * The ONE argument builder behind both entry points — {@linkcode IDataSource.findAll}
 * and {@linkcode IDataSource.findPage} — so the two cannot drift about how a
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
    args.take = Math.min(limit, PRISMA_MAX_ROWS);
  }
  if (offset > 0) {
    args.skip = Math.min(offset, PRISMA_MAX_ROWS);
  }
  if (select.length > 0) {
    args.select = {} as Record<string, unknown>;
    for (const field of select) {
      (args.select as Record<string, unknown>)[field] = true;
    }
  }
  return args;
}

type PrismaWhere = Record<string, unknown>;
type PrismaSort = ReadonlyArray<readonly [string, OrderDirection]>;
type PrismaNullability = Map<string, boolean>;

interface IPrismaPageCursor {
  readonly payload: CursorPayload;
  readonly inexactPosition: number;
  readonly key: PrismaWhere;
  readonly successor?: PrismaWhere;
}

interface IPrismaPaging {
  readonly delegate: ModelDelegate;
  readonly entity: string;
  readonly provider: PrismaSqlProvider | undefined;
  readonly keyColumns: readonly string[];
  readonly compoundKeyField: string | undefined;
  readonly nullability: PrismaNullability;
}

function cursorKey(fields: readonly string[], values: readonly unknown[]): PrismaWhere {
  return Object.fromEntries(fields.map((field, index) => [field, values[index]]));
}

function sameCursorValue(a: unknown, b: unknown): boolean {
  return a instanceof Date && b instanceof Date ? a.getTime() === b.getTime() : a === b;
}

/** Prisma sends neither broken Unicode text nor a time outside the years 0 to 9999. */
function isPrismaCursorValue(value: unknown): boolean {
  if (typeof value === 'string') return isWellFormedText(value);
  return !(value instanceof Date) || /^\d{4}-/.test(value.toISOString());
}

const PRISMA_PRECISION_SUFFIX = '|precision:';

function decodePrismaPage(
  token: string,
  orderBy: Record<string, OrderDirection>,
  fields: PrismaSort,
  fingerprint: string,
  keyColumns: readonly string[],
  types: PrismaFields | undefined,
): IPrismaPageCursor {
  const payload = decodeCursor(token);
  const prefix = fingerprint + PRISMA_PRECISION_SUFFIX;
  if (payload === null || !payload.sortFingerprint.startsWith(prefix)) {
    throw new InvalidCursorError('Prisma cursor fingerprint or precision metadata mismatch.');
  }
  const suffix = payload.sortFingerprint.slice(prefix.length);
  const exact = suffix === 'exact';
  const inexactPosition = exact ? -1 : Number(suffix);
  if (
    !exact &&
    (!Number.isSafeInteger(inexactPosition) ||
      inexactPosition < 0 ||
      String(inexactPosition) !== suffix)
  ) {
    throw new InvalidCursorError('Malformed Prisma cursor precision metadata.');
  }
  const inexact = fields[inexactPosition];
  if (
    payload.orderedValues.length !== Object.keys(orderBy).length ||
    payload.keyValues.length !== keyColumns.length * (exact ? 1 : 2) ||
    (!exact &&
      (inexact === undefined ||
        keyColumns.includes(inexact[0]) ||
        !(payload.orderedValues[inexactPosition] instanceof Date)))
  ) {
    throw new InvalidCursorError('Prisma cursor key or precision shape mismatch.');
  }
  assertCursorKinds(payload, orderBy, keyColumns, {
    nullable: () => true,
    scalar: (field, value) => {
      const type = types?.[field]?.typeName;
      return type === undefined || (type === 'Boolean') === (typeof value === 'boolean');
    },
  });
  const ordered = Object.keys(orderBy);
  if (
    ![...payload.orderedValues, ...payload.keyValues].every(isPrismaCursorValue) ||
    payload.orderedValues.some(
      (value, index) => misfitOf(types, ordered[index], value) !== undefined,
    ) ||
    payload.keyValues.some(
      (value, index) => misfitOf(types, keyColumns[index % keyColumns.length], value) !== undefined,
    )
  )
    throw new InvalidCursorError('Prisma cannot send a value of this cursor.');

  const key = cursorKey(keyColumns, payload.keyValues);
  if (
    ordered.some(
      (field, index) =>
        keyColumns.includes(field) && !sameCursorValue(payload.orderedValues[index], key[field]),
    )
  ) {
    throw new InvalidCursorError('Prisma cursor sorts by inconsistent key values.');
  }
  return exact
    ? { payload, inexactPosition, key }
    : {
        payload,
        inexactPosition,
        key,
        successor: cursorKey(keyColumns, payload.keyValues.slice(keyColumns.length)),
      };
}

/**
 * Whether a sort field takes null. Only the answer is kept: the probe itself
 * runs on one page's client, which may be a transaction that ends. An answer is
 * kept only for a field the model has.
 */
async function prismaNullable(paging: IPrismaPaging, field: string): Promise<boolean> {
  const cacheKey = JSON.stringify([paging.entity, field]);
  const known = paging.nullability.get(cacheKey);
  if (known !== undefined) return known;
  let nullable = true;
  try {
    await paging.delegate.findMany({ where: { [field]: null }, take: 0 });
  } catch (error) {
    if (!(error instanceof Error && error.name === 'PrismaClientValidationError')) throw error;
    nullable = false;
    // Prisma refuses the probe alike for a required field and an unknown one.
    if (!(await prismaHasField(paging, field))) return false;
  }
  paging.nullability.set(cacheKey, nullable);
  return nullable;
}

async function prismaHasField(paging: IPrismaPaging, field: string): Promise<boolean> {
  try {
    await paging.delegate.findMany({ select: { [field]: true }, take: 0 });
    return true;
  } catch (error) {
    if (!(error instanceof Error && error.name === 'PrismaClientValidationError')) throw error;
    return false;
  }
}

function requirePrismaNullOrder(paging: IPrismaPaging): void {
  if (paging.provider === undefined) {
    throw new UnsupportedQueryFeatureError(
      'cursor-pagination',
      'prisma',
      'Set provider to page over a nullable Prisma sort column.',
    );
  }
}

function nextMillisecond(value: Date): Date {
  return new Date(value.getTime() + 1);
}

function matchKey(row: Record<string, unknown> | undefined, key: PrismaWhere): boolean {
  return (
    row !== undefined &&
    Object.entries(key).every(([field, value]) => sameCursorValue(row[field], value))
  );
}

function prismaPageClause(clause: KeysetClause): PrismaWhere {
  switch (clause.op) {
    case 'is-null':
      return { [clause.field]: null };
    case 'not-null':
      return { [clause.field]: { not: null } };
    case 'is-missing':
      throw new InvalidCursorError('Prisma sort columns cannot be missing.');
    case 'eq':
      return { [clause.field]: clause.value };
    default:
      return { [clause.field]: { [clause.op]: clause.value } };
  }
}

async function cursorQuery<T>(query: () => Promise<T>): Promise<T> {
  try {
    return await query();
  } catch (error) {
    // drops-cause: Prisma's validation message renders the query's values.
    if (isValueTypeRefusal(error)) throw new InvalidCursorError('Cursor value rejected by Prisma.');
    throw error;
  }
}

async function readPrismaContinuation(
  paging: IPrismaPaging,
  cursor: IPrismaPageCursor,
  query: NormalizedQuery,
  fields: PrismaSort,
  orderBy: Record<string, OrderDirection>,
  base: PrismaWhere,
  select: readonly string[],
): Promise<Record<string, unknown>[]> {
  const { delegate, keyColumns } = paging;
  const { payload, inexactPosition, key, successor } = cursor;
  // CockroachDB sorts nulls first ascending, unlike PostgreSQL.
  const nulls =
    paging.provider === 'postgresql' || paging.provider === 'postgres' ? 'highest' : 'lowest';
  const nonKeySort = fields.filter(([field]) => !keyColumns.includes(field));
  const orderedValues = new Map(
    Object.keys(query.orderBy).map((field, index) => [field, payload.orderedValues[index]]),
  );
  for (const [field] of nonKeySort) {
    const value = orderedValues.get(field);
    if (value === null || paging.provider === undefined) {
      const nullable = await prismaNullable(paging, field);
      if (nullable) requirePrismaNullOrder(paging);
      else if (value === null)
        throw new InvalidCursorError('Prisma cursor contains null for a required field.');
    }
  }

  const limit = query.limit > 0 ? query.limit + 1 : query.limit;
  if (successor !== undefined) {
    const [field] = fields[inexactPosition];
    const value = payload.orderedValues[inexactPosition] as Date;
    const end = nextMillisecond(value);
    if (!Number.isFinite(end.getTime()))
      throw new InvalidCursorError('Prisma cursor time window is out of range.');
    const pins = cursorKey(
      fields.slice(0, inexactPosition).map(([name]) => name),
      payload.orderedValues,
    );
    const conflict = await cursorQuery(() =>
      delegate.findFirst({
        where: { AND: [base, pins, { [field]: { gte: value, lt: end } }, { NOT: key }] },
        select: { [keyColumns[0]]: true },
      }),
    );
    if (conflict !== null) {
      const compound = paging.compoundKeyField;
      if (keyColumns.length > 1 && compound === undefined) {
        throw new InvalidCursorError('Set compositeKeyName to resume this Prisma cursor.');
      }
      const nativeCursor = compound === undefined ? key : { [compound]: key };
      const rows = await cursorQuery(() =>
        delegate.findMany({
          ...buildFindManyArgs(base, orderBy, limit > 0 ? limit + 1 : limit, 0, select),
          cursor: nativeCursor,
        }),
      );
      if (!matchKey(rows[0], key) || !matchKey(rows[1], successor))
        throw new InvalidCursorError(
          'The Prisma cursor row and its successor are no longer adjacent.',
        );
      return rows.slice(1, limit > 0 ? limit + 1 : undefined);
    }
  }

  // An inexact anchor with an empty window needs only the legs through
  // its first inexact field. Earlier legs still use their own null order.
  const nullable = new Set<string>();
  const prefixLength = inexactPosition < 0 ? fields.length : inexactPosition + 1;
  for (const [field, direction] of fields.slice(0, prefixLength)) {
    if (
      !keyColumns.includes(field) &&
      (nulls === 'highest') === (direction === 'asc') &&
      orderedValues.get(field) !== null &&
      (await prismaNullable(paging, field))
    ) {
      nullable.add(field);
    }
  }
  const legs = keysetAfter(payload, query.orderBy, keyColumns, {
    nulls,
    nullable: (field) => nullable.has(field) || orderedValues.get(field) === null,
  }).filter((leg) => leg.length <= prefixLength);
  if (legs.length === 0) return [];
  const keyset = {
    OR: legs.map((leg) => {
      const terms = leg.map(prismaPageClause);
      return terms.length === 1 ? terms[0] : { AND: terms };
    }),
  };
  const predicates = [
    ...(Object.keys(base).length === 0 ? [] : [base]),
    keyset,
    ...(successor === undefined ? [] : [{ NOT: key }]),
  ];
  const where = predicates.length === 1 ? keyset : { AND: predicates };
  return cursorQuery(() => delegate.findMany(buildFindManyArgs(where, orderBy, limit, 0, select)));
}

function refusePrismaTimeKey(field: string): UnsupportedQueryFeatureError {
  return new UnsupportedQueryFeatureError(
    'cursor-pagination',
    'prisma',
    `Key column ${renderDiagnosticName(field)} stores times finer than a millisecond, which Prisma cannot read. ` +
      'Use a millisecond column (@db.Timestamptz(3) or @db.DateTime(3)) or another key.',
  );
}

async function checkPrismaTimeKeys(paging: IPrismaPaging, key: PrismaWhere): Promise<void> {
  const entries = Object.entries(key);
  for (const [field, value] of entries) {
    if (!(value instanceof Date)) continue;
    const end = nextMillisecond(value);
    if (!Number.isFinite(end.getTime())) throw refusePrismaTimeKey(field);
    const others = Object.fromEntries(
      entries
        .filter(([name]) => name !== field)
        .map(([name, part]) => [
          name,
          part instanceof Date ? { gte: part, lt: nextMillisecond(part) } : part,
        ]),
    );
    const hit = await paging.delegate.findFirst({
      where: { AND: [others, { [field]: { gt: value, lt: end } }] },
      select: { [field]: true },
    });
    if (hit !== null) throw refusePrismaTimeKey(field);
  }
}

async function mintPrismaPage(
  paging: IPrismaPaging,
  orderBy: Record<string, OrderDirection>,
  fingerprint: string,
  anchor: Record<string, unknown>,
  next: Record<string, unknown>,
): Promise<string> {
  const { delegate, keyColumns } = paging;
  // Reuse the codec's stored-value checks before using values in a probe.
  const payload = decodeCursor(mintNextCursor([anchor], orderBy, keyColumns, fingerprint, true)!)!;
  const key = cursorKey(keyColumns, payload.keyValues);
  await checkPrismaTimeKeys(paging, key);

  const ordered = Object.keys(orderBy);
  if (paging.provider === undefined) {
    for (const [index, field] of ordered.entries()) {
      if (
        !keyColumns.includes(field) &&
        (payload.orderedValues[index] === null || (await prismaNullable(paging, field)))
      ) {
        requirePrismaNullOrder(paging);
      }
    }
  }
  const dates = ordered.flatMap((field, index) => {
    const value = payload.orderedValues[index];
    return !keyColumns.includes(field) && value instanceof Date ? [{ field, index, value }] : [];
  });
  const select: Record<string, true> = { [keyColumns[0]]: true };
  let inexact = -1;
  if (dates.length > 0) {
    const all = Object.fromEntries(dates.map(({ field, value }) => [field, value]));
    if ((await delegate.findFirst({ where: { AND: [key, all] }, select })) === null) {
      // Calling an exact time inexact is always safe, so the first one also
      // stands in when the row changed between these reads.
      inexact = dates[0].index;
      for (const { field, index, value } of dates.length === 1 ? [] : dates) {
        const hit = await delegate.findFirst({
          where: { AND: [key, { [field]: value }] },
          select,
        });
        if (hit === null) {
          inexact = index;
          break;
        }
      }
    }
  }

  const suffix = inexact < 0 ? 'exact' : String(inexact);
  let keyValues = payload.keyValues;
  if (inexact >= 0) {
    const successor = decodeCursor(
      mintNextCursor([next], {}, keyColumns, fingerprint, true)!,
    )!.keyValues;
    await checkPrismaTimeKeys(paging, cursorKey(keyColumns, successor));
    keyValues = [...keyValues, ...successor];
  }
  return encodeCursor({
    ...payload,
    keyValues,
    sortFingerprint: fingerprint + PRISMA_PRECISION_SUFFIX + suffix,
  });
}

/**
 * Walk a Prisma sort using value comparisons whenever the cursor position is
 * known at millisecond precision. With other rows in the first inexact sort
 * field's millisecond, the native cursor must return the recorded row and
 * its original successor adjacent. In this path, removing either row,
 * changing whether it matches the query, or inserting a row between them
 * requires restarting. If both rows move and remain adjacent, this check cannot
 * detect the move.
 *
 * All reads, including precision and nullability probes, use the page's
 * delegate so transaction pages see their own transaction's rows.
 *
 * @since 0.15.0
 */
async function findPrismaPage(paging: IPrismaPaging, query: NormalizedQuery): Promise<PageResult> {
  const normalized = normalizePageQuery(query);
  if (normalized instanceof PageNormalizationError) throw normalized;
  const { delegate, entity, provider, keyColumns } = paging;
  const fingerprint = sortFingerprint(normalized.orderBy, { entity, keyColumns });
  const orderBy = resolveKeysetSort(normalized.orderBy, keyColumns);
  const fields = Object.entries(orderBy);
  const decoded =
    normalized.cursor === undefined
      ? undefined
      : decodePrismaPage(
          normalized.cursor,
          normalized.orderBy,
          fields,
          fingerprint,
          keyColumns,
          delegate.fields,
        );
  checkColumns(entity, delegate.fields, normalized.select);
  const internalSelect =
    normalized.select.length === 0
      ? []
      : [...new Set([...normalized.select, ...Object.keys(orderBy)])];
  const where = prismaWhere({ entity, delegate, provider }, normalized.where, normalized.filter);
  const limit = normalized.limit > 0 ? normalized.limit + 1 : normalized.limit;
  const found =
    decoded === undefined
      ? await delegate.findMany(
          buildFindManyArgs(where, orderBy, limit, normalized.offset, internalSelect),
        )
      : await readPrismaContinuation(
          paging,
          decoded,
          normalized,
          fields,
          orderBy,
          where ?? {},
          internalSelect,
        );
  const hasMore = normalized.limit > 0 && found.length > normalized.limit;
  const pageRows = hasMore ? found.slice(0, normalized.limit) : found;
  const nextCursor = hasMore
    ? await mintPrismaPage(
        paging,
        normalized.orderBy,
        fingerprint,
        pageRows[pageRows.length - 1],
        found[normalized.limit],
      )
    : null;
  const rows =
    internalSelect.length === 0
      ? pageRows
      : pageRows.map((row) => projectFields(row, normalized.select) as Record<string, unknown>);
  return { rows, nextCursor };
}

/**
 * Creates a {@linkcode IDataSource} backed by a Prisma client for the given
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
): IDataSource {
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
 * @param transactionTimeoutMs - The root client's short-transaction timeout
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
  transactionTimeoutMs = 30_000,
  relationModeRefusal: RelationModeRefusal = undefined,
  nullability: PrismaNullability = new Map(),
): IDataSource {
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

  /** The write condition as Prisma takes it, once each field can hold its value. */
  const preconditionOf = (
    where: Readonly<Record<string, string | number>>,
  ): Record<string, unknown> => {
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
    return Object.fromEntries(
      Object.entries(where).map(([field, value]) => [
        field,
        conditionValue(entity, delegate.fields, field, value),
      ]),
    );
  };

  const countedWrite = async (
    operation: 'updateWhere' | 'deleteWhere',
    id: EntityKey,
    where: Readonly<Record<string, unknown>>,
    data?: Record<string, unknown>,
  ): Promise<Record<string, unknown> | null | boolean> => {
    const values = keyValues(id, keyColumns, `${operation} on '${entity}'`).map((value, index) =>
      conditionValue(entity, delegate.fields, keyColumns[index], value),
    );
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
      : await client.$transaction(run, { maxWait: 2000, timeout: transactionTimeoutMs });
  };

  const target: IWriteTarget = {
    client,
    entity,
    fields: delegate.fields,
    provider,
  };
  return checkedSource({
    [KEY_COLUMNS]: keyColumns,
    [FIELD_FOR_COLUMN]: ((name, lookup) => {
      const fields = target.fields;
      if (fields === undefined) return name;
      if (lookup?.ignoreCase !== true)
        return fields[name]?.typeName === undefined ? undefined : name;
      const matches = Object.keys(fields).filter(
        (key) => key.toLowerCase() === name.toLowerCase() && fields[key]?.typeName !== undefined,
      );
      return matches.length === 1 ? matches[0] : undefined;
    }) satisfies FieldForColumn,
    [OWN_COLUMNS_ONLY]: (data: Readonly<Record<string, unknown>>) =>
      checkOwnColumns(entity, delegate.fields, dropSkipped({ ...data })),
    async findById(id) {
      if (typeof id === 'object' && compoundKeyField === undefined) {
        throw new UnsupportedQueryFeatureError(
          'composite-key',
          'prisma',
          `composite-key: PrismaAdapter.findById (adapter 'prisma') requires a composite key configuration; got ${typeof id}. ` +
            `Pass entities.\`${entity}\`.compositeKeyName and entities.\`${entity}\`.keyColumns via PrismaAdapterOptions to enable.`,
        );
      }
      const where = buildKeyWhere(
        id,
        entity,
        keyColumns,
        compoundKeyField,
        'findById',
        delegate.fields,
      );
      // Prisma joins the lookups of one moment into one query, so a key is checked
      // before it is sent.
      const columns = compoundKeyField === undefined ? where : where[compoundKeyField];
      for (const [field, value] of Object.entries(columns as Record<string, unknown>)) {
        const type = delegate.fields?.[field]?.typeName;
        refuseMisfit(entity, field, keyMisfit(type, provider, value));
      }
      return await delegate.findUnique({ where });
    },

    findAll: (query) => {
      checkColumns(entity, delegate.fields, query.select);
      return delegate.findMany(
        buildFindManyArgs(
          prismaWhere({ entity, delegate, provider }, query.where, query.filter),
          query.orderBy,
          query.limit,
          query.offset,
          query.select,
        ),
      );
    },

    findPage: (query) =>
      findPrismaPage(
        { delegate, entity, provider, keyColumns, compoundKeyField, nullability },
        query,
      ),

    async create(data) {
      return await delegate.create({ data: checkedData(target, data) });
    },

    async update(id, data) {
      data = checkedData(target, withoutKeyColumns(id, data));
      if (typeof id === 'object' && compoundKeyField === undefined) {
        throw new UnsupportedQueryFeatureError(
          'composite-key',
          'prisma',
          `composite-key: PrismaAdapter.update (adapter 'prisma') requires a composite key configuration; got ${typeof id}. ` +
            `Pass entities.\`${entity}\`.compositeKeyName and entities.\`${entity}\`.keyColumns via PrismaAdapterOptions to enable.`,
        );
      }
      const where = buildKeyWhere(
        id,
        entity,
        keyColumns,
        compoundKeyField,
        'update',
        delegate.fields,
      );
      return await delegate.update({ where, data }).catch(async (err: unknown) => {
        // An extension of the client may raise P2025 for a row it looks up itself,
        // so only a second read says whether this row was missing. When that read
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
          where: buildKeyWhere(id, entity, keyColumns, compoundKeyField, 'delete', delegate.fields),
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
      data = checkedData(target, withoutKeyColumns(id, checked.data));
      const condition = preconditionOf(checked.where);
      try {
        if (conditionalPath === 'count') {
          return (await countedWrite('updateWhere', id, condition, data)) as Record<
            string,
            unknown
          > | null;
        }
        return await delegate.update({
          where: {
            ...buildKeyWhere(
              id,
              entity,
              keyColumns,
              compoundKeyField,
              'updateWhere',
              delegate.fields,
            ),
            AND: [condition],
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
      const condition = preconditionOf(checked.where);
      try {
        if (conditionalPath === 'count')
          return (await countedWrite('deleteWhere', id, condition)) as boolean;
        await delegate.delete({
          where: {
            ...buildKeyWhere(
              id,
              entity,
              keyColumns,
              compoundKeyField,
              'deleteWhere',
              delegate.fields,
            ),
            AND: [condition],
          },
        });
        return true;
      } catch (error) {
        if ((error as { code?: string } | null)?.code === 'P2025') return false;
        throw refusalErrorOf(error, entity) ?? error;
      }
    },
    count: (where, filter) => {
      const predicate = prismaWhere({ entity, delegate, provider }, where, filter);
      return delegate.count(predicate === undefined ? {} : { where: predicate });
    },
  });
}

/** Prisma's own references to a model's fields, with the type of each in the schema. */
type PrismaFields = Readonly<
  Record<string, { readonly modelName?: unknown; readonly typeName?: unknown } | undefined>
>;

/** The digits a `Decimal` may have on either side of the point; few columns are declared to take more. */
const MAX_DECIMAL_DIGITS = 1_000;

/** The most values in one condition, and the most members in the lists of one write. */
const MAX_PRISMA_VALUES = 10_000;

/** Whether `text` is a decimal of at most {@linkcode MAX_DECIMAL_DIGITS} on either side of the point. */
function isBoundedDecimal(text: string): boolean {
  // Both sides, and a sign, a point and an exponent.
  if (text.length > 2 * MAX_DECIMAL_DIGITS + 10) return false;
  const parts = DECIMAL_TEXT.exec(text);
  if (parts === null) return false;
  const [, , whole = '', fraction = '', exponent = '0'] = parts;
  return (
    whole.replaceAll('_', '').length + Number(exponent) <= MAX_DECIMAL_DIGITS &&
    fraction.length - Number(exponent) <= MAX_DECIMAL_DIGITS
  );
}

/** Whether `value` is a `Date`, of another realm too, as Prisma tells. */
function isDate(value: unknown): value is Date {
  return Object.prototype.toString.call(value) === '[object Date]';
}

/** Why Prisma is not sent `value` as a time, or `undefined` when it is or is no `Date`. */
function timeMisfit(value: unknown): string | undefined {
  return isDate(value) && !hasFourDigitYear(value.getTime())
    ? 'takes a time in the years 0000 to 9999.'
    : undefined;
}

/** What the data of a write is checked against. */
interface IWriteTarget {
  readonly client: unknown;
  readonly entity: string;
  readonly fields: PrismaFields | undefined;
  readonly provider: PrismaSqlProvider | undefined;
}

/** The first time Prisma reads back from MySQL as it was written. */
const FIRST_MYSQL_TIME = Date.parse('0100-01-01T00:00:00.000Z');

/** The first time after the year 9999. */
const YEAR_10000 = Date.parse('+010000-01-01T00:00:00.000Z');

/** The milliseconds of a day. */
const DAY = 86_400_000;

/**
 * Why a `DateTime` column would not give `value` back, or `undefined` when it
 * would or `value` is no `Date`. The schema is read only when the column decides.
 */
function storedTimeMisfit(
  provider: PrismaSqlProvider | undefined,
  columnType: () => IColumnType,
  value: unknown,
): string | undefined {
  if (!isDate(value)) return undefined;
  const time = value.getTime();
  const early = provider === 'mysql' && time < FIRST_MYSQL_TIME;
  const timeOfDay = ((time % DAY) + DAY) % DAY;
  // No column rounds by more than half a second.
  if (!early && timeOfDay < DAY - 500) return undefined;
  const { name, decimals } = columnType();
  if (name === 'Date') return undefined;
  // MySQL keeps no decimals in a type declared without their number.
  const kept = decimals ?? (provider === 'mysql' && name !== undefined ? 0 : undefined);
  const roundsUp = kept !== undefined && timeOfDay >= DAY - 500 / 10 ** kept;
  if (name === 'Time' || name === 'Timetz') {
    return roundsUp
      ? 'keeps fewer decimals than this time of day, which would round to midnight.'
      : undefined;
  }
  if (early) return 'takes a time from the year 0100 on MySQL.';
  return roundsUp && time >= YEAR_10000 - DAY
    ? 'keeps fewer decimals than this time, which would round to the year 10000.'
    : undefined;
}

/** Whether Prisma reads `value` as one value: a time, bytes, a decimal, `Prisma.DbNull` and its like. */
function isOneValue(value: object | null): boolean {
  return (
    value === null ||
    isDate(value) ||
    ArrayBuffer.isView(value) ||
    isDecimal(value) ||
    isMark(value, '_getName')
  );
}

/**
 * Whether `value` looks like a mark of Prisma, told here by its method: `ifUndefined` for
 * `Prisma.skip`, `_getName` for `Prisma.DbNull` and its like. Fields, a `toJSON()` method,
 * or the reserved argument name exclude a mark.
 */
function isMark(value: object, method: 'ifUndefined' | '_getName'): boolean {
  if (PRISMA_RESERVED_NAME in value) return false;
  const marker = value as Record<string, unknown>;
  if (typeof marker[method] !== 'function' || typeof marker.toJSON === 'function') return false;
  for (const _name in value) return false;
  return true;
}

/** Whether the value has Prisma's decimal shape and lacks its reserved argument name. */
function isDecimal(value: unknown): value is { d: unknown[]; e: number; toFixed(): string } {
  if (typeof value !== 'object' || value === null || PRISMA_RESERVED_NAME in value) return false;
  const { s, e, d, toFixed } = value as Record<string, unknown>;
  return (
    typeof s === 'number' &&
    typeof e === 'number' &&
    typeof toFixed === 'function' &&
    Array.isArray(d)
  );
}

/**
 * The text of a number Prisma would write out digit by digit, or `undefined`
 * for any other value. A decimal too long to write out answers `'e'`, which is
 * no number.
 */
function digitsOf(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (!isDecimal(value)) return undefined;
  const tooLong = Math.abs(value.e) > MAX_DECIMAL_DIGITS || value.d.length > MAX_DECIMAL_DIGITS;
  return tooLong ? 'e' : value.toFixed();
}

/** Why Prisma is not sent `value` as a decimal, or `undefined` when it is or is no decimal. */
function digitMisfit(value: unknown): string | undefined {
  const digits = digitsOf(value);
  return digits === undefined || isBoundedDecimal(digits)
    ? undefined
    : `takes a finite decimal number with at most ${MAX_DECIMAL_DIGITS} digits on either side of the point, and no "_" after it.`;
}

/**
 * Why `field` cannot hold `value`, or `undefined` when it can or Prisma answers
 * by itself. An `Int` takes no fraction, which Prisma would drop. A `Decimal`
 * takes a bounded number of digits, because Prisma writes out every one. A
 * `Date` has a year of four digits.
 */
function misfitOf(
  fields: PrismaFields | undefined,
  field: string | undefined,
  value: unknown,
): string | undefined {
  const time = timeMisfit(value);
  if (time !== undefined) return time;
  const type = field === undefined ? undefined : fields?.[field]?.typeName;
  if (type === 'Decimal' || (type !== 'Int' && isDecimal(value))) return digitMisfit(value);
  if (type !== 'Int') return undefined;
  const whole =
    typeof value === 'number'
      ? Number.isInteger(value)
      : // A decimal answers with its own digits: a double would round 1.99…9 to 2.
        !isDecimal(value) || /^-?\d{1,20}(?:\.0*)?$/.test(digitsOf(value)!);
  return whole ? undefined : 'is an Int: it takes whole numbers within its range.';
}

/**
 * Why no `String`, `Int` or `BigInt` key column of `type` can take `value`, or
 * `undefined` when one can. The size of the column is not known here.
 */
function keyMisfit(
  type: unknown,
  provider: PrismaSqlProvider | undefined,
  value: unknown,
): string | undefined {
  if (value === null) return 'is a key column: it takes no null.';
  if (value === undefined || typeof value === 'object') return undefined;
  const postgres = provider?.startsWith('postgres') === true || provider === 'cockroachdb';
  if (type === 'String') {
    return typeof value !== 'string' || (postgres && value.includes('\0'))
      ? 'is a String: a key takes text the database can store.'
      : undefined;
  }
  if (type === 'Int') {
    // An `Int` field can stand for a column above 32 bits, such as `oid`.
    return !Number.isSafeInteger(value)
      ? 'is an Int: a key takes a whole number within its range.'
      : undefined;
  }
  return type === 'BigInt' && !isBigIntKey(value, postgres)
    ? 'is a BigInt: a key takes a whole number within its range.'
    : undefined;
}

/** Whether a `BigInt` key takes `value`: text within 64 bits, or a whole number. */
function isBigIntKey(value: unknown, postgres: boolean): boolean {
  if (typeof value === 'string') {
    return /^[-+]?0*\d{1,19}$/.test(value) && fitsInt64(BigInt(value));
  }
  if (typeof value !== 'bigint' && !Number.isInteger(value)) return false;
  return !postgres || fitsInt64(value as number | bigint);
}

function fitsInt64(value: number | bigint): boolean {
  return value >= -(2n ** 63n) && value < 2n ** 63n;
}

/**
 * Refuses write data that names anything but a column of the model, except a
 * name set to `undefined`. A client that does not list its fields
 * cannot tell a relation from a JSON column, so there an object or a function is
 * refused as the value of either, one with a `toJSON()` too, unless it is a
 * time, bytes, a decimal or `Prisma.DbNull` and its like.
 */
function checkOwnColumns(
  entity: string,
  fields: PrismaFields | undefined,
  data: Readonly<Record<string, unknown>>,
): void {
  // Prisma leaves out a field set to `undefined`, or refuses it with `strictUndefinedChecks`.
  const names = Object.keys(data).filter((name) => data[name] !== undefined);
  if (fields !== undefined) {
    checkColumns(entity, fields, names);
    return;
  }
  const nested = names.find((name) => {
    const value = data[name];
    if (typeof value === 'function') return true;
    return typeof value === 'object' && !Array.isArray(value) && !isOneValue(value);
  });
  if (nested !== undefined) throw new UnknownPayloadFieldError(entity, nested);
}

/** Removes the fields set to `Prisma.skip`, which Prisma would leave out, from `copy`. */
function dropSkipped(copy: Record<string, unknown>): Record<string, unknown> {
  for (const [name, value] of Object.entries(copy)) {
    if (typeof value === 'object' && value !== null && isMark(value, 'ifUndefined')) {
      delete copy[name];
    }
  }
  return copy;
}

/** Refuses a name that is no column of the model, such as a relation. */
function checkColumns(
  entity: string,
  fields: PrismaFields | undefined,
  names: readonly string[],
): void {
  // Prisma's own list is a proxy that answers `hasOwn` with true for every name.
  const unknown = fields && names.find((name) => fields[name]?.typeName === undefined);
  if (unknown !== undefined) throw new UnknownPayloadFieldError(entity, unknown);
}

/** Refuses a value for `field` when there is a `misfit` to name. */
function refuseMisfit(entity: string, field: string, misfit: string | undefined): void {
  if (misfit !== undefined) {
    throw new InvalidFieldValueError(entity, {
      cause: new Error(`Prisma field ${renderDiagnosticName(field)} ${misfit}`),
    });
  }
}

/** {@linkcode checkedValue} in the form that is sent to Prisma. */
function conditionValue(
  entity: string,
  fields: PrismaFields | undefined,
  field: string,
  value: unknown,
): unknown {
  return valueForm(fields?.[field]?.typeName, checkedValue(entity, fields, field, value));
}

/** The value of a condition as Prisma accepts it, refused when its field cannot hold it. */
function checkedValue(
  entity: string,
  fields: PrismaFields | undefined,
  field: string,
  value: unknown,
): unknown {
  const sent = prismaValue(value);
  refuseMisfit(entity, field, misfitOf(fields, field, sent));
  return sent;
}

/**
 * A copy of the own fields of a write's data, which names columns of the model
 * only, checked at every depth for what Prisma cannot take as data: an object
 * with the name Prisma reserves, an object tagged as a Decimal that holds no finite one,
 * a decimal with too many digits, a time that would not be read back, and lists
 * with too many members together. Text is read as a decimal or a time only for a
 * field of that type. Data for a JSON field is one value: the lists and dates
 * inside are not looked at. {@linkcode checkDataShape} checks the nesting and the
 * answers of `toJSON()`.
 */
function checkedData(
  target: IWriteTarget,
  data: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const { client, entity, fields, provider } = target;
  const copy = { ...data };
  assertUnreserved(entity, copy);
  checkOwnColumns(entity, fields, dropSkipped(copy));
  const snapshot = dataSnapshot();
  let members = 0;
  const jsonMembers: [field: string, count: number][] = [];
  for (const [field, value] of Object.entries(copy)) {
    const type = fields?.[field]?.typeName;
    const decimal = type === 'Decimal';
    const json = type === 'Json';
    let column: IColumnType | undefined;
    const columnType = (): IColumnType =>
      (column ??= columnTypeOf(client, fields?.[field]?.modelName, field));
    /** Refuses a time, or text that names one, that the column would not give back. */
    const checkStoredTime = (time: unknown): void => {
      if (type !== 'DateTime') return;
      refuseMisfit(entity, field, storedTimeMisfit(provider, columnType, valueForm(type, time)));
    };
    if (json) jsonMembers.push([field, outerMembers(value, snapshot.members)]);
    const open: unknown[] = [value];
    const seen = new Set<unknown>();
    while (open.length > 0) {
      const one = open.pop();
      if (isDecimal(one) || typeof one !== 'object' || one === null) {
        if (decimal || isDecimal(one)) refuseMisfit(entity, field, digitMisfit(one));
        checkStoredTime(one);
        continue;
      }
      // Bytes are one value, and Prisma sends the answer of `toJSON()` as it is.
      if (ArrayBuffer.isView(one)) continue;
      refuseMisfit(entity, field, taggedDecimalMisfit(one));
      if (seen.has(one)) continue;
      seen.add(one);
      assertUnreserved(entity, one);
      if (!json && Array.isArray(one)) {
        members += one.length;
        if (members > MAX_PRISMA_VALUES) refuseLongLists(entity);
      }
      if (!json) refuseMisfit(entity, field, timeMisfit(one));
      // Prisma reads a list before it looks for a `toJSON()`.
      if (Array.isArray(one)) {
        for (const [, member] of snapshot.members(one)) open.push(member);
        continue;
      }
      if (isDate(one) && !decimal) {
        checkStoredTime(one);
        continue;
      }
      if (snapshot.hasToJSON(one)) {
        if (decimal) refuseMisfit(entity, field, digitMisfit(snapshot.answer(one)));
        else if (type === 'DateTime') checkStoredTime(snapshot.answer(one));
        continue;
      }
      for (const [, member] of snapshot.members(one)) open.push(member);
    }
    const checked = checkDataShape(entity, field, value, snapshot);
    const prototype: unknown =
      typeof value === 'object' && value !== null ? Object.getPrototypeOf(value) : null;
    copy[field] =
      Array.isArray(value) || prototype === null || prototype === Object.prototype
        ? dataForm(type, checked)
        : checked;
  }
  // The schema is read only when the lists of JSON decide.
  if (jsonMembers.reduce((sum, [, count]) => sum + count, members) > MAX_PRISMA_VALUES) {
    for (const [field, count] of jsonMembers) {
      if (isJsonList(client, fields?.[field]?.modelName, field)) members += count;
    }
    if (members > MAX_PRISMA_VALUES) refuseLongLists(entity);
  }
  return copy;
}

/** The members a list field is given: those of `value`, or of the lists of its operations. */
function outerMembers(value: unknown, entries: IDataSnapshot['members']): number {
  if (Array.isArray(value)) return value.length;
  if (typeof value !== 'object' || value === null || ArrayBuffer.isView(value)) return 0;
  let members = 0;
  for (const [, one] of entries(value)) {
    if (Array.isArray(one)) members += one.length;
  }
  return members;
}

/** Refuses data whose lists hold more members than one write takes. */
function refuseLongLists(entity: string): never {
  throw new InvalidFieldValueError(entity, {
    cause: new Error(`The lists of one write hold at most ${MAX_PRISMA_VALUES} members together.`),
  });
}

/** The key by which Prisma reads an object as one of its own values. */
const PRISMA_TYPE_MARKER = '$type';

/** How deep the objects and lists of one field may nest, the field's value included. */
const MAX_DATA_DEPTH = 1_000;

/** Why an object that Prisma takes for a decimal by its tag cannot be sent. */
function taggedDecimalMisfit(value: object): string | undefined {
  return (value as Record<string, unknown>).toStringTag === '[object Decimal]'
    ? 'is tagged as a Decimal but holds no finite decimal number.'
    : undefined;
}

/**
 * How Prisma reads an object in the data: `plain` it reads field by field; `raw`
 * is inside a plain object with a `$type`, which it stores as it is; `answer` is
 * inside what a `toJSON()` returned, which it sends as it is.
 */
type DataMode = 'plain' | 'raw' | 'answer';

type DataEntry = readonly [name: string, value: unknown];

interface IDataCopy {
  readonly value: Record<string, unknown> | unknown[];
  depth: number;
}

interface IDataSnapshot {
  readonly members: (value: object) => readonly DataEntry[];
  readonly typeMarker: (value: object) => unknown;
  readonly hasToJSON: (value: object) => boolean;
  readonly answer: (value: object, name?: string) => unknown;
  readonly copies: Record<DataMode, WeakMap<object, IDataCopy>>;
}

/** The first call to each hook supplies its answer for the whole write. */
function dataSnapshot(): IDataSnapshot {
  const properties = new WeakMap<object, DataEntry[]>();
  const methods = new WeakMap<object, unknown>();
  const answers = new WeakMap<object, unknown>();
  const types = new WeakMap<object, unknown>();
  const typeMarker = (value: object): unknown => {
    if (!types.has(value)) types.set(value, (value as Record<string, unknown>)[PRISMA_TYPE_MARKER]);
    return types.get(value);
  };
  const methodOf = (value: object): unknown => {
    if (!methods.has(value)) methods.set(value, (value as { toJSON?: unknown }).toJSON);
    return methods.get(value);
  };
  return {
    members(value) {
      const cached = properties.get(value);
      if (cached !== undefined) return cached;
      const entries: DataEntry[] = [];
      if (Array.isArray(value)) {
        for (let index = 0; index < value.length; index++)
          entries.push([String(index), value[index]]);
      } else {
        for (const name in value) {
          entries.push([
            name,
            name === PRISMA_TYPE_MARKER
              ? typeMarker(value)
              : name === 'toJSON'
                ? methodOf(value)
                : (value as Record<string, unknown>)[name],
          ]);
        }
      }
      properties.set(value, entries);
      return entries;
    },
    typeMarker,
    hasToJSON: (value) => typeof methodOf(value) === 'function',
    answer(value, name) {
      if (!answers.has(value)) {
        const method = methodOf(value);
        if (typeof method === 'function') {
          answers.set(
            value,
            (name === undefined ? method.call(value) : method.call(value, name)) as unknown,
          );
        } else answers.set(value, value);
      }
      return answers.get(value);
    },
    copies: { plain: new WeakMap(), raw: new WeakMap(), answer: new WeakMap() },
  };
}

/** Prisma serializes field references before processing objects or invoking hooks. */
function isFieldReference(value: object): boolean {
  const ref = value as Record<string, unknown>;
  return (
    typeof ref._toGraphQLInputType === 'function' &&
    typeof ref.modelName === 'string' &&
    typeof ref.name === 'string' &&
    typeof ref.typeName === 'string' &&
    (ref.isList === undefined || typeof ref.isList === 'boolean') &&
    typeof ref.isEnum === 'boolean'
  );
}

function isPrismaDataValue(value: object): boolean {
  return isOneValue(value) || isMark(value, 'ifUndefined') || isFieldReference(value);
}

function isJsonHolder(value: unknown): value is object {
  return (typeof value === 'object' && value !== null) || typeof value === 'function';
}

/** `JSON.stringify` also calls a `toJSON` that the application added to `BigInt.prototype`. */
function bigintAnswer(value: bigint, name: string): unknown {
  const { toJSON } = value as { readonly toJSON?: unknown };
  return typeof toJSON === 'function' ? (toJSON.call(value, name) as unknown) : value;
}

/** Whether `JSON.stringify` writes `value` as it is; a copy of it would lose that. */
function isRawJson(value: unknown): boolean {
  return (JSON as { readonly isRawJSON?: (value: unknown) => boolean }).isRawJSON?.(value) === true;
}

function jsonScalar(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return value;
  if (value instanceof Number) return Number(value);
  if (value instanceof String) return String(value);
  if (value instanceof Boolean) return Boolean.prototype.valueOf.call(value);
  if (value instanceof BigInt) return BigInt.prototype.valueOf.call(value);
  return value;
}

function* jsonEntries(
  value: object,
  typeMarker: IDataSnapshot['typeMarker'],
): Generator<DataEntry> {
  if (Array.isArray(value)) {
    const length = value.length;
    for (let index = 0; index < length; index++) yield [String(index), value[index]];
    return;
  }
  for (const name of Object.keys(value)) {
    yield [
      name,
      name === PRISMA_TYPE_MARKER ? typeMarker(value) : (value as Record<string, unknown>)[name],
    ];
  }
}

interface IOpenData {
  readonly copy: IDataCopy;
  readonly entries: Iterator<DataEntry, undefined>;
  readonly mode: DataMode;
  below: number;
}

/** Copies the checked data and reuses each completed container's depth along shared paths. */
function checkDataShape(
  entity: string,
  field: string,
  value: unknown,
  snapshot: IDataSnapshot,
): unknown {
  const refuse = (rule: string): never => {
    throw new InvalidFieldValueError(entity, {
      cause: new Error(`The value for Prisma field ${renderDiagnosticName(field)} ${rule}.`),
    });
  };
  const checkAnswer = (one: unknown): void => {
    if (!isJsonHolder(one) || Array.isArray(one)) return;
    const type = snapshot.typeMarker(one);
    if (typeof type === 'string' || PRISMA_RESERVED_NAME in one) {
      refuse('has a toJSON() whose answer holds a name Prisma keeps for itself');
    }
  };
  const open: IOpenData[] = [];
  const enter = (one: unknown, mode: DataMode, name: string): unknown => {
    let wrap = false;
    if (mode === 'plain') {
      if (typeof one !== 'object' || one === null || isPrismaDataValue(one)) return one;
      if (!Array.isArray(one) && snapshot.hasToJSON(one)) {
        one = snapshot.answer(one);
        wrap = true;
        mode = 'answer';
      }
    }
    if (mode !== 'plain') {
      if (mode === 'answer') checkAnswer(one);
      else if (isJsonHolder(one)) assertUnreserved(entity, one);
      if (isJsonHolder(one)) one = snapshot.answer(one, name);
      else if (typeof one === 'bigint') one = bigintAnswer(one, name);
      if (isRawJson(one)) return wrap ? { toJSON: () => one } : one;
      if (mode === 'answer') checkAnswer(one);
      else if (isJsonHolder(one)) assertUnreserved(entity, one);
      one = jsonScalar(one);
      if (typeof one === 'bigint') throw new TypeError('Do not know how to serialize a BigInt');
      if (typeof one === 'number' && !Number.isFinite(one)) one = null;
      if (typeof one === 'function' || typeof one === 'symbol') one = undefined;
    }
    const sent = (checked: unknown): unknown => (wrap ? { toJSON: () => checked } : checked);
    if (typeof one !== 'object' || one === null) return sent(one);
    const list = Array.isArray(one);
    if (mode === 'plain' && !list) {
      const type = snapshot.typeMarker(one);
      if (type === '') refuse('holds an object with an empty $type, which Prisma cannot store');
      if (type) mode = 'raw';
    }
    const known = snapshot.copies[mode].get(one);
    if (open.length + (known?.depth ?? 1) > MAX_DATA_DEPTH) {
      refuse(`holds more than ${MAX_DATA_DEPTH} nested objects and lists`);
    }
    const parent = open.at(-1);
    if (known !== undefined) {
      if (parent !== undefined) parent.below = Math.max(parent.below, known.depth);
      return sent(known.value);
    }
    const copy: IDataCopy = { value: list ? [] : {}, depth: Infinity };
    const entries =
      mode === 'plain' ? snapshot.members(one).values() : jsonEntries(one, snapshot.typeMarker);
    snapshot.copies[mode].set(one, copy);
    open.push({ copy, entries, mode, below: 0 });
    return sent(copy.value);
  };
  const checked = enter(value, 'plain', field);
  for (let top = open.at(-1); top !== undefined; top = open.at(-1)) {
    const entry = top.entries.next();
    if (!entry.done) {
      const [name, member] = entry.value;
      const result = enter(member, top.mode, name);
      if (Array.isArray(top.copy.value)) {
        top.copy.value.push(top.mode === 'plain' || result !== undefined ? result : null);
      } else if (top.mode === 'plain' || result !== undefined) {
        Object.defineProperty(top.copy.value, name, {
          value: result,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      continue;
    }
    open.pop();
    top.copy.depth = top.below + 1;
    const parent = open.at(-1);
    if (parent !== undefined) parent.below = Math.max(parent.below, top.copy.depth);
  }
  return checked;
}

/** Refuses an object with the name Prisma keeps for its own arguments. */
function assertUnreserved(entity: string, value: object): void {
  if (PRISMA_RESERVED_NAME in value) {
    throw new InvalidFieldValueError(entity, {
      cause: new Error('Prisma keeps a name in the data for its own arguments.'),
    });
  }
}

/**
 * The value Prisma sends for `value`. Prisma sends the classes named here, and
 * an instance whose `toJSON()` returns text, a finite number or a boolean, as one
 * value; any other instance, and text that is not well-formed Unicode, is refused.
 */
function prismaValue(value: unknown): unknown {
  if (typeof value === 'string') {
    if (isWellFormedText(value)) return value;
    throw new InvalidQueryError('Prisma takes only well-formed Unicode text as a value.');
  }
  if (typeof value !== 'object' || value === null) return value;
  const { toJSON, modelName, typeName } = value as Record<string, unknown>;
  if (
    isOneValue(value) ||
    // A `prisma.model.fields` reference.
    (typeof modelName === 'string' && typeof typeName === 'string')
  ) {
    return value;
  }
  const sent: unknown = typeof toJSON === 'function' ? toJSON.call(value) : undefined;
  if (typeof sent === 'string') return prismaValue(sent);
  if (typeof sent === 'boolean' || Number.isFinite(sent)) return sent;
  throw new InvalidQueryError(
    'Prisma takes a class instance as a value only when it is a Date, bytes, a Decimal, a field ' +
      'reference, DbNull, JsonNull, AnyNull or has a toJSON() that returns text, a finite number or a boolean.',
  );
}

/** The model a condition is translated for. */
interface IPrismaModel {
  readonly entity: string;
  readonly delegate: ModelDelegate;
  readonly provider: PrismaSqlProvider | undefined;
}

function prismaWhere(
  model: IPrismaModel,
  where: Record<string, unknown>,
  filter?: FilterExpression,
): Record<string, unknown> | undefined {
  const { fields } = model.delegate;
  checkValueCount(where, filter, MAX_PRISMA_VALUES);
  const entries = Object.entries(where).map(([field, value]) => [
    field,
    conditionValue(model.entity, fields, field, value),
  ]);
  const equality = entries.length === 0 ? undefined : Object.fromEntries(entries);
  if (filter === undefined) return equality;
  checkExpandedPathLists(filter, (field, value) => staysInPlan(fields?.[field]?.typeName, value));
  const expression = prismaFilter(model, filter);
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
      `Nested filter path ${renderDiagnosticName(field.join('.'))} is not expressible on connector ` +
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

function prismaFilter(model: IPrismaModel, filter: FilterExpression): Record<string, unknown> {
  const { entity, delegate, provider } = model;
  if (filter.type !== 'comparison') {
    return filter.type === 'and'
      ? { AND: filter.filters.map((f) => prismaFilter(model, f)) }
      : { OR: filter.filters.map((f) => prismaFilter(model, f)) };
  }
  const field = Array.isArray(filter.field) ? filter.field : [filter.field];
  const { operator } = filter;
  // `contains` takes text on every field, so its value keeps its form.
  const valueOf = (value: unknown): unknown =>
    operator === 'contains'
      ? checkedValue(entity, delegate.fields, field[0], value)
      : conditionValue(entity, delegate.fields, field[0], value);
  filter = {
    ...filter,
    // Equal members are one before the conversion, which makes an object of each.
    value: Array.isArray(filter.value)
      ? [...new Set(filter.value)].map(valueOf)
      : valueOf(filter.value),
  } as typeof filter;
  if (
    ['gt', 'gte', 'lt', 'lte'].includes(filter.operator) &&
    (filter.value === null || typeof filter.value === 'boolean') &&
    (field.length > 1 || delegate.fields?.[field[0]]?.typeName === 'Json')
  ) {
    refuseMisfit(entity, field[0], 'is Json: a range comparison takes text or a number.');
  }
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
      const nonNullValues = [...new Set(filter.value)].filter((value) => value !== null);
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
