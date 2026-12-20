/**
 * The doubles the delivery tests run on: an in-memory tenant table that
 * stamps the tenant and refuses foreign rows like the real tenant store, a
 * queue that records every add, a fixed clock, and the dependencies they
 * compose into. The network is a fake `GuardedFetch`, so the job's outcomes —
 * never HTTP — are the subject.
 *
 * @module
 */
import type {
  AddJobOptions,
  FilterExpression,
  GuardedFetch,
  ILogger,
  ITenantRepository,
} from '@setu-ts/common';
import { OutboundRequestRefusedError } from '@setu-ts/common';
import { createRuntimeServices } from '@setu-ts/runtime';
import type { WebhookDelivery, WebhookEndpoint } from '../../src/modules/entities.ts';
import {
  buildSignatureHeader,
  redeliver,
  runDeliveryJob,
} from '../../src/modules/deliveries/deliveries.service.ts';
import type {
  DeliveryDeps,
  DeliveryJobData,
} from '../../src/modules/deliveries/deliveries.service.ts';

/** The tenant the tests drive. */
export const TENANT = 'acme';

/** A `whsec_` secret the signing library accepts, from 32 printable bytes. */
export function secretOf(text: string): string {
  let binary = '';
  for (const byte of Buffer.from(text.padEnd(32, '.').slice(0, 32), 'utf8')) {
    binary += String.fromCharCode(byte);
  }
  return `whsec_${btoa(binary)}`;
}

/**
 * One tenant's in-memory rows, with the real tenant store's guarantees. It
 * honours the two filter forms the example's code paths use — an equality
 * map in `find`, and a `comparison` `lt` expression (the sweep's cutoff) in
 * `findAll` — and refuses anything else, so drift shows up as a failure.
 */
export class FakeTable<
  Row extends { readonly id: string; readonly tenantId: string },
