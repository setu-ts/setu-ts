/**
 * Zero-dependency in-memory tenant data store.
 *
 * @module
 */
import {
  checkWritePrecondition,
  isPromiseLike,
  withHttpStatusHint,
  callbackAnswers,
  type CallbackAnswers,
  type WritePrecondition,
} from '@setu-ts/common';
import type { ITenantDataStore, ITenantIsolationStrategy } from '../interfaces/index.ts';
import type { MemoryTenantDataStoreOptions } from '../interfaces/index.ts';
import { checkIsolationStrategy, checks } from '../option-values.ts';

/**
 * A refused precondition: caller input, so `400` with a fixed detail — the
 * same answer the database-backed store gives (M128 audit L2).
 */
function preconditionRefusal(message: string): TypeError {
  return withHttpStatusHint(new TypeError(message), {
    status: 400,
    title: 'Bad Request',
    detail: 'The write precondition or its payload is invalid.',
  });
}

/** Whether `data` is an object of fields, not text, a list, a buffer or no object. */
function isWriteData(data: unknown): boolean {
  if (typeof data !== 'object' || data === null) return false;
  return !(Array.isArray(data) || ArrayBuffer.isView(data) || data instanceof ArrayBuffer);
}

/** The refusal of data that is not an object of fields. */
function writeDataRefusal(): Promise<never> {
  return Promise.reject(
    withHttpStatusHint(new TypeError('The data of a write must be an object of fields.'), {
      status: 400,
      title: 'Bad Request',
      detail: 'The write is not an object of fields.',
    }),
  );
}

/** Internal partition key type — either a string scope or tenant id. */
type ScopeKey = string;

/** A single row is stored as a mutable record. */
type Row = Record<string, unknown>;

/**
 * A zero-dependency in-memory `ITenantDataStore` that partitions rows by
 * strategy-derived scope (`'column'` → tenantId, `'schema'` → resolved schema,
 * `'database'` → resolved database).
 *
 * When `useIsolation` was never called (bare construction), scope defaults to
 * the raw `tenantId`.
 */
export class MemoryTenantDataStore implements ITenantDataStore {
  /** Top-level: Map<scope, Map<entity, Map<id, Row>>> */
  private readonly store = new Map<ScopeKey, Map<string, Map<string, Row>>>();

  private isolationStrategy: ITenantIsolationStrategy | null = null;

  /** The options object; an injected `generateId` is called on it. */
  private readonly options: MemoryTenantDataStoreOptions;
  /** The injected generator; `undefined` selects the counter. */
  private readonly generator: MemoryTenantDataStoreOptions['generateId'];
  /** Reads the generator's answer; one per store, so its line is logged once. */
  private readonly answers: CallbackAnswers;

  private idCounter = 0;

  /**
   * @param options - The id generator; refused unless it is a function
   * @throws {TypeError} When `generateId` is not a function
   */
  constructor(options?: MemoryTenantDataStoreOptions) {
    checks.object('options', options);
    this.options = options ?? {};
    this.generator = checks.func('generateId', this.options.generateId);
    this.answers = callbackAnswers('multi-tenancy-plugin', 'generateId');
  }

  /**
   * Receive the isolation strategy from the plugin's `register()`.
   *
   * @throws {TypeError} When the strategy is not one of the three kinds with the method of its kind
   */
  useIsolation(strategy: ITenantIsolationStrategy): void {
    checkIsolationStrategy('strategy', strategy);
    this.isolationStrategy = strategy;
  }

  /**
   * Derive the partition scope for a given tenant id using the active strategy.
   * Falls back to the raw tenant id when no strategy is set.
   */
  private deriveScope(tenantId: string): string {
    const s = this.isolationStrategy;
    if (!s) return tenantId;

    switch (s.kind) {
      case 'column':
        return tenantId;
      case 'schema':
        return s.resolveSchema(tenantId);
      case 'database':
        return s.resolveDatabase(tenantId);
    }
  }

  /**
   * Look up an entity map WITHOUT creating it. Read paths use this so that a
   * request carrying an unknown (or attacker-supplied) tenant id never
   * allocates a partition — otherwise arbitrary `x-tenant-id` headers would
   * grow the map unboundedly with zero writes.
   */
  private peekEntityMap(scope: ScopeKey, entity: string): Map<string, Row> | undefined {
    return this.store.get(scope)?.get(entity);
  }

