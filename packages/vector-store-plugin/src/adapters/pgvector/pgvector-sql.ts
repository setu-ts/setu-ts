/**
 * SQL for the pgvector adapter, built with Drizzle's `sql` tag so every value
 * AND every metadata key is a bound parameter; only validated identifiers
 * (`vs_<collection>`) and a validated integer reach the statement text.
 *
 * Metadata lives in one `jsonb` column. Equality and `in` compare `jsonb`
 * values (so a string `'5'` never equals the number `5`); ranges cast inside a
 * `CASE` that first checks the value is a JSON number, so a mistyped value can
 * never raise a cast error for a whole tenant.
 *
 * @module
 */
import { SCORE_ROUNDING } from '../../services/limits.ts';
import type {
  VectorCollectionSpec,
  VectorFilter,
  VectorQuery,
  VectorRecord,
} from '@setu-ts/common';

/** The parts of `drizzle-orm`'s `sql` tag this module uses. */
export interface SqlTag {
  (strings: TemplateStringsArray, ...params: unknown[]): unknown;
  identifier(value: string): unknown;
  raw(value: string): unknown;
  join(chunks: unknown[], separator?: unknown): unknown;
}

/** A built statement, opaque to everything but `db.execute`. */
export type Statement = unknown;

/**
 * Table and index names for a collection. The collection grammar
 * (`^[a-z][a-z0-9_]{0,39}$`) keeps every name under PostgreSQL's 63 bytes.
 *
 * @param spec - The collection
 * @returns The names
 */
export function tableNames(spec: VectorCollectionSpec): {
  readonly table: string;
  readonly sourceIndex: string;
  readonly vectorIndex: string;
} {
  const table = `vs_${spec.name}`;
  return { table, sourceIndex: `${table}_src`, vectorIndex: `${table}_hnsw` };
}

function vectorLiteral(vector: readonly number[]): string {
  return `[${vector.join(',')}]`;
}

/**
 * Statements that create a collection's table and indexes when missing.
 *
 * @param sql - The `sql` tag
 * @param spec - The collection
 * @returns The statements, in order
 */
export function createStatements(sql: SqlTag, spec: VectorCollectionSpec): Statement[] {
  const { table, sourceIndex, vectorIndex } = tableNames(spec);
  const t = sql.identifier(table);
  return [
    sql`CREATE TABLE IF NOT EXISTS ${t} (scope text NOT NULL, id text NOT NULL, source_id text, content text, metadata jsonb NOT NULL DEFAULT '{}'::jsonb, embedding vector(${sql.raw(String(spec.dimensions))}) NOT NULL, source_version bigint, PRIMARY KEY (scope, id))`,
    sql`CREATE INDEX IF NOT EXISTS ${sql.identifier(sourceIndex)} ON ${t} (scope, source_id)`,
    sql`CREATE INDEX IF NOT EXISTS ${sql.identifier(vectorIndex)} ON ${t} USING hnsw (embedding vector_cosine_ops)`,
  ];
}

/**
 * Adds the `source_version` column to a table created before versioned
 * `replaceSource`. Run only when {@linkcode describeStatement} reports the
 * column missing: `ALTER TABLE` takes an ACCESS EXCLUSIVE lock even when
 * `IF NOT EXISTS` would skip, so running it on every start would queue the
 * table's traffic behind any long query.
 *
 * @param sql - The `sql` tag
 * @param spec - The collection
 * @returns The statement
 */
export function addVersionColumnStatement(sql: SqlTag, spec: VectorCollectionSpec): Statement {
  return sql`ALTER TABLE ${sql.identifier(tableNames(spec).table)} ADD COLUMN IF NOT EXISTS source_version bigint`;
}

/**
 * Reads the installed `vector` extension version.
 *
 * @param sql - The `sql` tag
 * @returns The statement; one row `{ extversion }` or none
 */
export function extensionVersionStatement(sql: SqlTag): Statement {
  return sql`SELECT extversion FROM pg_extension WHERE extname = 'vector'`;
}

/**
 * Creates the `vector` extension.
 *
 * @param sql - The `sql` tag
 * @returns The statement
 */
export function createExtensionStatement(sql: SqlTag): Statement {
  return sql`CREATE EXTENSION IF NOT EXISTS vector`;
}

/**
 * Holds one lock for the rest of the transaction, so instances that start
 * together create the extension, tables and indexes one after another:
 * PostgreSQL's `IF NOT EXISTS` does not cover two sessions creating the same
 * object at the same moment.
 *
 * @param sql - The `sql` tag
 * @returns The statement
 */
