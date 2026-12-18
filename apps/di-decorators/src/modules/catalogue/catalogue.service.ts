import { CAPABILITIES } from '@setu-ts/common';
import type { IDatabaseService } from '@setu-ts/database-plugin';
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
   * Creates a product in one transaction, then refuses a title the catalogue
   * does not stock. The insert is already part of the transaction, so the
   * refusal rolls it back: a blocked product leaves no row.
   *
   * @param input - The product to stock
   * @returns The stored product
   * @throws When the title is on the catalogue's blocklist
   */
  @Transactional()
  save(input: Product): Promise<Product> {
    return this.db.transaction(async (uow) => {
      const created = await uow
        .getRepository<Product>(PRODUCTS_ENTITY)
        .create({ id: input.id, title: input.title });
      if (input.title.startsWith(BLOCKED_PREFIX)) {
        throw new Error(`The catalogue refuses a title starting '${BLOCKED_PREFIX}'.`);
      }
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
   */
  @CacheEvict({ key: (id: string, _title: string) => productKey(id) })
  async rename(id: string, title: string): Promise<Product | null> {
    const products = this.db.getRepository<Product>(PRODUCTS_ENTITY);
    if ((await products.findById(id)) === null) return null;
    return products.update(id, { title });
  }
}
