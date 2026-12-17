/**
 * The delivery job: signs one queued message with every secret the endpoint
 * currently honours, POSTs it through the guarded fetch, and records what
 * happened — delivering, refusing, disabling, or scheduling the next attempt.
 * The job always returns normally (plan §2 C2): the queue has no per-job
 * retry delay, so the job re-adds ITSELF with the next `delayMs` instead of
 * throwing and letting the queue retry on its plugin-wide schedule.
 *
 * @module
 */
import { OutboundRequestRefusedError } from '@setu-ts/common';
import type { AddJobOptions, FilterExpression, GuardedFetch, ILogger } from '@setu-ts/common';
import type { ITenantRepository, ITenantUnitOfWork } from '@setu-ts/common';
import { Webhook } from 'standardwebhooks';
import { FAILURE_LIMIT, MAX_ATTEMPTS, RETRY_AFTER_CAP_MS, RETRY_SCHEDULE_MS } from '../config.ts';
import type { WebhookDelivery, WebhookEndpoint } from '../entities.ts';

/** One queued delivery, as the fan-out wrote it into the queue. */
export interface DeliveryJobData {
  readonly tenantId: string;
  readonly deliveryId: string;
}

/** The part of the queue job the delivery work reads. */
export interface DeliveryJobRequest {
  readonly data: DeliveryJobData;
}

/** What the delivery work reads and writes; resolved once, shared by every job. */
export interface DeliveryDeps {
  /** Epoch ms wall clock (`runtime.now()`), the only time source. */
  readonly now: () => number;
  readonly uuid: () => string;
  /** The tenant's delivery log, joined to a unit of work when given. */
  readonly delivery: (
    tenantId: string,
    unitOfWork?: ITenantUnitOfWork,
  ) => ITenantRepository<WebhookDelivery, string>;
  /** The tenant's endpoints. */
  readonly endpoint: (tenantId: string) => ITenantRepository<WebhookEndpoint, string>;
  /** The ONE guarded fetch created at startup. */
  readonly fetchJson: GuardedFetch;
  /** Re-adds a delivery job (`queue.add`). */
  readonly enqueue: (data: DeliveryJobData, options: AddJobOptions) => Promise<string>;
  readonly logger: ILogger;
}

/**
 * Parses a `Retry-After` value: integer seconds, or an HTTP date. A delay in
 * the past, an unparseable value, or a missing header is ignored (`null`);
 * an accepted delay is capped at 24 hours.
 *
 * @param raw - The header value, `null` when absent
 * @param now - Epoch ms, for reading HTTP dates
 * @returns The delay in milliseconds, or `null` when the header says nothing usable
 */
export function parseRetryAfterMs(raw: string | null, now: number): number | null {
  if (raw === null) return null;
  const value = raw.trim();
  if (value === '') return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) {
    if (!Number.isInteger(seconds) || seconds <= 0) return null;
    return Math.min(seconds * 1_000, RETRY_AFTER_CAP_MS);
  }
  const at = Date.parse(value);
  if (Number.isNaN(at)) return null;
  const delayMs = at - now;
  if (delayMs <= 0) return null;
  return Math.min(delayMs, RETRY_AFTER_CAP_MS);
}

/**
 * The `webhook-signature` header for one delivery: one `v1,` signature per
 * active secret, space-joined. While a rotated-out secret is still inside
 * its window, the receiver that holds it can verify either signature.
 *
 * @param endpoint - The endpoint with its current and previous secret
 * @param webhookId - The Standard Webhooks message id
 * @param payload - The exact bytes being signed
 * @param now - Epoch ms, for the rotation window
 * @returns The joined header value
 */
export function buildSignatureHeader(
  endpoint: Pick<WebhookEndpoint, 'secret' | 'previousSecret' | 'previousSecretUntil'>,
  webhookId: string,
  payload: string,
  now: number,
): string {
  const signatures = [new Webhook(endpoint.secret).sign(webhookId, new Date(now), payload)];
  if (endpoint.previousSecret !== '' && endpoint.previousSecretUntil > now) {
    signatures.push(new Webhook(endpoint.previousSecret).sign(webhookId, new Date(now), payload));
  }
  return signatures.join(' ');
}

/**
 * The next delay after a failed attempt: the endpoint's `Retry-After` when it
 * names a usable delay, else the backoff schedule for the attempt number.
 *
 * @param response - The response the attempt got, `null` when it never answered
 * @param attempts - Failed attempts so far, including this one
 * @param now - Epoch ms, for reading HTTP dates
 * @returns The delay in milliseconds
 */
