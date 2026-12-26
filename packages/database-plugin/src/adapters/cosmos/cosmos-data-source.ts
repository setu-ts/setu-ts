import { checkedSource, isWellFormedText } from '../../query/query-input.ts';
import { CONDITIONAL_WRITES_EXCLUSIVE, KEY_COLUMNS } from '../../encryption/key-columns.ts';
import { SerializationConflictError } from '../../errors.ts';
/**
 * Data-source factory and transaction handle for the Cosmos adapter.
 *
 * This owns the six `IDataSource` members plus `findPage` over one container,
 * translating each onto the SDK calls with the shapes measured against the
 * real service: a 404 point read RETURNS `{ statusCode: 404, resource:
 * undefined }` while `delete`, `patch` and `replace` on a missing item THROW,
 * a stale `IfMatch` answers 412, and a batch is atomic within one
 * partition-key value.
 *
 * The SDK's structural types live in `cosmos-client-types.ts`; the
 * inject-or-lazy client seam lives in `cosmos-client.ts`; the SQL translation
 * lives in `cosmos-query.ts`.
 *
 * @module
 */
import {
  assertPrimaryKeyUnchanged,
  InvalidCursorError,
  EntityNotFoundError,
  InvalidFieldValueError,
} from '@setu-ts/common';

import type {
  CursorPayload,
  KeysetClause,
  EntityKey,
  FilterExpression,
  IAdapterTransaction,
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
import type {
  CosmosItemResponse,
  CosmosPartitionKeyValue,
  CosmosPatchOperation,
  ICosmosContainer,
  ICosmosDatabase,
} from './cosmos-client-types.ts';
import type { CosmosTarget } from './cosmos-mapping.ts';
import {
  assertNoPrototypeField,
  ETAG_PROPERTY,
  fromDocument,
  isHiddenProperty,
  readPath,
  toDocument,
} from './cosmos-mapping.ts';
import type { PartitionKeyResolver, ResolvedPartitionKey } from './cosmos-partition-key.ts';
import { renderPaths } from './cosmos-partition-key.ts';
import { buildCountQuery, buildIdLookupQuery, buildQuery } from './cosmos-query.ts';
import { BatchBuffer } from './cosmos-transaction.ts';
import { CosmosConcurrentModificationError, UnsupportedQueryFeatureError } from '../../errors.ts';
import {
  matchesWhere,
  normalizePageQuery,
  PageNormalizationError,
  projectFields,
} from '../../query/query-builder.ts';

/**
 * The largest number of operations one `patch` request accepts.
 *
 * Exported for tests only — it is NOT part of the package's public surface, so
 * `src/index.ts` does not re-export it.
 *
 * A payload wider than this is served by a read-merge-replace instead. The
 * emulator accepted more, so this is the conservative side of a limit that
 * cannot be measured locally — refusing a legitimate update would be worse
 * than one extra round trip.
 */
export const MAX_PATCH_OPERATIONS = 10;

/** The identity field every Cosmos document carries. */
const DOCUMENT_ID_FIELD = 'id';

/**
 * Everything one data source is bound to.
 *
 * @internal
 */
export interface CosmosDataSourceContext {
  /** The database the container lives in. */
  readonly database: ICosmosDatabase;
  /** The resolved entity target. */
  readonly target: CosmosTarget;
  /** The shared per-container partition-key resolver. */
  readonly partitionKeys: PartitionKeyResolver;
  /**
   * The transaction write buffer, when this data source is transaction-scoped.
   * Absent, every write is applied immediately.
   */
  readonly buffer?: BatchBuffer;
}

/**
 * Whether a partition key is being read out of a repository-shaped KEY record
 * or out of a stored DOCUMENT. The two spell a mapped primary key differently.
 *
 * @internal
 */
type KeyShape = 'key' | 'document';

/**
 * A partition-key value read out of a row, beside the paths that were absent.
 *
 * @internal
 */
interface ReadPartitionKey {
  /** The value, scalar for a single path and an array for a hierarchical key. */
  readonly value: CosmosPartitionKeyValue;
  /** The partition-key paths the row did not carry. */
  readonly missing: readonly (readonly string[])[];
}

/**
 * The address of one document: its `id` and the partition-key value that
 * routes the request, plus the document itself when resolving the address
 * already had to read it.
 *
 * @internal
 */
interface DocumentAddress {
  /** The document id. */
  readonly id: string;
  /** The partition-key value. */
  readonly partitionKey: CosmosPartitionKeyValue;
  /** The document, when the address was resolved by finding it. */
  readonly document?: Record<string, unknown>;
}

/**
 * Creates a data source bound to one entity's container.
 *
 * @param context - The database, target, resolver, and optional write buffer
 * @returns The data source serving that entity
 * @since 0.2.0
 */
export function createCosmosDataSource(context: CosmosDataSourceContext): IDataSource {
  const { database, target, partitionKeys, buffer } = context;
  const container = (): ICosmosContainer => database.container(target.container);

  /**
   * Refuses a primary-key value Cosmos cannot store.
   *
   * @param value - The candidate id
   * @param operation - The calling member, for the message
   * @returns The id as a string
   * @throws {InvalidFieldValueError} When the value is not a string
   */
  const requireStringId = (value: unknown, operation: string): string => {
    if (typeof value !== 'string') {
      throw new InvalidFieldValueError(target.container, {
        cause: new Error(
          `CosmosAdapter.${operation}: a Cosmos document id must be a string, not a ` +
            `${typeof value}. The service refuses a non-string id ('Id must be a string.'), and ` +
            'converting it silently would return a key of a different type than the caller supplied.',
        ),
      });
    }
    return value;
  };

  /**
   * Reads the partition-key value for a document out of a row.
   *
   * @param row - The row (or composite key record) to read from
   * @param resolved - The container's partition key
   * @returns The value, scalar for a single path and an array for a hierarchical key
   */
  const partitionKeyOf = (
    row: Record<string, unknown>,
    resolved: ResolvedPartitionKey,
    shape: KeyShape,
  ): ReadPartitionKey => {
    const missing: (readonly string[])[] = [];
    const values = resolved.paths.map((path) => {
      // A composite EntityKey record is FLAT, so a nested partition-key path is
      // addressed there by its dotted join ('address.city'). A stored document
      // is nested and must be walked — and only walked: a document may legally
      // carry a literal `"address.city"` property alongside a nested
      // `address.city`, and preferring the flat read there picks the wrong
      // partition key, which made `delete` answer `false` for a row that
      // exists. So the dotted spelling is tried for a key record only.
      const flat = shape === 'key' ? row[path.join('.')] : undefined;
      let value = flat === undefined ? readPath(row, path) : flat;
      // A KEY record carries REPOSITORY field names, while a partition-key path
      // names a DOCUMENT field — and the two differ for a mapped primary key,
      // which is stored as `id`. A container partitioned on `/id` therefore has
      // to read the caller's own spelling. `partitionsByPrimaryKey` already
      // treats the two as equivalent on the scalar path, so without this the
      // same key was accepted as a scalar and refused as a composite.
      if (
        value === undefined &&
        shape === 'key' &&
        path.length === 1 &&
        path[0] === DOCUMENT_ID_FIELD &&
        target.primaryKey !== DOCUMENT_ID_FIELD
      ) {
        value = row[target.primaryKey];
      }
      // `undefined` is ABSENT; `null` is a partition-key value Cosmos stores,
      // so the two are told apart rather than collapsed.
      if (value === undefined) missing.push(path);
      return value as string | number | boolean | null;
    });
    return {
      value: values.length === 1 ? (values[0] as CosmosPartitionKeyValue) : values,
      missing,
    };
  };

  /**
   * Reads the partition key and refuses a value with any segment absent.
   *
   * A hierarchical key reads as an ARRAY, so a missing segment leaves a hole
   * inside it rather than making the whole value `undefined` — which the
   * service then answers with a 404, reporting "no such row" for a row that
   * exists. The single-path and hierarchical arms therefore share one refusal.
   *
   * @param row - The row or composite key record to read from
   * @param resolved - The container's partition key
   * @param operation - The calling member, for the message
   * @param subject - What the value was read from, for the message
   * @returns The partition-key value
   * @throws {Error} When any partition-key path is absent
   */
  const requirePartitionKey = (
    row: Record<string, unknown>,
    resolved: ResolvedPartitionKey,
    operation: string,
    subject: string,
    shape: KeyShape,
  ): CosmosPartitionKeyValue => {
    const read = partitionKeyOf(row, resolved, shape);
    if (read.missing.length > 0) {
      throw new Error(
        `CosmosAdapter.${operation}: ${subject} for '${target.container}' must carry the ` +
          `partition key ${renderPaths(resolved.paths)}, but ${renderPaths(
            read.missing,
          )} is absent. A Cosmos request carrying an incomplete partition key answers 404 rather ` +
          'than an error, so it would report "not found" for a row that exists.',
      );
    }
    return read.value;
  };

  /**
   * Resolves the address of one document from an {@linkcode EntityKey}.
   *
   * Three cases, measured rather than assumed. A composite record carrying the
   * partition key addresses the document directly. A scalar key whose
   * container partitions BY the primary-key field addresses it directly too.
   * Otherwise the partition key is unknown, so the document is found by a
   * cross-partition query — which is legitimate but can match two different
   * documents, because an `id` is unique only within a partition, and that
   * genuine ambiguity is refused rather than resolved by picking one.
   *
   * @param id - The key the caller supplied
   * @param operation - The calling member, for messages
   * @returns The resolved address, or `null` when no document has that key
   */
  const addressOf = async (id: EntityKey, operation: string): Promise<DocumentAddress | null> => {
    const resolved = await partitionKeys.resolve(target);
    if (typeof id === 'object') {
      const record = id as Record<string, string | number>;
      const keyValue = record[target.primaryKey];
      if (keyValue === undefined) {
        throw new Error(
          `CosmosAdapter.${operation}: the composite key for '${target.container}' must carry ` +
            `'${target.primaryKey}', but it carries ${JSON.stringify(Object.keys(record))}`,
        );
      }
      const partitionKey = requirePartitionKey(
        record,
        resolved,
        operation,
        'the composite key',
        'key',
      );
      return { id: requireStringId(keyValue, operation), partitionKey };
    }

    const scalar = requireStringId(id, operation);
    if (partitionsByPrimaryKey(resolved, target)) {
      return { id: scalar, partitionKey: scalar };
    }

    // The partition key is a different field, so it has to be found. Two rows
    // are fetched: one is the answer, two is a genuine ambiguity.
    const spec = buildIdLookupQuery(scalar, target);
    const found = await container().items.query(spec).fetchAll();
    if (found.resources.length === 0) return null;
    if (found.resources.length > 1) {
      throw new Error(
        `CosmosAdapter.${operation}: '${scalar}' matches more than one document in ` +
          `'${target.container}'. A Cosmos id is unique only within a partition, so pass the ` +
          `partition key alongside it: a composite key carrying '${target.primaryKey}' and ` +
          `${renderPaths(resolved.paths)}.`,
      );
    }
    const document = found.resources[0] as Record<string, unknown>;
    return {
      id: scalar,
      partitionKey: requirePartitionKey(
        document,
        resolved,
        operation,
        'the stored document',
        'document',
      ),
      document,
    };
  };

  /**
   * Runs a query and maps every row out of the driver's document shape.
   *
   * @param query - The normalized query
   * @param keyset - Optional continuation clauses
   * @returns The mapped rows
   */
  const runQuery = async (
    query: NormalizedQuery,
    keyset?: readonly (readonly KeysetClause[])[],
  ): Promise<Record<string, unknown>[]> => {
    const spec = buildQuery(query, target, keyset);
    const response = await container().items.query(spec).fetchAll();
    return response.resources.map((row) => fromDocument(row, target));
  };

  /**
   * Reads one document by address, answering `null` when it does not exist.
   *
   * @param address - The resolved address
   * @returns The raw document, or `null`
   * @throws {Error} When the 404 has a non-zero substatus: it is not about the item
   */
  const readDocument = async (
    address: DocumentAddress,
  ): Promise<Record<string, unknown> | null> => {
    if (address.document !== undefined) return address.document;
    const response = await container().item(address.id, address.partitionKey).read();
    // The SDK returns a 404 of a point read instead of throwing it.
    const { substatus } = response;
    if (response.statusCode === 404 && !isAboutItem(substatus)) {
      throw Object.assign(new Error(`Cosmos DB answered 404 with substatus ${substatus}.`), {
        code: 404,
        substatus,
      });
    }
    return response.resource ?? null;
  };

  /** Preserve the partition/key update rules on both write entry points. */
  const updatePayload = (
    address: DocumentAddress,
    resolved: ResolvedPartitionKey,
    data: Partial<Record<string, unknown>>,
  ): Record<string, unknown> => {
    assertNoPrototypeField(data as Record<string, unknown>);
    const payload = { ...data } as Record<string, unknown>;
    delete payload[target.primaryKey];
    delete payload[DOCUMENT_ID_FIELD];
    for (const [index, path] of resolved.paths.entries()) {
      const head = path[0] as string;
      if (!Object.prototype.hasOwnProperty.call(payload, head)) continue;
      const supplied = readPath(payload, path);
      const current = Array.isArray(address.partitionKey)
        ? address.partitionKey[index]
        : address.partitionKey;
      if (supplied !== current) {
        throw new Error(
          `CosmosAdapter.update: the payload would change the partition key ` +
            `${renderPaths([path])} of '${address.id}' in '${target.container}'. Cosmos cannot ` +
            'move an item between partitions — delete it and create it under the new key.',
        );
      }
      // A single-segment path IS the partition-key field, so restating it is
      // dropped. A nested one is left in place: its parent object carries
      // other fields the caller may legitimately be updating, and setting the
      // same partition-key value inside it changes nothing.
      if (path.length === 1) delete payload[head];
    }

    return payload;
  };

  /**
   * Refuses a write the unit of work's buffer cannot take for this row, before
   * any committed read. The row is the id AND its partition-key value: two
   * partitions can each hold the id. The partition key is compared whenever the
   * key alone names it (a composite key carrying it, or a container
   * partitioned by the id); otherwise the id alone decides, which is stricter.
   */
  const assertScope = async (id: EntityKey, conditional = false): Promise<void> => {
    if (buffer === undefined) return;
    const value = typeof id === 'object' ? id[target.primaryKey] : id;
    const resolved = await partitionKeys.resolve(target);
    let partitionKey: CosmosPartitionKeyValue | undefined;
    if (typeof id === 'object') {
      const read = partitionKeyOf(id as Record<string, unknown>, resolved, 'key');
      if (read.missing.length === 0) partitionKey = read.value;
    } else if (partitionsByPrimaryKey(resolved, target)) {
      partitionKey = String(id);
    }
    buffer.assertWrite(target.container, String(value), conditional, partitionKey);
  };

  /** Re-check after contention, guarding every write against the exact version read. */
  const guardedWrite = async (
    id: EntityKey,
    where: WritePrecondition,
    data?: Partial<Record<string, unknown>>,
  ): Promise<Record<string, unknown> | null> => {
    await assertScope(id, true);
    for (let round = 0; round < 3; round += 1) {
      const address = await addressOf(id, 'conditional-write');
      if (address === null) return null;
      const existing = await readDocument(address);
      if (existing === null || !matchesWhere(fromDocument(existing, target), where)) return null;
      const etag = existing[ETAG_PROPERTY];
      if (typeof etag !== 'string') {
        throw new Error(
          `Cosmos conditional write on '${target.container}' requires the read document's _etag.`,
        );
      }
      if (buffer !== undefined) {
        if (data === undefined) {
          buffer.add({
            container: target.container,
            partitionKey: address.partitionKey,
            operation: { operationType: 'Delete', id: address.id, ifMatch: etag },
          });
          return fromDocument(existing, target);
        }
        const resolved = await partitionKeys.resolve(target);
        const merged = { ...existing, ...updatePayload(address, resolved, data) };
        buffer.add({
          container: target.container,
          partitionKey: address.partitionKey,
          operation: {
            operationType: 'Replace',
            id: address.id,
            resourceBody: merged,
            ifMatch: etag,
          },
        });
        return fromDocument(merged, target);
      }
      const item = container().item(address.id, address.partitionKey);
      const options = { accessCondition: { type: 'IfMatch' as const, condition: etag } };
      try {
        if (data === undefined) {
          await item.delete(options);
          return fromDocument(existing, target);
        }
        const resolved = await partitionKeys.resolve(target);
        const merged = { ...existing, ...updatePayload(address, resolved, data) };
        const replaced = await item.replace(merged, options);
        return fromDocument(replaced.resource ?? merged, target);
      } catch (error) {
        if (isMissingItem(error)) return null;
        if (statusOf(error) !== 412) throw error;
      }
    }
    throw new CosmosConcurrentModificationError(
      `Cosmos conditional write on '${target.container}' encountered contention in all 3 rounds.`,
    );
  };

  return checkedSource({
    // A declared partition-key field is part of a document's address too:
    // encrypted, every update naming it would change the partition key.
    [KEY_COLUMNS]: [
      ...new Set([target.primaryKey, ...(target.partitionKeyPaths ?? []).map((path) => path[0]!)]),
    ],
    // In a unit of work a conditional write must be the row's only write.
    ...(buffer === undefined ? {} : { [CONDITIONAL_WRITES_EXCLUSIVE]: true }),
    findAll: (query: NormalizedQuery): Promise<Record<string, unknown>[]> => runQuery(query),

    findById: async (id: EntityKey): Promise<Record<string, unknown> | null> => {
      const address = await addressOf(id, 'findById');
      if (address === null) return null;
      const document = await readDocument(address);
      return document === null ? null : fromDocument(document, target);
    },

    create: async (data: Partial<Record<string, unknown>>): Promise<Record<string, unknown>> => {
      const document = toDocument(data as Record<string, unknown>, target);
      if (document[DOCUMENT_ID_FIELD] !== undefined) {
        requireStringId(document[DOCUMENT_ID_FIELD], 'create');
      }
      if (buffer !== undefined) {
        // Deferred write (the D1 shape): the row returned describes what WILL
        // be written. An id the caller did not supply cannot be reported here,
        // because the SDK mints it when the operation is actually sent.
        const resolved = await partitionKeys.resolve(target);
        buffer.add({
          container: target.container,
          // A batch is addressed by ONE partition-key value, so an incomplete
          // one here would send the whole batch to the wrong place.
          partitionKey: requirePartitionKey(document, resolved, 'create', 'the row', 'document'),
          operation: { operationType: 'Create', resourceBody: document },
        });
        return fromDocument(document, target);
      }
      const created = await container().items.create(document);
      return fromDocument(created.resource ?? document, target);
    },

    update: async (
      id: EntityKey,
      data: Partial<Record<string, unknown>>,
    ): Promise<Record<string, unknown>> => {
      data = { ...data };
      assertPrimaryKeyUnchanged(target.container, [target.primaryKey], id, data);
      await assertScope(id);
      const address = await addressOf(id, 'update');
      if (address === null) throw missingRow(target);
      const resolved = await partitionKeys.resolve(target);

      // The primary key never travels in an update payload: `id` already
      // addresses the row and no adapter moves a row to a new key. A
      // partition-key field is different — a `replace` that changes one
      // answers 404 rather than moving the item, so a genuine change is
      // refused by name while a restatement of the current value is dropped.
      const payload = updatePayload(address, resolved, data);

      if (buffer !== undefined) {
        // The row is read to honour the contract's missing-row throw, NOT to
        // build the write: a `Replace` assembled from a committed read would
        // discard both a concurrent writer's other fields and any earlier
        // buffered update of the same row (measured — two such replaces answer
        // 200 and the first one's change is gone). A `Patch` writes only the
        // fields the payload names and two of them COMPOSE, which is why this
        // is the same operation the non-transactional path already uses.
        const existing = await readDocument(address);
        if (existing === null) throw missingRow(target);
        const merged = { ...existing, ...payload };
        const fields = Object.entries(payload);
        if (fields.length === 0) return fromDocument(existing, target);
        if (fields.length <= MAX_PATCH_OPERATIONS && isPatchable(fields)) {
          buffer.add({
            container: target.container,
            partitionKey: address.partitionKey,
            operation: {
              operationType: 'Patch',
              id: address.id,
              resourceBody: { operations: patchOperations(fields) },
            },
          });
        } else {
          // Wider than one patch accepts, so the whole document is written.
          // That cannot compose, which is why `BatchBuffer` refuses this write
          // when the transaction has already written the same row.
          buffer.add({
            container: target.container,
            partitionKey: address.partitionKey,
            operation: { operationType: 'Replace', id: address.id, resourceBody: merged },
          });
        }
        return fromDocument(merged, target);
      }

      const item = container().item(address.id, address.partitionKey);
      const fields = Object.entries(payload);
      if (fields.length === 0) {
        // Nothing left to write. Read the row rather than sending an empty
        // patch, which is a write that changes nothing.
        const existing = await readDocument(address);
        if (existing === null) throw missingRow(target);
        return fromDocument(existing, target);
      }
      if (fields.length <= MAX_PATCH_OPERATIONS && isPatchable(fields)) {
        const patched = await mapMissing(item.patch(patchOperations(fields)), target);
        return fromDocument(patched.resource ?? {}, target);
      }

      // Wider than one patch request accepts: read, merge, and replace
      // conditionally on the `_etag` the read returned, so a concurrent writer
      // is reported rather than silently overwritten.
      const existing = await readDocument(address);
      if (existing === null) throw missingRow(target);
      const etag = existing[ETAG_PROPERTY];
      const merged = { ...existing, ...payload };
      const replaced = await item
        .replace(
          merged,
          typeof etag === 'string' ? { accessCondition: { type: 'IfMatch', condition: etag } } : {},
        )
        .catch((error: unknown) => {
          if (statusOf(error) === 412) {
            throw new CosmosConcurrentModificationError(
              `CosmosAdapter.update: '${address.id}' in '${target.container}' was modified by ` +
                'another writer between the read and the write of a payload too wide for a single ' +
                'patch request. Retry the update.',
            );
          }
          if (isMissingItem(error)) throw missingRow(target);
          throw error;
        });
      return fromDocument(replaced.resource ?? merged, target);
    },

    delete: async (id: EntityKey): Promise<boolean> => {
      await assertScope(id);
      const address = await addressOf(id, 'delete');
      if (address === null) return false;
      if (buffer !== undefined) {
        // A deferred delete reports whether a COMMITTED row matched, and the
        // delete itself lands at commit — the contract's deferred-write clause.
        const existing = await readDocument(address);
        if (existing === null) return false;
        buffer.add({
          container: target.container,
          partitionKey: address.partitionKey,
          operation: { operationType: 'Delete', id: address.id },
        });
        return true;
      }
      try {
        await container().item(address.id, address.partitionKey).delete();
        return true;
      } catch (error) {
        // A missing document is a 404 THROW here, unlike the point read, which
        // returns. The contract answers `false` rather than propagating.
        if (isMissingItem(error)) return false;
        throw error;
      }
    },

    async updateWhere(id, where, data) {
      const checked = checkWritePrecondition(where, data);
      if (!checked.ok) {
        throw new UnsupportedQueryFeatureError('write-precondition', 'cosmos', checked.problem);
      }
      where = checked.where;
      data = checked.data;
      assertPrimaryKeyUnchanged(target.container, [target.primaryKey], id, data);
      return await guardedWrite(id, where, data);
    },
    async deleteWhere(id, where) {
      const checked = checkWritePrecondition(where);
      if (!checked.ok) {
        throw new UnsupportedQueryFeatureError('write-precondition', 'cosmos', checked.problem);
      }
      where = checked.where;
      return (await guardedWrite(id, where)) !== null;
    },

    count: async (where: Record<string, unknown>, filter?: FilterExpression): Promise<number> => {
      const spec = buildCountQuery(where, filter, target);
      const response = await container().items.query(spec).fetchAll();
      const first = response.resources[0];
      return typeof first === 'number' ? first : 0;
    },

    findPage: async (query: NormalizedQuery): Promise<PageResult> => {
      // The portable keyset pipeline every adapter shares. Cosmos returns no
      // continuation token for a query carrying ORDER BY (measured), and a page
      // without a stable sort is not a page — so the portable cursor is not a
      // fallback here, it is the only mechanism the service supports.
      const normalized = normalizePageQuery(query);
      if (normalized instanceof PageNormalizationError) return Promise.reject(normalized);

      let decoded: CursorPayload | null = null;
      if (normalized.cursor !== undefined) {
        decoded = decodeCursor(normalized.cursor);
        if (decoded === null) {
          return Promise.reject(
            new InvalidCursorError(`Entity '${target.container}': malformed cursor token.`),
          );
        }
      }

      const fingerprint = sortFingerprint(normalized.orderBy, {
        entity: target.entity,
        keyColumns: [target.primaryKey],
      });
      if (decoded !== null && decoded.sortFingerprint !== fingerprint) {
        return Promise.reject(
          new InvalidCursorError(`Entity '${target.container}': cursor fingerprint mismatch.`),
        );
      }
      if (
        decoded !== null &&
        (decoded.keyValues.length !== [target.primaryKey].length ||
          decoded.orderedValues.length !== Object.keys(normalized.orderBy).length)
      ) {
        return Promise.reject(
          new InvalidCursorError(`Entity '${target.container}': cursor key shape mismatch.`),
        );
      }

      // `resolveKeysetSort` appends the primary key ASCENDING as the tiebreaker,
      // preserving the caller's own sort fields and directions ahead of it. On a
      // real account each paged container therefore needs a composite index
      // matching that shape: `(sort field ASC, id ASC)` or
      // `(sort field DESC, id ASC)`, and for several sort fields their declared
      // order and directions followed by `id ASC`.
      const keyColumns = [target.primaryKey];
      const keysetSort = resolveKeysetSort(normalized.orderBy, keyColumns);
      const nullable = (): boolean => true;
      if (decoded !== null) {
        if (
          [...decoded.orderedValues, ...decoded.keyValues].some(
            (value) => typeof value === 'string' && !isWellFormedText(value),
          )
        ) {
          return Promise.reject(
            new InvalidCursorError(`Entity '${target.container}': cursor text is not valid.`),
          );
        }
        assertCursorKinds(decoded, normalized.orderBy, keyColumns, {
          nullable,
          missing: true,
          scalar: (field, value) => field !== target.primaryKey || typeof value === 'string',
        });
      }
      const keyset =
        decoded === null
          ? undefined
          : keysetAfter(decoded, normalized.orderBy, keyColumns, {
              nulls: 'lowest',
              nullable,
              distinguishesMissing: true,
            });
      // The projection is widened to the key and ordered columns so the probe
      // can mint a cursor, then narrowed back to what the caller asked for.
      const internalSelect =
        normalized.select.length > 0
          ? [...new Set([...normalized.select, ...keyColumns, ...Object.keys(normalized.orderBy)])]
          : [];
      const rows = await runQuery(
        {
          ...normalized,
          orderBy: keysetSort,
          limit: normalized.limit > 0 ? normalized.limit + 1 : normalized.limit,
          select: internalSelect,
        },
        keyset,
      );

      const hasMore = normalized.limit > 0 && rows.length > normalized.limit;
      const pageRows = hasMore ? rows.slice(0, normalized.limit) : rows;
      const nextCursor = mintNextCursor(
        pageRows,
        normalized.orderBy,
        keyColumns,
        fingerprint,
        hasMore,
        // A stored value the row does not carry stays `undefined`, refused by name.
        (row, field) =>
          row[field] === undefined && !isHiddenProperty(field, target) ? { t: 'U' } : row[field],
      );
      return {
        rows:
          internalSelect.length > 0
            ? pageRows.map(
                (row) => projectFields(row, normalized.select) as Record<string, unknown>,
              )
            : pageRows,
        nextCursor,
      };
    },
  });
}

/**
 * Translates a payload's field list into `set` patch operations.
 *
 * One owner for both the immediate patch and the buffered one, so the two
 * cannot drift about how a field name becomes a patch path.
 *
 * @param fields - The payload entries to write
 * @returns The patch operations, in payload order
 * @since 0.2.0
 */
export function patchOperations(
  fields: readonly (readonly [string, unknown])[],
): CosmosPatchOperation[] {
  return fields.map(([field, value]) => ({ op: 'set', path: `/${field}`, value }));
}

/**
 * Whether every field in a payload can be addressed by a patch path.
 *
 * A patch path is a JSON Pointer, in which `/` separates segments — so a field
 * whose NAME contains one cannot be addressed by `/${field}`: a strict reader
 * treats it as a nested path (and can silently write to a different location
 * when that nesting happens to exist), while the emulator refuses it outright
 * with `Set Operation can only create a child object of an existing node`.
 *
 * RFC 6901 escaping (`~1`) is deliberately NOT applied. Measured against the
 * emulator, it does not decode the escape: patching `/a~1b` created a property
 * literally named `a~1b` and left `a/b` untouched — turning a loud refusal into
 * a silent write to the wrong property, which is strictly worse. So such a
 * payload takes the whole-document replace path, which addresses no pointer at
 * all and writes the field correctly on either backend.
 *
 * `~` takes the same route, for the same reason read from the other side.
 * Microsoft documents a patch path as escaping `~` to `~0`, so a strict service
 * reads a literal `~` as the start of an escape; the emulator writes it
 * literally instead. Emitting the literal is therefore right on one backend and
 * unknown on the other, and escaping is right on one and wrong on the other —
 * so neither is emitted and the replace path settles it.
 *
 * @param fields - The payload entries to write
 * @returns `true` when every field name is expressible as a pointer segment
 * @since 0.2.0
 */
export function isPatchable(fields: readonly (readonly [string, unknown])[]): boolean {
  return fields.every(([field]) => !field.includes('/') && !field.includes('~'));
}

/**
 * Whether a container partitions by the very field that carries the primary
 * key, which is what makes a scalar key sufficient for a point read.
 *
 * @param resolved - The container's partition key
 * @param target - The resolved entity target
 * @returns `true` when the single partition-key path is the primary-key field
 * @since 0.2.0
 */
export function partitionsByPrimaryKey(
  resolved: ResolvedPartitionKey,
  target: CosmosTarget,
): boolean {
  if (resolved.paths.length !== 1) return false;
  const path = resolved.paths[0] as readonly string[];
  if (path.length !== 1) return false;
  return path[0] === target.primaryKey || path[0] === DOCUMENT_ID_FIELD;
}

/**
 * The HTTP status an SDK error carries, when it carries one.
 *
 * @param error - The thrown value
 * @returns The status code, or `undefined`
 * @since 0.2.0
 */
export function statusOf(error: unknown): number | undefined {
  if (error === null || typeof error !== 'object') return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'number' ? code : undefined;
}

/**
 * Whether the `substatus` of a 404 says that the item is missing. Any other one
 * names a fault, such as a read session the replica has not reached (1002) or a
 * container that does not exist (1003).
 */
function isAboutItem(substatus: unknown): boolean {
  return substatus === undefined || substatus === 0;
}

/**
 * Whether a 404 is about the item, and not a fault that must reach the caller.
 *
 * @param error - The caught value
 * @returns `true` when the item does not exist
 */
function isMissingItem(error: unknown): boolean {
  if (statusOf(error) !== 404) return false;
  return isAboutItem((error as { substatus?: unknown }).substatus);
}

/**
 * The error `update` throws when no row carries the key.
 *
 * @param target - The resolved entity target
 * @returns The error to throw
 * @since 0.2.0
 */
export function missingRow(target: CosmosTarget): Error {
  return new EntityNotFoundError(`The '${target.entity}' record does not exist.`, {
    entity: target.entity,
  });
}

/**
 * Translates a 404 from a write into the contract's missing-row error.
 *
 * @param pending - The in-flight SDK call
 * @param target - The resolved entity target
 * @returns The response, when the write succeeded
 * @since 0.2.0
 */
export async function mapMissing(
  pending: Promise<CosmosItemResponse<Record<string, unknown>>>,
  target: CosmosTarget,
): Promise<CosmosItemResponse<Record<string, unknown>>> {
  try {
    return await pending;
  } catch (error) {
    if (isMissingItem(error)) throw missingRow(target);
    throw error;
  }
}

/**
 * A failed Cosmos transactional batch with its machine-readable failure code.
 *
 * Kept internal: callers receive the classified package error at the service
 * boundary, while this preserves the backend's code for that classifier and
 * the operator-facing message for logs.
 */
class CosmosTransactionBatchError extends Error {
  override readonly name = 'CosmosTransactionBatchError';

  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * The transaction handle: a deferred-write Unit of Work whose buffer is
 * flushed as ONE transactional batch at commit.
 *
 * @since 0.2.0
 */
export class CosmosTransaction implements IAdapterTransaction {
  readonly #database: ICosmosDatabase;
  readonly #partitionKeys: PartitionKeyResolver;
  readonly #resolveTarget: (entity: string) => CosmosTarget;
  readonly #buffer = new BatchBuffer();
  #settled = false;

  /**
   * Creates the handle.
   *
   * @param database - The database every scoped data source targets
   * @param partitionKeys - The shared per-container partition-key resolver
   * @param resolveTarget - Resolves an entity name to its target
   */
  constructor(
    database: ICosmosDatabase,
    partitionKeys: PartitionKeyResolver,
    resolveTarget: (entity: string) => CosmosTarget,
  ) {
    this.#database = database;
    this.#partitionKeys = partitionKeys;
    this.#resolveTarget = resolveTarget;
  }

  /**
   * Opens a data source whose writes join this transaction's batch.
   *
   * @param entity - The entity name
   * @returns A data source that buffers its writes
   */
  createDataSource(entity: string): IDataSource {
    return createCosmosDataSource({
      database: this.#database,
      target: this.#resolveTarget(entity),
      partitionKeys: this.#partitionKeys,
      buffer: this.#buffer,
    });
  }

  /**
   * Flushes every buffered write as one transactional batch.
   *
   * An empty transaction sends nothing rather than an empty batch, and a batch
   * that reports a non-2xx overall code is surfaced with the per-operation
   * status codes, because that is what names the operation that failed.
   *
   * @throws {Error} When the batch reports a failure
   */
  async commit(): Promise<void> {
    this.#settle('commit');
    if (this.#buffer.isEmpty()) return;
    const containerName = this.#buffer.container() as string;
    const partitionKey = this.#buffer.partitionKey() as CosmosPartitionKeyValue;
    const operations = this.#buffer.operations();
    const response = await this.#database
      .container(containerName)
      .items.batch(operations, partitionKey);
    // Success is exactly 200. A batch whose operations did not all apply answers
    // **207** with per-operation statuses (measured: 424 for the operations the
    // failure aborted, and the real fault's own status beside them), so a
    // `>= 300` threshold would report a rolled-back batch as committed.
    const code = response.code ?? 200;
    if (code !== 200) {
      const operationStatuses = (response.result ?? []).map((entry) => entry.statusCode);
      // A 207 batch lists the actual refusal beside the dependent 424s. Keep
      // that root status rather than losing it to the aggregate response.
      const failureIndex = operationStatuses.findIndex((status) => status >= 300 && status !== 424);
      const failureCode = operationStatuses[failureIndex] ?? code;
      const statuses = operationStatuses.join(', ');
      const error = new CosmosTransactionBatchError(
        failureCode,
        `CosmosAdapter: the transactional batch on '${containerName}' failed with status ${code} ` +
          `(per-operation: ${statuses}). The batch is atomic, so no operation was applied.`,
      );
      // A buffered write loses its row two ways. Measured on the emulator, the
      // service checks existence before the ETag: a stale `ifMatch` on a row
      // still present answers 412, and a conditional or plain Replace/Patch of
      // a row deleted since the call answers 404. Each is the same lost race
      // (the call read the row; another writer changed it before commit).
      const failed = operations[failureIndex];
      const lostRow =
        failed !== undefined &&
        (failed.ifMatch !== undefined ||
          failed.operationType === 'Replace' ||
          failed.operationType === 'Patch');
      if (failureCode === 412 || (failureCode === 404 && lostRow))
        throw new SerializationConflictError(
          'Cosmos transaction lost a write precondition; all writes were rolled back.',
          { cause: error },
        );
      throw error;
    }
  }

  /**
   * Discards every buffered write. Nothing was ever sent, so nothing is
   * undone.
   */
  rollback(): Promise<void> {
    // Idempotent, unlike `commit`, and that asymmetry is load-bearing rather
    // than lenient: `DatabaseService.transaction()` rolls back inside a `catch`
    // that also runs when `commit()` itself failed, and `commit()` marks the
    // handle settled BEFORE it awaits the batch. A refusal here would therefore
    // replace the batch's own diagnostic — its status and per-operation codes,
    // the only thing naming the operation that failed — with a message about
    // rollback, on every throttled or rejected batch. `D1Adapter` records the
    // same reasoning for the same call pattern, and `MongoAdapter` returns
    // early on `#finalized`.
    this.#settled = true;
    this.#buffer.clear();
    return Promise.resolve();
  }

  /**
   * Refuses a second settlement of the same handle.
   *
   * Called from `commit`, which is `async`, so this throw becomes a rejection.
   * `rollback` deliberately does NOT call it — see the note there.
   *
   * @param operation - The member being called
   * @throws {Error} When the transaction has already settled
   */
  #settle(operation: string): void {
    if (this.#settled) {
      throw new Error(
        `CosmosAdapter: this transaction has already settled; ${operation} is a no-op`,
      );
    }
    this.#settled = true;
  }
}
