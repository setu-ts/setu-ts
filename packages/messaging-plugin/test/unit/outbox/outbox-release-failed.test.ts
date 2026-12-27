/**
 * `IOutbox.releaseFailed`: releases every failed row with the same action,
 * not-ready and tenant rules as `release`; a store without the optional member
 * rejects with a named error; per-tenant stores touch only the named tenant;
 * after `retry` the relay publishes the rows in position order per ordering key.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';

import {
  OutboxNotReadyError,
  OutboxReleaseFailedUnsupportedError,
  OutboxUnknownTenantError,
} from '../../../src/outbox/errors.ts';
import { resolveOutboxOptions } from '../../../src/outbox/options.ts';
import { OutboxService } from '../../../src/outbox/outbox-service.ts';
import {
  edit,
  FakeOutboxBroker,
  memoryOutbox,
  orderPlaced,
  outboxClock,
  outboxHarness,
  row,
} from '../../fixtures/outbox.ts';

/** A service over two tenant stores, as the tenancy tests build. */
async function perTenant() {
  const acme = await memoryOutbox();
  const globex = await memoryOutbox();
  const clock = outboxClock();
  const broker = new FakeOutboxBroker();
  const service = new OutboxService({
    runtime: clock.runtime,
    broker,
    options: resolveOutboxOptions({ stores: { acme: acme.store, globex: globex.store } }),
  });
  service.activate({
    kind: 'per-tenant',
    stores: new Map([
      ['acme', acme.store],
      ['globex', globex.store],
    ]),
  });
  const write = (tenant: { db: typeof acme.db }, n: number, tenantId: string) =>
    tenant.db.transaction((uow) => service.write(uow, orderPlaced, { n }, { tenantId }));
  return { acme, globex, service, broker, write };
}

describe('IOutbox.releaseFailed', () => {
  it('retries every failed row and the relay publishes them in position order', async () => {
    const h = await outboxHarness();
    for (let n = 1; n <= 3; n++) {
      const id = await h.write({ key: 'K', n });
      await edit(h.db, id, { status: 'failed', attempts: 10 });
    }
    const released = await h.service.releaseFailed('retry');
    expect(released).toBe(3);
    await h.sweep();
    expect(h.broker.sequence()).toEqual([1, 2, 3]);
  });

  it('discards every failed row without publishing', async () => {
    const h = await outboxHarness();
    for (let n = 1; n <= 3; n++) {
      const id = await h.write({ n });
      await edit(h.db, id, { status: 'failed' });
    }
    const released = await h.service.releaseFailed('discard');
    expect(released).toBe(3);
    await h.sweep();
    expect(h.broker.sequence()).toEqual([]);
  });

  it('rejects before the service is activated', async () => {
    const { store } = await memoryOutbox();
    const clock = outboxClock();
    const service = new OutboxService({
      runtime: clock.runtime,
      broker: new FakeOutboxBroker(),
      options: resolveOutboxOptions({ store }),
    });
    await expect(service.releaseFailed('retry')).rejects.toBeInstanceOf(OutboxNotReadyError);
  });

  it('rejects a store without the optional member, naming what it must add', async () => {
    const h = await outboxHarness();
    // A custom store that omits the optional releaseFailed member.
    (h.store as unknown as Record<string, unknown>)['releaseFailed'] = undefined;
    const refusal = h.service.releaseFailed('retry');
    await expect(refusal).rejects.toBeInstanceOf(OutboxReleaseFailedUnsupportedError);
    await expect(refusal).rejects.toThrow(/releaseFailed/);
  });

  it('rejects (never throws) a bad action or tenant id, sharing the release rules', async () => {
    const h = await outboxHarness();
    const calls = [
      () => h.service.releaseFailed('purge' as unknown as 'retry'),
      () => h.service.releaseFailed('retry', { tenantId: '' }),
    ];
    for (const call of calls) {
      let promise: Promise<number> | undefined;
      expect(() => (promise = call())).not.toThrow();
      await expect(promise!).rejects.toThrow();
    }
    expect(h.store.count('releaseFailed')).toBe(0);
  });

  it('selects the tenant store and touches only that tenant', async () => {
    const t = await perTenant();
    const a = await t.write(t.acme, 1, 'acme');
    const g = await t.write(t.globex, 2, 'globex');
    await edit(t.acme.db, a, { status: 'failed' });
    await edit(t.globex.db, g, { status: 'failed' });
    const released = await t.service.releaseFailed('retry', { tenantId: 'acme' });
    expect(released).toBe(1);
    expect(t.acme.store.count('releaseFailed')).toBe(1);
    expect(t.globex.store.count('releaseFailed')).toBe(0);
    expect((await row(t.acme.db, a))!.status).toBe('pending');
    expect((await row(t.globex.db, g))!.status).toBe('failed');
  });

  it('rejects a missing or unknown tenant', async () => {
    const t = await perTenant();
    await expect(t.service.releaseFailed('retry')).rejects.toBeInstanceOf(OutboxUnknownTenantError);
    await expect(t.service.releaseFailed('retry', { tenantId: 'initech' })).rejects.toBeInstanceOf(
      OutboxUnknownTenantError,
    );
  });
});
