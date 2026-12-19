/**
 * The import processor as non-HTTP ingress: the queue job's processor plus the
 * lifecycle observers that forward its progress and announce its completion.
 *
 * @module
 */
import { CAPABILITIES } from '@setu-ts/common';
import type {
  IMessageBroker,
  IJob,
  IRuntimeServices,
  INotifier,
  IStorage,
  JobProgress,
} from '@setu-ts/common';
import { Inject, OnJobEvent, Processor } from '@setu-ts/decorator-plugin';
import {
  IMPORT_COMPLETED_TOPIC,
  IMPORT_JOB,
  IMPORT_LIMITER,
  IMPORT_PROGRESS_TOPIC,
  IMPORT_REMINDER_TOPIC,
  IMPORT_STEPS,
  IMPORT_TIMEOUT_MS,
  REMINDER_DELAY_MS,
} from '../modules/imports/imports.job.ts';
import type {
  ImportCompleted,
  ImportJobData,
  ImportProgress,
  ImportProgressEvent,
  ImportReminder,
} from '../modules/imports/imports.job.ts';

/**
 * Runs the `import` job and observes its lifecycle.
 *
 * `@Inject` names the constructor dependencies in argument order; the
 * decorator plugin resolves them from the service registry at `onInit`, after
 * every plugin has registered. The processor reports progress with
 * `job.updateProgress`, passes `job.signal` to its awaited work, and returns
 * `{ imported }`; its registration carries the attempt timeout and the start
 * limiter, and the `@OnJobEvent` methods supply the progress and completion
 * callbacks.
 */
@Inject(
  CAPABILITIES.STORAGE,
  CAPABILITIES.RUNTIME,
  CAPABILITIES.MESSAGING,
  CAPABILITIES.NOTIFICATION,
)
export class ImportProcessorIngress {
  constructor(
    private readonly storage: IStorage,
    private readonly runtime: IRuntimeServices,
    private readonly broker: IMessageBroker,
    private readonly notifier: INotifier,
  ) {}

  /**
   * Processes one import: reads the uploaded object back and reports progress
   * on every step.
   *
   * @param job - The delivered import job
   * @returns The bytes the import read back
   */
  @Processor(IMPORT_JOB, { timeoutMs: IMPORT_TIMEOUT_MS, limiter: IMPORT_LIMITER })
  async run(job: IJob<ImportJobData>): Promise<{ imported: number }> {
    const bytes = await this.storage.get(job.data.objectKey);
    const startedAt = this.runtime.now();
    const perStep = Math.ceil(bytes.byteLength / IMPORT_STEPS);
    let imported = 0;
    await job.updateProgress({ startedAt, step: 0 } satisfies ImportProgress);
    for (let step = 1; step <= IMPORT_STEPS; step++) {
      // The signal aborts on the attempt's timeout or the shutdown drain, so
      // the work stops instead of running past its budget.
      await delayUnlessAborted(this.runtime, job.signal, job.data.workMs / IMPORT_STEPS);
      imported = Math.min(bytes.byteLength, step * perStep);
      await job.updateProgress({ startedAt, step } satisfies ImportProgress);
    }
    return { imported };
  }

  /**
   * Forwards every progress value the processor reports.
   *
   * Forwarded so a UI or metrics service can follow a running import; the
   * memory broker drops it when nothing is subscribed.
   *
   * @param job - The job reporting progress
   * @param progress - The reported value
   */
  @OnJobEvent('progress')
  async onProgress(job: IJob, progress: JobProgress): Promise<void> {
    await this.broker.publish<ImportProgressEvent>(IMPORT_PROGRESS_TOPIC, {
      importId: job.id,
      progress,
    });
  }

  /**
   * Announces a finished import on the completed and reminder topics and sends
   * its owner the inbox notification.
   *
   * Runs after the acknowledgement and the job record write, so
   * GET /jobs/:id already says `completed` when these effects happen; the
   * smoke polls for them separately.
   *
   * @param job - The job that completed
   * @param result - The processor's resolved value
   */
  @OnJobEvent('completed')
  async onCompleted(job: IJob, result: unknown): Promise<void> {
    const imported = importedCount(result);
    const data = importJobData(job.data);
    await this.broker.publish<ImportCompleted>(IMPORT_COMPLETED_TOPIC, {
      importId: job.id,
      owner: data.owner,
      imported,
    });
    await this.broker.publish<ImportReminder>(
      IMPORT_REMINDER_TOPIC,
      { importId: job.id, owner: data.owner, publishedAt: this.runtime.hrtime() },
      { delayMs: REMINDER_DELAY_MS },
    );
    await this.notifier.send({
      channels: ['inbox'],
      to: { user: data.owner },
      subject: 'Import complete',
      body: `Import ${job.id} finished: ${imported} bytes.`,
      metadata: { importId: job.id },
    });
  }
}

/**
 * Narrows a delivered payload to the import job's data.
 *
 * The lifecycle callbacks receive an untyped `IJob`, so the payload is
 * checked here instead of being asserted.
 *
 * @param value - The delivered `job.data`
 * @returns The import job data
 * @throws {Error} When the payload is not the shape the processor enqueued
 */
function importJobData(value: unknown): ImportJobData {
  if (typeof value !== 'object' || value === null) {
    throw new Error('the import job payload is not an object');
  }
  if (!('objectKey' in value) || !('owner' in value) || !('workMs' in value)) {
    throw new Error('the import job payload is missing objectKey, owner or workMs');
  }
  const { objectKey, owner, workMs } = value;
  if (typeof objectKey !== 'string' || typeof owner !== 'string' || typeof workMs !== 'number') {
    throw new Error('the import job payload has an invalid objectKey, owner or workMs');
  }
  return { objectKey, owner, workMs };
}

/** Reads the byte count out of a resolved import result, defensively. */
function importedCount(result: unknown): number {
  if (typeof result !== 'object' || result === null || !('imported' in result)) return 0;
  const imported: unknown = result.imported;
  return typeof imported === 'number' ? imported : 0;
}

/**
 * Waits `ms` on the runtime clock, rejecting with the signal's reason when the
 * attempt is aborted.
 *
 * @param runtime - Runtime services for the timer
 * @param signal - The attempt's abort signal
 * @param ms - How long to wait
 * @returns Resolves after the wait
 * @throws The signal's reason when it aborts first
 */
function delayUnlessAborted(
  runtime: IRuntimeServices,
  signal: AbortSignal,
  ms: number,
): Promise<void> {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      runtime.clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = runtime.setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
