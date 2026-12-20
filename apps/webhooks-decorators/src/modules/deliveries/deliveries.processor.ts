import { CAPABILITIES } from '@setu-ts/common';
import type {
  GuardedFetch,
  ILogger,
  IJob,
  IMultiTenancyService,
  IQueue,
  IRuntimeServices,
} from '@setu-ts/common';
import { Inject, Processor } from '@setu-ts/decorator-plugin';
import { WEBHOOKS_FETCH } from '../../plugins/webhooks-fetch.plugin.ts';
import { deliveryDepsFrom, WEBHOOK_DELIVERY_JOB } from './deliveries.wiring.ts';
import { runDeliveryJob } from './deliveries.service.ts';
import type { DeliveryDeps, DeliveryJobData } from './deliveries.service.ts';

/**
 * The delivery queue processor. `@Processor(WEBHOOK_DELIVERY_JOB)` runs one
 * queued delivery through the same {@linkcode runDeliveryJob} the original's
 * `QueuePlugin({ processors })` registered. The class lives beside the module
 * it serves — not under `src/ingress/` — and `setu.config.ts` lists it in
 * `ingress` only when its own QueuePlugin is registered: a test that passes
 * its own queue (`test/fan-out.test.ts`) runs the job on add, so it needs no
 * processor.
 *
 * `maxAttempts: 1` is set by every caller of `queue.add`; the job itself never
 * throws, so the queue's own retry never runs.
 */
@Inject(
  CAPABILITIES.MULTI_TENANCY,
  CAPABILITIES.RUNTIME,
  CAPABILITIES.QUEUE,
  CAPABILITIES.LOGGER,
  WEBHOOKS_FETCH,
)
export class DeliveriesProcessorIngress {
  readonly #deps: DeliveryDeps;

  constructor(
    tenancy: IMultiTenancyService,
    runtime: IRuntimeServices,
    queue: IQueue,
    logger: ILogger,
    fetchJson: GuardedFetch,
  ) {
    this.#deps = deliveryDepsFrom({ tenancy, runtime, fetchJson, logger, queue: () => queue });
  }

  /**
   * Runs one queued delivery.
   *
   * @param job - The queue job naming the tenant and the delivery row
   * @returns Nothing; every outcome settles the delivery row and returns
   */
  @Processor(WEBHOOK_DELIVERY_JOB)
  async deliver(job: IJob): Promise<void> {
    await runDeliveryJob(this.#deps, { data: job.data as DeliveryJobData });
  }
}
