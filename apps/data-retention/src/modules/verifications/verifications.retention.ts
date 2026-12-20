import { CAPABILITIES } from '@setu-ts/common';
import type {
  FilterExpression,
  IAuditLogger,
  ICounter,
  IConfig,
  ILogger,
  IMetricsService,
  IServiceRegistry,
  IStorage,
} from '@setu-ts/common';
import { defineConfigSection, getConfigSection } from '@setu-ts/config-plugin';
import {
  SerializationConflictError,
  UnsupportedIsolationLevelError,
} from '@setu-ts/database-plugin';
import type { IDatabaseService, IRepository } from '@setu-ts/database-plugin';
import { z } from 'zod';
import { STATE_CHANGE, VERIFICATIONS_ENTITY } from './verifications.service.ts';
import type { VerificationRecord } from './verifications.service.ts';

const DAY_MS = 86_400_000;

/**
 * Retention settings, read from `RETENTION_*` and validated at startup: a bad
 * value stops the application rather than purging on a wrong cutoff.
 */
export const RETENTION_CONFIG = defineConfigSection({
  prefix: 'RETENTION_',
  keys: ['DAYS', 'BATCH_SIZE', 'MAX_PER_RUN'],
  schema: z.object({
    /** Records older than this many days are deleted (at most 100 years). */
    DAYS: z.coerce.number().int().min(1).max(36_500).default(30),
    /** Records read per page. */
    BATCH_SIZE: z.coerce.number().int().min(1).max(1_000).default(100),
    /**
     * Records one run may look at — deleted, failed, or skipped because a hold
     * or another run got there first; the rest wait for the next run.
     */
    MAX_PER_RUN: z.coerce.number().int().min(1).default(5_000),
  }),
});

/** The validated settings. */
export interface RetentionSettings {
  readonly days: number;
  readonly batchSize: number;
  readonly maxPerRun: number;
}

/** What one purge run needs. */
export interface RetentionDependencies {
  readonly database: IDatabaseService;
  readonly repository: IRepository<VerificationRecord, string>;
  readonly storage: IStorage;
  readonly audit: IAuditLogger;
  readonly metrics: IMetricsService;
  readonly logger: ILogger;
  readonly settings: RetentionSettings;
}

/** What one run did — also the audit entry's metadata. */
export interface RetentionReport {
  /** The ISO instant before which unheld records were deleted. */
  readonly cutoff: string;
  readonly recordsDeleted: number;
  readonly filesDeleted: number;
  /**
   * Expired records kept because of a legal hold, or `null` when the run
   * stopped before it could count them.
   */
  readonly heldKept: number | null;
  /** Records whose deletion failed; the next run tries them again. */
  readonly failures: number;
  /**
   * Records left because a concurrent change (a hold or another run) won
   * against this run's claim (PostgreSQL's serialization conflict); the next
   * run looks at them again.
   */
  readonly conflicts: number;
  /** `true` when `maxPerRun` stopped the run with expired records left. */
  readonly capped: boolean;
  /** `true` when an error stopped the run; the counts are what it did first. */
  readonly aborted: boolean;
}

/** The capabilities a purge reads. */
export interface RetentionCapabilities {
  readonly database: IDatabaseService;
  readonly storage: IStorage;
  readonly audit: IAuditLogger;
  readonly metrics: IMetricsService;
  readonly logger: ILogger;
  readonly config: IConfig;
}

/** Builds a purge's dependencies from the capabilities it reads. */
export function retentionDependencies(capabilities: RetentionCapabilities): RetentionDependencies {
  const section = getConfigSection(capabilities.config, RETENTION_CONFIG);
  return {
    database: capabilities.database,
    repository: capabilities.database.getRepository<VerificationRecord, string>(
      VERIFICATIONS_ENTITY,
    ),
    storage: capabilities.storage,
    audit: capabilities.audit,
    metrics: capabilities.metrics,
    logger: capabilities.logger,
    settings: {
      days: section.DAYS,
      batchSize: section.BATCH_SIZE,
      maxPerRun: section.MAX_PER_RUN,
    },
  };
}

