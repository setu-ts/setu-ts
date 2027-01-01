/**
 * Prisma-specific repository that delegates to the Prisma adapter.
 *
 * @module
 */
import type { EntityKey } from '@setu-ts/common';
import type { IDataSource } from '@setu-ts/common';
import { BaseRepository } from '../../repositories/base-repository.ts';
import type { DatabaseAdapterType } from '../../interfaces/index.ts';

/**
 * Repository backed by the Prisma adapter.
 *
 * Wraps the Prisma client's model operations and exposes them through
 * the standard {@linkcode IRepository} interface.
 *
 * @typeParam Entity - Entity shape
 * @typeParam Id - Primary key type, constrained to {@linkcode EntityKey}
 * @typeParam Create - The data `create` takes. Defaults to `Partial<Entity>`
 * @since 0.1.0
 */
export class PrismaRepository<
  Entity extends Record<string, unknown>,
  Id extends EntityKey = string,
  Create = Partial<Entity>,
> extends BaseRepository<Entity, Id, Create> {
  constructor(
    protected override readonly _dataSource: IDataSource,
    adapterType: DatabaseAdapterType = 'prisma',
  ) {
    super(_dataSource, adapterType);
  }
}

// Re-export createPrismaDataSource from the adapter (real implementation)
export { createPrismaDataSource } from './prisma-adapter.ts';
