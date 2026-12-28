/**
 * The service registered under `CAPABILITIES.VECTOR_STORE`. Every argument is
 * validated here, once, before the adapter is called (plan §3.10); a refused
 * call never reaches the backend.
 *
 * @module
 */
import {
  VectorCollectionUnknownError,
  VectorOperationUnsupportedError,
  VectorRecordError,
  VectorScopeRequiredError,
  describeValueKind,
  observeRefusedInput,
} from '@setu-ts/common';
import type {
  IRequestContext,
  IVectorStore,
  IVectorStoreAdapter,
  VectorMatch,
  VectorQuery,
  VectorRecord,
  VectorReplaceOptions,
} from '@setu-ts/common';
import type { ResolvedCollection } from './collection-spec.ts';
import { validateFilter } from './filter-validation.ts';
import { MAX_RECORDS_PER_CALL, MAX_RECORDS_PER_REPLACE, MAX_TOP_K, shownName } from './limits.ts';
import {
  validateId,
  validateIds,
  validateRecords,
  validateScope,
  validateVector,
} from './record-validation.ts';

/**
 * How the store finds a request's scope: from the request's tenant, or one
 * fixed scope for a store used without multi-tenancy.
 *
 * @since 0.12.0
 */
export type VectorStoreTenancy =
  | 'required'
  | {
      /** The one scope every call through `scopeFor` uses. */
      readonly fixed: string;
    };

/** Validates every call, then delegates to the adapter. */
export class VectorStoreService implements IVectorStore {
  readonly #adapter: IVectorStoreAdapter;
  readonly #collections: ReadonlyMap<string, ResolvedCollection>;
  readonly #fixed: string | undefined;

  /**
   * @param adapter - The opened adapter
   * @param collections - The validated collections
   * @param tenancy - How `scopeFor` resolves a scope
   */
  constructor(
    adapter: IVectorStoreAdapter,
    collections: ReadonlyMap<string, ResolvedCollection>,
    tenancy: VectorStoreTenancy,
  ) {
    this.#adapter = adapter;
    this.#collections = collections;
    this.#fixed = tenancy === 'required' ? undefined : validateScope(tenancy.fixed);
  }

