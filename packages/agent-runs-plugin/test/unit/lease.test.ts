import { describe, it, expect, vi } from 'vitest';
import { harness, row } from '../fixtures/harness.ts';
import { claim } from '../../src/lease/lease.ts';
describe('fenced lease', () => {
  it('cannot take over a lease renewed after the claimant read it', async () => {
    const h = await harness();
    try {
      await h.store.create(row({ leaseOwner: 'A', leaseUntil: 1 }));
      const stale = (await h.store.get('run'))!;
      await h.store.update('run', { leaseVersion: 0 }, { leaseUntil: h.runtime.now() + 30000 });
      expect(await claim(h.store, h.runtime, stale, 'B', 30000, 0)).toBeUndefined();
    } finally {
      await h.close();
    }
  });
  it('bumps versions, renews and refuses stale holders (G2)', async () => {
    const h = await harness();
    try {
      await h.store.create(row());
      const first = (await claim(h.store, h.runtime, row(), 'A', 30000, 5000))!;
      expect(first.row.leaseVersion).toBe(1);
      expect(await claim(h.store, h.runtime, first.row, 'B', 30000, 5000)).toBeUndefined();
      h.advance(35000);
      expect(await claim(h.store, h.runtime, first.row, 'B', 30000, 5000)).toBeUndefined();
      h.advance(1);
      const second = (await claim(h.store, h.runtime, first.row, 'B', 30000, 5000))!;
      expect(second.row.leaseVersion).toBe(2);
      await expect(first.write({ error: 'stale' })).rejects.toMatchObject({
        name: 'AgentRunLeaseLostError',
      });
      expect(first.controller.signal.aborted).toBe(true);
      await expect(first.renew()).rejects.toThrow();
      await second.renew();
      expect((await h.store.get('run'))?.leaseOwner).toBe('B');
      second.stop();
    } finally {
      await h.close();
    }
  });
  it('does not write back a crash count that the last holder has reset since it was read', async () => {
    const h = await harness();
    try {
      await h.store.create(row({ status: 'running', leaseOwner: 'A', leaseUntil: 1, crashes: 2 }));
      const stale = (await h.store.get('run'))!;
      await h.store.update('run', { leaseVersion: 0 }, { crashes: 0 });
      expect(await claim(h.store, h.runtime, stale, 'B', 30000, 0)).toBeUndefined();
      expect(await h.store.get('run')).toMatchObject({ crashes: 0, leaseVersion: 0 });
      const fresh = (await h.store.get('run'))!;
      const lease = (await claim(h.store, h.runtime, fresh, 'B', 30000, 0))!;
      expect(lease.row.crashes).toBe(1);
      lease.stop();
    } finally {
      await h.close();
    }
  });
  it('takes a running row with leaseUntil 0 and counts only a held takeover as a crash', async () => {
    const h = await harness();
    try {
      await h.store.create(row({ status: 'running', leaseOwner: 'A', leaseUntil: 0, crashes: 2 }));
      const taken = (await claim(h.store, h.runtime, (await h.store.get('run'))!, 'B', 30000, 0))!;
      expect(taken.row.crashes).toBe(3);
      expect(taken.row.leaseOwner).toBe('B');
      taken.stop();
      // An unheld running row whose lease still runs is refused.
      const unheld = row({
        status: 'running',
        leaseOwner: '',
        leaseUntil: h.runtime.now() + 30000,
        crashes: 3,
      });
      await h.store.update('run', { leaseVersion: 1 }, { leaseOwner: '', crashes: 3 });
      expect(
        await claim(h.store, h.runtime, { ...unheld, leaseVersion: 1 }, 'C', 30000, 0),
      ).toBeUndefined();
      // Once that lease runs out, taking it adds nothing.
      h.advance(30001);
      const retaken = (await claim(
        h.store,
        h.runtime,
        (await h.store.get('run'))!,
        'C',
        30000,
        0,
      ))!;
      expect(retaken.row.crashes).toBe(3);
      retaken.stop();
      // A ready row adds nothing.
      await h.store.update('run', { leaseVersion: 2 }, { status: 'ready', leaseOwner: '' });
      const fromReady = (await claim(
        h.store,
        h.runtime,
        (await h.store.get('run'))!,
        'D',
        30000,
        0,
      ))!;
      expect(fromReady.row.crashes).toBe(3);
      fromReady.stop();
    } finally {
      await h.close();
    }
  });
  it('handles lost claim, cancellation returned by renewal and timer failure', async () => {
    const h = await harness();
    try {
      await h.store.create(row());
      const update = vi.spyOn(h.store, 'update').mockResolvedValueOnce(null);
      expect(await claim(h.store, h.runtime, row(), 'A', 30000, 0)).toBeUndefined();
      update.mockRestore();
      const lease = (await claim(h.store, h.runtime, row(), 'A', 30000, 0))!;
      await h.store.update('run', { leaseVersion: 1 }, { cancelRequested: true });
      await expect(lease.renew()).rejects.toThrow();
      expect(lease.controller.signal.aborted).toBe(true);
      h.fire(10000);
      for (let i = 0; i < 20; i++) await Promise.resolve();
      expect(lease.lost).toBe(false);
      lease.stop();
      expect(
        await claim(h.store, h.runtime, { ...row(), status: 'waiting' }, 'B', 30000, 0),
      ).toBeUndefined();
    } finally {
      await h.close();
    }
  });
});