export function createLockStatement(sql: SqlTag): Statement {
  return sql`SELECT pg_advisory_xact_lock(hashtextextended('setu-ts.vector-store.create', 0))`;
}

/**
 * Describes an existing collection: the embedding column's declared length,
 * whether both indexes have their expected table and key shape and whether
 * the `source_version` column exists. The vector index must be cosine HNSW;
 * neither index may be partial or invalid (a failed `CREATE INDEX CONCURRENTLY`).
 *
 * @param sql - The `sql` tag
 * @param spec - The collection
 * @returns The statement; one row `{ dimensions, source_index, vector_index, source_version,
 *   vector_index_present, source_index_present }` or none
 */
export function describeStatement(sql: SqlTag, spec: VectorCollectionSpec): Statement {
  const { table, sourceIndex, vectorIndex } = tableNames(spec);
  return sql`SELECT a.atttypmod AS dimensions,
    to_regclass(${vectorIndex}) IS NOT NULL AS vector_index_present,
    to_regclass(${sourceIndex}) IS NOT NULL AS source_index_present,
    EXISTS (SELECT 1 FROM pg_index i
      JOIN pg_attribute s ON s.attrelid = i.indrelid AND s.attnum = i.indkey[0]
      JOIN pg_attribute t ON t.attrelid = i.indrelid AND t.attnum = i.indkey[1]
      WHERE i.indexrelid = to_regclass(${sourceIndex}) AND i.indrelid = a.attrelid
        AND i.indnkeyatts = 2 AND s.attname = 'scope' AND t.attname = 'source_id'
        AND i.indisvalid AND i.indpred IS NULL) AS source_index,
    EXISTS (SELECT 1 FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
      JOIN pg_am m ON m.oid = c.relam
      JOIN pg_opclass o ON o.oid = i.indclass[0]
      WHERE i.indexrelid = to_regclass(${vectorIndex}) AND i.indrelid = a.attrelid
        AND i.indnkeyatts = 1 AND i.indkey[0] = a.attnum
        AND m.amname = 'hnsw' AND o.opcname = 'vector_cosine_ops'
        AND i.indisvalid AND i.indpred IS NULL) AS vector_index,
    EXISTS (SELECT 1 FROM pg_attribute v WHERE v.attrelid = a.attrelid AND v.attname = 'source_version' AND NOT v.attisdropped) AS source_version FROM pg_attribute a WHERE a.attrelid = to_regclass(${table}) AND a.attname = 'embedding' AND NOT a.attisdropped`;
}

/**
 * Inserts or replaces records by `(scope, id)`. A replaced row takes the new
 * version, so a record written without one is unversioned again.
 *
 * @param sql - The `sql` tag
 * @param spec - The collection
 * @param scope - The tenant scope
 * @param records - At least one validated record
 * @param version - The `replaceSource` version the records carry, if any
 * @returns The statement
 */
export function upsertStatement(
  sql: SqlTag,
  spec: VectorCollectionSpec,
  scope: string,
  records: readonly VectorRecord[],
  version?: number,
): Statement {
  const rows = records.map(
    (record) =>
      sql`(${scope}, ${record.id}, ${record.sourceId ?? null}, ${record.content ?? null}, ${JSON.stringify(record.metadata ?? {})}::jsonb, ${vectorLiteral(record.vector)}::vector, ${version ?? null}::bigint)`,
  );
  return sql`INSERT INTO ${sql.identifier(tableNames(spec).table)} (scope, id, source_id, content, metadata, embedding, source_version) VALUES ${sql.join(rows, sql`, `)} ON CONFLICT (scope, id) DO UPDATE SET source_id = excluded.source_id, content = excluded.content, metadata = excluded.metadata, embedding = excluded.embedding, source_version = excluded.source_version`;
}

/**
 * Reads the highest version among a source's records in the scope. Run under
 * {@linkcode sourceLockStatement}, so no other replacement of the source can
 * change it before this transaction writes.
 *
 * @param sql - The `sql` tag
 * @param spec - The collection
 * @param scope - The tenant scope
 * @param sourceId - The source
 * @returns The statement; one row `{ version }`, `null` when unversioned
 */
export function sourceVersionStatement(
  sql: SqlTag,
  spec: VectorCollectionSpec,
  scope: string,
  sourceId: string,
): Statement {
  return sql`SELECT max(source_version) AS version FROM ${sql.identifier(tableNames(spec).table)} WHERE scope = ${scope} AND source_id = ${sourceId}`;
}

