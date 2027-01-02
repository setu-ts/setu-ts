/**
 * The fan-out and the delivery sweep. The fan-out creates the rows and hands
 * back the job data — it never adds jobs itself, so the wiring can add them
 * after the inbox transaction commits (proven here against the real inbox
 * with a queue that runs the job synchronously on add). The sweep deletes
 * what passed retention and re-queues the pending deliveries whose retry was
 * lost — a fresh one is left alone.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { CAPABILITIES } from '@setu-ts/common';
import type { IPlugin, IPluginContext, IQueue } from '@setu-ts/common';
import type { IRuntimeServices } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import type { IDatabaseService } from '@setu-ts/database-plugin';
import { inject } from '@setu-ts/testing';
import {
  STALE_PENDING_MS,
  enqueueAll,
  fanOutDeliveries,
  runDeliveryJob,
  sweepDeliveries,
} from '../src/modules/deliveries/deliveries.service.ts';
import type { DeliveryJobData, FanOutEvent } from '../src/modules/deliveries/deliveries.service.ts';
import { deliveryDeps } from '../src/modules/deliveries/deliveries.wiring.ts';
import { createPlugins, TENANT_HEADER } from '../setu.config.ts';
import { DELIVERIES_ENTITY } from '../src/modules/entities.ts';
import { registerModules } from '../src/modules/index.ts';
import type { WebhookDelivery } from '../src/modules/entities.ts';
import { harness, TENANT } from './support/fakes.ts';

// Development values for the composed apps below, as in `.env.example`.
process.env['WEBHOOKS_FIELD_KEY'] = 'dev-only-webhooks-field-key-0123456789abcdef';
process.env['WEBHOOKS_RECEIVER_SECRET'] = 'whsec_c21va2UtcmVjZWl2ZXItc2VjcmV0LXNtb2tlLXRlc3Q=';
process.env['WEBHOOKS_TRUSTED_ORIGINS'] = '';

/** One committed `order.changed` event, as the inbox handler would pass it. */
function event(overrides: { envelopeId?: string } = {}): FanOutEvent {
  return {
    envelopeId: overrides.envelopeId ?? 'env-42',
    eventType: 'order.changed',
    occurredAt: '2026-12-17T00:00:00.000Z',
    data: { orderId: 'o-1', tenantId: TENANT, action: 'created', total: 500 },
  };
}

describe('the fan-out', () => {
  it('creates one delivery per enabled endpoint and returns its job data', async () => {
    const box = harness(() => Promise.resolve(new Response(null, { status: 204 })));
    const enabled = await box.seedEndpoint();
    await box.seedEndpoint({ id: 'ep-2', status: 'disabled', disabledReason: 'gone' });

    const jobs = await fanOutDeliveries(box.deps, TENANT, event());

    assert.equal(jobs.length, 1);
    const rows = await box.deliveries.findAll();
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.equal(row?.endpointId, enabled.id);
    // The stable Standard Webhooks message id: envelope id, then endpoint id.
    assert.equal(row?.webhookId, `msg_env-42_${enabled.id}`);
    assert.equal(row?.status, 'pending');
    assert.equal(row?.eventType, 'order.changed');
    // The payload the delivery will sign and POST is the envelope JSON.
    assert.deepEqual(JSON.parse(row?.payload ?? '{}'), {
      id: 'env-42',
      type: 'order.changed',
      occurredAt: '2026-12-17T00:00:00.000Z',
      data: event().data,
    });
    // The fan-out hands the jobs back instead of adding them.
    assert.deepEqual(jobs, [{ tenantId: TENANT, deliveryId: row?.id }]);
    assert.equal(box.queue.adds.length, 0);
  });

  it('creates nothing when the tenant has no enabled endpoint', async () => {
    const box = harness(() => Promise.resolve(new Response(null, { status: 204 })));
    await box.seedEndpoint({ status: 'disabled', disabledReason: 'failing' });

    const jobs = await fanOutDeliveries(box.deps, TENANT, event());

    assert.deepEqual(jobs, []);
    assert.equal((await box.deliveries.findAll()).length, 0);
    assert.equal(box.queue.adds.length, 0);
  });

  it("another tenant's endpoints never receive this tenant's event", async () => {
    const box = harness(() => Promise.resolve(new Response(null, { status: 204 })));
    await box.seedEndpoint();

    const jobs = await fanOutDeliveries(box.deps, 'other', event());

    assert.deepEqual(jobs, []);
    assert.equal(box.queue.adds.length, 0);
    assert.equal((await box.deliveries.findAll()).length, 0);
  });

  it('hands the jobs to the queue with one attempt each, after the rows exist', async () => {
    const box = harness(() => Promise.resolve(new Response(null, { status: 204 })));
    await box.seedEndpoint();
    const jobs = await fanOutDeliveries(box.deps, TENANT, event());
    const row = (await box.deliveries.findAll())[0];
    await enqueueAll(box.deps, jobs);
    assert.deepEqual(box.queue.adds, [
      {
        name: 'webhook-delivery',
        data: { tenantId: TENANT, deliveryId: row?.id },
        options: { maxAttempts: 1 },
      },
    ]);
  });
});

