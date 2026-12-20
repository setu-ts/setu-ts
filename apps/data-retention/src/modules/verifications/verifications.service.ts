import { CAPABILITIES } from '@setu-ts/common';
import type {
  IAuditLogger,
  IRuntimeServices,
  IServiceRegistry,
  IStorage,
  TransactionOptions,
} from '@setu-ts/common';
import { DatabaseUnavailableError } from '@setu-ts/database-plugin';
import type { IDatabaseService, IRepository } from '@setu-ts/database-plugin';
import type { CreateVerificationBody, VerificationResponse } from './verifications.schemas.ts';

/** The repository entity the verifications live in. */
export const VERIFICATIONS_ENTITY = 'verifications';

/** The isolation every state change runs at: see {@linkcode holdVerification}. */
export const STATE_CHANGE: TransactionOptions = Object.freeze({ isolation: 'serializable' });

/**
 * Where a record is in its life:
 *
 * - `active` ⇄ `held`: a legal hold placed or cleared, each change in one
 *   serializable transaction with its audit entry;
 * - `active` → `purging`: the purge claims the record, in a serializable
 *   transaction, before it deletes a file. A hold that arrives after the
 *   claim is refused with 409.
 */
export type VerificationState = 'active' | 'held' | 'purging';

/** A stored verification. */
export interface VerificationRecord {
  readonly id: string;
  readonly createdAt: number;
  readonly state: VerificationState;
  /** Incremented by every hold change; audit entries carry it, so they order the changes. */
  readonly version: number;
  /** When the purge last failed to delete it (epoch ms), `0` if never; failed records go last. */
  readonly lastFailedAt: number;
  readonly files: string[];
}

/** The record as the routes return it. */
export function toResponse(record: VerificationRecord): VerificationResponse {
  return {
    id: record.id,
    createdAt: record.createdAt,
    legalHold: record.state === 'held',
    files: record.files,
  };
}

/** A hold change that cannot apply now; the route answers 409. */
export class VerificationConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VerificationConflictError';
  }
}

const PURGING_MESSAGE = 'The verification is being deleted by retention and cannot be held.';

/** The verifications repository, from the database capability. */
export function verificationsRepository(
  services: IServiceRegistry,
): IRepository<VerificationRecord, string> {
  return services
    .get<IDatabaseService>(CAPABILITIES.DATABASE)
    .getRepository<VerificationRecord, string>(VERIFICATIONS_ENTITY);
}

/**
 * Stores the documents, then the record that names them. Files go first so a
 * record never points at a file that was never written.
 *
 * Nothing will ever name files whose record was not written, and storage
 * cannot list them, so those files are deleted: after a failed file write,
 * and after a record write refused for pool saturation
 * (`DatabaseUnavailableError` with `reason: 'pool-saturated'`), which
 * pg-pool raises before the write is sent. Any other failed record
 * write may have been applied — a `DatabaseTimeoutError`, or an `'unreachable'`
 * refusal from a connection reset after the write was sent — and a lookup
 * cannot tell, so its files stay. The cost of that rule is a few unlisted
 * files after such a failure, never a record naming files that are gone.
 */
export async function createVerification(
  services: IServiceRegistry,
  body: CreateVerificationBody,
): Promise<VerificationRecord> {
  const runtime = services.get<IRuntimeServices>(CAPABILITIES.RUNTIME);
  const storage = services.get<IStorage>(CAPABILITIES.STORAGE);
  const id = runtime.uuid();
  const encoder = new TextEncoder();
  const repository = verificationsRepository(services);
  const files: string[] = [];
  const removeFiles = async (): Promise<void> => {
    for (const path of files) {
      // Best effort: the original error is the one the caller needs.
      await storage.delete(path).catch(() => false);
    }
  };
  try {
    for (const [index, document] of body.documents.entries()) {
      const path = `verifications/${id}/${index}-${document.name}`;
      // Listed before the write, so a put that fails partway is cleaned too.
      files.push(path);
      await storage.put(path, encoder.encode(document.text), { contentType: 'text/plain' });
    }
  } catch (error) {
    await removeFiles();
    throw error;
  }
  try {
    return await repository.create({
      id,
      createdAt: runtime.now(),
      state: 'active',
      version: 0,
      lastFailedAt: 0,
      files,
    });
  } catch (error) {
    if (error instanceof DatabaseUnavailableError && error.reason === 'pool-saturated') {
      await removeFiles();
    }
    throw error;
  }
}

