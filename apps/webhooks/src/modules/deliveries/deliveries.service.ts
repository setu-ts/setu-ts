/**
 * The delivery job: signs one queued message with every secret the endpoint
 * currently honours, POSTs it through the guarded fetch, and records what
 * happened — delivering, refusing, disabling, or scheduling the next attempt.
 * The job always returns normally: the queue has no per-job
 * retry delay, so the job re-adds ITSELF with the next `delayMs` instead of
 * throwing and letting the queue retry on its plugin-wide schedule.
 *
 * @module
 */
import { OutboundRequestRefusedError } from '@setu-ts/common';
import type { AddJobOptions, FilterExpression, GuardedFetch, ILogger } from '@setu-ts/common';
import type { ITenantRepository, ITenantUnitOfWork } from '@setu-ts/common';
import { conflict } from '@setu-ts/exceptions';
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

/** A runtime error code as the platforms spell one: upper-case, digits and underscores. */
const ERROR_CODE = /^[A-Z][A-Z0-9_]*$/;

/**
 * The fault a delivery records for a fetch that rejected with something other
 * than a refusal: the transport error's `code` when the rejection carries one
 * (`ECONNREFUSED`, `ENOTFOUND`, a TLS error code), else the rejection's own
 * name (`TimeoutError`). The guarded fetch rejects a network failure as plain
 * `fetch` does — a `TypeError('fetch failed')` whose `cause` is the runtime's
 * error — so the code is read from the cause. Never the message: it can quote
 * the endpoint's URL, userinfo included.
 *
 * @param error - The value the fetch rejected with
 * @returns The text stored in `lastError`
 */
