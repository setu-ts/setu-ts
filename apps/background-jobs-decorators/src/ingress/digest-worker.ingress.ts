/**
 * The digest worker as non-HTTP ingress: a batch consumer of completed
 * imports, plus consumers of the delayed reminder and of forwarded progress.
 *
 * @module
 */
import { CAPABILITIES } from '@setu-ts/common';
import type { BatchMessage, IRuntimeServices } from '@setu-ts/common';
import { Inject, Subscribe, SubscribeBatch } from '@setu-ts/decorator-plugin';
import {
  IMPORT_COMPLETED_TOPIC,
  IMPORT_PROGRESS_TOPIC,
  IMPORT_REMINDER_TOPIC,
} from '../modules/imports/imports.job.ts';
import type {
  ImportCompleted,
  ImportProgressEvent,
  ImportReminder,
} from '../modules/imports/imports.job.ts';
import { PIPELINE_LOG } from '../modules/digest/digest.service.ts';
import type { IPipelineLog } from '../modules/digest/digest.service.ts';

/** Batch ceiling: one digest is written per five completed imports. */
const DIGEST_BATCH_SIZE = 5;

/**
 * Longest a partial batch waits. A minute is well past any smoke's burst, so
 * five imports settle as exactly one batch of five.
 */
const DIGEST_MAX_WAIT_MS = 60_000;

/**
 * Records what the pipeline topics carry, for `GET /digests` to read back.
 *
 * `@Inject` names the constructor dependencies in argument order; the
 * decorator plugin resolves them at `onInit`, after every plugin has
 * registered, so no completion published before the application serves is
 * missed. The decorator plugin refuses the start on its own when the broker
 * lacks batch support, so no explicit capability check is repeated here.
 */
@Inject(PIPELINE_LOG, CAPABILITIES.RUNTIME)
export class DigestWorkerIngress {
  constructor(
    private readonly log: IPipelineLog,
    private readonly runtime: IRuntimeServices,
  ) {}

  /**
   * Records one settled batch of completed imports.
   *
   * @param messages - The delivered batch, in delivery order
   */
  @SubscribeBatch(IMPORT_COMPLETED_TOPIC, {
    maxSize: DIGEST_BATCH_SIZE,
    maxWaitMs: DIGEST_MAX_WAIT_MS,
  })
  onCompletedBatch(messages: readonly BatchMessage<ImportCompleted>[]): void {
    this.log.recordDigest({
      size: messages.length,
      importIds: messages.map((item) => item.message.importId),
    });
  }

  /**
   * Records one delivered delayed reminder, stamped with its delivery time.
   *
   * @param reminder - The delivered reminder
   */
  @Subscribe(IMPORT_REMINDER_TOPIC)
  onReminder(reminder: ImportReminder): void {
    this.log.recordReminder({
      importId: reminder.importId,
      publishedAt: reminder.publishedAt,
      deliveredAt: this.runtime.hrtime(),
    });
  }

  /**
   * Records one forwarded progress value, stamped with the time it was seen.
   *
   * @param event - The delivered progress event
   */
  @Subscribe(IMPORT_PROGRESS_TOPIC)
  onProgress(event: ImportProgressEvent): void {
    this.log.recordProgress({
      importId: event.importId,
      progress: event.progress,
      at: this.runtime.now(),
    });
  }
}
