/* eslint-disable require-await -- Fakes preserve asynchronous provider and tool contracts. */
import { describe, it, expect, vi } from 'vitest';
import { harness, row, MESSAGES } from '../fixtures/harness.ts';
import { respond } from '../../src/log/respond.ts';
import { claim } from '../../src/lease/lease.ts';
import { ChunkLog } from '../../src/log/chunk-log.ts';
import { setTimeout as nextTurn } from 'node:timers/promises';
async function read(ctx: ReturnType<Awaited<ReturnType<typeof harness>>['ctx']>): Promise<string> {
  return new Response(ctx.response.snapshot().body as ReadableStream<Uint8Array>).text();
}
/** Collects a response while it streams, so a test can look at it between two events. */
function collect(ctx: ReturnType<Awaited<ReturnType<typeof harness>>['ctx']>): {
  readonly text: () => string;
  readonly done: Promise<string>;
} {
  let text = '';
  const stream = ctx.response.snapshot().body as ReadableStream<Uint8Array>;
  const done = (async () => {
    const decoder = new TextDecoder();
    for await (const part of stream) text += decoder.decode(part, { stream: true });
    return text;
  })();
  return { text: () => text, done };
}
describe('stream replay', () => {
  it('cancel during the poll wait starts no further get or chunks read', async () => {
    const h = await harness();
    try {
      const current = row({ id: 'poll-cancel' });
      await h.store.create(current);
      const get = vi.spyOn(h.store, 'get');
      const chunks = vi.spyOn(h.store, 'chunks');
      const ctx = h.ctx();
      await respond(ctx, current, {
        store: h.store,
        runtime: h.runtime,
        headers: {},
        pollIntervalMs: 17,
      });
      await nextTurn(0);
      expect([...h.timers.values()].some((timer) => timer.ms === 17)).toBe(true);
      const counts = [get.mock.calls.length, chunks.mock.calls.length];
      await (ctx.response.snapshot().body as ReadableStream<Uint8Array>).cancel();
      await nextTurn(0);
      expect([get.mock.calls.length, chunks.mock.calls.length]).toEqual(counts);
      expect(h.timers.size).toBe(0);
    } finally {
      await h.close();
    }
  });
  for (const operation of ['get', 'chunks'] as const) {
    it(`cancel waits for a held ${operation} store read, including a late rejection`, async () => {
      const h = await harness();
      try {
        for (const reject of [false, true]) {
          await h.store.create(row({ id: 'held-' + operation + reject }));
          const current = row({ id: 'held-' + operation + reject });
          const entered = Promise.withResolvers<void>();
          const release = Promise.withResolvers<void>();
          const afterGet = operation === 'get' ? vi.spyOn(h.store, 'chunks') : undefined;
          const spy =
            operation === 'get'
              ? vi.spyOn(h.store, 'get').mockImplementationOnce(async (id) => {
                  entered.resolve();
                  await release.promise;
                  return h.store.get(id);
                })
              : vi.spyOn(h.store, 'chunks').mockImplementationOnce(async (run, from) => {
                  entered.resolve();
                  await release.promise;
                  return h.store.chunks(run, from);
                });
          const ctx = h.ctx();
          await respond(ctx, current, {
            store: h.store,
            runtime: h.runtime,
            headers: {},
            pollIntervalMs: 1,
          });
          await entered.promise;
          let settled = false;
          const cancelled = (ctx.response.snapshot().body as ReadableStream<Uint8Array>)
            .cancel()
            .then(() => {
              settled = true;
            });
          // A full event-loop turn also catches an async cancel with no pump await.
          await nextTurn(0);
          expect(settled).toBe(false);
          if (reject) release.reject(new Error('late store failure'));
          else release.resolve();
          await cancelled;
          expect(settled).toBe(true);
          if (afterGet !== undefined) expect(afterGet).not.toHaveBeenCalled();
          expect(h.timers.size).toBe(0);
          spy.mockRestore();
          afterGet?.mockRestore();
        }
      } finally {
        await h.close();
      }
    });
  }
  it('a disconnect keeps the stream open until a held read settles, so a later cancel waits', async () => {
    const h = await harness();
    try {
      const current = row({ id: 'signal-first' });
      await h.store.create(current);
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const get = vi.spyOn(h.store, 'get').mockImplementationOnce(async (id) => {
        entered.resolve();
        await release.promise;
        return h.store.get(id);
      });
      const chunks = vi.spyOn(h.store, 'chunks');
      const signal = new AbortController();
      const ctx = { ...h.ctx(), signal: signal.signal };
      await respond(ctx, current, {
        store: h.store,
        runtime: h.runtime,
        headers: {},
        pollIntervalMs: 1,
      });
      await entered.promise;
      // The request aborts first, then the consumer cancels: the kernel's order.
      signal.abort();
      let settled = false;
      const cancelled = (ctx.response.snapshot().body as ReadableStream<Uint8Array>)
        .cancel()
        .then(() => {
          settled = true;
        });
      await nextTurn(0);
      expect(settled).toBe(false);
      release.resolve();
      await cancelled;
      expect(chunks).not.toHaveBeenCalled();
      expect(h.timers.size).toBe(0);
      get.mockRestore();
      chunks.mockRestore();
    } finally {
      await h.close();
    }
  });
  it('an already-aborted request starts no store read and ends the stream', async () => {
    const h = await harness();
    try {
      const current = row({ id: 'pre-aborted' });
      await h.store.create(current);
      const get = vi.spyOn(h.store, 'get');
      const signal = new AbortController();
      signal.abort();
      const ctx = { ...h.ctx(), signal: signal.signal };
      await respond(ctx, current, {
        store: h.store,
        runtime: h.runtime,
        headers: {},
        pollIntervalMs: 1,
      });
      expect(await read(ctx)).toBe('');
      expect(get).not.toHaveBeenCalled();
      get.mockRestore();
    } finally {
      await h.close();
    }
  });
  it('closes tails when the request disconnects, including before subscription', async () => {
    const h = await harness();
    try {
      await h.store.create(row());
      for (const already of [false, true]) {
        const signal = new AbortController();
        if (already) signal.abort();
        const ctx = { ...h.ctx(), signal: signal.signal };
        await respond(ctx, row(), {
          store: h.store,
          runtime: h.runtime,
          headers: {},
          pollIntervalMs: 1,
        });
        signal.abort();
        expect(await read(ctx)).toBe('');
        expect(h.timers.size).toBe(0);
      }
      const signal = new AbortController();
      const ctx = { ...h.ctx(), signal: signal.signal };
      await respond(ctx, row(), {
        store: h.store,
        runtime: h.runtime,
        headers: {},
        pollIntervalMs: 1,
      });
      const cancelled = (ctx.response.snapshot().body as ReadableStream<Uint8Array>).cancel();
      signal.abort();
      await cancelled;
    } finally {
      await h.close();
    }
  });
  it('replays exact positions (G4), malformed ids, beyond-log reset, terminal 204 and headers', async () => {
    const h = await harness();
    try {
      const { runId } = await h.service.start(h.ctx(), 'demo', { messages: MESSAGES });
      await h.settle();
      const run = (await h.store.get(runId))!;
      const idle = h.ctx();
      await h.service.respond(idle, runId);
      expect(idle.response.snapshot().status).toBe(204);
      const chunks = (await h.store.chunks(run, 0)).flatMap((b) =>
        b.chunks.map((chunk, index) => ({ id: `${b.seq}.${index}.${b.leaseVersion}`, chunk })),
      );
      const exact = chunks[0]!.id;
      const [b0, i0, e0] = exact.split('.');
      const otherEpoch = `${b0}.${i0}.${Number(e0) + 1}`;
      const pastBatch = `${b0}.${chunks.filter((c) => c.id.startsWith(`${b0}.`)).length}.${e0}`;
      for (const last of [
        'broken',
        '0.0',
        exact,
        '999.0.1',
        otherEpoch,
        pastBatch,
        '9999999999999999999999.0.1',
      ]) {
        const ctx = h.ctx('tenant', 'user', new Headers({ 'last-event-id': last }));
        await h.service.respond(ctx, runId);
        const text = await read(ctx);
        expect(ctx.response.snapshot().headers.get('x-setu-run-id')).toBe(runId);
        expect(text).toContain('[DONE]');
        if (last === exact) {
          expect(text).not.toContain(`id: ${chunks[0]!.id}\n`);
          expect(text).toContain(`id: ${chunks[1]!.id}\n`);
          expect(text).not.toContain('data-setu-replay');
        } else if (last === 'broken' || last === '0.0' || last === '9999999999999999999999.0.1') {
          // An id that does not parse to safe integers is no resume point:
          // plain replay, no marker.
          expect(text).toContain(`id: ${chunks[0]!.id}\n`);
          expect(text).not.toContain('data-setu-replay');
        } else {
          // A position the log does not hold, or one another holder wrote:
          // the marker, then the whole log from the start.
          expect(text).toContain('data-setu-replay');
          expect(text.indexOf('data-setu-replay')).toBeLessThan(
            text.indexOf(`id: ${chunks[0]!.id}\n`),
          );
          expect(text).toContain(`id: ${chunks[0]!.id}\n`);
        }
      }
    } finally {
      await h.close();
    }
  });
  it('subscribes before replay, deduplicates concurrent flush and tails to waiting', async () => {
    const h = await harness();
    try {
      await h.store.create(row());
      const lease = (await claim(h.store, h.runtime, row(), 'A', 30000, 0))!;
      const log = new ChunkLog(lease, {
        flushChunks: 64,
        flushIntervalMs: 100,
        maxLogBytes: 10000,
      });
      await log.emit({ type: 'start', messageId: 'run' });
      const original = h.store.chunks.bind(h.store);
      const spy = vi.spyOn(h.store, 'chunks').mockImplementationOnce(async (run, from) => {
        await log.emit({ type: 'start-step' });
        await log.flush();
        // The real store filters by the row it is given; no counter refresh here.
        return original(run, from);
      });
      const ctx = h.ctx();
      await respond(ctx, lease.row, {
        store: h.store,
        runtime: h.runtime,
        headers: {},
        pollIntervalMs: 1,
        local: log,
      });
      await log.emit({ type: 'tool-approval-request', approvalId: 'approval', toolCallId: 'c' });
      await log.flush();
      await lease.write({ status: 'waiting' });
      for (let i = 0; i < 30; i++) await Promise.resolve();
      h.fire(1);
      const text = await read(ctx);
      expect(text.match(/"type":"start"/g)).toHaveLength(1);
      expect(text.match(/"type":"start-step"/g)).toHaveLength(1);
      expect(text).toContain('tool-approval-request');
      expect(text).not.toContain('"type":"finish"');
      spy.mockRestore();
      lease.stop();
    } finally {
      await h.close();
    }
  });
  it('polls another instance and cleans up a disconnected stream', async () => {
    const h = await harness();
    try {
      await h.store.create(row());
      const ctx = h.ctx();
      await respond(ctx, row(), {
        store: h.store,
        runtime: h.runtime,
        headers: {},
        pollIntervalMs: 1,
      });
      const reader = (ctx.response.snapshot().body as ReadableStream<Uint8Array>)!.getReader();
      await reader.cancel();
      expect(h.timers.size).toBe(0);
      const ctx2 = h.ctx();
      await respond(ctx2, row(), {
        store: h.store,
        runtime: h.runtime,
        headers: {},
        pollIntervalMs: 1,
      });
      await h.store.update('run', { leaseVersion: 0 }, { status: 'completed' });
      for (let i = 0; i < 30; i++) await Promise.resolve();
      h.fire(1);
      expect(await read(ctx2)).toContain('[DONE]');
    } finally {
      await h.close();
    }
  });
  it('resumes inside an unflushed local buffer only for the same holder epoch (review M1)', async () => {
    const h = await harness();
    try {
      await h.store.create(row());
      const lease = (await claim(h.store, h.runtime, row(), 'A', 30000, 0))!;
      const log = new ChunkLog(lease, {
        flushChunks: 64,
        flushIntervalMs: 100,
        maxLogBytes: 10000,
      });
      await log.emit({ type: 'start', messageId: 'run' });
      await log.emit({ type: 'start-step' });
      const epoch = lease.row.leaseVersion;
      const open = async (last: string): Promise<string> => {
        const ctx = h.ctx('tenant', 'user', new Headers({ 'last-event-id': last }));
        await respond(ctx, lease.row, {
          store: h.store,
          runtime: h.runtime,
          headers: {},
          pollIntervalMs: 1,
          local: log,
        });
        await lease.write({ status: 'waiting' });
        for (let i = 0; i < 30; i++) await Promise.resolve();
        h.fire(1);
        const text = await read(ctx);
        await lease.write({ status: 'running' });
        return text;
      };
      const same = await open(`0.0.${epoch}`);
      expect(same).not.toContain('data-setu-replay');
      expect(same).not.toContain('"type":"start"');
      expect(same).toContain(`id: 0.1.${epoch}\n`);
      // A different holder wrote these positions: discard and replay.
      const other = await open(`0.0.${epoch + 1}`);
      expect(other).toContain('data-setu-replay');
      expect(other).toContain(`id: 0.0.${epoch}\n`);
      // Past the buffer's end.
      expect(await open(`0.5.${epoch}`)).toContain('data-setu-replay');
      lease.stop();
    } finally {
      await h.close();
    }
  });
  it('ends the stream when the run disappears and errors it on a store fault', async () => {
    const h = await harness();
    try {
      const gone = h.ctx();
      await respond(gone, row(), {
        store: h.store,
        runtime: h.runtime,
        headers: {},
        pollIntervalMs: 1,
      });
      for (let i = 0; i < 30; i++) await Promise.resolve();
      h.fire(1);
      expect(await read(gone)).toBe('data: [DONE]\n\n');
      vi.spyOn(h.store, 'chunks').mockRejectedValueOnce(new Error('store down'));
      const failing = h.ctx();
      await respond(failing, row(), {
        store: h.store,
        runtime: h.runtime,
        headers: {},
        pollIntervalMs: 1,
      });
      await expect(read(failing)).rejects.toThrow('store down');
    } finally {
      await h.close();
    }
  });
  it('never drops a queued batch when a flush lands after the row read (fix review F1)', async () => {
    const h = await harness();
    try {
      await h.store.create(row());
      const lease = (await claim(h.store, h.runtime, row(), 'A', 30000, 0))!;
      const log = new ChunkLog(lease, {
        flushChunks: 64,
        flushIntervalMs: 100,
        maxLogBytes: 10000,
      });
      await log.emit({ type: 'start', messageId: 'run' });
      await log.flush();
      const original = h.store.chunks.bind(h.store);
      vi.spyOn(h.store, 'chunks').mockImplementationOnce(async (run, from) => {
        // The holder streams on while the first committed read is in flight.
        await log.emit({ type: 'text-start', id: 't' });
        await log.flush();
        await log.emit({ type: 'text-delta', id: 't', delta: 'x' });
        return original(run, from);
      });
      const ctx = h.ctx();
      await respond(ctx, lease.row, {
        store: h.store,
        runtime: h.runtime,
        headers: {},
        pollIntervalMs: 1,
        local: log,
      });
      for (let i = 0; i < 30; i++) await Promise.resolve();
      await log.emit({ type: 'text-end', id: 't' });
      await log.flush();
      await lease.write({ status: 'waiting' });
      for (let i = 0; i < 30; i++) await Promise.resolve();
      h.fire(1);
      const text = await read(ctx);
      for (const type of ['start', 'text-start', 'text-delta', 'text-end'])
        expect(text.match(new RegExp(`"type":"${type}"`, 'g'))).toHaveLength(1);
      expect(text.indexOf('text-start')).toBeLessThan(text.indexOf('text-delta'));
      lease.stop();
    } finally {
      await h.close();
    }
  });
  it('delivers a last error once with its id on a failed run, and not after reconnecting past it', async () => {
    const h = await harness();
    try {
      await h.store.create(row({ id: 'err-last', status: 'failed' }));
      const updated = await h.store.appendChunks(row({ id: 'err-last', status: 'failed' }), {
        id: 'err-last.000000000000',
        runId: 'err-last',
        tenantId: 'tenant',
        leaseVersion: 0,
        seq: 0,
        chunks: [
          { type: 'start', messageId: 'err-last' },
          { type: 'text-start', id: 't' },
          { type: 'error', errorText: 'Agent run failed.' },
        ],
      });
      const ctx = h.ctx('tenant', 'user', new Headers({ 'last-event-id': '0.0.0' }));
      await respond(ctx, updated, {
        store: h.store,
        runtime: h.runtime,
        headers: {},
        pollIntervalMs: 1,
      });
      const text = await read(ctx);
      expect(text.match(/"type":"error"/g)).toHaveLength(1);
      expect(text).toContain('id: 0.2.0\n');
      expect(text.indexOf('"type":"error"')).toBeLessThan(text.indexOf('[DONE]'));
      const reconnected = h.ctx('tenant', 'user', new Headers({ 'last-event-id': '0.2.0' }));
      await respond(reconnected, updated, {
        store: h.store,
        runtime: h.runtime,
        headers: {},
        pollIntervalMs: 1,
      });
      const resumed = await read(reconnected);
      expect(resumed).not.toContain('"type":"error"');
      expect(resumed).toContain('[DONE]');
    } finally {
      await h.close();
    }
  });
  it('drops an error when a later positioned chunk follows it', async () => {
    const h = await harness();
    try {
      await h.store.create(row({ id: 'err-mid', status: 'failed' }));
      const updated = await h.store.appendChunks(row({ id: 'err-mid', status: 'failed' }), {
        id: 'err-mid.000000000000',
        runId: 'err-mid',
        tenantId: 'tenant',
        leaseVersion: 0,
        seq: 0,
        chunks: [
          { type: 'start', messageId: 'err-mid' },
          { type: 'error', errorText: 'Agent run failed.' },
          { type: 'text-start', id: 't' },
        ],
      });
      const ctx = h.ctx('tenant', 'user', new Headers({ 'last-event-id': '0.0.0' }));
      await respond(ctx, updated, {
        store: h.store,
        runtime: h.runtime,
        headers: {},
        pollIntervalMs: 1,
      });
      const text = await read(ctx);
      expect(text).not.toContain('"type":"error"');
      expect(text).toContain('text-start');
      expect(text).toContain('[DONE]');
    } finally {
      await h.close();
    }
  });
  it('holds a live error until the run is terminal', async () => {
    const h = await harness();
    try {
      await h.store.create(row());
      const lease = (await claim(h.store, h.runtime, row(), 'A', 30000, 0))!;
      const log = new ChunkLog(lease, {
        flushChunks: 64,
        flushIntervalMs: 100,
        maxLogBytes: 10000,
      });
      await log.emit({ type: 'start', messageId: 'run' });
      await log.emit({ type: 'error', errorText: 'Agent run failed.' });
      const epoch = lease.row.leaseVersion;
      const ctx = h.ctx();
      await respond(ctx, lease.row, {
        store: h.store,
        runtime: h.runtime,
        headers: {},
        pollIntervalMs: 1,
        local: log,
      });
      const response = collect(ctx);
      await nextTurn(0);
      expect(response.text()).toContain('"type":"start"');
      expect(response.text()).not.toContain('"type":"error"');
      await lease.write({ status: 'failed' });
      await nextTurn(0);
      h.fire(1);
      const text = await response.done;
      expect(text.match(/"type":"error"/g)).toHaveLength(1);
      expect(text).toContain(`id: 0.1.${epoch}\n`);
      expect(text.indexOf('"type":"error"')).toBeLessThan(text.indexOf('[DONE]'));
      lease.stop();
      log.closeTimer();
    } finally {
      await h.close();
    }
  });
  it('holds a replayed error until the run becomes terminal', async () => {
    const h = await harness();
    try {
      await h.store.create(row());
      await h.store.appendChunks(row(), {
        id: 'run.000000000000',
        runId: 'run',
        tenantId: 'tenant',
        leaseVersion: 0,
        seq: 0,
        chunks: [
          { type: 'start', messageId: 'run' },
          { type: 'error', errorText: 'Agent run failed.' },
        ],
      });
      const ctx = h.ctx();
      await respond(ctx, row(), {
        store: h.store,
        runtime: h.runtime,
        headers: {},
        pollIntervalMs: 1,
      });
      const response = collect(ctx);
      await nextTurn(0);
      expect(response.text()).toContain('"type":"start"');
      expect(response.text()).not.toContain('"type":"error"');
      await h.store.update('run', { leaseVersion: 0 }, { status: 'failed' });
      await nextTurn(0);
      h.fire(1);
      const text = await response.done;
      expect(text.match(/"type":"error"/g)).toHaveLength(1);
      expect(text).toContain('id: 0.1.0\n');
      expect(text.indexOf('"type":"error"')).toBeLessThan(text.indexOf('[DONE]'));
    } finally {
      await h.close();
    }
  });
  it('replays in-stream when a connected client sees a takeover rewrite its positions (fix review F3)', async () => {
    const h = await harness();
    const options = { flushChunks: 64, flushIntervalMs: 100, maxLogBytes: 10000 };
    try {
      await h.store.create(row());
      const a = (await claim(h.store, h.runtime, row(), 'A', 30000, 0))!;
      const logA = new ChunkLog(a, options);
      await logA.emit({ type: 'start', messageId: 'run' });
      await logA.flush();
      const ctx = h.ctx();
      await respond(ctx, a.row, {
        store: h.store,
        runtime: h.runtime,
        headers: {},
        pollIntervalMs: 1,
        local: logA,
      });
      await logA.emit({ type: 'text-start', id: 'a' });
      await logA.emit({ type: 'text-delta', id: 'a', delta: 'from-A' });
      for (let i = 0; i < 30; i++) await Promise.resolve();
      // A dies before flushing; B takes over and writes the same positions.
      const expired = (await h.store.update(
        'run',
        { leaseVersion: a.row.leaseVersion },
        { leaseUntil: 1 },
      ))!;
      a.stop(true);
      logA.closeTimer();
      const b = (await claim(h.store, h.runtime, expired, 'B', 30000, 0))!;
      const logB = new ChunkLog(b, options);
      await logB.restore();
      await logB.emit({ type: 'text-start', id: 'b' });
      await logB.emit({ type: 'text-delta', id: 'b', delta: 'from-B' });
      await logB.flush();
      await b.write({ status: 'waiting' });
      b.stop();
      for (let n = 0; n < 5; n++) {
        for (let i = 0; i < 30; i++) await Promise.resolve();
        h.fire(1);
      }
      const text = await read(ctx);
      const marker = text.indexOf('data-setu-replay');
      expect(marker).toBeGreaterThan(text.indexOf('from-A'));
      // After the marker: the whole stored log, B's chunks included, A's unflushed ones not.
      const after = text.slice(marker);
      expect(after).toContain('"type":"start"');
      expect(after).toContain('from-B');
      expect(after).not.toContain('from-A');
    } finally {
      await h.close();
    }
  });
});
