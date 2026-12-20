import { CAPABILITIES } from '@setu-ts/common';
import type {
  GuardedFetch,
  ILogger,
  IConfig,
  IMultiTenancyService,
  IQueue,
  IRuntimeServices,
} from '@setu-ts/common';
import type { IDatabaseService } from '@setu-ts/database-plugin';
import { Every, Inject } from '@setu-ts/decorator-plugin';
import { getConfigSection } from '@setu-ts/config-plugin';
import { RETENTION_SWEEP_INTERVAL_MS, WEBHOOKS_CONFIG } from '../modules/config.ts';
import { DELIVERIES_ENTITY } from '../modules/entities.ts';
import type { WebhookDelivery } from '../modules/entities.ts';
import { WEBHOOKS_FETCH } from '../plugins/webhooks-fetch.plugin.ts';
import { deliveryDepsFrom } from '../modules/deliveries/deliveries.wiring.ts';
import { sweepDeliveries } from '../modules/deliveries/deliveries.service.ts';
import type { DeliveryDeps } from '../modules/deliveries/deliveries.service.ts';

/**
 * The hourly delivery sweep: deletes deliveries older than
 * `WEBHOOKS_DELIVERY_RETENTION_DAYS`, and re-adds the job for every pending
 * delivery whose retry is long past due (the crash gap between a row
 * committing and its job being added). The `@Every` method name is the
 * scheduler job's name; the handler body is the original's `retentionJob`
 * handler verbatim.
 */
@Inject(
  CAPABILITIES.MULTI_TENANCY,
  CAPABILITIES.RUNTIME,
  CAPABILITIES.QUEUE,
  CAPABILITIES.LOGGER,
  CAPABILITIES.DATABASE,
  CAPABILITIES.CONFIG,
  WEBHOOKS_FETCH,
)
export class RetentionSweepIngress {
  readonly #deps: DeliveryDeps;
  readonly #database: IDatabaseService;
  readonly #config: IConfig;

  constructor(
    tenancy: IMultiTenancyService,
    runtime: IRuntimeServices,
    queue: IQueue,
    logger: ILogger,
    database: IDatabaseService,
    config: IConfig,
    fetchJson: GuardedFetch,
  ) {
    this.#deps = deliveryDepsFrom({ tenancy, runtime, fetchJson, logger, queue: () => queue });
    this.#database = database;
    this.#config = config;
  }

  /**
   * Runs one sweep: deletes the expired rows and re-queues the lost pending
   * ones, across tenants.
   *
   * @returns Nothing; the sweep's report is discarded, as the job's was
   */
  @Every(RETENTION_SWEEP_INTERVAL_MS)
  async sweepDeliveries(): Promise<void> {
    const { DELIVERY_RETENTION_DAYS } = getConfigSection(this.#config, WEBHOOKS_CONFIG);
    await sweepDeliveries(
      {
        ...this.#deps,
        unscoped: this.#database.getRepository<WebhookDelivery, string>(DELIVERIES_ENTITY),
      },
      this.#deps.now() - DELIVERY_RETENTION_DAYS * 86_400_000,
      this.#deps.now(),
    );
  }
}