  /** Look up an entity map, creating it on demand. Write paths only. */
  private getEntityMap(scope: ScopeKey, entity: string): Map<string, Row> {
    let scopeMap = this.store.get(scope);
    if (!scopeMap) {
      scopeMap = new Map();
      this.store.set(scope, scopeMap);
    }
    let entityMap = scopeMap.get(entity);
    if (!entityMap) {
      entityMap = new Map();
      scopeMap.set(entity, entityMap);
    }
    return entityMap;
  }

  /**
   * Copy a stored row on the way out. Rows are handed to callers as detached
   * snapshots: without this, mutating a returned entity would silently rewrite
   * the stored record (and `create` would hand back the live object).
   */
  private static snapshot(row: Row): Row {
    return { ...row };
  }

  findAll<E>(tenantId: string, entity: string): Promise<readonly E[]> {
    const scope = this.deriveScope(tenantId);
    const entityMap = this.peekEntityMap(scope, entity);
    if (!entityMap) return Promise.resolve([] as readonly E[]);
    return Promise.resolve(
      Array.from(entityMap.values(), MemoryTenantDataStore.snapshot) as readonly E[],
    );
  }

  findById<E, Id>(tenantId: string, entity: string, id: Id): Promise<E | null> {
    const scope = this.deriveScope(tenantId);
    const row = this.peekEntityMap(scope, entity)?.get(String(id));
    return Promise.resolve((row ? MemoryTenantDataStore.snapshot(row) : null) as E | null);
  }

  find<E>(
    tenantId: string,
    entity: string,
    filter: Readonly<Record<string, unknown>>,
  ): Promise<readonly E[]> {
    const scope = this.deriveScope(tenantId);
    const entityMap = this.peekEntityMap(scope, entity);
    if (!entityMap) return Promise.resolve([] as readonly E[]);

    const results: Row[] = [];
    for (const row of entityMap.values()) {
      if (this.matchesFilter(row, filter)) {
        results.push(MemoryTenantDataStore.snapshot(row));
      }
    }
    return Promise.resolve(results as readonly E[]);
  }

  create<E>(tenantId: string, entity: string, data: Readonly<Record<string, unknown>>): Promise<E> {
    if (!isWriteData(data)) return writeDataRefusal();
    // Determine the id key. A given id is kept as given, under its text key.
    const rowData = { ...data } as Row;
    if (typeof rowData.id === 'string' || typeof rowData.id === 'number') {
      return Promise.resolve(this.storeRow<E>(tenantId, entity, rowData, String(rowData.id)));
    }

    // An injected generator is called on its options object, and its answer
    // is read before anything is stored; a promise answer is awaited.
    const answer: unknown =
      this.generator === undefined ? `${++this.idCounter}` : this.generator.call(this.options);
    if (isPromiseLike(answer)) {
      return Promise.resolve(answer).then((settled: unknown) => {
        const idKey = this.answers.text(settled);
        rowData.id = idKey;
        return this.storeRow<E>(tenantId, entity, rowData, idKey);
      });
    }
    const idKey = this.answers.text(answer);
    rowData.id = idKey;
    return Promise.resolve(this.storeRow<E>(tenantId, entity, rowData, idKey));
  }

  /** Allocates the partition and stores the row under its id key. */
  private storeRow<E>(tenantId: string, entity: string, rowData: Row, idKey: string): E {
    const scope = this.deriveScope(tenantId);
    const entityMap = this.getEntityMap(scope, entity);

    // Stamp tenant column if using column strategy.
    if (this.isolationStrategy?.kind === 'column') {
      rowData[this.isolationStrategy.getTenantColumn()] = tenantId;
    }

    entityMap.set(idKey, rowData);
    return MemoryTenantDataStore.snapshot(rowData) as E;
  }

