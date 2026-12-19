import { CAPABILITIES } from '@setu-ts/common';
import type { IDatabaseService } from '@setu-ts/database-plugin';
import { conflict } from '@setu-ts/exceptions';
import {
  Cacheable,
  CacheEvict,
  Injectable,
  Inject,
  Transactional,
} from '@setu-ts/decorator-plugin';

/** The DI token `CatalogueService` is registered under. */
export const CATALOGUE_SERVICE = 'catalogue-service';

/** The entity the catalogue's products are stored under. */
export const PRODUCTS_ENTITY = 'products';

/**
 * The fresh window of a cached product read, in seconds. It is deliberately
 * short so the smoke can watch the stale window serve an old value and
 * refresh behind it; a deployment would use a longer one.
 */
export const PRODUCT_TTL_SECONDS = 0.25;

/** The stale-while-revalidate window added to the fresh window, in seconds. */
export const PRODUCT_STALE_SECONDS = 30;

/** The text prefix the catalogue refuses to stock. */
const BLOCKED_PREFIX = 'refused:';

/** One stocked product. */
export interface Product {
  readonly id: string;
  readonly title: string;
}

/**
 * Refuses a title the catalogue does not stock; the one rule `save` and
 * `rename` both apply.
 *
 * @param title - The title to check
 * @throws A `409 Conflict` when the title starts with the blocked prefix
 */
function refuseBlockedTitle(title: string): void {
  if (title.startsWith(BLOCKED_PREFIX)) {
    throw conflict(`The catalogue refuses a title starting '${BLOCKED_PREFIX}'.`);
  }
}

/** Builds the cache key for one product read. */
function productKey(id: string): string {
  return `catalogue:product:${id}`;
}

/**
 * Reads products through the cache, writes them through transactions, and
 * evicts a product's cached read after a successful rename.
 */
@Injectable({ token: CATALOGUE_SERVICE })
@Inject(CAPABILITIES.DATABASE)
export class CatalogueService {
  constructor(private readonly db: IDatabaseService) {}

  /**
   * Reads one product. The first call reaches the repository and stores the
   * value; a later call inside the fresh window is answered by the cache,
   * and one inside the stale window is answered at once while ONE refresh
   * runs behind it.
   *
   * @param id - The product's id
   * @returns The stored product, or `null` when the id is unknown
   */
  @Cacheable({
    key: (id: string) => productKey(id),
    ttlSeconds: PRODUCT_TTL_SECONDS,
    staleSeconds: PRODUCT_STALE_SECONDS,
  })
  find(id: string): Promise<Product | null> {
    return this.db.getRepository<Product>(PRODUCTS_ENTITY).findById(id);
  }

  /**
   * Creates a product, then checks the stored row in a SECOND transaction,
   * refusing a title the catalogue does not stock. Each `transaction()` call
   * JOINS the one transaction `@Transactional()` opened, so the refusal marks
   * it rollback-only and the first write rolls back with it: a blocked
   * product leaves no row. Without the decorator the two writes would run in
   * their own transactions and the created row would stay committed.
   *
   * @param input - The product to stock
   * @returns The stored product
   * @throws A `409 Conflict` when the title is on the catalogue's blocklist
   */
  @Transactional()
  save(input: Product): Promise<Product> {
    return this.db
      .transaction((uow) =>
        uow.getRepository<Product>(PRODUCTS_ENTITY).create({ id: input.id, title: input.title }),
      )
      .then(async (created) => {
        await this.db.transaction(async (uow) => {
          const stored = await uow.getRepository<Product>(PRODUCTS_ENTITY).findById(created.id);
          if (stored === null) {
            throw conflict(`Product ${created.id} was not stored.`);
          }
          refuseBlockedTitle(stored.title);
        });
        return created;
      });
  }

  /**
   * Renames a product and evicts its cached read afterwards, so the next
   * read reloads from the repository.
   *
   * @param id - The product's id
   * @param title - The new title
   * @returns The renamed product, or `null` when the id is unknown
   * @throws A `409 Conflict` when the new title is blocked; nothing is evicted
   */
  @CacheEvict<[string, string]>({ key: (id) => productKey(id) })
  async rename(id: string, title: string): Promise<Product | null> {
    refuseBlockedTitle(title);
    const products = this.db.getRepository<Product>(PRODUCTS_ENTITY);
    if ((await products.findById(id)) === null) return null;
    return products.update(id, { title });
  }
}
