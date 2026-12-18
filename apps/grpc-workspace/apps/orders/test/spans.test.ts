import { describe, it } from 'node:test';
import assert from 'node:assert';
import { CAPABILITIES } from '@setu-ts/common';
import type { IServiceDiscovery } from '@setu-ts/common';
import { createTestApp, overrideCapability } from '@setu-ts/testing';
import { createApp } from '../setu.config.ts';
import { startFakeBilling } from './support/fake-billing.ts';

const ITEMS = [
  { sku: 'widget', quantity: 2 },
  { sku: 'gadget', quantity: 1 },
] as const;

/** A valid W3C trace id and span id for the remote parents the tests send. */
const SAMPLED_TRACE_ID = '0123456789abcdef0123456789abcdef';
const UNSAMPLED_TRACE_ID = 'fedcba9876543210fedcba9876543210';
const SPAN_ID = '0123456789abcdef';

/** Discovery answering billing with the one instance at `baseUrl`. */
function fakeDiscovery(baseUrl: string): IServiceDiscovery {
  const url = new URL(baseUrl);
  const instance = {
    id: 'billing-0',
    serviceName: 'billing',
    host: url.hostname,
    port: Number(url.port),
  };
  return {
    resolve: () => Promise.resolve([instance]),
    pick: () => Promise.resolve(instance),
    resolveUrl: () => Promise.resolve(null),
    report: () => {},
    watch: () => Promise.resolve(() => {}),
  };
}

describe('orders telemetry', () => {
  it('keeps the sampled trace as the counter exemplar, and an unsampled parent leaves none', async () => {
    const fake = await startFakeBilling();
    const app = await createTestApp({
      app: await createApp(),
      overrides: [overrideCapability(CAPABILITIES.SERVICE_DISCOVERY, fakeDiscovery(fake.baseUrl))],
    });
    try {
      // A `-01` parent is sampled, so the order is observed under a recorded
      // span and its trace reaches the scrape as the counter's exemplar.
      const sampled = await app.inject({
        method: 'POST',
        url: '/orders',
        headers: { traceparent: `00-${SAMPLED_TRACE_ID}-${SPAN_ID}-01` },
        body: { items: [...ITEMS] },
      });
      assert.deepStrictEqual(sampled.statusCode, 201);

      // A `-00` parent keeps its own unsampled decision even at ratio 1: the
      // counter still increments, but nothing exemplars its trace.
      const unsampled = await app.inject({
        method: 'POST',
        url: '/orders',
        headers: { traceparent: `00-${UNSAMPLED_TRACE_ID}-${SPAN_ID}-00` },
        body: { items: [...ITEMS] },
      });
      assert.deepStrictEqual(unsampled.statusCode, 201);

      const scrape = await app.inject({
        method: 'GET',
        url: '/metrics',
        headers: { accept: 'application/openmetrics-text;version=1.0.0' },
      });
      assert.deepStrictEqual(scrape.statusCode, 200);
      const body = scrape.body ?? '';
      // OpenMetrics scrapes end with the EOF marker.
      assert.deepStrictEqual(body.trimEnd().endsWith('# EOF'), true);
      // The sampled order's trace rides the counter sample as an exemplar.
      assert.match(body, new RegExp(`# \\{trace_id="${SAMPLED_TRACE_ID}"`));
      // The unsampled trace appears nowhere: no span recorded it.
      assert.ok(!body.includes(UNSAMPLED_TRACE_ID), 'the unsampled trace left an exemplar');
    } finally {
      await app.stop();
      await fake.stop();
    }
  });
});