/**
 * A queue that runs the real delivery job synchronously on add, against the
 * composed services — the probe that exposes a job added before the inbox
 * transaction has committed.
 */
function synchronousQueuePlugin(): IPlugin {
  return {
    name: 'synchronous-queue',
    version: '0.1.0',
    provides: [CAPABILITIES.QUEUE],
    register(ctx: IPluginContext): void {
      ctx.services.register(CAPABILITIES.QUEUE, {
        add: async (_name: string, data: unknown): Promise<string> => {
          await runDeliveryJob(deliveryDeps(ctx.services), { data: data as DeliveryJobData });
          return `sync-${String(ctx.runtime.uuid())}`;
        },
        process: (): void => undefined,
        addRecurring: (): Promise<void> => Promise.resolve(),
        removeRecurring: () => Promise.resolve(false),
        listRecurring: () => Promise.resolve([]),
        getJob: (): Promise<null> => Promise.resolve(null),
      } satisfies IQueue);
    },
  };
}

describe('the fan-out adds jobs after the inbox commits', () => {
  let app: IKernelApplication;

  before(async () => {
    const composed = createApplication({
      plugins: [
        ...createPlugins({
          fetch: () => Promise.resolve(new Response(null, { status: 204 })),
          queue: synchronousQueuePlugin(),
        }),
      ],
    });
    app = composed;
    registerModules(composed.router, composed.services);
    await composed.start();
  });

  after(async () => {
    await app.stop();
  });

  it('a queue that runs the job synchronously on add finds the row', async () => {
    const endpoint = await inject(app, {
      method: 'POST',
      url: '/endpoints',
      headers: { [TENANT_HEADER]: TENANT },
      body: { url: 'https://hooks.example.com/commit-order' },
    });
    assert.equal(endpoint.statusCode, 201);

    const order = await inject(app, {
      method: 'POST',
      url: '/orders',
      headers: { [TENANT_HEADER]: TENANT },
      body: { total: 500 },
    });
    assert.equal(order.statusCode, 201);

    // The row appears as `pending` once the outbox sweep publishes the event,
    // and the job settles it a moment later; wait, bounded, for it to leave
    // `pending`. The job was added after the commit, because the row was found,
    // POSTed through the fake fetch, and settled `delivered`. A job added
    // inside the transaction would have found no row and left this one
    // `pending` until the deadline.
    const runtime = app.services.get<IRuntimeServices>(CAPABILITIES.RUNTIME);
    const store = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
    const repository = store.getRepository<WebhookDelivery, string>(DELIVERIES_ENTITY);
    const deadline = runtime.now() + 10_000;
    let rows: readonly WebhookDelivery[];
    for (;;) {
      rows = await repository.findAll();
      if (rows.length > 0 && rows.every((row) => row.status !== 'pending')) break;
      if (runtime.now() > deadline) {
        assert.fail(
          rows.length === 0
            ? 'the fan-out never created the delivery row'
            : 'the delivery row never left `pending`',
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.status, 'delivered');
  });
});

describe('the delivery sweep', () => {
  it('deletes only deliveries older than the cutoff', async () => {
    const box = harness(() => Promise.resolve(new Response(null, { status: 204 })));
    const cutoff = box.clock.now();
    const old = await box.seedDelivery({ id: 'dlv-old', createdAt: cutoff - 1 });
    await box.seedDelivery({ id: 'dlv-new', createdAt: cutoff + 1 });

    const report = await sweepDeliveries({ ...box.deps, unscoped: box.deliveries }, cutoff, cutoff);

    assert.equal(report.deleted, 1);
    assert.equal(report.requeued, 0);
    assert.equal(await box.deliveries.findById(old.id), null);
    assert.notEqual(await box.deliveries.findById('dlv-new'), null);
  });

  it('re-queues a pending delivery whose retry is long past due', async () => {
    const box = harness(() => Promise.resolve(new Response(null, { status: 204 })));
    const now = box.clock.now();
    // Inside the retention window, `pending`, created well over the stale
    // floor ago, its retry slot long past.
    const stale = await box.seedDelivery({
      id: 'dlv-stale',
      nextAttemptAt: now - STALE_PENDING_MS - 1,
      createdAt: now - STALE_PENDING_MS - 60_000,
    });

    const report = await sweepDeliveries(
      { ...box.deps, unscoped: box.deliveries },
      now - 86_400_000,
      now,
    );

    assert.equal(report.requeued, 1);
    assert.deepEqual(box.queue.adds, [
      {
        name: 'webhook-delivery',
        data: { tenantId: TENANT, deliveryId: 'dlv-stale' },
        options: { maxAttempts: 1 },
      },
    ]);
    // The claim pushed the retry slot forward, out of the stale set.
    const claimed = await box.deliveries.findById(stale.id);
    assert.equal(claimed?.nextAttemptAt, now + STALE_PENDING_MS);
    assert.equal(claimed?.status, 'pending');
  });

  it('leaves a fresh pending delivery alone', async () => {
    const box = harness(() => Promise.resolve(new Response(null, { status: 204 })));
    const now = box.clock.now();
    await box.seedDelivery({
      id: 'dlv-fresh',
      nextAttemptAt: now - 1_000,
      createdAt: now - 2_000,
    });

    const report = await sweepDeliveries(
      { ...box.deps, unscoped: box.deliveries },
      now - 86_400_000,
      now,
    );

    assert.equal(report.requeued, 0);
    assert.equal(box.queue.adds.length, 0);
    assert.notEqual(await box.deliveries.findById('dlv-fresh'), null);
  });

  it('deletes a past-retention row instead of re-queueing it, and claims what it re-queues', async () => {
    const box = harness(() => Promise.resolve(new Response(null, { status: 204 })));
    const now = box.clock.now();
    const cutoff = now - 7 * 86_400_000;
    // Stale AND past retention: the sweep must delete it, not re-queue it.
    await box.seedDelivery({
      id: 'dlv-ancient',
      nextAttemptAt: now - STALE_PENDING_MS - 1,
      createdAt: cutoff - 1,
    });
    await box.seedDelivery({
      id: 'dlv-current',
      nextAttemptAt: now - STALE_PENDING_MS - 1,
      createdAt: now - STALE_PENDING_MS - 60_000,
    });

    const report = await sweepDeliveries({ ...box.deps, unscoped: box.deliveries }, cutoff, now);

    assert.equal(report.deleted, 1);
    assert.equal(report.requeued, 1);
    assert.equal(await box.deliveries.findById('dlv-ancient'), null);
    assert.equal(box.queue.adds.length, 1);
    // A second sweep finds nothing stale: the claim moved the slot forward.
    const second = await sweepDeliveries({ ...box.deps, unscoped: box.deliveries }, cutoff, now);
    assert.equal(second.requeued, 0);
    assert.equal(box.queue.adds.length, 1);
  });
});
