/**
 * @module
 *
 * Job scheduling plugin: cron, delayed, recurring jobs with distributed locking.
 *
 * This entry point exports the public scheduler capability.
 *
 * @since 0.1.0
 */
export {
  SchedulerLockUnavailableError,
  SchedulerShutdownError,
  SchedulerUnavailableError,
} from './errors.ts';
export { SchedulerPlugin } from './plugin/scheduler-plugin.ts';
export type {
  DistributedLockOptions,
  IDistributedLock,
  IRedisLockClient,
  SchedulerDiagnosticsOptions,
  SchedulerJobDefinition,
  SchedulerJobEntry,
  SchedulerPluginOptions,
} from './interfaces/index.ts';

// ── Re-exported from @setu-ts/common ────────────────────────────────

export { CRON_PRESETS } from '@setu-ts/common';
export type {
  CronScheduleOptions,
  IScheduler,
  RetryOptions,
  ScheduledJob,
  ScheduleOptions,
  SchedulerBackoff,
  SchedulerJobHandler,
} from '@setu-ts/common';