/**
 * Reads one verification, or `null`. A record the purge has claimed reads as
 * gone: its files may already be deleted, and it will not come back.
 */
export async function getVerification(
  services: IServiceRegistry,
  id: string,
): Promise<VerificationRecord | null> {
  const record = await verificationsRepository(services).findById(id);
  return record === null || record.state === 'purging' ? null : record;
}

/**
 * Sets or clears a legal hold, never racing the purge and never leaving a
 * change without its audit entry.
 *
 * The read, the change and its audit entry run in one transaction at
 * `serializable` isolation ({@linkcode STATE_CHANGE}), with the entry written
 * through the transaction (`audit.log(entry, { scope })`):
 *
 * - If the entry cannot be written, the transaction rolls back and the
 *   change with it, and the error reaches the caller; a retry applies and
 *   audits it again.
 * - Two changes to one record cannot both apply from the same read. On
 *   PostgreSQL the loser's transaction fails with SQLSTATE `40001`, which the
 *   database plugin throws as `SerializationConflictError` and the error
 *   handler serves as 409; nothing of the losing request is applied. The
 *   memory database runs serializable transactions one at a time, within
 *   one process only.
 * - A hold refused because the purge got there first writes a `failure`
 *   entry, in the same transaction, and answers 409.
 *
 * Entries name the record's id and, in `metadata.version`, the version the
 * change wrote (or found, for a refusal), and nothing the record contains. A
 * request that finds the record already as asked writes none.
 *
 * @returns The record, or `null` when the verification does not exist or the
 *   purge has claimed it (clearing a hold on such a record)
 * @throws {VerificationConflictError} When placing a hold on a record the
 *   purge has claimed
 * @throws {SerializationConflictError} When a concurrent change to the same
 *   record won (PostgreSQL); the route answers 409
 */
export async function holdVerification(
  services: IServiceRegistry,
  id: string,
  legalHold: boolean,
): Promise<VerificationRecord | null> {
  const database = services.get<IDatabaseService>(CAPABILITIES.DATABASE);
  const audit = services.get<IAuditLogger>(CAPABILITIES.AUDIT);
  const action = legalHold ? 'verification.hold' : 'verification.release';
  const done: VerificationState = legalHold ? 'held' : 'active';

  const outcome = await database.transaction(async (scope) => {
    const repository = scope.getRepository<VerificationRecord, string>(VERIFICATIONS_ENTITY);
    const entry = (
      result: 'success' | 'failure',
      metadata: { readonly version: number; readonly reason?: string },
    ): Promise<void> =>
      audit.log({ action, resource: 'verification', resourceId: id, result, metadata }, { scope });

    const current = await repository.findById(id);
    if (current === null) return null;
    if (current.state === 'purging') {
      if (!legalHold) return null;
      await entry('failure', { version: current.version, reason: 'purging' });
      return 'refused' as const;
    }
    // Already as asked: nothing to change, nothing to audit.
    if (current.state === done) return current;

    const version = current.version + 1;
    const changed = await repository.update(id, { state: done, version });
    await entry('success', { version });
    return changed;
  }, STATE_CHANGE);

  // Thrown after the commit, so the refusal's entry is kept.
  if (outcome === 'refused') throw new VerificationConflictError(PURGING_MESSAGE);
  return outcome;
}
