import { describe, it, expect, vi } from 'vitest';
import { harness, row } from '../fixtures/harness.ts';
import { claim } from '../../src/lease/lease.ts';
import { ChunkLog } from '../../src/log/chunk-log.ts';
describe('chunk log', () => {
  it('flushes by count, timer and explicit boundary; bounds deltas, retains structure', async () => {
    const h = await harness();
    try {
      await h.store.create(row());
      const lease = (await claim(h.store, h.runtime, row(), 'A', 30000, 0))!;
      const log = new ChunkLog(lease, { flushChunks: 2, flushIntervalMs: 100, maxLogBytes: 1 });
      const listener = vi.fn();
      log.listeners.add(listener);
      await log.emit({ type: 'start', messageId: 'run' });
      expect(log.snapshot()).toHaveLength(1);
      await log.emit({ type: 'text-delta', id: 't', delta: 'long' });
      expect(lease.row.chunkCount).toBe(1);
      await log.emit({ type: 'reasoning-delta', id: 'r', delta: 'long' });
      await log.emit({ type: 'finish' });
      h.fire(100);
      for (let i = 0; i < 30; i++) await Promise.resolve();
      await log.flush();
      const batches = await h.store.chunks(lease.row, 0);
      expect(JSON.stringify(batches).match(/data-setu-log-truncated/g)).toHaveLength(1);
      expect(JSON.stringify(batches)).not.toContain('long');
      expect(listener.mock.calls.some(([chunk]) => chunk.batch === -1)).toBe(true);
      const restored = new ChunkLog(lease, log.options);
      await restored.restore();
      expect(restored.truncated).toBe(true);
      expect(restored.bytes).toBeGreaterThan(0);
      lease.stop();
    } finally {
      await h.close();
    }
  });
  it('tracks a start chunk from emit and from a restored log', async () => {
    const h = await harness();
    try {
      await h.store.create(row());
      const lease = (await claim(h.store, h.runtime, row(), 'A', 30000, 0))!;
      const log = new ChunkLog(lease, { flushChunks: 10, flushIntervalMs: 100, maxLogBytes: 1000 });
      expect(log.started).toBe(false);
      await log.emit({ type: 'text-start', id: 't' });
      expect(log.started).toBe(false);
      await log.emit({ type: 'start', messageId: 'run' });
      expect(log.started).toBe(true);
      await log.flush();
      const restored = new ChunkLog(lease, log.options);
      await restored.restore();
      expect(restored.started).toBe(true);
      lease.stop();
      await h.store.create(row({ id: 'nostart' }));
      const other = (await claim(h.store, h.runtime, row({ id: 'nostart' }), 'A', 30000, 0))!;
      const empty = new ChunkLog(other, log.options);
      await empty.restore();
      expect(empty.started).toBe(false);
      other.stop();
    } finally {
      await h.close();
    }
  });
  it('writes one tool-approval-response per approval, even after restore', async () => {
    const h = await harness();
    try {
      await h.store.create(row());
      const lease = (await claim(h.store, h.runtime, row(), 'A', 30000, 0))!;
      const log = new ChunkLog(lease, { flushChunks: 10, flushIntervalMs: 100, maxLogBytes: 1000 });
      await log.emit({ type: 'tool-approval-response', approvalId: 'a', approved: true });
      await log.emit({ type: 'tool-approval-response', approvalId: 'a', approved: true });
      await log.emit({ type: 'tool-approval-response', approvalId: 'b', approved: false });
      expect(
        log
          .snapshot()
          .filter((c) => (c.chunk as { type?: unknown }).type === 'tool-approval-response'),
      ).toHaveLength(2);
      await log.flush();
      const restored = new ChunkLog(lease, log.options);
      await restored.restore();
      await restored.emit({ type: 'tool-approval-response', approvalId: 'a', approved: true });
      await restored.flush();
      const stored = (await h.store.chunks(lease.row, 0)).flatMap((batch) => batch.chunks);
      expect(
        stored.filter(
          (chunk) =>
            (chunk as { type?: unknown }).type === 'tool-approval-response' &&
            (chunk as { approvalId?: unknown }).approvalId === 'a',
        ),
      ).toHaveLength(1);
      expect(
        stored.filter(
          (chunk) =>
            (chunk as { type?: unknown }).type === 'tool-approval-response' &&
            (chunk as { approvalId?: unknown }).approvalId === 'b',
        ),
      ).toHaveLength(1);
      lease.stop();
    } finally {
      await h.close();
    }
  });
  it('stops the lease on an asynchronous flush failure', async () => {
    const h = await harness();
    try {
      await h.store.create(row());
      const lease = (await claim(h.store, h.runtime, row(), 'A', 30000, 0))!;
      const log = new ChunkLog(lease, { flushChunks: 10, flushIntervalMs: 1, maxLogBytes: 1000 });
      await log.emit({ type: 'start' });
      vi.spyOn(h.store, 'appendChunks').mockRejectedValue(new Error());
      h.fire(1);
      for (let i = 0; i < 40; i++) await Promise.resolve();
      expect(lease.lost).toBe(true);
      log.closeTimer();
    } finally {
      await h.close();
    }
  });
  it('stores a text delta containing U+0000 without the character', async () => {
    const h = await harness();
    try {
      await h.store.create(row());
      const lease = (await claim(h.store, h.runtime, row(), 'A', 30000, 0))!;
      const log = new ChunkLog(lease, { flushChunks: 10, flushIntervalMs: 100, maxLogBytes: 1000 });
      await log.emit({ type: 'text-delta', id: 't', delta: 'a\u0000b\uD800c' });
      await log.flush();
      const batches = await h.store.chunks(lease.row, 0);
      const chunk = batches[0]?.chunks[0] as { delta?: string };
      expect(chunk.delta).toBe('ab\uFFFDc');
      lease.stop();
    } finally {
      await h.close();
    }
  });
});
