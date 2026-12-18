import { describe, it } from 'node:test';
import assert from 'node:assert';
import { CAPABILITIES } from '@setu-ts/common';
import type { IServiceDiscovery } from '@setu-ts/common';
import { createTestApp, overrideCapability } from '@setu-ts/testing';
import { recordingOrdersApp } from './support/recording-app.ts';
import { startFakeBilling } from './support/fake-billing.ts';

const ITEMS = [
  { sku: 'widget', quantity: 2 },
  { sku: 'gadget', quantity: 1 },
] as const;

/** A valid W3C trace id and span id for the remote parents the tests send. */
const TRACE_ID = '0123456789abcdef0123456789abcdef';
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
  it('records no span for a request whose traceparent is unsampled, even at ratio 1', async () => {
    const { app: composed, telemetry } = await recordingOrdersApp();
    const app = await createTestApp({ app: composed });
    try {
      const before = telemetry.finishedSpans.length;
      const response = await app.inject({
        method: 'GET',
        url: '/orders',
        headers: { traceparent: `00-${TRACE_ID}-${SPAN_ID}-00` },
      });
      assert.deepStrictEqual(response.statusCode, 200);

      // Parent-based sampling: the remote parent's decision wins over the
      // ratio, so the request span is never exported.
      assert.deepStrictEqual(telemetry.finishedSpans.length - before, 0);
    } finally {
      await app.stop();
      await telemetry.shutdown();
    }
  });

  it('records the sampled request span, and its trace reaches /metrics as an exemplar', async () => {
    const fake = await startFakeBilling();
    const { app: composed, telemetry } = await recordingOrdersApp();
    const app = await createTestApp({
      app: composed,
      overrides: [overrideCapability(CAPABILITIES.SERVICE_DISCOVERY, fakeDiscovery(fake.baseUrl))],
    });
    try {
      const created = await app.inject({
        method: 'POST',
        url: '/orders',
        headers: { traceparent: `00-${TRACE_ID}-${SPAN_ID}-01` },
        body: { items: [...ITEMS] },
      });
      assert.deepStrictEqual(created.statusCode, 201);
      await telemetry.flush();
      assert.ok(telemetry.finishedSpans.length >= 1, 'the sampled request recorded a span');
      assert.ok(
        telemetry.finishedSpans.every((span) => span.traceId === TRACE_ID),
        'the request span keeps the remote trace id',
      );

      const scrape = await app.inject({
        method: 'GET',
        url: '/metrics',
        headers: { accept: 'application/openmetrics-text;version=1.0.0' },
      });
      assert.deepStrictEqual(scrape.statusCode, 200);
      const body = scrape.body ?? '';
      // OpenMetrics scrapes end with the EOF marker.
      assert.deepStrictEqual(body.trimEnd().endsWith('# EOF'), true);
      // The order counter was observed under the sampled request span, so the
      // scrape carries its trace as an exemplar.
      assert.match(body, /# \{trace_id="0123456789abcdef0123456789abcdef"/);
    } finally {
      await app.stop();
      await fake.stop();
      await telemetry.shutdown();
    }
  });
});
