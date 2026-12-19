import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { after, before, describe, it } from 'node:test';
import { CAPABILITIES } from '@setu-ts/common';
import type { IDatabaseService } from '@setu-ts/database-plugin';
import type { IKernelApplication } from '@setu-ts/kernel';
import type { Product } from './src/modules/catalogue/catalogue.service.ts';
import { PRODUCTS_ENTITY } from './src/modules/catalogue/catalogue.service.ts';
import type { LifetimesReport } from './src/modules/lifetimes/lifetimes.controller.ts';
import { CountingStore } from './src/cache/counting-store.ts';
import { createApp } from './setu.config.ts';

/** The counters at one instant, for deltas across a test. */
interface Snapshot {
  readonly hits: number;
  readonly misses: number;
  readonly sets: number;
}

/** The store the smoke passes to `createApp`, so its counters are readable. */
const cacheStore = new CountingStore(() => performance.now());

function snapshot(): Snapshot {
  return { hits: cacheStore.hits, misses: cacheStore.misses, sets: cacheStore.sets };
}

/** Polls `probe` until it passes or the deadline passes, then returns. */
async function waitFor(probe: () => boolean, what: string): Promise<void> {
  const deadline = performance.now() + 2_000;
  while (!probe()) {
    if (performance.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await delay(10);
  }
}

describe('di-decorators example', () => {
  let app: IKernelApplication;

  before(async () => {
    app = createApp({ cacheStore });
    await app.start();
  });

  after(async () => {
    await app.stop();
  });

  it('answers through the service injected into the controller', async () => {
    const response = await app.inject({ method: 'GET', url: '/greetings/' });

    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { greeting: 'Hello, decorators!' });
  });

  it('shares singletons and creates a distinct scoped service for each request', async () => {
    const first = await app.inject({ method: 'GET', url: '/lifetimes/' });
    const second = await app.inject({ method: 'GET', url: '/lifetimes/' });
    assert.equal(first.statusCode, 200);
    assert.equal(second.statusCode, 200);
    const a = first.json<LifetimesReport>();
    const b = second.json<LifetimesReport>();
    assert.equal(a.singletonShared, true);
    assert.equal(b.singletonShared, true);
    assert.equal(a.scopeRetainsInstance, true);
    assert.equal(b.scopeRetainsInstance, true);
    assert.notEqual(a.scopedId, b.scopedId);
  });

  it('answers a second read from the cache even though the row changed behind it', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/catalogue/',
      body: { id: 'tea', title: 'Green tea' },
    });
    assert.equal(created.statusCode, 201);

    const beforeFirst = snapshot();
    const first = await app.inject({ method: 'GET', url: '/catalogue/tea' });
    assert.equal(first.statusCode, 200);
    assert.deepEqual(first.json<Product>(), { id: 'tea', title: 'Green tea' });
    // A miss reads the store twice (once before the coalesced load, once
    // inside it) and writes the envelope once.
    assert.equal(cacheStore.misses - beforeFirst.misses, 2);
    assert.equal(cacheStore.hits - beforeFirst.hits, 0);

    // A write that bypasses the cache: the repository now holds another title.
    const database = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
    await database
      .getRepository<Product>(PRODUCTS_ENTITY)
      .update('tea', { title: 'Secretly renamed' });

    const beforeSecond = snapshot();
    const second = await app.inject({ method: 'GET', url: '/catalogue/tea' });
    assert.equal(second.statusCode, 200);
    // The store answered: the cached value, not the row the repository holds.
    assert.deepEqual(second.json<Product>(), { id: 'tea', title: 'Green tea' });
    assert.equal(cacheStore.hits - beforeSecond.hits, 1);
    assert.equal(cacheStore.misses - beforeSecond.misses, 0);
  });

  it('reloads from the repository after @CacheEvict', async () => {
    const before = snapshot();
    const renamed = await app.inject({
      method: 'POST',
      url: '/catalogue/tea/rename',
      body: { title: 'Matcha' },
    });
    assert.equal(renamed.statusCode, 200);
    assert.deepEqual(renamed.json<Product>(), { id: 'tea', title: 'Matcha' });

    const reloaded = await app.inject({ method: 'GET', url: '/catalogue/tea' });
    assert.equal(reloaded.statusCode, 200);
    assert.deepEqual(reloaded.json<Product>(), { id: 'tea', title: 'Matcha' });
    // The eviction removed the entry, so the read missed (the miss path reads
    // twice) and the repository answered.
    assert.equal(cacheStore.hits - before.hits, 0);
    assert.equal(cacheStore.misses - before.misses, 2);
  });

  it('serves a stale read at once inside staleSeconds and refreshes once behind it', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/catalogue/',
      body: { id: 'oolong', title: 'Old oolong' },
    });
    assert.equal(created.statusCode, 201);

    const before = snapshot();
    const stored = await app.inject({ method: 'GET', url: '/catalogue/oolong' });
    assert.equal(stored.statusCode, 200);
    assert.equal(cacheStore.misses - before.misses, 2);
    assert.equal(cacheStore.sets - before.sets, 1);

    // A timer never fires early, so the fresh window (a quarter second) has
    // elapsed for good when this resolves.
    await delay(600);

    // A write that bypasses the cache, so the refreshed value differs from
    // the stale one.
    const database = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
    await database
      .getRepository<Product>(PRODUCTS_ENTITY)
      .update('oolong', { title: 'New oolong' });

    const stale = await app.inject({ method: 'GET', url: '/catalogue/oolong' });
    assert.equal(stale.statusCode, 200);
    assert.deepEqual(stale.json<Product>(), { id: 'oolong', title: 'Old oolong' });

    // The background refresh lands over the stale entry: exactly one more
    // write, carrying the repository's new title.
    await waitFor(
      () => cacheStore.sets - before.sets >= 2,
      'the background refresh of the stale entry',
    );
    assert.equal(cacheStore.sets - before.sets, 2);
    // Two reads hit: the stale read itself, and the refresh's guard re-reading
    // the entry it replaces before it writes.
    assert.equal(cacheStore.hits - before.hits, 2);
    assert.equal(cacheStore.misses - before.misses, 2);

    // The refreshed entry now answers with the repository's new title.
    const refreshed = await app.inject({ method: 'GET', url: '/catalogue/oolong' });
    assert.equal(refreshed.statusCode, 200);
    assert.deepEqual(refreshed.json<Product>(), { id: 'oolong', title: 'New oolong' });
  });

  it('leaves no row behind when a @Transactional method throws', async () => {
    const refused = await app.inject({
      method: 'POST',
      url: '/catalogue/',
      body: { id: 'blocked', title: 'refused: discontinued' },
    });
    // The refusal is a 409 Conflict, and the created row rolled back with the
    // transaction the decorator joined.
    assert.equal(refused.statusCode, 409);

    const read = await app.inject({ method: 'GET', url: '/catalogue/blocked' });
    assert.equal(read.statusCode, 404);
  });

  it('refuses a body whose title is not a string with 400, on create and on rename', async () => {
    const create = await app.inject({
      method: 'POST',
      url: '/catalogue/',
      body: { id: 'numeric', title: 42 },
    });
    assert.equal(create.statusCode, 400, create.body ?? undefined);
    const unstored = await app.inject({ method: 'GET', url: '/catalogue/numeric' });
    assert.equal(unstored.statusCode, 404);

    const rename = await app.inject({
      method: 'POST',
      url: '/catalogue/tea/rename',
      body: { title: 7 },
    });
    assert.equal(rename.statusCode, 400, rename.body ?? undefined);
  });

  it('refuses a rename to a blocked title with 409 and keeps the stored title', async () => {
    const before = await app.inject({ method: 'GET', url: '/catalogue/tea' });
    assert.equal(before.statusCode, 200);
    const title = before.json<Product>().title;

    const refused = await app.inject({
      method: 'POST',
      url: '/catalogue/tea/rename',
      body: { title: 'refused: discontinued' },
    });
    assert.equal(refused.statusCode, 409);

    const rows = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
    const stored = await rows.getRepository<Product>(PRODUCTS_ENTITY).findById('tea');
    assert.equal(stored?.title, title);
  });
});
