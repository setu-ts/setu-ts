/**
 * The import job: it reads an uploaded object back, reports progress, and
 * publishes its completion.
 *
 * @module
 */
import { CAPABILITIES } from '@setu-ts/common';
import type { IRuntimeServices, IServiceRegistry, JobProgress } from '@setu-ts/common';
import type { QueueProcessorDefinition } from '@setu-ts/queue-plugin';

/** Name the queue addresses this job under. */
export const IMPORT_JOB = 'import';

/** Topic a completed import is announced on. */
export const IMPORT_COMPLETED_TOPIC = 'imports.completed';

/** Topic the delayed "your import is ready" reminder is published on. */
export const IMPORT_REMINDER_TOPIC = 'imports.reminder';

/** Topic progress updates are forwarded on. */
export const IMPORT_PROGRESS_TOPIC = 'imports.progress';

/** How long the reminder is held back, in milliseconds. */
export const REMINDER_DELAY_MS = 1_000;

/** At most two imports start in any 300 ms window. */
export const IMPORT_LIMITER = Object.freeze({ max: 2, durationMs: 300 });

/** The default attempt timeout, in milliseconds; a job may set its own. */
const IMPORT_TIMEOUT_MS = 30_000;

/** The progress steps one import reports. */
const IMPORT_STEPS = 4;

/** Payload accepted by the import job. */
export interface ImportJobData {
  /** Storage key the uploaded object was written under. */
  readonly objectKey: string;
  /** Who uploaded it; the completed import notifies this user. */
  readonly owner: string;
  /** How long the import takes in total, spread over its progress steps. */
  readonly workMs: number;
}

/** One progress value an import writes, on every step. */
export interface ImportProgress {
  /** When the processor started, on the runtime clock. */
  readonly startedAt: number;
  /** The step just reported: 0 before any work, then 1 to {@link IMPORT_STEPS}. */
  readonly step: number;
}

/** A finished import, as published on {@link IMPORT_COMPLETED_TOPIC}. */
export interface ImportCompleted {
  /** The queue job id. */
  readonly importId: string;
  /** The owner the inbox notification went to. */
  readonly owner: string;
  /** Bytes the import read back. */
  readonly imported: number;
}

/** A delayed reminder, as published on {@link IMPORT_REMINDER_TOPIC}. */
export interface ImportReminder {
  /** The queue job id. */
  readonly importId: string;
  /** The owner to remind. */
  readonly owner: string;
  /**
   * When the import published it, on the runtime's monotonic clock
   * (`hrtime()`). The broker arms its delay after this reading, so a delivery earlier than `publishedAt +
   * delayMs` would mean the delay was not honoured.
   */
  readonly publishedAt: number;
}

/** One progress event, as published on {@link IMPORT_PROGRESS_TOPIC}. */
export interface ImportProgressEvent {
  /** The queue job id. */
  readonly importId: string;
  /** The reported value. */
  readonly progress: JobProgress;
}

/**
 * Builds the import processor at `onInit`, after every plugin has registered
 * its services and before the application serves.
 *
 * The processor reports progress with `job.updateProgress`, passes
 * `job.signal` to its awaited work, and returns `{ imported }`. Its
 * registration carries the attempt timeout, the start limiter and the
 * completion/progress handlers.
 *
 * @param services - The application service registry
 * @returns The declarative queue processor
 */
export function createImportProcessor(
  services: IServiceRegistry,
): QueueProcessorDefinition<ImportJobData> {
  const storage = services.get(CAPABILITIES.STORAGE);
  const runtime = services.get(CAPABILITIES.RUNTIME);
  const broker = services.get(CAPABILITIES.MESSAGING);
  const notifier = services.get(CAPABILITIES.NOTIFICATION);

  return {
    name: IMPORT_JOB,
    options: {
      timeoutMs: IMPORT_TIMEOUT_MS,
      limiter: IMPORT_LIMITER,
      // Forwarded so a UI or metrics service can follow a running import; the
      // memory broker drops it when nothing is subscribed.
      onProgress: async (job, progress) => {
        await broker.publish<ImportProgressEvent>(IMPORT_PROGRESS_TOPIC, {
          importId: job.id,
          progress,
        });
      },
      // Runs after the acknowledgement and the job record write, so
      // GET /jobs/:id already says `completed` when these effects happen; the
      // smoke polls for them separately.
      onCompleted: async (job, result) => {
        const imported = importedCount(result);
        const data = importJobData(job.data);
        await broker.publish<ImportCompleted>(IMPORT_COMPLETED_TOPIC, {
          importId: job.id,
          owner: data.owner,
          imported,
        });
        await broker.publish<ImportReminder>(
          IMPORT_REMINDER_TOPIC,
          { importId: job.id, owner: data.owner, publishedAt: runtime.hrtime() },
          { delayMs: REMINDER_DELAY_MS },
        );
        await notifier.send({
          channels: ['inbox'],
          to: { user: data.owner },
          subject: 'Import complete',
          body: `Import ${job.id} finished: ${imported} bytes.`,
          metadata: { importId: job.id },
        });
      },
    },
    async processor(job): Promise<{ imported: number }> {
      const bytes = await storage.get(job.data.objectKey);
      const startedAt = runtime.now();
      const perStep = Math.ceil(bytes.byteLength / IMPORT_STEPS);
      let imported = 0;
      await job.updateProgress({ startedAt, step: 0 } satisfies ImportProgress);
      for (let step = 1; step <= IMPORT_STEPS; step++) {
        // The signal aborts on the attempt's timeout or the shutdown drain, so
        // the work stops instead of running past its budget.
        await delayUnlessAborted(runtime, job.signal, job.data.workMs / IMPORT_STEPS);
        imported = Math.min(bytes.byteLength, step * perStep);
        await job.updateProgress({ startedAt, step } satisfies ImportProgress);
      }
      return { imported };
    },
  };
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
