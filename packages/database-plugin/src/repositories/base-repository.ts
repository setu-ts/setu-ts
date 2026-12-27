/**
 * Base repository that normalizes query options and delegates data
 * operations to an adapter-specific data source.
 *
 * @module
 */
import type { EntityKey, IDataSource, WritePrecondition } from '@setu-ts/common';
import { checkWritePrecondition } from '@setu-ts/common';
import type { CountOptions, FindOptions, Page, PageOptions } from '../query/find-options.ts';
import {
  normalizeCountOptions,
  normalizePageQuery,
  normalizeQuery,
  PageNormalizationError,
} from '../query/query-builder.ts';
import { checkEntityKey } from '../query/query-input.ts';
import type { IRepository } from '../interfaces/index.ts';
import type { DatabaseAdapterType } from '../interfaces/index.ts';
import { UnsupportedQueryFeatureError } from '../errors.ts';
import { unwrapExactText, wrapExactText } from '../tenancy/exact-text.ts';

/**
 * The data-access seam adapter-specific implementations provide, keeping
 * {@linkcode BaseRepository} decoupled from concrete ORM clients.
 *
 * @deprecated Use {@linkcode IDataSource} from `@setu-ts/common`
 * instead — the port was promoted there in M52c so a backend living in
 * another package can implement it. This alias is the same type and keeps
 * working; it will be removed in the next major version.
 * @example
 * ```typescript
 * // Before
 * import type { DataSource } from '@setu-ts/database-plugin';
 * // After
 * import type { EntityKey, IDataSource } from '@setu-ts/common';
 * ```
 * @since 0.1.0
 */
export type DataSource = IDataSource;

/**
 * Shared repository implementation that normalizes options and delegates
 * data operations to a {@linkcode DataSource}.
 *
 * Subclassing is intentional here: adapter-specific repositories extend
 * this class and provide their own {@linkcode DataSource} wire-up.
 *
 * @typeParam Entity - Entity shape
 * @typeParam Id - Primary key type, constrained to {@linkcode EntityKey}
 * @typeParam Create - The data {@linkcode BaseRepository.create} takes. Defaults to `Partial<Entity>`
 * @since 0.1.0
 */
export abstract class BaseRepository<
  Entity,
  Id extends EntityKey = string,
  Create = Partial<Entity>,
