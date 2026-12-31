/**
 * Query option types consumed by {@linkcode IRepository} methods.
 *
 * @module
 */
import type { FilterExpression, OrderDirection } from '@setu-ts/common';

/**
 * Sort direction for a single field.
 *
 * Re-exported from `@setu-ts/common`, where it was promoted in M52c
 * alongside `NormalizedQuery` so a backend in another package can name it.
 * Same type, two import paths.
 *
 * @since 0.1.0
 */
export type {
  FilterComparison,
  FilterExpression,
  FilterOperator,
  OrderDirection,
} from '@setu-ts/common';

/**
 * The equality conditions {@linkcode FindOptions.where} takes for one entity.
 *
 * Accepted: the name of a field of `Entity`, with a value of the field's own
 * type or `null`.
 *
 * For `Record<string, unknown>` and for `unknown`, any field name is
 * accepted with any value.
 *
 * @typeParam Entity - The entity shape the repository manages
 * @since 0.15.0
 */
export type WhereOf<Entity> = string extends keyof Entity
  ? Record<string, unknown>
  : [keyof Entity] extends [never]
    ? Record<string, unknown>
    : { readonly [K in keyof Entity]?: Entity[K] | null };

/**
 * The field names {@linkcode FindOptions.orderBy} and
 * {@linkcode FindOptions.select} take for one entity.
 *
 * Accepted: the name of a field of `Entity`.
 *
 * For `Record<string, unknown>` and for `unknown`, any field name is
 * accepted.
 *
 * @typeParam Entity - The entity shape the repository manages
 * @since 0.15.0
 */
export type FieldOf<Entity> = string extends keyof Entity
  ? string
  : [keyof Entity] extends [never]
    ? string
    : Extract<keyof Entity, string>;

/**
 * Options for {@linkcode IRepository.findAll}.
 *
 * @typeParam Entity - The entity shape the repository manages. Defaults to
 *   `Record<string, unknown>`, for which every field name is accepted.
 * @since 0.1.0
 */
export interface FindOptions<Entity = Record<string, unknown>> {
  /**
   * Equality conditions keyed by field name.
   *
   * `where` takes plain values: `null`, text, finite numbers, bigints, booleans
   * and class instances such as `Date`. On D1, which has no date type, pass a
   * time as the text or number it is stored as, unless the table's `types`
   * declares the column `'date'`. Write a comparison as a `filter`.
   *
   * `undefined`, arrays, plain objects, Maps, Sets, promises, `NaN`, infinite
   * numbers, an invalid `Date` and an instance with a field that begins with `$`
   * are refused with `InvalidQueryError`. Prisma takes only a `Date`, bytes, a
   * decimal and an instance whose `toJSON()` returns text, a finite number or a
   * boolean, and only well-formed Unicode text. DynamoDB takes as instances
   * only a `Date` with a declared encoding and a `Uint8Array`. DynamoDB, D1,
   * Cosmos DB and Bigtable take no bigint.
   *
   * A field whose type is an object, an array or includes `undefined` still
   * compiles here and is refused at run time.
   */
  readonly where?: WhereOf<Entity>;
  /**
   * Portable filter expression conjoined with {@linkcode where}.
   *
   * The compiler does not check the field names inside it.
   */
  readonly filter?: FilterExpression;
  /** Field-to-direction sort specification. */
  readonly orderBy?: { readonly [K in FieldOf<Entity>]?: OrderDirection };
  /** Maximum number of results to return. */
  readonly limit?: number;
  /** Number of results to skip. */
  readonly offset?: number;
  /** Select only specific fields (projection). */
  readonly select?: readonly FieldOf<Entity>[];
  /**
   * A keyset cursor position, or `undefined` when the query starts at the
   * first page. Carried alongside {@linkcode offset} rather than replacing it:
   * an offset says "skip this many from the start" and a cursor says "after
   * this row", and the two are contradictory — a query carrying both is
   * refused by name (`UnsupportedQueryFeatureError`).
   */
  readonly cursor?: string;
}

/**
 * Options for {@linkcode IRepository.findPage} — the parameter shape.
 *
 * Extends {@linkcode FindOptions} with no additional members; included as a
 * distinct named type so the repository surface can document it separately
 * from the `findAll` options.
 *
 * @typeParam Entity - The entity shape the repository manages. Defaults to
 *   `Record<string, unknown>`, for which every field name is accepted.
 * @since 0.2.0
 */
export type PageOptions<Entity = Record<string, unknown>> = FindOptions<Entity>;

/**
 * A single page of entities returned by {@linkcode IRepository.findPage},
 * plus the cursor that continues to the next page (or `null` when the page
 * is the last).
 *
 * The typed form of {@linkcode PageResult}: `rows` carries `Entity[]` rather
 * than `Record<string, unknown>[]`.
 *
 * @typeParam Entity - The entity shape the repository manages
 * @since 0.2.0
 */
export interface Page<Entity = Record<string, unknown>> {
  /** The rows in this page, already filtered, sorted, paginated and projected. */
  readonly rows: Entity[];
  /** A cursor to fetch the next page, or `null` when no further page exists. */
  readonly nextCursor: string | null;
}

/**
 * Options for {@linkcode IRepository.count}.
 *
 * @typeParam Entity - The entity shape the repository manages. Defaults to
 *   `Record<string, unknown>`, for which every field name is accepted.
 * @since 0.1.0
 */
export interface CountOptions<Entity = Record<string, unknown>> {
  /** Filter conditions applied to the count query. The same rule as {@linkcode FindOptions.where}. */
  readonly where?: WhereOf<Entity>;
  /** Portable filter expression conjoined with {@linkcode where}. */
  readonly filter?: FilterExpression;
}