  update<E, Id>(
    tenantId: string,
    entity: string,
    id: Id,
    data: Readonly<Record<string, unknown>>,
  ): Promise<E | null> {
    if (!isWriteData(data)) return writeDataRefusal();
    const scope = this.deriveScope(tenantId);
    const existing = this.peekEntityMap(scope, entity)?.get(String(id));
    if (!existing) return Promise.resolve(null);

    // Ignore an `id` field in the update payload — the key is authoritative;
    // mutating it would create a key/field split that breaks findById.
    const safeData = { ...data };
    delete safeData.id;
    const updated = { ...existing, ...safeData };
    if (typeof updated.id !== 'string' && typeof updated.id !== 'number') {
      updated.id = id;
    }
    // `existing` came from an allocated map, so this lookup cannot allocate.
    this.getEntityMap(scope, entity).set(String(id), updated);
    return Promise.resolve(MemoryTenantDataStore.snapshot(updated) as E);
  }

  delete<Id>(tenantId: string, entity: string, id: Id): Promise<boolean> {
    const scope = this.deriveScope(tenantId);
    return Promise.resolve(this.peekEntityMap(scope, entity)?.delete(String(id)) ?? false);
  }

  /**
   * Updates the tenant's record only while every `where` member equals the
   * stored value (M128). The match and the write run in one synchronous step,
   * so no other call can interleave. A tenant column in `data` is ignored.
   *
   * Rejects (never throws synchronously) with a `400`-branded `TypeError` for
   * an invalid precondition or payload, or a `where` naming the tenant column.
   */
  async updateWhere<E, Id>(
    tenantId: string,
    entity: string,
    id: Id,
    where: WritePrecondition,
    data: Readonly<Record<string, unknown>>,
  ): Promise<E | null> {
    if (!isWriteData(data)) return await writeDataRefusal();
    const checked = this.checkedPrecondition(where, data);
    if (!this.matches(tenantId, entity, id, checked.where)) return null;
    const column = this.tenantColumn();
    const payload: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(checked.data ?? {})) {
      if (key !== column) payload[key] = value;
    }
    return await this.update<E, Id>(tenantId, entity, id, payload);
  }

  /**
   * Deletes the tenant's record only while every `where` member equals the
   * stored value, in one synchronous step.
   *
   * Rejects as {@linkcode updateWhere} does.
   */
  async deleteWhere<Id>(
    tenantId: string,
    entity: string,
    id: Id,
    where: WritePrecondition,
  ): Promise<boolean> {
    const checked = this.checkedPrecondition(where);
    if (!this.matches(tenantId, entity, id, checked.where)) return false;
    return await this.delete<Id>(tenantId, entity, id);
  }

  /** The column a `'column'` strategy stamps, or `undefined` for the other strategies. */
  private tenantColumn(): string | undefined {
    return this.isolationStrategy?.kind === 'column'
      ? this.isolationStrategy.getTenantColumn()
      : undefined;
  }

  /** Validates the precondition (and payload) and refuses one naming the tenant column. */
  private checkedPrecondition(
    where: WritePrecondition,
    data?: Readonly<Record<string, unknown>>,
  ): { where: WritePrecondition; data: Record<string, unknown> | undefined } {
    // The one-argument form checks the predicate alone; a delete has no payload.
    const checked =
      data === undefined ? checkWritePrecondition(where) : checkWritePrecondition(where, data);
    if (!checked.ok) throw preconditionRefusal(checked.problem);
    const column = this.tenantColumn();
    if (column !== undefined && Object.hasOwn(checked.where, column)) {
      throw preconditionRefusal(
        'A tenant-scoped precondition must not name the tenant column; the store sets it.',
      );
    }
    return checked;
  }

  /** Whether the tenant's stored record exists and equals `where` on every member. */
  private matches<Id>(tenantId: string, entity: string, id: Id, where: WritePrecondition): boolean {
    const row = this.peekEntityMap(this.deriveScope(tenantId), entity)?.get(String(id));
    if (row === undefined) return false;
    return Object.entries(where).every(([key, value]) => row[key] === value);
  }

  close(): Promise<void> {
    this.store.clear();
    return Promise.resolve();
  }

  /** Check whether a row matches all filter criteria. */
  private matchesFilter(row: Row, filter: Readonly<Record<string, unknown>>): boolean {
    for (const [key, value] of Object.entries(filter)) {
      if (row[key] !== value) return false;
    }
    return true;
  }
}
