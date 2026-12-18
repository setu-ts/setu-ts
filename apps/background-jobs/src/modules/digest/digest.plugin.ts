/**
 * The digest worker: a batch consumer of completed imports, plus consumers of
 * the delayed reminder and of forwarded progress.
 *
 * @module
 */
import { BatchConsumptionUnsupportedError, CAPABILITIES } from '@setu-ts/common';
import type { IPlugin, IPluginContext } from '@setu-ts/common';
import {
  IMPORT_COMPLETED_TOPIC,
  IMPORT_PROGRESS_TOPIC,
  IMPORT_REMINDER_TOPIC,
} from '../imports/imports.job.ts';
import type {
  ImportCompleted,
  ImportProgressEvent,
  ImportReminder,
} from '../imports/imports.job.ts';
import { PIPELINE_LOG, createPipelineLog } from './digest.service.ts';

/** Batch ceiling: one digest is written per five completed imports. */
const DIGEST_BATCH_SIZE = 5;

/**
 * Longest a partial batch waits. A minute is well past any smoke's burst, so
 * five imports settle as exactly one batch of five.
 */
const DIGEST_MAX_WAIT_MS = 60_000;

/** Options for {@linkcode DigestPlugin}. */
export interface DigestPluginOptions {
  /**
   * The broker the application configured, named only when batch consumption
   * is unavailable. The plugin cannot read it from the broker instance.
   */
  readonly broker: string;
}

/**
 * Registers the digest worker.
 *
 * Subscribes in `onInit`: the messaging plugin has registered its broker by
 * then, and no HTTP request can reach the queue before startup finishes, so no
 * completion is missed.
 *
 * @param options - The configured broker's name
 * @returns The plugin
 */
export function DigestPlugin(options: DigestPluginOptions): IPlugin {
  return {
    name: 'digest-worker',
    version: '0.1.0',
    dependencies: [CAPABILITIES.MESSAGING],
    provides: [PIPELINE_LOG],
    register(ctx: IPluginContext): void {
      const log = createPipelineLog();
      ctx.services.register(PIPELINE_LOG, log);

      ctx.lifecycle.onInit(async () => {
        const broker = ctx.services.get(CAPABILITIES.MESSAGING);

        if (broker.subscribeBatch === undefined) {
          throw new BatchConsumptionUnsupportedError(options.broker);
        }
        await broker.subscribeBatch<ImportCompleted>(
          IMPORT_COMPLETED_TOPIC,
          (messages) => {
            log.recordDigest({
              size: messages.length,
              importIds: messages.map((item) => item.message.importId),
            });
          },
          { maxSize: DIGEST_BATCH_SIZE, maxWaitMs: DIGEST_MAX_WAIT_MS },
        );

        await broker.subscribe<ImportReminder>(IMPORT_REMINDER_TOPIC, (reminder) => {
          log.recordReminder({
            importId: reminder.importId,
            publishedAt: reminder.publishedAt,
            deliveredAt: ctx.runtime.hrtime(),
          });
        });

        await broker.subscribe<ImportProgressEvent>(IMPORT_PROGRESS_TOPIC, (event) => {
          log.recordProgress({
            importId: event.importId,
            progress: event.progress,
            at: ctx.runtime.now(),
          });
        });
      });
    },
  };
}