  /** @inheritdoc */
  scopeFor(ctx: IRequestContext): string {
    // A fixed scope applies whatever the request's tenant, so tenant and
    // tenant-less requests never share rows (plan §3.3).
    if (this.#fixed !== undefined) return this.#fixed;
    const tenant = ctx.request.tenant?.id;
    if (tenant === undefined) throw new VectorScopeRequiredError();
    return validateScope(tenant);
  }

  /** @inheritdoc */
  async upsert(collection: string, scope: string, records: readonly VectorRecord[]): Promise<void> {
    const resolved = this.#collection(collection);
    const validScope = validateScope(scope);
    const valid = validateRecords(
      records,
      resolved.spec.dimensions,
      resolved.fields,
      MAX_RECORDS_PER_CALL,
      'upsert',
    );
    if (valid.length === 0) return;
    await this.#adapter.upsert(resolved.spec, validScope, valid);
  }

  /** @inheritdoc */
  async replaceSource(
    collection: string,
    scope: string,
    sourceId: string,
    records: readonly VectorRecord[],
    options?: VectorReplaceOptions,
  ): Promise<void> {
    const resolved = this.#collection(collection);
    const validScope = validateScope(scope);
    const validSource = validateId(sourceId, 'source id');
    const valid = validateRecords(
      records,
      resolved.spec.dimensions,
      resolved.fields,
      MAX_RECORDS_PER_REPLACE,
      'replaceSource',
    );
    for (const record of valid) {
      if (record.sourceId !== validSource) {
        throw new VectorRecordError('every record passed to replaceSource must carry its sourceId');
      }
    }
    const version = validateVersion(options);
    if (version === undefined) {
      await this.#adapter.replaceSource(resolved.spec, validScope, validSource, valid);
      return;
    }
    if (this.#adapter.versionedReplace !== true) {
      throw new VectorOperationUnsupportedError(
        `${this.#adapter.name}: replaceSource cannot write a version on this backend`,
      );
    }
    await this.#adapter.replaceSource(resolved.spec, validScope, validSource, valid, version);
  }

  /** @inheritdoc */
  async query(
    collection: string,
    scope: string,
    query: VectorQuery,
  ): Promise<readonly VectorMatch[]> {
    const resolved = this.#collection(collection);
    const validScope = validateScope(scope);
    // A promise has no topK, so a query with one is never taken for a promise.
    if (
      query === null ||
      typeof query !== 'object' ||
      (!('topK' in query) && describeValueKind(query) === 'a promise')
    ) {
      throw new VectorRecordError(
        `a query must be an object; received ${describeValueKind(query)}`,
      );
    }
    const validQuery = validateQuery(query, resolved);
    return await this.#adapter.query(resolved.spec, validScope, validQuery);
  }

  /** @inheritdoc */
  async delete(collection: string, scope: string, ids: readonly string[]): Promise<void> {
    const resolved = this.#collection(collection);
    const validScope = validateScope(scope);
    const validIds = validateIds(ids);
    if (validIds.length === 0) return;
    await this.#adapter.delete(resolved.spec, validScope, validIds);
  }

  /** @inheritdoc */
  async deleteScope(collection: string, scope: string): Promise<void> {
    const resolved = this.#collection(collection);
    await this.#adapter.deleteScope(resolved.spec, validateScope(scope));
  }

  #collection(name: string): ResolvedCollection {
    const resolved = typeof name === 'string' ? this.#collections.get(name) : undefined;
    if (resolved === undefined) throw new VectorCollectionUnknownError(shownName(name));
    return resolved;
  }
}

/** Checks a query and copies it. */
function validateQuery(query: VectorQuery, resolved: ResolvedCollection): VectorQuery {
  const { vector, topK, filter, minScore } = query;
  try {
    if (typeof topK !== 'number' || !Number.isInteger(topK) || topK < 1 || topK > MAX_TOP_K) {
      throw new VectorRecordError(
        `topK must be an integer from 1 to ${MAX_TOP_K}; received ${describeValueKind(topK)}`,
      );
    }
    if (
      minScore !== undefined &&
      (typeof minScore !== 'number' || !Number.isFinite(minScore) || minScore < -1 || minScore > 1)
    ) {
      throw new VectorRecordError(
        `minScore must be a finite number from -1 to 1; received ${describeValueKind(minScore)}`,
      );
    }
    return {
      vector: validateVector(vector, resolved.spec.dimensions),
      topK,
      ...(filter === undefined ? {} : { filter: validateFilter(filter, resolved.fields) }),
      ...(minScore === undefined ? {} : { minScore }),
    };
  } catch (refusal) {
    observeRefusedInput([query, vector, topK, filter, minScore]);
    throw refusal;
  }
}

/**
 * The version of a `replaceSource` call: absent, or a non-negative safe
 * integer. `NaN`, an infinity, a fraction or a negative number would make the
 * stored-version comparison accept or refuse everything, so each is refused.
 */
function validateVersion(options: VectorReplaceOptions | undefined): number | undefined {
  if (options === undefined) return undefined;
  // A promise is taken for an options object here, as for a `query` above: an
  // object that carries a version is never one. Naming the kind reads the
  // promise's later failure.
  if (
    options === null ||
    typeof options !== 'object' ||
    (!('version' in options) && describeValueKind(options) === 'a promise')
  ) {
    throw new VectorRecordError(
      `replaceSource options must be an object; received ${describeValueKind(options)}`,
    );
  }
  const { version } = options;
  if (version === undefined) return undefined;
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0) {
    throw new VectorRecordError(
      `a replaceSource version must be a non-negative safe integer; received ${describeValueKind(version)}`,
    );
  }
  return version;
}
