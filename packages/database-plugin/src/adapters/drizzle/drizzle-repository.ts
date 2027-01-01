/**
 * Drizzle-specific repository that delegates to the Drizzle adapter.
 *
 * @module
 */
import type { EntityKey } from '@setu-ts/common';
import type { IDataSource } from '@setu-ts/common';
import { BaseRepository } from '../../repositories/base-repository.ts';
import type { DatabaseAdapterType } from '../../interfaces/index.ts';

/**
 * Repository backed by the Drizzle adapter.
 *
 * Wraps Drizzle query builder operations and exposes them through the
 * standard {@linkcode IRepository} interface.
 *
 * @typeParam Entity - Entity shape
 * @typeParam Id - Primary key type, constrained to {@linkcode EntityKey}
 * @typeParam Create - The data `create` takes. Defaults to `Partial<Entity>`
 * @since 0.1.0
 */
export class DrizzleRepository<
  Entity extends Record<string, unknown>,
  Id extends EntityKey = string,
  Create = Partial<Entity>,
> extends BaseRepository<Entity, Id, Create> {
  constructor(
    protected override readonly _dataSource: IDataSource,
    adapterType: DatabaseAdapterType = 'drizzle',
  ) {
    super(_dataSource, adapterType);
  }
}

// Re-export createDrizzleDataSource from the adapter (real implementation)
export { createDrizzleDataSource } from './drizzle-adapter.ts';
