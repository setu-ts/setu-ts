import { describe, it } from 'node:test';
import assert from 'node:assert';
import { Code } from '@connectrpc/connect';
import { CAPABILITIES } from '@setu-ts/common';
import type { IServiceDiscovery } from '@setu-ts/common';
import { createTestApp, overrideCapability } from '@setu-ts/testing';
import { createApp } from '../setu.config.ts';
import { startFakeBilling } from './support/fake-billing.ts';
import { CALLER_HEADER } from '../src/clients/caller.interceptor.ts';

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
  it('sends the caller header the billing client interceptor stamps', async () => {
    const fake = await startFakeBilling();
    const app = await createTestApp({
      app: await createApp(),
      overrides: [overrideCapability(CAPABILITIES.SERVICE_DISCOVERY, fakeDiscovery(fake.baseUrl))],
    });
    try {
      const created = await app.inject({
        method: 'POST',
        url: '/orders',
        body: { items: [...ITEMS] },
      });
      assert.deepStrictEqual(created.statusCode, 201);
      assert.deepStrictEqual(fake.lastQuoteHeaders()?.[CALLER_HEADER], 'orders');
    } finally {
      await app.stop();
      await fake.stop();
    }
  });

  it('propagates the allowed region baggage to billing and drops the rest', async () => {
    const fake = await startFakeBilling();
    const app = await createTestApp({
      app: await createApp(),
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
    }
  });

  it('propagates a sampled traceparent to billing', async () => {
    const fake = await startFakeBilling();
    const app = await createTestApp({
      app: await createApp(),
      overrides: [overrideCapability(CAPABILITIES.SERVICE_DISCOVERY, fakeDiscovery(fake.baseUrl))],
    });
    try {
      // No inbound traceparent: the request span is a ROOT span, sampled at
      // the configured ratio 1, so the call to billing carries its context.
      const created = await app.inject({
        method: 'POST',
        url: '/orders',
        body: { items: [...ITEMS] },
      });
      assert.deepStrictEqual(created.statusCode, 201);

      const traceparent = fake.lastQuoteHeaders()?.['traceparent'] ?? '';
      assert.match(
        traceparent,
        /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/,
        `billing saw traceparent "${traceparent}"`,
      );
    } finally {
      await app.stop();
      await fake.stop();
    }
  });

  it('retries an Unavailable quote and succeeds, but sends an unknown SKU or an Internal error once', async () => {
    const fake = await startFakeBilling();
    const app = await createTestApp({
      app: await createApp(),
      overrides: [overrideCapability(CAPABILITIES.SERVICE_DISCOVERY, fakeDiscovery(fake.baseUrl))],
    });
    try {
      fake.failNextQuotes(2);
      const created = await app.inject({
        method: 'POST',
        url: '/orders',
        body: { items: [...ITEMS] },
      });
      assert.deepStrictEqual(created.statusCode, 201);
      assert.deepStrictEqual(fake.quoteCount(), 3);

      const rejected = await app.inject({
        method: 'POST',
        url: '/orders',
        body: { items: [{ sku: 'unknown', quantity: 1 }] },
      });
      assert.deepStrictEqual(rejected.statusCode, 400);
      assert.deepStrictEqual(fake.quoteCount(), 4);

      // Only Unavailable is retried: an Internal answer is sent once.
      fake.failNextQuotes(1, Code.Internal);
      const broken = await app.inject({
        method: 'POST',
        url: '/orders',
        body: { items: [...ITEMS] },
      });
      assert.deepStrictEqual(broken.statusCode, 500);
      assert.deepStrictEqual(fake.quoteCount(), 5);

      fake.setUnavailable(true);
      const down = await app.inject({
        method: 'POST',
        url: '/orders',
        body: { items: [...ITEMS] },
      });
      assert.deepStrictEqual(down.statusCode, 503);
      assert.deepStrictEqual(fake.quoteCount(), 8);
    } finally {
      await app.stop();
      await fake.stop();
    }
  });
});
