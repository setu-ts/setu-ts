/**
 * The wiring between the framework plugins and the delivery work: the
 * fan-out subscription on the integration event, and the one place
 * dependencies are resolved from the registry. The unit tests build
 * {@linkcode DeliveryDeps} by hand; everything here is the production wiring.
 * The queue processor and the hourly retention job are decorated ingress
 * classes (`deliveries.processor.ts` and `src/ingress/retention-sweep.ingress.ts`)
 * that build their dependencies through {@linkcode deliveryDepsFrom}.
 *
 * @module
 */
import { CAPABILITIES } from '@setu-ts/common';
import type {
  GuardedFetch,
  ILogger,
  IMultiTenancyService,
  IQueue,
  IRuntimeServices,
  MessageMetadata,
  RegistryFactory,
  IServiceRegistry,
} from '@setu-ts/common';
import type { IUnitOfWork } from '@setu-ts/database-plugin';
import { onIntegrationEvent } from '@setu-ts/messaging-plugin';
import type { SubscriptionDefinition } from '@setu-ts/messaging-plugin';
import { DELIVERIES_ENTITY, ENDPOINTS_ENTITY } from '../entities.ts';
import type { WebhookDelivery, WebhookEndpoint } from '../entities.ts';
import { orderChanged } from '../orders/orders.service.ts';
import { WEBHOOKS_FETCH } from '../../plugins/webhooks-fetch.plugin.ts';
import type { DeliveryJobData, DeliveryDeps } from './deliveries.service.ts';
import { enqueueAll, fanOutDeliveries } from './deliveries.service.ts';

/** The queue job name every webhook delivery travels under. */
export const WEBHOOK_DELIVERY_JOB = 'webhook-delivery';

/** The inbox consumer the fan-out subscribes as. */
export const FANOUT_CONSUMER = 'webhook-fanout';

/**
 * The capabilities {@linkcode deliveryDeps} resolves from a registry, so an
 * ingress class built from injected capabilities shares the one mapping.
 */
export interface DeliveryDepsSources {
  readonly tenancy: IMultiTenancyService;
  readonly runtime: IRuntimeServices;
  /** The ONE guarded fetch created at startup. */
  readonly fetchJson: GuardedFetch;
  readonly logger: ILogger;
  /**
   * Resolves the queue, lazily exactly as `deliveryDeps` does: a worker that
   * never re-queues never touches it.
   */
  readonly queue: () => IQueue;
}

/**
 * Builds the shared delivery dependencies from resolved capabilities — the
 * one mapping both {@linkcode deliveryDeps} and the decorated ingress classes
 * go through, so there is never a second copy of the wiring.
 *
 * @param sources - The resolved capabilities
 * @returns The shared delivery dependencies
 */
export function deliveryDepsFrom(sources: DeliveryDepsSources): DeliveryDeps {
  return {
    now: () => sources.runtime.now(),
    uuid: () => sources.runtime.uuid(),
    delivery: (tenantId, unitOfWork) =>
      unitOfWork === undefined
        ? sources.tenancy.getRepositoryFor<WebhookDelivery>(tenantId, DELIVERIES_ENTITY)
        : sources.tenancy.getRepositoryFor<WebhookDelivery>(
            tenantId,
            DELIVERIES_ENTITY,
            unitOfWork,
          ),
    endpoint: (tenantId) =>
      sources.tenancy.getRepositoryFor<WebhookEndpoint>(tenantId, ENDPOINTS_ENTITY),
    fetchJson: sources.fetchJson,
    enqueue: (data, options) => sources.queue().add(WEBHOOK_DELIVERY_JOB, data, options),
    logger: sources.logger,
  };
}

/**
 * Resolves the delivery dependencies once, from the registry — every
 * capability it names is registered by the time the registry factories run
 * (`onInit`).
 *
 * @param services - The application's service registry
 * @returns The shared delivery dependencies
 */
export function deliveryDeps(services: IServiceRegistry): DeliveryDeps {
  return deliveryDepsFrom({
    tenancy: services.get(CAPABILITIES.MULTI_TENANCY),
    runtime: services.get(CAPABILITIES.RUNTIME),
    fetchJson: services.get<GuardedFetch>(WEBHOOKS_FETCH),
    logger: services.get<ILogger>(CAPABILITIES.LOGGER),
    queue: () => services.get(CAPABILITIES.QUEUE),
  });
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
