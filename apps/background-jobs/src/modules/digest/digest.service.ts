/**
 * The digest worker's bounded record of what it observed on the pipeline
 * topics, read back by `GET /digests`.
 *
 * @module
 */
import { createCapabilityToken } from '@setu-ts/common';
import type { JobProgress } from '@setu-ts/common';

/** Token the pipeline event log is registered under. */
export const PIPELINE_LOG = createCapabilityToken('pipeline-log');

/** The most entries each list keeps. */
const MAX_ENTRIES = 100;

/** One batch the `subscribeBatch` consumer settled. */
export interface DigestBatch {
  /** Messages in the batch. */
  readonly size: number;
  /** The import ids they carried, in delivery order. */
  readonly importIds: readonly string[];
}

/** One delayed reminder the broker delivered. */
export interface ReminderEvent {
  /** The import it belongs to. */
  readonly importId: string;
  /** When the import published it, on the runtime's monotonic clock. */
  readonly publishedAt: number;
  /** When the broker delivered it, on the runtime's monotonic clock. */
  readonly deliveredAt: number;
}

/** One progress value forwarded by a running import. */
export interface ProgressEvent {
  /** The import that reported it. */
  readonly importId: string;
  /** The reported value. */
  readonly progress: JobProgress;
  /** When the consumer saw it, on the runtime clock. */
  readonly at: number;
}

/** What the digest worker has observed so far. */
export interface PipelineSnapshot {
  /** Settled batches, oldest first. */
  readonly digests: readonly DigestBatch[];
  /** Delivered reminders, oldest first. */
  readonly reminders: readonly ReminderEvent[];
  /** Forwarded progress values, oldest first. */
  readonly progress: readonly ProgressEvent[];
}

/** The read and write side of the digest worker's record. */
export interface IPipelineLog {
  /** Records one settled batch. */
  recordDigest(batch: DigestBatch): void;
  /** Records one delivered reminder. */
  recordReminder(event: ReminderEvent): void;
  /** Records one forwarded progress value. */
  recordProgress(event: ProgressEvent): void;
  /** Returns a copy of everything kept. */
  snapshot(): PipelineSnapshot;
}

/**
 * Creates the digest worker's record.
 *
 * Every list is bounded at {@link MAX_ENTRIES}: an example that runs for a
 * while must not grow without bound, and the oldest entry is the least
 * interesting.
 *
 * @returns The record
 */
export function createPipelineLog(): IPipelineLog {
  const digests: DigestBatch[] = [];
  const reminders: ReminderEvent[] = [];
  const progress: ProgressEvent[] = [];

  const keep = <T>(items: T[], item: T): void => {
    items.push(item);
    if (items.length > MAX_ENTRIES) items.shift();
  };

  return {
    recordDigest(batch: DigestBatch): void {
      keep(digests, batch);
    },
    recordReminder(event: ReminderEvent): void {
      keep(reminders, event);
    },
    recordProgress(event: ProgressEvent): void {
      keep(progress, event);
    },
    snapshot(): PipelineSnapshot {
      return {
        digests: [...digests],
        reminders: [...reminders],
        progress: [...progress],
      };
    },
  };
}
