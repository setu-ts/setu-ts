import { CAPABILITIES, CRON_PRESETS } from '@setu-ts/common';
import type {
  IAuditLogger,
  IConfig,
  ILogger,
  IMetricsService,
  IRuntimeServices,
  IStorage,
} from '@setu-ts/common';
import type { IDatabaseService } from '@setu-ts/database-plugin';
import { Cron, Inject } from '@setu-ts/decorator-plugin';
import { RetentionPurge, retentionDependencies } from './verifications.retention.ts';

/**
 * The retention job: every day at 03:00 Berlin time, all year round. Both
 * daylight-saving days have a 03:00, so it runs once on each. The method
 * name, `purge`, is the job's name.
 *
 * The zone is a literal because a decorator argument is fixed when the class
 * is defined, before configuration loads. To read it from configuration,
 * declare the job through `SchedulerPlugin({ jobs })` with a factory instead
 * (see the README).
 */
@Inject(
  CAPABILITIES.RUNTIME,
  CAPABILITIES.DATABASE,
  CAPABILITIES.STORAGE,
  CAPABILITIES.AUDIT,
  CAPABILITIES.METRICS,
  CAPABILITIES.LOGGER,
  CAPABILITIES.CONFIG,
)
export class VerificationsRetentionJob {
  readonly #runtime: IRuntimeServices;
  readonly #purge: RetentionPurge;

  constructor(
    runtime: IRuntimeServices,
    database: IDatabaseService,
    storage: IStorage,
    audit: IAuditLogger,
    metrics: IMetricsService,
    logger: ILogger,
    config: IConfig,
  ) {
    this.#runtime = runtime;
    this.#purge = new RetentionPurge(
      retentionDependencies({ database, storage, audit, metrics, logger, config }),
    );
  }

  @Cron(CRON_PRESETS.EVERY_DAY_AT_3AM, { timeZone: 'Europe/Berlin' })
  async purge(): Promise<void> {
    await this.#purge.run(this.#runtime.now());
  }
}