function deliveryFaultOf(error: unknown): string {
  const cause: unknown = error instanceof Error ? error.cause : undefined;
  const code =
    typeof cause === 'object' && cause !== null ? (cause as { code?: unknown }).code : undefined;
  if (typeof code === 'string' && ERROR_CODE.test(code)) return code;
  return error instanceof Error ? error.name : 'error';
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
  let refusalAcceptedStatus: number | undefined;
  try {
    response = await deps.fetchJson(endpoint.url, {
      method: 'POST',
      headers,
      body: delivery.payload,
    });
  } catch (error) {
    if (error instanceof OutboundRequestRefusedError) {
      refusal = error.reason;
      // Set by the guard when it knows the status line the subscriber sent —
      // a body it refused AFTER that answer.
      refusalAcceptedStatus = error.status;
    } else {
      fault = deliveryFaultOf(error);
    }
  }
  if (response !== null) {
    // The status is known and the body is never read: cancel it on EVERY
    // outcome, so the socket is released now instead of sitting open until
    // the guard's 15 s bound aborts it. A rejecting cancel (the endpoint
    // already cut the stream) is not a delivery outcome.
    await response.body?.cancel().catch(() => undefined);
  }

  if (refusal !== null) {
    // A subscriber that answered 2xx and only then broke the size bound has
    // ACCEPTED the delivery — the guard refuses its oversized body after the
    // status line, and the job never reads bodies, so the acceptance stands.
    // Every other refusal (address, protocol, redirect, an oversized body
    // after a non-2xx) is permanent: no retry.
    if (
      refusal === 'response-too-large' &&
      refusalAcceptedStatus !== undefined &&
      refusalAcceptedStatus >= 200 &&
      refusalAcceptedStatus < 300
    ) {
      await deliveries.update(deliveryId, {
        status: 'delivered',
        lastStatus: refusalAcceptedStatus,
        lastError: '',
        nextAttemptAt: 0,
      });
      await endpoints.update(endpoint.id, { failureCount: 0 });
      return;
    }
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

  // A failed attempt — any answered status that is neither 2xx nor 410 (304
  // arrives here; the guard's redirect refusal means 301/302/303/307/308 never
  // do, and that refusal is the permanent one), plus timeouts and connection
  // errors: count it on both rows, and re-add the job while attempts remain.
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
 * Creates one delivery per enabled endpoint of the tenant. Called from the
 * inbox handler, so the delivery rows are created through the inbox's unit of
 * work and commit with its marker. It does NOT add the queue jobs: it returns
 * their data, and the caller adds them only after the transaction has
 * committed (the wiring's subscription wrapper) — a job that ran inside the
 * transaction could reach a worker before the rows exist, find nothing, and
 * leave the row `pending` until the hourly sweep re-queues it.
 *
 * @param deps - The resolved delivery dependencies
 * @param tenantId - The tenant the event belongs to
 * @param event - The event as the envelope carried it
 * @param unitOfWork - The inbox's transaction, when it offers one
 * @returns The queue-job data for the rows it created, in creation order
 */
export async function fanOutDeliveries(
  deps: DeliveryDeps,
  tenantId: string,
  event: FanOutEvent,
  unitOfWork?: ITenantUnitOfWork,
): Promise<DeliveryJobData[]> {
  const enabled = await deps.endpoint(tenantId).find({ status: 'enabled' });
  if (enabled.length === 0) return [];
  const deliveries = deps.delivery(tenantId, unitOfWork);
  const now = deps.now();
  const jobs: DeliveryJobData[] = [];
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
    jobs.push({ tenantId, deliveryId: created.id });
  }
  return jobs;
}

/** Adds one `maxAttempts: 1` job per delivery, in the order given. */
export async function enqueueAll(
  deps: DeliveryDeps,
  jobs: readonly DeliveryJobData[],
): Promise<void> {
  for (const job of jobs) await deps.enqueue(job, { maxAttempts: 1 });
}

/**
 * Re-queues one delivery of the tenant: back to pending, its failed-attempt
 * count reset, the SAME webhook id — a retry is the same message, and a
 * receiver de-duplicates on it. Only a SETTLED delivery can be re-queued: a
 * `pending` row already has a job (perhaps an attempt in flight), and a
 * second one would start a second retry chain over the same message.
 *
 * The reset is a conditional write on the status this call read, so of two
 * concurrent redeliveries only one resets the row and adds a job; the other
 * gets 409. The reset sets `nextAttemptAt` to now, so the sweep gives the new
 * job the same grace as a fresh row's. When adding the job fails, the row is
 * put back to the state it was read in and the queue's error is rethrown:
 * the caller can simply ask again. The restore is conditional on the reset
 * being untouched, so a job that has already recorded an attempt is never
 * undone. A queue whose `add` can fail after a worker already took the job
 * leaves one window: a job still waiting on its POST has written nothing, so
 * its row is restored beneath it, and a retry can then start a second chain
 * of the same webhook id, which the receiver de-duplicates.
 *
 * @param deps - The resolved delivery dependencies
 * @param tenantId - The tenant resolved for the request
 * @param deliveryId - The delivery to re-queue
 * @returns The reset delivery, or `null` when the id is not this tenant's
 * @throws {HttpError} 409 while the delivery is `pending` or `delivered`, or
 *   when another request reset it first — wait for it to settle, then
 *   redeliver
 * @throws {Error} When the delivery store cannot write conditionally
 */
export async function redeliver(
  deps: DeliveryDeps,
  tenantId: string,
  deliveryId: string,
): Promise<WebhookDelivery | null> {
  const deliveries = deps.delivery(tenantId);
  const delivery = await deliveries.findById(deliveryId);
  if (delivery === null) return null;
  if (delivery.status !== 'failed' && delivery.status !== 'refused') {
    throw conflict(
      `Delivery is ${delivery.status}; only failed or refused deliveries can be redelivered.`,
    );
  }
  // Bound: a repository may implement it as a class method.
  const updateWhere = deliveries.updateWhere?.bind(deliveries);
  if (updateWhere === undefined) {
    throw new Error('Redelivery needs a delivery store that supports conditional writes.');
  }
  const reset = await updateWhere(
    deliveryId,
    { status: delivery.status, attempts: delivery.attempts },
    {
      status: 'pending',
      attempts: 0,
      lastStatus: 0,
      lastError: '',
      nextAttemptAt: deps.now(),
    },
  );
  if (reset === null) {
    throw conflict('Delivery was redelivered by another request; wait for it to settle.');
  }
  try {
    await deps.enqueue({ tenantId, deliveryId }, { maxAttempts: 1 });
  } catch (error) {
    // Only an untouched reset is undone: a job that has already recorded an
    // attempt changed the row, and the precondition then leaves it alone.
    try {
      await updateWhere(
        deliveryId,
        { status: 'pending', attempts: 0, nextAttemptAt: reset.nextAttemptAt },
        {
          status: delivery.status,
          attempts: delivery.attempts,
          lastStatus: delivery.lastStatus,
          lastError: delivery.lastError,
          nextAttemptAt: delivery.nextAttemptAt,
        },
      );
    } catch {
      // The queue's error is the one the caller acts on. The row stays
      // pending and the sweep re-queues it.
      deps.logger.warn('Could not restore a delivery after its job failed to queue', {
        tenantId,
        deliveryId,
      });
    }
    throw error;
  }
  return reset;
}

/**
 * The all-tenant read and write the sweep needs. The database service's
 * repository satisfies it; the tests satisfy it with their in-memory table.
 */
export interface UnscopedDeliveries {
  /** Reads deliveries, with the equality and expression filters the sweep names. */
  readonly findAll: (options?: {
    readonly where?: Record<string, unknown>;
    readonly filter?: FilterExpression;
  }) => Promise<readonly WebhookDelivery[]>;
  /** Writes one delivery; `null` when the id was already gone. */
  readonly update: (
    id: string,
    data: Readonly<Record<string, unknown>>,
  ) => Promise<WebhookDelivery | null>;
  /** Deletes one delivery by id; `false` when it was already gone. */
  readonly delete: (id: string) => Promise<boolean>;
}

/** How far past its `nextAttemptAt` a pending delivery counts as lost. */
export const STALE_PENDING_MS = 10 * 60_000;

/** What one sweep did. */
export interface DeliverySweepReport {
  /** Delivery rows past the retention cutoff, deleted. */
  readonly deleted: number;
  /** Lost pending deliveries whose job was re-added. */
  readonly requeued: number;
}

/**
 * The hourly delivery sweep, across tenants (deletion and re-queueing read no
 * row's contents, so neither needs tenant scoping):
 *
 * - deletes delivery rows older than the retention cutoff;
 * - re-adds the job for every `pending` delivery whose next retry slot is
 *   more than {@linkcode STALE_PENDING_MS} past due AND that was created more
 *   than {@linkcode STALE_PENDING_MS} ago — the crash gap between a row
 *   committing and its job being added (or a lost delayed job) would
 *   otherwise sit `pending` forever. The age floor keeps a young row's
 *   in-flight first job from being doubled, a future slot means the retry
 *   job exists, and only rows inside the retention window are considered.
 *   Each row is claimed first, by pushing `nextAttemptAt` forward, so a
 *   later sweep does not add a second job. Two sweeps that read the same row
 *   at the same moment, or a job that waits more than
 *   {@linkcode STALE_PENDING_MS} in a backlog, can still lead to a second
 *   send of the same webhook id, which the receiver de-duplicates.
 *
 * The scheduler's hourly job calls this.
 *
 * @param deps - The resolved delivery dependencies, plus the unscoped read
 * @param cutoff - Epoch ms; rows created before it are deleted
 * @param now - Epoch ms, the sweep's clock reading
 * @returns What the sweep did
 */
export async function sweepDeliveries(
  deps: DeliveryDeps & { readonly unscoped: UnscopedDeliveries },
  cutoff: number,
  now: number,
): Promise<DeliverySweepReport> {
  const expired = await deps.unscoped.findAll({
    filter: { type: 'comparison', field: 'createdAt', operator: 'lt', value: cutoff },
  });
  let deleted = 0;
  for (const row of expired) {
    if (await deps.unscoped.delete(row.id)) deleted += 1;
  }
  const staleBefore = now - STALE_PENDING_MS;
  const stale = await deps.unscoped.findAll({
    where: { status: 'pending' },
    filter: {
      type: 'and',
      filters: [
        { type: 'comparison', field: 'nextAttemptAt', operator: 'lt', value: staleBefore },
        { type: 'comparison', field: 'createdAt', operator: 'lt', value: staleBefore },
        { type: 'comparison', field: 'createdAt', operator: 'gte', value: cutoff },
      ],
    },
  });
  let requeued = 0;
  for (const row of stale) {
    const claimed = await deps.unscoped.update(row.id, { nextAttemptAt: now + STALE_PENDING_MS });
    if (claimed === null) continue;
    await deps.enqueue({ tenantId: row.tenantId, deliveryId: row.id }, { maxAttempts: 1 });
    requeued += 1;
  }
  return { deleted, requeued };
}