> implements IRepository<Entity, Id, Create> {
  /**
   * Creates a new repository instance.
   *
   * @param dataSource - The underlying data source for this entity
   */
  protected constructor(
    /** The underlying data source for this entity. */
    protected readonly _dataSource: DataSource,
    /** Bound adapter, used when a conditional operation is unsupported. @since 0.14.0 */
    private readonly _adapterType?: DatabaseAdapterType | undefined,
  ) {}

  async findById(id: Id): Promise<Entity | null> {
    const entity = await this._dataSource.findById(this.keyOf(id));
    if (!entity) return null;
    return this.toEntity(entity);
  }

  async findAll(options?: FindOptions<Entity>): Promise<Entity[]> {
    // The DataSource owns query evaluation — every adapter applies `where`,
    // `orderBy`, `offset`/`limit` and `select` itself (Prisma and Drizzle push
    // down or evaluate; the memory adapter uses the shared helpers). Re-applying
    // any of it here corrupted the result:
    //
    //   `offset` was applied TWICE, so `{ limit: 3, offset: 3 }` sliced index 3
    //   of an already-offset 3-row page and every page after the first came back
    //   EMPTY — through the public `repository.findAll()` surface, on all three
    //   adapters. `where` was re-checked with strict equality too, which drops
    //   rows a database matched on a non-primitive value (a `Date`, a Decimal).
    const query = normalizeQuery(options);
    if (query.limit === 0) return [];
    const results = await this._dataSource.findAll(query);
    return results.map((row) => this.toEntity(row));
  }

  /** Find the first entity that matches the supplied query options. */
  async findOne(options?: FindOptions<Entity>): Promise<Entity | null> {
    const results = await this.findAll({ ...options, limit: 1 });
    return results[0] ?? null;
  }

  async create(data: Create): Promise<Entity> {
    const created = await this._dataSource.create(data as Partial<Record<string, unknown>>);
    return this.toEntity(created);
  }

  async update(id: Id, data: Partial<Entity>): Promise<Entity> {
    const updated = await this._dataSource.update(
      this.keyOf(id),
      data as Partial<Record<string, unknown>>,
    );
    return this.toEntity(updated);
  }

  async delete(id: Id): Promise<boolean> {
    return await this._dataSource.delete(this.keyOf(id));
  }

  /**
   * Apply an update only while the key and predicate match.
   *
   * @param id - Primary key
   * @param where - Non-empty equality precondition
   * @param data - Non-empty update payload
   * @returns The updated entity, or `null` when not matched
   * @throws {UnsupportedQueryFeatureError} For invalid input or an unsupported source, before I/O
   * @throws {InvalidQueryError} When `data` names more than 10,000 fields
   * @since 0.9.0
   */
  async updateWhere(
    id: Id,
    where: WritePrecondition,
    data: Partial<Entity>,
  ): Promise<Entity | null> {
    const plain = unwrapExactText(where);
    const checked = checkWritePrecondition(plain.where, data);
    if (!checked.ok) {
      throw new UnsupportedQueryFeatureError(
        'write-precondition',
        'database-plugin',
        checked.problem,
      );
    }
    where = wrapExactText(checked.where, plain.exact);
    if (this._dataSource.updateWhere === undefined) {
      throw new UnsupportedQueryFeatureError(
        'conditional-write',
        this._adapterType ?? 'database-plugin',
        'The bound data source lacks updateWhere.',
      );
    }
    const row = await this._dataSource.updateWhere(this.keyOf(id), where, checked.data);
    return row === null ? null : this.toEntity(row);
  }

  /**
   * Apply a delete only while the key and predicate match.
   *
   * @param id - Primary key
   * @param where - Non-empty equality precondition
   * @returns Whether the delete applied
   * @throws {UnsupportedQueryFeatureError} For invalid input or an unsupported source, before I/O
   * @since 0.9.0
   */
  async deleteWhere(id: Id, where: WritePrecondition): Promise<boolean> {
    const plain = unwrapExactText(where);
    const checked = checkWritePrecondition(plain.where);
    if (!checked.ok) {
      throw new UnsupportedQueryFeatureError(
        'write-precondition',
        'database-plugin',
        checked.problem,
      );
    }
    where = wrapExactText(checked.where, plain.exact);
    if (this._dataSource.deleteWhere === undefined) {
      throw new UnsupportedQueryFeatureError(
        'conditional-write',
        this._adapterType ?? 'database-plugin',
        'The bound data source lacks deleteWhere.',
      );
    }
    return await this._dataSource.deleteWhere(this.keyOf(id), where);
  }

  async exists(id: Id): Promise<boolean> {
    const entity = await this.findById(id);
    return entity !== null;
  }

  async count(options?: CountOptions<Entity>): Promise<number> {
    const { where, filter } = normalizeCountOptions(options);
    return await this._dataSource.count(where, filter);
  }

  /**
   * Find a page of entities by cursor pagination.
   *
   * Refuses by name with {@linkcode UnsupportedQueryFeatureError} when the
   * bound data source does not expose a `findPage` member — a custom data
   * source; every shipped adapter implements it. Absence means "cannot page
   * by cursor", never "there are no more rows".
   *
   * @param options - Find options, optionally carrying a cursor
   * @returns The page of entities plus a `nextCursor`
   * @throws {UnsupportedQueryFeatureError} When the data source lacks `findPage`
   * @throws {PageNormalizationError} When the query carries both a non-zero
   *   offset and a cursor (§3.10 — rejected, never a synchronous throw)
   */
  async findPage(options: PageOptions<Entity>): Promise<Page<Entity>> {
    // normalizePageQuery — NOT normalizeQuery, which has no cursor member and
    // silently DROPS one — carries the cursor into the query and owns the §3.10
    // refusal of a non-zero offset beside a cursor. The old call meant every
    // page requested through this surface was page one, whatever cursor the
    // caller passed.
    const query = normalizePageQuery(options);
    if (query instanceof PageNormalizationError) {
      // §3.12 — reject, never a synchronous throw.
      return Promise.reject(query);
    }
    // Read presence WITHOUT detaching the method: calling an extracted
    // `findPage` loses its receiver, so a class-backed data source reading a
    // private field rejects. This repository shipped that defect once already
    // (`resolveLogger`, M52c), where every logged repository call threw.
    if (this._dataSource.findPage === undefined) {
      return Promise.reject(
        new UnsupportedQueryFeatureError(
          'cursor-pagination',
          'database-plugin',
          `The bound data source does not support cursor pagination (no findPage member). ` +
            `Use findAll with offset/limit instead.`,
        ),
      );
    }
    const result = await this._dataSource.findPage(query);
    return {
      rows: result.rows.map((row) => this.toEntity(row)),
      nextCursor: result.nextCursor,
    };
  }

  /**
   * The key to send: {@linkcode coerceId}'s answer, with a record key copied and checked.
   *
   * @throws {InvalidQueryError} When the key, or a member of a record key, is refused
   */
  private keyOf(id: Id): EntityKey {
    return checkEntityKey(this.coerceId(id));
  }

  /** Cast the entity id to the type the adapter expects. */
  protected coerceId(id: Id): EntityKey {
    return id;
  }

  /** Cast a raw row to the typed Entity. */
  protected toEntity(row: Partial<Record<string, unknown>>): Entity {
    return row as unknown as Entity;
  }
}
