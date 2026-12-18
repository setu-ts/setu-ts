/**
 * The owner fence: the transaction every owner-count-changing write runs in.
 *
 * Two protections, in one place, on every path that can add or remove an
 * owner (accepting an owner invitation, granting, demoting, removing,
 * leaving):
 *
 * 1. The workspace's `version` is read BEFORE the transaction and checked
 *    INSIDE it, then bumped. A concurrent owner-changing transaction that
 *    committed in between moved the version, and this one answers `409`
 *    instead of writing on top of a decision made against stale rows.
 * 2. The transaction is opened at `serializable` isolation. The memory
 *    adapter runs serializable transactions one at a time (exclusive slot,
 *    FIFO); on a real database the same option asks the database's own
 *    serializable isolation. Reads made inside the body therefore cannot
 *    interleave with another transaction's writes.
 *
 * NOTE on `updateWhere`: the plan sketched the fence as a conditional
 * `updateWhere(tenantId, { version: v }, { version: v + 1 })`. The memory
 * adapter's transaction data sources do not implement `updateWhere` (a
 * transaction-scoped repository throws `UnsupportedQueryFeatureError`), and
 * two of the adapter's default transactions do not conflict at all — they
 * run on shared slots and the second commit overwrites the first. The fence
 * here expresses the same precondition with the primitives the adapter does
 * provide: the pre-read version checked inside a serializable transaction.
 * The README's "The owner fence" section records the same finding.
 *
 * Application code in `apps/teams-class-based/`; the developer owns and
 * changes it.
 *
 * @module
 */
import type { IDatabaseService, IUnitOfWork } from '@setu-ts/database-plugin';
import { Injectable } from '@setu-ts/decorator-plugin';
import { conflict, notFound } from '@setu-ts/exceptions';
import { WORKSPACES_ENTITY } from '../entities.ts';
import type { Workspace } from '../entities.ts';

/** The DI token `OwnerFenceService` is registered under. */
export const OWNER_FENCE_SERVICE = 'owner-fence-service';

/**
 * The owner fence: `inOwnerChangeTransaction` runs a write inside a
 * serializable transaction that first verifies the workspace version the
 * decision was made on.
 */
@Injectable({ token: OWNER_FENCE_SERVICE })
export class OwnerFenceService {
  /**
   * Runs `work` inside the owner fence: reads the workspace version, opens a
   * serializable transaction, refuses when the version moved, bumps it, and
   * only then runs the write.
   *
   * @param db - The database service
   * @param tenantId - The workspace the write lands in
   * @param work - The write, against the transaction's unit of work
   * @returns Whatever `work` returns
   * @throws {HttpError} 404 when the workspace row does not exist
   * @throws {HttpError} 409 when a concurrent owner-changing write committed first
   */
  async inOwnerChangeTransaction<T>(
    db: IDatabaseService,
    tenantId: string,
    work: (unitOfWork: IUnitOfWork) => Promise<T>,
  ): Promise<T> {
    const before = await db.getRepository<Workspace>(WORKSPACES_ENTITY).findById(tenantId);
    if (before === null) throw notFound('This workspace does not exist.');
    const version = before.version;
    return await db.transaction(
      async (unitOfWork: IUnitOfWork): Promise<T> => {
        const workspaces = unitOfWork.getRepository<Workspace>(WORKSPACES_ENTITY);
        const current = await workspaces.findById(tenantId);
        // The fence: a concurrent owner-changing transaction bumped the version
        // between our read and this transaction, so the checks this write is
        // based on are stale. Refuse rather than write on top of them.
        if (current === null || current.version !== version) {
          throw conflict('The workspace changed while the operation was running; try again.');
        }
        await workspaces.update(tenantId, { version: version + 1 });
        return await work(unitOfWork);
      },
      { isolation: 'serializable' },
    );
  }
}
