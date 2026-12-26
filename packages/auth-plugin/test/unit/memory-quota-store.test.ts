import { describe, expect, it, vi } from 'vitest';
import { MemoryQuotaStore } from '../../src/index.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

describe('MemoryQuotaStore', () => {
  it('reads without charging, isolates keys/windows, and expires at the boundary', async () => {
    const runtime = createFakeRuntime(0);
    const store = new MemoryQuotaStore(runtime);
    expect(await store.read('a:b', 'c')).toBe(0);
    await store.reserve('a:b', 'c', 40, 100, 1000);
    await store.adjust('a:b', 'c', -10, 1000, 'adjust-1');
    for (const [key, window, expected] of [
      ['a:b', 'c', 30],
      ['a', 'b:c', 0],
      ['other', 'c', 0],
      ['a:b', 'd', 0],
    ] as const)
      expect(await store.read(key, window)).toBe(expected);
    expect(await store.read('a:b', 'c')).toBe(30);
    runtime.setNow(1000);
    expect(await store.read('a:b', 'c')).toBe(0);
  });
  it('keeps a colon-bearing key apart from a colon-bearing window', async () => {
    // Joined with a plain colon, both pairs would address `a:b:c`.
    const store = new MemoryQuotaStore(createFakeRuntime(0));
    await store.reserve('a:b', 'c', 5, undefined, 1000);
    expect(await store.reserve('a', 'b:c', 1, undefined, 1000)).toEqual({
      admitted: true,
      used: 1,
    });
  });
  it('refuses unlimited reservations beyond MAX_SAFE_INTEGER without corrupting the counter (F2)', async () => {
    const store = new MemoryQuotaStore(createFakeRuntime(0));
    await store.reserve('tenant', '0', Number.MAX_SAFE_INTEGER - 1, undefined, 1000);
    expect(await store.reserve('tenant', '0', 1, undefined, 1000)).toEqual({
      admitted: true,
      used: Number.MAX_SAFE_INTEGER,
    });
    expect(await store.reserve('tenant', '0', 1, undefined, 1000)).toEqual({
      admitted: false,
      used: Number.MAX_SAFE_INTEGER,
    });
    expect(await store.reserve('tenant', '0', 0, undefined, 1000)).toEqual({
      admitted: true,
      used: Number.MAX_SAFE_INTEGER,
    });
  });
  it('clamps a settle that adds usage at MAX_SAFE_INTEGER, so the next reserve is refused (N3)', async () => {
    const store = new MemoryQuotaStore(createFakeRuntime(0));
    await store.reserve('tenant', '0', 10, undefined, 1000);
    await store.adjust('tenant', '0', Number.MAX_SAFE_INTEGER, 1000, 'adjust-1');
    expect(await store.reserve('tenant', '0', 1, undefined, 1000)).toEqual({
      admitted: false,
      used: Number.MAX_SAFE_INTEGER,
    });
  });
  it('atomically admits exactly ten of 50 concurrent reserves (O2)', async () => {
    const store = new MemoryQuotaStore(createFakeRuntime(0));
    const replies = await Promise.all(
      Array.from({ length: 50 }, () => store.reserve('spend:tenant', '0', 1, 10, 1000)),
    );
    expect(replies.filter((reply) => reply.admitted)).toHaveLength(10);
    expect((await store.reserve('spend:tenant', '0', 0, 10, 1000)).used).toBe(10);
  });

  it('floors refunds at zero and records unlimited reservations', async () => {
    const store = new MemoryQuotaStore(createFakeRuntime(0));
    await store.adjust('tenant', '0', -10, 1000, 'adjust-1');
    expect(await store.reserve('tenant', '0', 2, undefined, 1000)).toEqual({
      admitted: true,
      used: 2,
    });
    await store.adjust('tenant', '0', -100, 1000, 'adjust-2');
    expect(await store.reserve('tenant', '0', 0, 0, 1000)).toEqual({ admitted: true, used: 0 });
  });

  it('reclaims expired windows in amortised sweeps, not on every call (O7)', async () => {
    const runtime = createFakeRuntime(0);
    const store = new MemoryQuotaStore(runtime);
    for (let i = 0; i < 1_023; i++) await store.reserve(`tenant-${i}`, '0', 1, 10, 1000);
    runtime.setNow(1000);
    // Below the sweep threshold an expired window still reads as empty.
    expect(await store.reserve('tenant-0', '0', 10, 10, 2000)).toEqual({
      admitted: true,
      used: 10,
    });
    // Reaching the threshold sweeps the expired windows; the live one survives.
    await store.reserve('tenant-new', '0', 1, 10, 2000);
    expect((await store.reserve('tenant-0', '0', 0, 10, 2000)).used).toBe(10);
    expect((await store.reserve('tenant-5', '0', 0, 10, 2000)).used).toBe(0);
  });

  it('sweeps expired windows on both reserve and adjust (O7)', async () => {
    const runtime = createFakeRuntime(0);
    const store = new MemoryQuotaStore(runtime);
    await store.reserve('tenant', '0', 10, 10, 1000);
    runtime.setNow(1000);
    expect(await store.reserve('tenant', '0', 1, 10, 2000)).toEqual({ admitted: true, used: 1 });
    runtime.setNow(2000);
    await store.adjust('tenant', '0', 2, 3000, 'adjust-1');
    expect((await store.reserve('tenant', '0', 0, 10, 3000)).used).toBe(2);
  });

  it('applies an adjustment id once, so a repeated settlement changes nothing', async () => {
    const store = new MemoryQuotaStore(createFakeRuntime(0));
    await store.reserve('tenant', '0', 10, undefined, 1000);
    await store.adjust('tenant', '0', -4, 1000, 'settlement-1');
    // The repeat neither charges again nor moves the window's expiry.
    await store.adjust('tenant', '0', -4, 999_000, 'settlement-1');
    expect(await store.read('tenant', '0')).toBe(6);
    // A different id is a different settlement.
    await store.adjust('tenant', '0', 5, 999_000, 'settlement-2');
    expect(await store.read('tenant', '0')).toBe(11);
  });

  it('keeps one adjustment id apart per window and per policy key', async () => {
    const store = new MemoryQuotaStore(createFakeRuntime(0));
    await store.reserve('a', '0', 10, undefined, 1000);
    await store.reserve('b', '0', 10, undefined, 1000);
    await store.reserve('a', '1', 10, undefined, 1000);
    await store.adjust('a', '0', -1, 1000, 'same-id');
    await store.adjust('b', '0', -2, 1000, 'same-id');
    await store.adjust('a', '1', -3, 1000, 'same-id');
    expect(await store.read('a', '0')).toBe(9);
    expect(await store.read('b', '0')).toBe(8);
    expect(await store.read('a', '1')).toBe(7);
    // Within each of them the id is still remembered.
    await store.adjust('a', '0', -1, 1000, 'same-id');
    expect(await store.read('a', '0')).toBe(9);
  });

  it('forgets an adjustment id after one hour', async () => {
    const runtime = createFakeRuntime(0);
    const store = new MemoryQuotaStore(runtime);
    await store.reserve('tenant', '0', 10, undefined, 7_200_000);
    await store.adjust('tenant', '0', -1, 7_200_000, 'settlement-1');
    // One millisecond short of the hour the id is still remembered.
    runtime.setNow(3_599_999);
    await store.adjust('tenant', '0', -1, 7_200_000, 'settlement-1');
    expect(await store.read('tenant', '0')).toBe(9);
    // At the hour it is forgotten, so the same id applies again.
    runtime.setNow(3_600_000);
    await store.adjust('tenant', '0', -1, 7_200_000, 'settlement-1');
    expect(await store.read('tenant', '0')).toBe(8);
  });

  it('sweeps remembered adjustment ids at their own threshold', async () => {
    const runtime = createFakeRuntime(0);
    const store = new MemoryQuotaStore(runtime);
    await store.reserve('tenant', '0', 0, undefined, 7_200_000);
    // Every id belongs to the one window, so the windows never reach their threshold: only
    // the ids do, and only they are swept.
    for (let i = 0; i < 1_024; i++) await store.adjust('tenant', '0', 0, 7_200_000, `id-${i}`);
    runtime.setNow(3_600_000);
    const removed = vi.spyOn(Map.prototype, 'delete');
    try {
      await store.adjust('tenant', '0', 0, 7_200_000, 'id-new');
      // Every id the hour passed is removed, not only ignored.
      expect(removed.mock.calls.filter(([key]) => String(key).includes(':adj:'))).toHaveLength(
        1_024,
      );
    } finally {
      removed.mockRestore();
    }
    // The sweep forgot them, so an old one applies again.
    await store.adjust('tenant', '0', 1, 7_200_000, 'id-0');
    expect(await store.read('tenant', '0')).toBe(1);
    // The id set just after the sweep is still remembered, so its repeat changes nothing.
    await store.adjust('tenant', '0', 1, 7_200_000, 'id-new');
    expect(await store.read('tenant', '0')).toBe(1);
  });
});
