/**
 * The owner fence: the transaction every write to a grant, an invitation or a
 * custom-role row commits through.
 *
 * Three protections, in one place, on every fenced path (invite, accept,
 * revoke, change role, remove, leave, custom-role create/edit/delete):
 *
 * 1. `beginOwnerChange` reads the workspace's `version` ON ENTRY — before any
 *    decision read the caller makes (the target's grant, the roles'
 *    definitions, the invitation) — so the version the decision rests on is
 *    the one the fence verifies.
 * 2. `commitOwnerChange` opens a `serializable` transaction, refuses when the
 *    version moved since `beginOwnerChange` (a concurrent fenced write
 *    committed in between), bumps it, and runs the write with the
 *    transaction's unit of work. The memory adapter runs serializable
 *    transactions one at a time (exclusive slot, FIFO); on a real database
 *    the same option asks the database's own serializable isolation. Reads
 *    made inside the body therefore cannot interleave with another
 *    transaction's writes.
 * 3. EVERY fact the decision rests on is re-read INSIDE the body through the
 *    unit of work — the target's grant and its role, the role definitions,
 *    the owner count, the pending invitations, and the actor's own grant and
 *    what it still grants (`assertActorStillAuthorised`, the row-decided
 *    authority check in `escalation.ts`, with the role-definition drift
 *    check beside it). A check answered before the fence is made true at
 *    commit by the re-read, not by hope.
 *
 * The bootstrap (`POST /workspaces`) is the one write the fence cannot carry:
 * its precondition — an existing workspace row — cannot hold before the row
 * exists. It opens its own serializable transaction and re-checks the id.
 *
 * NOTE on `updateWhere`: a conditional
 * `updateWhere(tenantId, { version: v }, { version: v + 1 })` would state the
 * precondition more directly. The memory adapter's transaction data sources
 * do not implement `updateWhere` (a transaction-scoped repository throws
 * `UnsupportedQueryFeatureError`), and two of the adapter's default
 * transactions do not conflict at all — they run on shared slots and the
 * second commit overwrites the first. The fence expresses that precondition
 * with the primitives the adapter does provide: the pre-read version checked
 * inside a serializable transaction. The README's "The owner fence" section
 * records the same finding.
 *
 * Application code in `apps/teams-class-based/`; the developer owns and
 * changes it.
 *
 * @module
 */
import type { IDatabaseService, IUnitOfWork } from '@setu-ts/database-plugin';
import { Injectable } from '@setu-ts/decorator-plugin';
import { HttpError, notFound } from '@setu-ts/exceptions';
import { WORKSPACES_ENTITY } from '../../modules/entities.ts';
import type { Workspace } from '../../modules/entities.ts';

/** The DI token `OwnerFenceService` is registered under. */
export const OWNER_FENCE_SERVICE = 'owner-fence-service';

/** The version snapshot a decision was made against. */
export interface OwnerChangeFence {
  /** The workspace the write lands in. */
  readonly tenantId: string;
  /** The workspace's version at the time the decision reads began. */
  readonly version: number;
}

/**
 * The owner fence: `beginOwnerChange` reads the workspace version on entry
 * (before the decision reads), and `commitOwnerChange` runs the write inside
 * a serializable transaction that verifies that version, bumps it, and
 * re-reads every fact the decision rests on.
 */
@Injectable({ token: OWNER_FENCE_SERVICE })
export class OwnerFenceService {
  /**
   * Reads the workspace's version ON ENTRY — before the caller's decision
   * reads (grants, role definitions, invitations) — and returns the fence
   * the write commits through.
   *
   * @param db - The database service
   * @param tenantId - The workspace the write will land in
   * @returns The fence
   * @throws {HttpError} 404 when the workspace row does not exist
   */
  async beginOwnerChange(db: IDatabaseService, tenantId: string): Promise<OwnerChangeFence> {
    const workspace = await db.getRepository<Workspace>(WORKSPACES_ENTITY).findById(tenantId);
    if (workspace === null) throw notFound('This workspace does not exist.');
    return { tenantId, version: workspace.version };
  }

  /**
   * Commits the write through the fence: a serializable transaction that
   * refuses when the version moved since {@linkcode beginOwnerChange}, bumps
   * it, and runs the write with the transaction's unit of work.
   *
   * @param db - The database service
   * @param fence - The version snapshot `beginOwnerChange` returned
   * @param work - The write, against the transaction's unit of work
   * @returns Whatever `work` returns
   * @throws {HttpError} 409 when a concurrent fenced write committed first
   */
  async commitOwnerChange<T>(
    db: IDatabaseService,
    fence: OwnerChangeFence,
    work: (unitOfWork: IUnitOfWork) => Promise<T>,
  ): Promise<T> {
    return await db.transaction(
      async (unitOfWork: IUnitOfWork): Promise<T> => {
        const workspaces = unitOfWork.getRepository<Workspace>(WORKSPACES_ENTITY);
        const current = await workspaces.findById(fence.tenantId);
        // The fence: a concurrent fenced write bumped the version between the
        // decision reads and this transaction, so the checks the write is
        // based on are stale. Refuse rather than write on top of them.
        if (current === null || current.version !== fence.version) {
          throw new HttpError(
            409,
            'The workspace changed while the operation was running; try again.',
            {
              refusal: 'stale-state',
            },
          );
        }
        await workspaces.update(fence.tenantId, { version: fence.version + 1 });
        return await work(unitOfWork);
      },
      { isolation: 'serializable' },
    );
  }
}