/** The capabilities a purge reads, from a service registry (tests and scripts). */
export function retentionCapabilities(services: IServiceRegistry): RetentionCapabilities {
  return {
    database: services.get<IDatabaseService>(CAPABILITIES.DATABASE),
    storage: services.get<IStorage>(CAPABILITIES.STORAGE),
    audit: services.get<IAuditLogger>(CAPABILITIES.AUDIT),
    metrics: services.get<IMetricsService>(CAPABILITIES.METRICS),
    logger: services.get<ILogger>(CAPABILITIES.LOGGER),
    config: services.get<IConfig>(CAPABILITIES.CONFIG),
  };
}

function expiredHeld(cutoff: number): FilterExpression {
  return {
    type: 'and',
    filters: [
      { type: 'comparison', field: 'createdAt', operator: 'lt', value: cutoff },
      { type: 'comparison', field: 'state', operator: 'eq', value: 'held' },
    ],
  };
}

/**
 * What a run may take on: an expired `active` record, or a `purging` one of
 * any age. A claimed record is finished even if `RETENTION_DAYS` was raised
 * since, because some of its files may already be gone.
 */
function purgeable(cutoff: number): FilterExpression {
  return {
    type: 'or',
    filters: [
      {
        type: 'and',
        filters: [
          { type: 'comparison', field: 'state', operator: 'eq', value: 'active' },
          { type: 'comparison', field: 'createdAt', operator: 'lt', value: cutoff },
        ],
      },
      { type: 'comparison', field: 'state', operator: 'eq', value: 'purging' },
    ],
  };
}

/** The counters the purge reports to `/metrics`, created with the job. */
interface RetentionCounters {
  readonly purged: ICounter;
  readonly failed: ICounter;
}

/**
 * Deletes verifications older than the retention period, with their files.
 *
 * - **Batched by keyset cursor**, never by offset: each page continues after
 *   the last row read, so deleting rows does not shift the pages; a record
 *   this run already took on is skipped if it is met again.
 * - **Failed records go to the back.** Rows are read in `lastFailedAt` order,
 *   then oldest first; a record whose deletion fails gets the run's time as
 *   its `lastFailedAt`, so records that keep failing cannot use up every
 *   run's cap ahead of records that would delete.
 * - **Capped** at `maxPerRun` records, so a backlog cannot hold the job's
 *   lock for hours; the next run continues.
 * - **Claimed, then files, then the record.** Before touching a file the
 *   purge moves the record from `active` to `purging` in a serializable
 *   transaction that reads it again and checks its state and version against
 *   the page; a hold placed first keeps the record, and a hold placed after
 *   it is refused. A claim that loses to a concurrent change (a hold or
 *   another run) on PostgreSQL (`SerializationConflictError`) leaves the
 *   record for the next run and is logged once per run. A database that
 *   cannot run a serializable transaction stops the run
 *   (`UnsupportedIsolationLevelError`) instead of failing every record. A
 *   crash after the claim leaves a `purging` record the next run finishes,
 *   whatever its age: a `delete` that answers `false` (already gone) counts
 *   as done.
 * - **Legal hold** records are never selected, and never claimed.
 * - **One audit entry per run**, a run an error stopped included, with counts
 *   and the cutoff — never a record id, a path or anything a verification
 *   contained.
 */
export class RetentionPurge {
  readonly #deps: RetentionDependencies;
  readonly #counters: RetentionCounters;