function nextRetryDelayMs(response: Response | null, attempts: number, now: number): number {
  const retryAfter =
    response === null ? null : parseRetryAfterMs(response.headers.get('retry-after'), now);
  if (retryAfter !== null) return retryAfter;
  // `attempts < MAX_ATTEMPTS` bounds the index inside the five-entry schedule.
  return RETRY_SCHEDULE_MS[attempts - 1] ?? 0;
}

/**
 * Runs one delivery. Every outcome settles the delivery row and returns
 * normally — a throw would hand the message to the queue's own retry, which
 * has no per-job delay and would defeat the schedule this job owns.
 *
 * Assumption: one job per delivery at a time. The fan-out adds exactly one,
 * a retry re-adds only after the previous attempt settled, and the memory
 * queue processes with concurrency 1.
 *
 * @param deps - The resolved delivery dependencies
 * @param job - The queue job naming the tenant and the delivery row
 */
export async function runDeliveryJob(deps: DeliveryDeps, job: DeliveryJobRequest): Promise<void> {
  const { tenantId, deliveryId } = job.data;
  const deliveries = deps.delivery(tenantId);
  const delivery = await deliveries.findById(deliveryId);
  if (delivery === null) {
    // A row the fan-out rolled back after the job was added: nothing to do.
    deps.logger.warn('webhook delivery job found no delivery row', { deliveryId });
    return;
  }
  if (delivery.status !== 'pending') return;
  const endpoints = deps.endpoint(tenantId);
  const endpoint = await endpoints.findById(delivery.endpointId);
  if (endpoint === null || endpoint.status !== 'enabled') {
    await deliveries.update(deliveryId, {
      status: 'failed',
      lastError: 'endpoint-disabled',
      nextAttemptAt: 0,
    });
    return;
  }

  const now = deps.now();
  const headers = new Headers({
    'content-type': 'application/json',
    'webhook-id': delivery.webhookId,
    'webhook-timestamp': String(Math.floor(now / 1_000)),
    'webhook-signature': buildSignatureHeader(endpoint, delivery.webhookId, delivery.payload, now),
  });

  let response: Response | null = null;
  let fault: string | null = null;
  let refusal: string | null = null;
  try {
    response = await deps.fetchJson(endpoint.url, {
      method: 'POST',
      headers,
      body: delivery.payload,
    });
  } catch (error) {
    if (error instanceof OutboundRequestRefusedError) refusal = error.reason;
    else fault = error instanceof Error ? error.name : 'error';
  }
  if (response !== null) {
    // The status is known and the body is never read: cancel it on EVERY
    // outcome, so the socket is released now instead of sitting open until
    // the guard's 15 s bound aborts it. A rejecting cancel (the endpoint
    // already cut the stream) is not a delivery outcome.
    await response.body?.cancel().catch(() => undefined);
  }

  if (refusal !== null) {
    // The guard refused the address, protocol or redirect: permanent, no retry.
    await deliveries.update(deliveryId, {
      status: 'refused',
      lastError: refusal,
      nextAttemptAt: 0,
    });
    return;
  }
  if (response !== null && response.status >= 200 && response.status < 300) {
    await deliveries.update(deliveryId, {
      status: 'delivered',
      lastStatus: response.status,
      lastError: '',
      nextAttemptAt: 0,
    });
    await endpoints.update(endpoint.id, { failureCount: 0 });
    return;
  }
  if (response !== null && response.status === 410) {
    // The subscriber says the endpoint is gone: disable it, settle the message.
    await deliveries.update(deliveryId, {
      status: 'failed',
      attempts: delivery.attempts + 1,
      lastStatus: response.status,
      nextAttemptAt: 0,
    });
    await endpoints.update(endpoint.id, {
      failureCount: endpoint.failureCount + 1,
      status: 'disabled',
      disabledReason: 'gone',
    });
    return;
  }

  // A failed attempt (3xx, other 4xx, 5xx, timeout, connection error): count
  // it on both rows, and re-add the job while attempts remain.
  const attempts = delivery.attempts + 1;
  const failureCount = endpoint.failureCount + 1;
  const disable = failureCount >= FAILURE_LIMIT;
  await endpoints.update(
    endpoint.id,
    disable ? { failureCount, status: 'disabled', disabledReason: 'failing' } : { failureCount },
  );
  if (attempts < MAX_ATTEMPTS) {
    const delayMs = nextRetryDelayMs(response, attempts, now);
    await deliveries.update(deliveryId, {
      attempts,
      lastStatus: response?.status ?? 0,
      lastError: fault ?? '',
      nextAttemptAt: now + delayMs,
    });
    await deps.enqueue({ tenantId, deliveryId }, { maxAttempts: 1, delayMs });
    return;
  }
  await deliveries.update(deliveryId, {
    status: 'failed',
    attempts,
    lastStatus: response?.status ?? 0,
    lastError: fault ?? '',
    nextAttemptAt: 0,
  });
}

