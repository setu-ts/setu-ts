/**
 * The wiring between the framework plugins and the delivery work: the
 * fan-out subscription on the integration event, the queue processor, the
 * hourly retention job, and the one place dependencies are resolved from the
 * registry. The unit tests build {@linkcode DeliveryDeps} by hand; everything
 * here is the production wiring.
 *
 * @module
 */
import { CAPABILITIES } from '@setu-ts/common';
import type { GuardedFetch, ILogger } from '@setu-ts/common';
import type { MessageMetadata, RegistryFactory } from '@setu-ts/common';
import type { IServiceRegistry } from '@setu-ts/common';
import type { IUnitOfWork } from '@setu-ts/database-plugin';
import { onIntegrationEvent } from '@setu-ts/messaging-plugin';
import type { SubscriptionDefinition } from '@setu-ts/messaging-plugin';
import type { SchedulerJobDefinition } from '@setu-ts/scheduler-plugin';
import type { QueueProcessorDefinition } from '@setu-ts/queue-plugin';
import { getConfigSection } from '@setu-ts/config-plugin';
import { DELIVERIES_ENTITY, ENDPOINTS_ENTITY } from '../entities.ts';
import type { WebhookDelivery, WebhookEndpoint } from '../entities.ts';
import { RETENTION_SWEEP_INTERVAL_MS, WEBHOOKS_CONFIG } from '../config.ts';
import { orderChanged } from '../orders/orders.service.ts';
import { WEBHOOKS_FETCH } from '../../plugins/webhooks-fetch.plugin.ts';
import type { DeliveryJobData, DeliveryDeps } from './deliveries.service.ts';
import {
  enqueueAll,
  fanOutDeliveries,
  runDeliveryJob,
  sweepDeliveries,
} from './deliveries.service.ts';

/** The queue job name every webhook delivery travels under. */
export const WEBHOOK_DELIVERY_JOB = 'webhook-delivery';

/** The inbox consumer the fan-out subscribes as. */
export const FANOUT_CONSUMER = 'webhook-fanout';

/** The scheduler job that sweeps the delivery log (deletion and re-queueing). */
export const RETENTION_JOB = 'sweep-deliveries';

/**
 * Resolves the delivery dependencies once, from the registry — every
 * capability it names is registered by the time the registry factories run
 * (`onInit`).
 *
 * @param services - The application's service registry
 * @returns The shared delivery dependencies
 */
export function deliveryDeps(services: IServiceRegistry): DeliveryDeps {
  const tenancy = services.get(CAPABILITIES.MULTI_TENANCY);
  const runtime = services.get(CAPABILITIES.RUNTIME);
  return {
    now: () => runtime.now(),
    uuid: () => runtime.uuid(),
    delivery: (tenantId, unitOfWork) =>
      unitOfWork === undefined
        ? tenancy.getRepositoryFor<WebhookDelivery>(tenantId, DELIVERIES_ENTITY)
        : tenancy.getRepositoryFor<WebhookDelivery>(tenantId, DELIVERIES_ENTITY, unitOfWork),
    endpoint: (tenantId) => tenancy.getRepositoryFor<WebhookEndpoint>(tenantId, ENDPOINTS_ENTITY),
    fetchJson: services.get<GuardedFetch>(WEBHOOKS_FETCH),
    enqueue: (data, options) =>
      services.get(CAPABILITIES.QUEUE).add(WEBHOOK_DELIVERY_JOB, data, options),
    logger: services.get<ILogger>(CAPABILITIES.LOGGER),
  };
}

/**
 * The fan-out subscription: on every committed `order.changed`, one delivery
 * per enabled endpoint. The inbox overload runs the handler in the inbox's
 * transaction, so the delivery rows commit with its marker — at least once,
 * and the receiver-side webhook id plus the inbox consumer de-duplicate.
 *
 * The queue jobs are added AFTER that transaction commits, not inside it: the
 * fan-out hands its job data out through an async context, and this
 * subscription's handler wrapper — which runs after the inbox store's
 * `run()` has finished — adds them. A job added inside the transaction could
 * reach a worker first, find no row, and leave the row `pending` until the
 * hourly sweep re-queues it. A transaction that rolled back still hands its
 * job data out; those jobs find no row and return. On a runtime without an async context the
 * fallback is the old order (add inside the transaction); the hourly sweep's
 * stale re-queue is the safety net there.
 *
 * @returns The subscription to pass to `MessagingPlugin({ subscriptions })`
 */
export function webhookSubscription(): RegistryFactory<SubscriptionDefinition> {
  return (services) => {
    const deps = deliveryDeps(services);
    const runtime = services.get(CAPABILITIES.RUNTIME);
    const collecting = runtime.createAsyncContext?.<DeliveryJobData[]>();
    const subscribe = onIntegrationEvent(
      orderChanged,
      async (payload, envelope, _metadata, unitOfWork: IUnitOfWork) => {
        const jobs = await fanOutDeliveries(
          deps,
          payload.tenantId,
          {
            envelopeId: envelope.id,
            eventType: envelope.type,
            occurredAt: envelope.occurredAt,
            data: payload,
          },
          unitOfWork,
        );
        const collector = collecting?.get();
        if (collector !== undefined) collector.push(...jobs);
        else await enqueueAll(deps, jobs);
      },
      { inbox: { consumer: FANOUT_CONSUMER } },
    );
    const definition = subscribe(services);
    return {
      ...definition,
      handler: async (raw: unknown, metadata: MessageMetadata) => {
        if (collecting === undefined) {
          await definition.handler(raw, metadata);
          return;
        }
        const collected: DeliveryJobData[] = [];
        await collecting.run(collected, () => definition.handler(raw, metadata));
        // `store.run()` has finished: committed rows are visible to every worker,
        // and a job for a rolled-back row finds nothing and returns.
        await enqueueAll(deps, collected);
      },
    };
  };
}

/**
 * The queue processor for `webhook-delivery`. `maxAttempts: 1` is set by every
 * caller of `queue.add`; the job itself never throws, so the queue's own
 * retry never runs.
 *
 * @returns The processor to pass to `QueuePlugin({ processors })`
 */
export function deliveryProcessor(): RegistryFactory<QueueProcessorDefinition> {
  return (services) => {
    const deps = deliveryDeps(services);
    return {
      name: WEBHOOK_DELIVERY_JOB,
      processor: (job) => runDeliveryJob(deps, { data: job.data as DeliveryJobData }),
    };
  };
}

/**
 * The hourly delivery sweep: deletes deliveries older than
 * `WEBHOOKS_DELIVERY_RETENTION_DAYS`, and re-adds the job for every pending
 * delivery whose retry is long past due (the crash gap between a row
 * committing and its job being added).
 *
 * @returns The job to pass to `SchedulerPlugin({ jobs })`
 */
export function retentionJob(): RegistryFactory<SchedulerJobDefinition> {
  return (services) => {
    const deps = deliveryDeps(services);
    const database = services.get(CAPABILITIES.DATABASE);
    const config = services.get(CAPABILITIES.CONFIG);
    return {
      trigger: 'every',
      name: RETENTION_JOB,
      intervalMs: RETENTION_SWEEP_INTERVAL_MS,
      handler: async () => {
        const { DELIVERY_RETENTION_DAYS } = getConfigSection(config, WEBHOOKS_CONFIG);
        await sweepDeliveries(
          {
            ...deps,
            unscoped: database.getRepository<WebhookDelivery, string>(DELIVERIES_ENTITY),
          },
          deps.now() - DELIVERY_RETENTION_DAYS * 86_400_000,
          deps.now(),
        );
      },
    };
  };
}
