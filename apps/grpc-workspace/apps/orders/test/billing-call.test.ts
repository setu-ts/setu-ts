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

describe('orders call to billing', () => {
  it('propagates the allowed region baggage to billing and drops the rest', async () => {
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
        headers: { baggage: 'region=eu,secret=x' },
        body: { items: [...ITEMS] },
      });
      assert.deepStrictEqual(created.statusCode, 201);

      const baggage = fake.lastQuoteHeaders()?.['baggage'] ?? '';
      assert.ok(baggage.includes('region=eu'), `billing saw baggage "${baggage}"`);
      assert.ok(!baggage.includes('secret'), `billing saw the refused key: "${baggage}"`);
    } finally {
      await app.stop();
      await fake.stop();
      await telemetry.shutdown();
    }
  });
});