/**
 * Deletes a source's records in the scope whose ids are not in `keep`.
 *
 * @param sql - The `sql` tag
 * @param spec - The collection
 * @param scope - The tenant scope
 * @param sourceId - The source
 * @param keep - Ids to keep (possibly none)
 * @returns The statement
 */
export function deleteStaleStatement(
  sql: SqlTag,
  spec: VectorCollectionSpec,
  scope: string,
  sourceId: string,
  keep: readonly string[],
): Statement {
  return sql`DELETE FROM ${sql.identifier(tableNames(spec).table)} WHERE scope = ${scope} AND source_id = ${sourceId} AND id NOT IN (SELECT jsonb_array_elements_text(${JSON.stringify(keep)}::jsonb))`;
}

/**
 * Serialises replacements of one source: a transaction-scoped advisory lock
 * keyed on the table, scope and source, so two `replaceSource` calls for the
 * same source never interleave their write and stale-delete steps.
 *
 * @param sql - The `sql` tag
 * @param spec - The collection
 * @param scope - The tenant scope
 * @param sourceId - The source
 * @returns The statement
 */
export function sourceLockStatement(
  sql: SqlTag,
  spec: VectorCollectionSpec,
  scope: string,
  sourceId: string,
): Statement {
  const key = `${tableNames(spec).table}|${scope.length}:${scope}|${sourceId}`;
  return sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}::text, 0))`;
}

/**
 * Deletes records by id in the scope.
 *
 * @param sql - The `sql` tag
 * @param spec - The collection
 * @param scope - The tenant scope
 * @param ids - The ids
 * @returns The statement
 */
export function deleteIdsStatement(
  sql: SqlTag,
  spec: VectorCollectionSpec,
  scope: string,
  ids: readonly string[],
): Statement {
  return sql`DELETE FROM ${sql.identifier(tableNames(spec).table)} WHERE scope = ${scope} AND id IN (SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))`;
}

/**
 * Deletes every record of the scope.
 *
 * @param sql - The `sql` tag
 * @param spec - The collection
 * @param scope - The tenant scope
 * @returns The statement
 */
export function deleteScopeStatement(
  sql: SqlTag,
  spec: VectorCollectionSpec,
  scope: string,
): Statement {
  return sql`DELETE FROM ${sql.identifier(tableNames(spec).table)} WHERE scope = ${scope}`;
}

/*
 * The settings of an index search. They come from measurements with pgvector 0.8.1, in tables of
 * 100,000 to 530,000 records with 384 and 1,536 dimensions: a scan of 40 candidates found 43 to
 * 100% of the matches a tenant of 30,000 records or more had on its own topics, this one 95 to 100%.
 */
const HNSW_EF_SEARCH = 400;
const HNSW_MAX_SCAN_TUPLES = 100_000;
const HNSW_SCAN_MEM_MULTIPLIER = 8;

/**
 * How many candidates one index search collects before it sorts them. A search that finds fewer has
 * read all the index gives it, so it may lack matches.
 */
export const INDEX_CANDIDATES = 200;

/**
 * The settings an index search runs under. `SET LOCAL` keeps them inside this query's transaction.
 *
 * @param sql - The `sql` tag
 * @returns The statements
 */
export function indexQuerySettings(sql: SqlTag): Statement[] {
  // SET takes no bind parameters; each number is a constant of this module.
  return [
    sql`SET LOCAL hnsw.ef_search = ${sql.raw(String(HNSW_EF_SEARCH))}`,
    sql`SET LOCAL hnsw.iterative_scan = relaxed_order`,
    sql`SET LOCAL hnsw.max_scan_tuples = ${sql.raw(String(HNSW_MAX_SCAN_TUPLES))}`,
    sql`SET LOCAL hnsw.scan_mem_multiplier = ${sql.raw(String(HNSW_SCAN_MEM_MULTIPLIER))}`,
  ];
}

/**
 * Counts the rows of a scope that fit the filter, and stops after `limit + 1` of them.
 *
 * @param sql - The `sql` tag
 * @param spec - The collection
 * @param scope - The tenant scope
 * @param filter - The query's filter, if any
 * @param limit - The largest number of rows that is searched exactly
 * @returns The statement; one row `{ count }`
 */
export function countStatement(
  sql: SqlTag,
  spec: VectorCollectionSpec,
  scope: string,
  filter: VectorFilter | undefined,
  limit: number,
): Statement {
  const where = filter === undefined ? sql`` : sql` AND ${filterCondition(sql, filter)}`;
  return sql`SELECT count(*) FROM (SELECT 1 FROM ${sql.identifier(tableNames(spec).table)} WHERE scope = ${scope}${where} LIMIT ${limit + 1}) AS c`;
}

/**
 * The exact search: it compares every row of the scope that fits the filter. The `+ 0` keeps
 * PostgreSQL from using the HNSW index, which can miss rows.
 *
 * @param sql - The `sql` tag
 * @param spec - The collection
 * @param scope - The tenant scope
 * @param query - A validated query
 * @returns The statement; rows `{ id, source_id, content, metadata, score }`
 */
export function exactQueryStatement(
  sql: SqlTag,
  spec: VectorCollectionSpec,
  scope: string,
  query: VectorQuery,
): Statement {
  const vector = vectorLiteral(query.vector);
  const where =
    query.filter === undefined ? sql`` : sql` AND ${filterCondition(sql, query.filter)}`;
  const minScore =
    query.minScore === undefined
      ? sql``
      : sql` WHERE candidates.score >= ${query.minScore - SCORE_ROUNDING}`;
  return sql`SELECT candidates.id, candidates.source_id, candidates.content, candidates.metadata, candidates.score FROM (SELECT id, source_id, content, metadata, 1 - (embedding <=> ${vector}::vector) AS score FROM ${sql.identifier(tableNames(spec).table)} WHERE scope = ${scope}${where} ORDER BY (embedding <=> ${vector}::vector) + 0, id COLLATE "C" LIMIT ${query.topK}) AS candidates${minScore} ORDER BY candidates.score DESC, candidates.id COLLATE "C" ASC`;
}

/**
 * The index search: it collects {@linkcode INDEX_CANDIDATES} candidates of the scope and filter,
 * sorts them, and reads the best `topK`. Every row carries how many candidates were found. When no
 * candidate is left to return, one row with a null `id` still carries that number.
 *
 * @param sql - The `sql` tag
 * @param spec - The collection
 * @param scope - The tenant scope
 * @param query - A validated query
 * @returns The statement; rows `{ id, source_id, content, metadata, score, candidates }`
 */
export function indexQueryStatement(
  sql: SqlTag,
  spec: VectorCollectionSpec,
  scope: string,
  query: VectorQuery,
): Statement {
  const vector = vectorLiteral(query.vector);
  const where =
    query.filter === undefined ? sql`` : sql` AND ${filterCondition(sql, query.filter)}`;
  const table = sql.identifier(tableNames(spec).table);
  const minScore =
    query.minScore === undefined ? sql`` : sql` AND 1 - b.d >= ${query.minScore - SCORE_ROUNDING}`;
  return sql`WITH a AS MATERIALIZED (SELECT id, embedding <=> ${vector}::vector AS d FROM ${table} WHERE scope = ${scope}${where} ORDER BY embedding <=> ${vector}::vector LIMIT ${INDEX_CANDIDATES}), b AS (SELECT id, d FROM a ORDER BY d + 0, id COLLATE "C" LIMIT ${query.topK}) SELECT m.id, m.source_id, m.content, m.metadata, 1 - b.d AS score, n.candidates FROM (SELECT count(*) AS candidates FROM a) n LEFT JOIN (b JOIN ${table} m ON m.scope = ${scope} AND m.id = b.id${minScore}) ON true ORDER BY b.d, b.id COLLATE "C"`;
}

/**
 * Translates a validated filter. Throws on anything outside the filter type —
 * a defence in depth behind the service's validation, never a silent skip.
 *
 * @param sql - The `sql` tag
 * @param filter - A validated filter
 * @returns The condition
 */
export function filterCondition(sql: SqlTag, filter: VectorFilter): unknown {
  if ('and' in filter) {
    return sql`(${sql.join(
      filter.and.map((child) => filterCondition(sql, child)),
      sql` AND `,
    )})`;
  }
  const key = filter.field;
  switch (filter.op) {
    case 'eq':
      return sql`(metadata -> ${key}::text) = ${JSON.stringify(filter.value)}::jsonb`;
    case 'in':
      return sql`(metadata -> ${key}::text) IN (SELECT jsonb_array_elements(${JSON.stringify(filter.value)}::jsonb))`;
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      const operator = { gt: '>', gte: '>=', lt: '<', lte: '<=' }[filter.op];
      return sql`(CASE WHEN jsonb_typeof(metadata -> ${key}::text) = 'number' THEN (metadata ->> ${key}::text)::double precision END) ${sql.raw(operator)} ${filter.value}`;
    }
    default:
      throw new TypeError(
        `pgvector: unsupported filter operator '${String((filter as { op: unknown }).op)}'`,
      );
  }
}