/** What the fan-out needs beyond the delivery dependencies. */
export interface FanOutEvent {
  /** The integration envelope id; the webhook id embeds it. */
  readonly envelopeId: string;
  readonly eventType: string;
  /** The JSON the envelope carried as its data, re-serialized with the id. */
  readonly occurredAt: string;
  readonly data: unknown;
}

/**
 * Creates one delivery per enabled endpoint of the tenant, each with its own
 * queue job. Called from the inbox handler, so the delivery rows are created
 * through the inbox's unit of work and commit with its marker. The queue job
 * is added before that commit; a row the commit lost leaves a job that finds
 * no delivery and returns.
 *
 * @param deps - The resolved delivery dependencies
 * @param tenantId - The tenant the event belongs to
 * @param event - The event as the envelope carried it
 * @param unitOfWork - The inbox's transaction, when it offers one
 */
export async function fanOutDeliveries(
  deps: DeliveryDeps,
  tenantId: string,
  event: FanOutEvent,
  unitOfWork?: ITenantUnitOfWork,
): Promise<void> {
  const enabled = await deps.endpoint(tenantId).find({ status: 'enabled' });
  if (enabled.length === 0) return;
  const deliveries = deps.delivery(tenantId, unitOfWork);
  const now = deps.now();
  for (const endpoint of enabled) {
    const created = await deliveries.create({
      id: deps.uuid(),
      tenantId,
      endpointId: endpoint.id,
      webhookId: `msg_${event.envelopeId}_${endpoint.id}`,
      eventType: event.eventType,
      payload: JSON.stringify({
        id: event.envelopeId,
        type: event.eventType,
        occurredAt: event.occurredAt,
        data: event.data,
      }),
      status: 'pending' as const,
      attempts: 0,
      lastStatus: 0,
      lastError: '',
      nextAttemptAt: 0,
      createdAt: now,
    });
    await deps.enqueue({ tenantId, deliveryId: created.id }, { maxAttempts: 1 });
  }
}

/**
 * Re-queues one delivery of the tenant: back to pending, its failed-attempt
 * count reset, the SAME webhook id — a retry is the same message, and a
 * receiver de-duplicates on it.
 *
 * @param deps - The resolved delivery dependencies
 * @param tenantId - The tenant resolved for the request
 * @param deliveryId - The delivery to re-queue
 * @returns The reset delivery, or `null` when the id is not this tenant's
 */
export async function redeliver(
  deps: DeliveryDeps,
  tenantId: string,
  deliveryId: string,
): Promise<WebhookDelivery | null> {
  const deliveries = deps.delivery(tenantId);
  const delivery = await deliveries.findById(deliveryId);
  if (delivery === null) return null;
  const reset = await deliveries.update(deliveryId, {
    status: 'pending',
    attempts: 0,
    lastStatus: 0,
    lastError: '',
    nextAttemptAt: 0,
  });
  await deps.enqueue({ tenantId, deliveryId }, { maxAttempts: 1 });
  return reset;
}

/**
 * The all-tenant read the retention sweep needs. The database service's
 * repository satisfies it; the tests satisfy it with their in-memory table.
 */
export interface UnscopedDeliveries {
  /** Reads deliveries, optionally filtered (the sweep filters on `createdAt`). */
  readonly findAll: (options?: {
    readonly filter?: FilterExpression;
  }) => Promise<readonly WebhookDelivery[]>;
  /** Deletes one delivery by id; `false` when it was already gone. */
  readonly delete: (id: string) => Promise<boolean>;
}

/**
 * Deletes delivery rows older than the retention cutoff, across tenants:
 * deletion needs no tenant scoping, because it reads no row's contents.
 * The scheduler's hourly job calls this.
 *
 * @param deps - The resolved delivery dependencies, plus the unscoped read
 * @param cutoff - Epoch ms; rows created before it are deleted
 * @returns How many rows were deleted
 */
export async function deleteExpiredDeliveries(
  deps: DeliveryDeps & { readonly unscoped: UnscopedDeliveries },
  cutoff: number,
): Promise<number> {
  const expired = await deps.unscoped.findAll({
    filter: { type: 'comparison', field: 'createdAt', operator: 'lt', value: cutoff },
  });
  let deleted = 0;
  for (const row of expired) {
    if (await deps.unscoped.delete(row.id)) deleted += 1;
  }
  return deleted;
}
