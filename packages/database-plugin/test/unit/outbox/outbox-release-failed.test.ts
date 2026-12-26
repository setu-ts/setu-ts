/**
 * `DatabaseOutboxStore.releaseFailed`: releases every failed row of its kind in
 * ascending position order, paging at most 100 rows per read and moving the
 * cursor past each page. A row another operator released meanwhile is not
 * counted and is no error; a row that fails again during the call is not
 * released a second time. Rows of another kind and of other statuses are
 * untouched.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { EntityKey, OutboxTransition } from '@setu-ts/common';

import { DatabaseOutboxStore } from '../../../src/outbox/database-outbox-store.ts';
import type { IDatabaseService } from '../../../src/interfaces/index.ts';
import {
  allRows,
  ENTITY,
  memoryService,
  record,
  recordingService,
  seed,
} from '../../fixtures/outbox-store.ts';

/** Appends `count` failed rows through the bridge, in position order. */
async function appendFailed(
  service: IDatabaseService,
  store: DatabaseOutboxStore,
  count: number,
): Promise<void> {
  await service.transaction(async (uow) => {
    for (let i = 1; i <= count; i++) {
      await store.append(uow, record(i, { status: 'failed', attempts: 10, lastError: 'x' }));
    }
  });
}

/** The stored row with `id`. */
function rowOf(service: IDatabaseService, id: string): Promise<Record<string, unknown> | null> {
  return service.getRepository<Record<string, unknown>, EntityKey>(ENTITY).findById(id);
}

describe('DatabaseOutboxStore.releaseFailed', () => {
  it('retries all 250 failed rows, paging past 100, resetting each for the relay', async () => {
    const inner = await memoryService();
    const { service, calls } = recordingService(inner);
    const store = new DatabaseOutboxStore(service, ENTITY);
    await appendFailed(service, store, 250);
    calls.length = 0;

    const released = await store.releaseFailed('retry', 5000);

    expect(released).toBe(250);
    const rows = await allRows(service);
    expect(rows).toHaveLength(250);
    expect(
      rows.every(
        (r) =>
          r.status === 'pending' &&
          r.attempts === 0 &&
          r.availableAt === 5000 &&
          r.leaseUntil === 0 &&
          r.lastError === null,
      ),
    ).toBe(true);
    // Three pages of failed rows: 100, 100, 50.
    const pages = calls.filter(
      (c) =>
        c.method === 'findAll' &&
        (c.args[0] as { where?: { status?: string } } | undefined)?.where?.status === 'failed',
    );
    expect(pages).toHaveLength(3);
  });

  it('discards all 250 failed rows without publishing', async () => {
    const service = await memoryService();
    const store = new DatabaseOutboxStore(service, ENTITY);
    await appendFailed(service, store, 250);

    const released = await store.releaseFailed('discard', 5000);

    expect(released).toBe(250);
    const rows = await allRows(service);
    expect(rows.every((r) => r.status === 'discarded' && r.settledAt === 5000)).toBe(true);
  });

  it('does not count rows another operator releases during the call', async () => {
    const service = await memoryService();
    const store = new DatabaseOutboxStore(service, ENTITY);
    const other = new DatabaseOutboxStore(service, ENTITY);
    await appendFailed(service, store, 250);

    // The first release this call makes triggers another operator releasing
    // the second half of the rows meanwhile.
    let triggered = false;
    const original = store.release.bind(store);
    store.release = async (id, action, now): Promise<OutboxTransition> => {
      if (!triggered) {
        triggered = true;
        for (let i = 126; i <= 250; i++) await other.release(`row-${i}`, action, now);
      }
      return original(id, action, now);
    };

    const released = await store.releaseFailed('retry', 5000);

    expect(released).toBe(125);
    const rows = await allRows(service);
    expect(rows.every((r) => r.status === 'pending')).toBe(true);
  });

  it('does not release a row a second time when it fails again during the call', async () => {
    const service = await memoryService();
    const store = new DatabaseOutboxStore(service, ENTITY);
    await appendFailed(service, store, 250);

    // Right after row-1 is released, it fails again. The cursor is already
    // past it, so it is not released a second time.
    let triggered = false;
    const original = store.release.bind(store);
    store.release = async (id, action, now): Promise<OutboxTransition> => {
      const result = await original(id, action, now);
      if (!triggered && id === 'row-1') {
        triggered = true;
        await service.getRepository(ENTITY).update('row-1', { status: 'failed', attempts: 10 });
      }
      return result;
    };

    const released = await store.releaseFailed('retry', 5000);

    expect(released).toBe(250);
    expect((await rowOf(service, 'row-1'))!.status).toBe('failed');
    const rows = await allRows(service);
    expect(rows.filter((r) => r.status === 'pending')).toHaveLength(249);
  });

  it('leaves rows of another kind and of other statuses untouched', async () => {
    const service = await memoryService();
    const store = new DatabaseOutboxStore(service, ENTITY);
    await appendFailed(service, store, 3);
    await seed(service, [
      { ...record(100), kind: 'business', status: 'failed' },
      { ...record(101, { status: 'pending' }) },
      { ...record(102, { status: 'sent', settledAt: 1 }) },
      { ...record(103, { status: 'discarded', settledAt: 1 }) },
    ]);

    const released = await store.releaseFailed('retry', 5000);

    expect(released).toBe(3);
    expect((await rowOf(service, 'row-100'))!.status).toBe('failed');
    expect((await rowOf(service, 'row-101'))!.status).toBe('pending');
    expect((await rowOf(service, 'row-102'))!.status).toBe('sent');
    expect((await rowOf(service, 'row-103'))!.status).toBe('discarded');
  });

  it('returns zero when no row is failed', async () => {
    const service = await memoryService();
    const store = new DatabaseOutboxStore(service, ENTITY);
    await service.transaction(async (uow) => {
      await store.append(uow, record(1));
    });
    expect(await store.releaseFailed('retry', 5000)).toBe(0);
    expect((await rowOf(service, 'row-1'))!.status).toBe('pending');
  });
});
