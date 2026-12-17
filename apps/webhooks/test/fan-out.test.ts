/**
 * The fan-out and the retention sweep, on the same doubles the delivery job
 * runs on: one delivery per ENABLED endpoint, the webhook id built from the
 * envelope and endpoint ids, the queue asked for exactly one attempt — and
 * the sweep deleting only what passed its cutoff.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  deleteExpiredDeliveries,
  fanOutDeliveries,
} from '../src/modules/deliveries/deliveries.service.ts';
import type { FanOutEvent } from '../src/modules/deliveries/deliveries.service.ts';
import { harness, TENANT } from './support/fakes.ts';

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
  it('creates one delivery per enabled endpoint, each with one queued attempt', async () => {
    const box = harness(() => Promise.resolve(new Response(null, { status: 204 })));
    const enabled = await box.seedEndpoint();
    await box.seedEndpoint({ id: 'ep-2', status: 'disabled', disabledReason: 'gone' });

    await fanOutDeliveries(box.deps, TENANT, event());

    assert.equal(box.queue.adds.length, 1);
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
    const add = box.queue.adds[0];
    assert.deepEqual(add?.data, { tenantId: TENANT, deliveryId: row?.id });
    assert.deepEqual(add?.options, { maxAttempts: 1 });
  });

  it('creates nothing when the tenant has no enabled endpoint', async () => {
    const box = harness(() => Promise.resolve(new Response(null, { status: 204 })));
    await box.seedEndpoint({ status: 'disabled', disabledReason: 'failing' });

    await fanOutDeliveries(box.deps, TENANT, event());

    assert.equal((await box.deliveries.findAll()).length, 0);
    assert.equal(box.queue.adds.length, 0);
  });

  it("another tenant's endpoints never receive this tenant's event", async () => {
    const box = harness(() => Promise.resolve(new Response(null, { status: 204 })));
    await box.seedEndpoint();

    await fanOutDeliveries(box.deps, 'other', event());

    assert.equal(box.queue.adds.length, 0);
    assert.equal((await box.deliveries.findAll()).length, 0);
  });
});

describe('the retention sweep', () => {
  it('deletes only deliveries older than the cutoff', async () => {
    const box = harness(() => Promise.resolve(new Response(null, { status: 204 })));
    const cutoff = box.clock.now();
    const old = await box.seedDelivery({ id: 'dlv-old', createdAt: cutoff - 1 });
    await box.seedDelivery({ id: 'dlv-new', createdAt: cutoff + 1 });

    const deleted = await deleteExpiredDeliveries(
      { ...box.deps, unscoped: box.deliveries },
      cutoff,
    );

    assert.equal(deleted, 1);
    assert.equal(await box.deliveries.findById(old.id), null);
    assert.notEqual(await box.deliveries.findById('dlv-new'), null);
  });

  it('deletes nothing when every delivery is younger than the cutoff', async () => {
    const box = harness(() => Promise.resolve(new Response(null, { status: 204 })));
    await box.seedDelivery({ createdAt: box.clock.now() });

    const deleted = await deleteExpiredDeliveries(
      { ...box.deps, unscoped: box.deliveries },
      box.clock.now() - 1_000,
    );

    assert.equal(deleted, 0);
    assert.equal((await box.deliveries.findAll()).length, 1);
  });
});