  /**
   * @param deps - What the purge reads and writes
   */
  constructor(deps: RetentionDependencies) {
    this.#deps = deps;
    // Created now and touched with 0, so `/metrics` shows both series at 0
    // before the first night: a counter with no `inc` writes no value line.
    this.#counters = {
      purged: deps.metrics.counter('retention_records_purged_total', {
        help: 'Verifications deleted by retention',
      }),
      failed: deps.metrics.counter('retention_records_failed_total', {
        help: 'Verifications retention could not delete; retried by the next run',
      }),
    };
    this.#counters.purged.inc(0);
    this.#counters.failed.inc(0);
  }

  /**
   * Runs one purge.
   *
   * @param now - The current time, epoch ms (`runtime.now()` in the job)
   * @returns What the run did
   */
  async run(now: number): Promise<RetentionReport> {
    const { repository, storage, audit, logger, settings } = this.#deps;
    const cutoff = now - settings.days * DAY_MS;
    let recordsDeleted = 0;
    let filesDeleted = 0;
    let failures = 0;
    let conflicts = 0;
    let heldKept: number | null = null;
    let seen = 0;
    let capped = false;
    let stoppedBy: { readonly error: unknown } | null = null;
    /** Records this run took on: one that fails moves later in the order, and is not taken again. */
    const attempted = new Set<string>();

    try {
      let cursor: string | null = null;
      do {
        const page = await repository.findPage({
          filter: purgeable(cutoff),
          orderBy: { lastFailedAt: 'asc', createdAt: 'asc' },
          limit: settings.batchSize,
          ...(cursor === null ? {} : { cursor }),
        });
        for (const record of page.rows) {
          if (attempted.has(record.id)) continue;
          if (seen === settings.maxPerRun) {
            capped = true;
            break;
          }
          seen += 1;
          attempted.add(record.id);
          // The filter already excludes held rows; this check does not rely on it.
          if (record.state !== 'active' && record.state !== 'purging') continue;
          try {
            if (record.state === 'active') {
              let claimed: boolean;
              try {
                claimed = await this.#claim(record);
              } catch (error) {
                if (!(error instanceof SerializationConflictError)) throw error;
                // A concurrent change won: nothing of the claim was applied,
                // and the next run reads the record again.
                conflicts += 1;
                continue;
              }
              if (!claimed) continue;
            }
            for (const path of record.files) {
              if (await storage.delete(path)) filesDeleted += 1;
            }
            // Counted only when this run removed it: an overlapping run that
            // finished the same record first does not count it twice. Only
            // the purge writes a `purging` record, so no hold can intervene.
            if (await repository.delete(record.id)) recordsDeleted += 1;
          } catch (error) {
            // A database that cannot run the claim at all fails every record
            // the same way: stop the run, and let its error name the cause.
            if (error instanceof UnsupportedIsolationLevelError) throw error;
            // Counted, and retried by the next run after records that have not
            // failed; the error itself may name a path, so it does not go into
            // the audit entry. Best effort: if this write fails too, the record
            // keeps its place.
            failures += 1;
            await repository.update(record.id, { lastFailedAt: now }).catch(() => null);
          }
        }
        cursor = page.nextCursor;
      } while (cursor !== null && !capped);
      heldKept = await repository.count({ filter: expiredHeld(cutoff) });
    } catch (error) {
      stoppedBy = { error };
    }

    const report: RetentionReport = {
      cutoff: new Date(cutoff).toISOString(),
      recordsDeleted,
      filesDeleted,
      heldKept,
      failures,
      conflicts,
      capped,
      aborted: stoppedBy !== null,
    };
    if (conflicts > 0) {
      // Once per run, with a count and nothing that names a record. Best
      // effort: a failing logger must not cost the run its audit entry.
      try {
        logger.warn('retention purge left records a concurrent change won; the next run retries', {
          conflicts,
        });
      } catch {
        // The audit entry below still carries the count.
      }
    }
    this.#counters.purged.inc(recordsDeleted);
    this.#counters.failed.inc(failures);
    const entry = {
      action: 'retention.purge',
      resource: 'verification',
      result: failures === 0 && stoppedBy === null ? 'success' : 'failure',
      metadata: { ...report },
    } as const;
    if (stoppedBy === null) {
      await audit.log(entry);
      return report;
    }
    try {
      await audit.log(entry);
    } catch (auditError) {
      throw new AggregateError(
        [stoppedBy.error, auditError],
        'retention purge stopped, and its audit entry could not be written',
        { cause: auditError },
      );
    }
    throw stoppedBy.error;
  }

  /**
   * Moves one `active` record to `purging`, in a serializable transaction
   * that reads it again first.
   *
   * @returns `true` when claimed; `false` when the record is gone, or a hold
   *   or another run changed it since the page was read
   * @throws {SerializationConflictError} When a concurrent change to the same
   *   record won (PostgreSQL)
   */
  async #claim(record: VerificationRecord): Promise<boolean> {
    return await this.#deps.database.transaction(async (scope) => {
      const repository = scope.getRepository<VerificationRecord, string>(VERIFICATIONS_ENTITY);
      const current = await repository.findById(record.id);
      if (current?.state !== 'active' || current.version !== record.version) return false;
      await repository.update(record.id, { state: 'purging' });
      return true;
    }, STATE_CHANGE);
  }
}
