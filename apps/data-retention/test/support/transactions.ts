/**
 * Test-only changes to the database's transactions, for forcing two state
 * changes to interleave the way concurrent requests can.
 */
import { CAPABILITIES } from '@setu-ts/common';
import type { EntityKey, IServiceRegistry } from '@setu-ts/common';
import type { IDatabaseService, IUnitOfWork } from '@setu-ts/database-plugin';
import { VERIFICATIONS_ENTITY } from '../../src/modules/verifications/verifications.service.ts';

/** Resolves once `parties` callers have reached it. */
export function barrier(parties: number): () => Promise<void> {
  let arrived = 0;
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return async () => {
    arrived += 1;
    if (arrived === parties) open();
    await opened;
  };
}

/** What {@linkcode instrumented} does inside each transaction. */
export interface TransactionHooks {
  /** Awaited after each verification read, so two transactions can both read before either writes. */
  readonly afterRead?: () => Promise<void>;
  /** Awaited after each row the transaction creates in `entity`, before the commit. */
  readonly afterCreate?: { readonly entity: string; readonly hook: () => Promise<void> };
  /** `false` drops the transaction's options: the same code with the isolation taken away. */
  readonly isolation?: boolean;
}

/** The database with hooks inside every transaction it opens. */
export function instrumented(
  database: IDatabaseService,
  hooks: TransactionHooks,
): IDatabaseService {
  const scoped = (scope: IUnitOfWork): IUnitOfWork => ({
    getRepository: <E, Id extends EntityKey = string, Create = Partial<E>>(entity: string) => {
      const repository = scope.getRepository<E, Id, Create>(entity);
      const changes: Partial<typeof repository> = {};
      if (entity === VERIFICATIONS_ENTITY && hooks.afterRead !== undefined) {
        const afterRead = hooks.afterRead;
        changes.findById = async (id: Id) => {
          const found = await repository.findById(id);
          await afterRead();
          return found;
        };
      }
      if (entity === hooks.afterCreate?.entity) {
        const hook = hooks.afterCreate.hook;
        changes.create = async (data) => {
          const created = await repository.create(data);
          await hook();
          return created;
        };
      }
      return Object.assign(Object.create(repository) as typeof repository, changes);
    },
  });
  return Object.assign(Object.create(database) as IDatabaseService, {
    transaction: <T>(
      work: (scope: IUnitOfWork) => Promise<T>,
      options?: Parameters<IDatabaseService['transaction']>[1],
    ): Promise<T> =>
      database.transaction(
        (scope) => work(scoped(scope)),
        hooks.isolation === false ? undefined : options,
      ),
  });
}

/** `services` with the database replaced. */
export function withDatabase(
  services: IServiceRegistry,
  database: IDatabaseService,
): IServiceRegistry {
  return {
    get: (token: string) => (token === CAPABILITIES.DATABASE ? database : services.get(token)),
  } as unknown as IServiceRegistry;
}
