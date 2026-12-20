/**
 * The import job's shared surface: the names the queue, the broker and the
 * routes address it under, its payload and event types, and the controls its
 * processor registration carries. The processor itself lives in
 * `src/ingress/import-processor.ingress.ts`.
 *
 * @module
 */
import type { JobProgress } from '@setu-ts/common';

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
export const IMPORT_TIMEOUT_MS = 30_000;

/** The progress steps one import reports. */
export const IMPORT_STEPS = 4;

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