> implements ITenantRepository<Row, string> {
  readonly #rows = new Map<string, Row>();
  readonly #tenantId: string;

  constructor(tenantId: string) {
    this.#tenantId = tenantId;
  }

  findAll(options?: {
    readonly where?: Record<string, unknown>;
    readonly filter?: FilterExpression;
  }): Promise<readonly Row[]> {
    const entries = Object.entries(options?.where ?? {});
    const rows = [...this.#rows.values()].filter((row) =>
      entries.every(([key, value]) => (row as Record<string, unknown>)[key] === value),
    );
    const filter = options?.filter;
    if (filter === undefined) return Promise.resolve(rows);
    return Promise.resolve(rows.filter((row) => FakeTable.matchesFilter(row, filter)));
  }

  /** Honours `and` over `comparison` filters; refuses the rest. */
  private static matchesFilter(
    row: { readonly id: string; readonly tenantId: string },
    filter: FilterExpression,
  ): boolean {
    switch (filter.type) {
      case 'and':
        return filter.filters.every((inner) => FakeTable.matchesFilter(row, inner));
      case 'comparison': {
        const { field, operator, value } = filter;
        if (typeof field !== 'string') {
          throw new Error('FakeTable honours only single-field comparisons');
        }
        const actual = (row as Record<string, unknown>)[field];
        if (operator === 'lt') return Number(actual) < Number(value);
        if (operator === 'gte') return Number(actual) >= Number(value);
        throw new Error(`FakeTable does not honour the '${operator}' operator`);
      }
      default:
        throw new Error('FakeTable honours only and/comparison(lt,gte) filters');
    }
  }

  findById(id: string): Promise<Row | null> {
    const row = this.#rows.get(id);
    return Promise.resolve(row !== undefined && row.tenantId === this.#tenantId ? row : null);
  }

  async find(filter: Readonly<Record<string, unknown>>): Promise<readonly Row[]> {
    const entries = Object.entries(filter);
    return (await this.findAll()).filter((row) =>
      entries.every(([key, value]) => (row as Record<string, unknown>)[key] === value),
    );
  }

  create(data: Readonly<Record<string, unknown>>): Promise<Row> {
    const row = { ...(data as Row), tenantId: this.#tenantId };
    this.#rows.set(row.id, row);
    return Promise.resolve(row);
  }

  async update(id: string, data: Readonly<Record<string, unknown>>): Promise<Row | null> {
    const current = await this.findById(id);
    if (current === null) return null;
    const updated = { ...current, ...data };
    this.#rows.set(id, updated);
    return updated;
  }

  /**
   * Writes only while every `where` field equals the stored value. The check
   * and the write happen in one synchronous step, as one statement does in a
   * real store, so two concurrent callers cannot both pass it.
   */
  updateWhere(
    id: string,
    where: Readonly<Record<string, string | number>>,
    data: Readonly<Record<string, unknown>>,
  ): Promise<Row | null> {
    const current = this.#rows.get(id);
    if (current === undefined || current.tenantId !== this.#tenantId) return Promise.resolve(null);
    const matches = Object.entries(where).every(
      ([key, value]) => (current as Record<string, unknown>)[key] === value,
    );
    if (!matches) return Promise.resolve(null);
    const updated = { ...current, ...data };
    this.#rows.set(id, updated);
    return Promise.resolve(updated);
  }

  delete(id: string): Promise<boolean> {
    return Promise.resolve(this.#rows.delete(id));
  }
}

/** The queue double: records every add exactly as the job asked for it. */
export class FakeQueue {
  readonly adds: Array<{ name: string; data: DeliveryJobData; options?: AddJobOptions }> = [];

  add(name: string, data: DeliveryJobData, options?: AddJobOptions): Promise<string> {
    this.adds.push({ name, data, ...(options === undefined ? {} : { options }) });
    return Promise.resolve(`job-${this.adds.length}`);
  }
}

/** The clock double: starts at the real time, moves only when told to. */
export class FakeClock {
  #now: number;

  constructor() {
    // The real epoch, so `Webhook.verify`'s ±300 s tolerance holds wherever
    // the signing library reads its own clock.
    this.#now = Date.now();
  }

  now(): number {
    return this.#now;
  }

  advance(ms: number): void {
    this.#now += ms;
  }
}

/** A logger that records warnings and stays silent otherwise. */
export class FakeLogger implements ILogger {
  readonly level = 'info';
  readonly warnings: Array<{ message: string; metadata?: Record<string, unknown> }> = [];

  fatal(): void {}
  error(): void {}
  warn(message: string, metadata?: Record<string, unknown>): void {
    this.warnings.push(metadata === undefined ? { message } : { message, metadata });
  }
  info(): void {}
  debug(): void {}
  trace(): void {}
  child(): ILogger {
    return this;
  }
}

/** An enabled endpoint, as the fan-out and the job expect to find one. */
export function endpointRow(overrides: Partial<WebhookEndpoint> = {}): WebhookEndpoint {
  return {
    id: 'ep-1',
    tenantId: TENANT,
    url: 'http://127.0.0.1:9/hook',
    secret: secretOf('current-secret'),
    previousSecret: '',
    previousSecretUntil: 0,
    status: 'enabled',
    disabledReason: '',
    failureCount: 0,
    createdAt: 1,
    ...overrides,
  };
}

/** A pending delivery for the endpoint above. */
export function deliveryRow(overrides: Partial<WebhookDelivery> = {}): WebhookDelivery {
  return {
    id: 'dlv-1',
    tenantId: TENANT,
    endpointId: 'ep-1',
    webhookId: 'msg_env-1_ep-1',
    eventType: 'order.changed',
    payload: JSON.stringify({ id: 'env-1', type: 'order.changed', data: { orderId: 'o-1' } }),
    status: 'pending',
    attempts: 0,
    lastStatus: 0,
    lastError: '',
    nextAttemptAt: 0,
    createdAt: 1,
    ...overrides,
  };
}

/** What one test scenario runs on. */
export interface Harness {
  readonly deps: DeliveryDeps;
  readonly endpoints: FakeTable<WebhookEndpoint>;
  readonly deliveries: FakeTable<WebhookDelivery>;
  readonly queue: FakeQueue;
  readonly clock: FakeClock;
  readonly logger: FakeLogger;
  /** Writes one endpoint row, with the overrides the test names. */
  readonly seedEndpoint: (overrides?: Partial<WebhookEndpoint>) => Promise<WebhookEndpoint>;
  /** Writes one delivery row, with the overrides the test names. */
  readonly seedDelivery: (overrides?: Partial<WebhookDelivery>) => Promise<WebhookDelivery>;
}

/**
 * Builds the harness: real runtime services for `uuid`, a fixed clock, the
 * tables, the recording queue, and the guarded fetch the scenario provides.
 *
 * @param fetch - The guarded fetch the delivery POSTs through
 * @returns The harness
 */
export function harness(fetch: GuardedFetch): Harness {
  const clock = new FakeClock();
  const queue = new FakeQueue();
  const logger = new FakeLogger();
  const runtime = createRuntimeServices();
  // One table pair per tenant, created on first use — like the real tenant
  // store, every tenant id is admitted and starts empty.
  const tables = new Map<
    string,
    {
      endpoints: FakeTable<WebhookEndpoint>;
      deliveries: FakeTable<WebhookDelivery>;
    }
  >();
  const tableFor = (
    tenantId: string,
  ): {
    endpoints: FakeTable<WebhookEndpoint>;
    deliveries: FakeTable<WebhookDelivery>;
  } => {
    const existing = tables.get(tenantId);
    if (existing !== undefined) return existing;
    const created = {
      endpoints: new FakeTable<WebhookEndpoint>(tenantId),
      deliveries: new FakeTable<WebhookDelivery>(tenantId),
    };
    tables.set(tenantId, created);
    return created;
  };
  const own = tableFor(TENANT);
  const deps: DeliveryDeps = {
    now: () => clock.now(),
    uuid: () => runtime.uuid(),
    delivery: (tenantId) => tableFor(tenantId).deliveries,
    endpoint: (tenantId) => tableFor(tenantId).endpoints,
    fetchJson: fetch,
    enqueue: (data, options) => queue.add('webhook-delivery', data, options),
    logger,
  };
  const seedEndpoint = (overrides: Partial<WebhookEndpoint> = {}): Promise<WebhookEndpoint> =>
    own.endpoints.create({ ...endpointRow(overrides) });
  const seedDelivery = (overrides: Partial<WebhookDelivery> = {}): Promise<WebhookDelivery> =>
    own.deliveries.create({ ...deliveryRow(overrides) });
  return {
    deps,
    endpoints: own.endpoints,
    deliveries: own.deliveries,
    queue,
    clock,
    logger,
    seedEndpoint,
    seedDelivery,
  };
}

/** Runs the one seeded delivery to completion. */
export async function runOne(box: Harness, deliveryId: string): Promise<void> {
  await runDeliveryJob(box.deps, { data: { tenantId: TENANT, deliveryId } });
}

/** Requeues one delivery through the route's service call. */
export function requeueOne(box: Harness, deliveryId: string): Promise<WebhookDelivery | null> {
  return redeliver(box.deps, TENANT, deliveryId);
}

/** Signs a delivery the way the job does, exposed for signature assertions. */
export function signFor(
  endpoint: Pick<WebhookEndpoint, 'secret' | 'previousSecret' | 'previousSecretUntil'>,
  webhookId: string,
  payload: string,
  now: number,
): string {
  return buildSignatureHeader(endpoint, webhookId, payload, now);
}

/** A refusal the guard would produce for a loopback target. */
export function refusedAddress(url: string): OutboundRequestRefusedError {
  return new OutboundRequestRefusedError('address', url, { address: '127.0.0.1' });
}

export function refusedCredentials(origin: string): OutboundRequestRefusedError {
  return new OutboundRequestRefusedError('credentials', origin);
}
