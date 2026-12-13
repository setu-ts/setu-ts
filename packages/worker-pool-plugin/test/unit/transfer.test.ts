/**
 * Unit tests for D10 (M149) — transferable buffers: `TaskPool` validates
 * `WorkerRunOptions.transfer` BEFORE queuing through the one shared rule
 * (`assertTransferList` in `common`, M149 I8 — its case table lives in
 * `packages/common/test/unit/transfer-list.test.ts`), dispatch posts the
 * request with the validated list (detaching the caller's buffers then, not
 * before), and `WorkerPoolService` passes the option through.
 */
import { describe, expect, it } from 'vitest';

import { WorkerBudget } from '../../src/pool/worker-budget.ts';
import { TaskPool } from '../../src/pool/task-pool.ts';
import type { TaskPoolConfig } from '../../src/pool/task-pool.ts';
import { WorkerPoolService } from '../../src/services/worker-pool-service.ts';
import { createFakeRuntime, FakeHost, FakeTimers } from '../fixtures/fakes.ts';

const SPEC = 'file:///tasks/echo.ts';

function makePool(config?: Partial<TaskPoolConfig>): {
  pool: TaskPool;
  host: FakeHost;
  timers: FakeTimers;
} {
  const host = new FakeHost(2);
  const timers = new FakeTimers();
  const runtime = createFakeRuntime(timers);
  const pool = new TaskPool(
    {
      specifier: SPEC,
      label: SPEC,
      size: config?.size ?? 2,
      maxQueue: config?.maxQueue ?? 1024,
      taskTimeoutMs: config?.taskTimeoutMs ?? 0,
      startupTimeoutMs: config?.startupTimeoutMs ?? 60_000,
      ...config,
    },
    host,
    runtime,
    new WorkerBudget(Infinity),
  );
  return { pool, host, timers };
}

/**
 * Invalid option values a JavaScript caller can actually pass. The declared
 * type is `readonly ArrayBuffer[] | undefined`; the cast is the test's way of
 * standing in for an untyped caller, exactly as `sizing.test.ts` does for
 * invalid sizing options. The return type omits `undefined` so the result can
 * sit in an option object under `exactOptionalPropertyTypes`.
 */
function invalidTransfer(value: unknown): readonly ArrayBuffer[] {
  return value as readonly ArrayBuffer[];
}

describe('TaskPool — transfer validation (D10)', () => {
  it('should refuse an invalid list through the shared rule before queueing', async () => {
    // The rule itself is common's `assertTransferList` (M149 I8) and its case
    // table lives in `packages/common/test/unit/transfer-list.test.ts`; this
    // test proves `TaskPool.run` calls it — the refusal is the shared rule's
    // RangeError built from the label `transfer` — and that a refusal spawns
    // nothing, posts nothing and arms no timer.
    const { pool, host, timers } = makePool();
    const buffer = new ArrayBuffer(4);

    await expect(
      pool.run({ n: 1 }, undefined, undefined, invalidTransfer([buffer, 'nope'])),
    ).rejects.toThrow('transfer[1] must be an ArrayBuffer');

    // "Nothing is posted" by construction: no worker was spawned, nothing
    // was queued, and no timeout was armed for a call that was never
    // admitted.
    expect(host.handles).toHaveLength(0);
    expect(host.handles.flatMap((handle) => handle.transfers)).toEqual([]);
    expect(pool.stats()).toMatchObject({ workers: 0, queued: 0, failed: 0 });
    expect(timers.armed).toBe(0);
  });

  it('should accept an empty list and dispatch with it', async () => {
    const { pool, host } = makePool();

    const promise = pool.run({ n: 1 }, undefined, undefined, []);
    host.handles[0].emitReady();
    host.handles[0].replyOk('done');

    await expect(promise).resolves.toBe('done');
    expect(host.handles[0].requests).toHaveLength(1);
    expect(host.handles[0].transfers[0]).toEqual([]);
  });
});

describe('TaskPool — transfer at dispatch (D10)', () => {
  it('should post the transfer list at dispatch, detaching the buffers then and not before', async () => {
    const { pool, host } = makePool({ size: 1 });

    // Warm the single slot so the transfer call queues behind it.
    const first = pool.run('first');
    host.handles[0].emitReady();
    expect(host.handles[0].requests).toHaveLength(1);

    const buffer = new ArrayBuffer(16);
    new Uint8Array(buffer).fill(3);
    const second = pool.run('second', undefined, undefined, [buffer]);

    // Queued: the call was never posted, so the buffer is still the caller's.
    expect(buffer.byteLength).toBe(16);
    expect(buffer.detached).toBe(false);
    expect(host.handles[0].requests).toHaveLength(1);

    // The reply frees the slot; the drain dispatches the transfer call.
    host.handles[0].replyOk('r1');
    expect(host.handles[0].requests).toHaveLength(2);
    expect(host.handles[0].transfers[0]).toBeUndefined();
    expect(host.handles[0].transfers[1]).toEqual([buffer]);

    // Dispatched: the fake host detached the listed buffer exactly as a real
    // `postMessage` transferList does.
    expect(buffer.byteLength).toBe(0);
    expect(buffer.detached).toBe(true);

    host.handles[0].replyOk('r2');
    await expect(first).resolves.toBe('r1');
    await expect(second).resolves.toBe('r2');
  });

  it('should keep the buffers usable when a queued call is aborted', async () => {
    const { pool, host } = makePool({ size: 1 });
    const first = pool.run('first');
    host.handles[0].emitReady();

    const buffer = new ArrayBuffer(16);
    const controller = new AbortController();
    const reason = new Error('caller withdrew');
    const second = pool.run('second', undefined, controller.signal, [buffer]);

    controller.abort(reason);

    await expect(second).rejects.toBe(reason);
    expect(buffer.byteLength).toBe(16);
    expect(buffer.detached).toBe(false);
    // Only the warm-up call was ever posted, and it carried no transfer list.
    expect(host.handles[0].transfers).toEqual([undefined]);

    host.handles[0].replyOk('r1');
    await expect(first).resolves.toBe('r1');
  });

  it('should keep the buffers usable when a queued call times out', async () => {
    const { pool, host, timers } = makePool({ size: 1 });
    const first = pool.run('first');
    host.handles[0].emitReady();

    const buffer = new ArrayBuffer(16);
    const second = pool.run('second', 50, undefined, [buffer]);

    timers.fire(50);

    await expect(second).rejects.toThrow('timed out after 50ms');
    expect(buffer.byteLength).toBe(16);
    expect(buffer.detached).toBe(false);
    expect(host.handles[0].transfers).toEqual([undefined]);

    host.handles[0].replyOk('r1');
    await expect(first).resolves.toBe('r1');
  });

  it('should settle the caller when the worker errors after a transfer dispatch', async () => {
    const { pool, host } = makePool({ size: 1 });
    const buffer = new ArrayBuffer(16);
    const promise = pool.run('task', undefined, undefined, [buffer]);
    host.handles[0].emitReady();
    // Dispatched: the buffer is already gone from the caller.
    expect(buffer.detached).toBe(true);

    host.handles[0].emitWorkerError(new Error('worker exploded'));

    // The defect this guards: a worker that dies mid-task must not leave the
    // caller's promise pending.
    await expect(promise).rejects.toThrow('worker exploded');
  });

  it('should settle the caller when the worker exits after a transfer dispatch', async () => {
    // An exit-reporting host (Node/Bun): the pool registers `onExit` only
    // there, and a thread that ends raises nothing else.
    const host = new FakeHost(1, undefined, true);
    const pool = new TaskPool(
      {
        specifier: SPEC,
        label: SPEC,
        size: 1,
        maxQueue: 1024,
        taskTimeoutMs: 0,
        startupTimeoutMs: 60_000,
      },
      host,
      createFakeRuntime(new FakeTimers()),
      new WorkerBudget(Infinity),
    );
    const buffer = new ArrayBuffer(16);
    const promise = pool.run('task', undefined, undefined, [buffer]);
    host.handles[0].emitReady();
    expect(buffer.detached).toBe(true);

    host.handles[0].emitExit(1);

    // The defect this guards: a worker that dies mid-task must not leave the
    // caller's promise pending.
    await expect(promise).rejects.toThrow('exited while its task was in flight');
  });

  it('should not leak the slot when the post throws with a transfer list', async () => {
    const poison = '__poison__';
    const host = new FakeHost(1, (request) => {
      if (request.input === poison) {
        // This fake models Node and Bun. Deno can detach buffers before
        // reporting a clone error.
        throw new DOMException(`${poison} could not be cloned.`, 'DataCloneError');
      }
    });
    const timers = new FakeTimers();
    const pool = new TaskPool(
      {
        specifier: SPEC,
        label: SPEC,
        size: 1,
        maxQueue: 1024,
        taskTimeoutMs: 0,
        startupTimeoutMs: 60_000,
      },
      host,
      createFakeRuntime(timers),
      new WorkerBudget(Infinity),
    );

    // Warm the slot so the poison task dispatches from the queue drain — the
    // path where an uncaught throw killed the host process (X8-2).
    const warm = pool.run('good');
    host.handles[0].emitReady();

    const buffer = new ArrayBuffer(16);
    const poisoned = pool.run(poison, undefined, undefined, [buffer]);
    host.handles[0].replyOk('warm-result');

    await expect(warm).resolves.toBe('warm-result');
    await expect(poisoned).rejects.toThrow('could not be cloned');

    // The refusal moved nothing and freed the slot: the same worker takes the
    // next task, and the caller's buffer is still usable.
    expect(buffer.byteLength).toBe(16);
    expect(buffer.detached).toBe(false);
    expect(host.handles).toHaveLength(1);
    expect(host.handles[0].terminated).toBe(false);

    const next = pool.run('also-good');
    host.handles[0].replyOk('next-result');
    await expect(next).resolves.toBe('next-result');
  });
});

describe('WorkerPoolService — transfer (D10)', () => {
  it('should pass options.transfer through to the host post and detach at dispatch', async () => {
    const host = new FakeHost(1);
    const service = new WorkerPoolService(
      { host, taskTimeoutMs: 0 },
      createFakeRuntime(new FakeTimers()),
    );
    const buffer = new ArrayBuffer(8);

    const promise = service.run(SPEC, { n: 1 }, { transfer: [buffer] });
    host.handles[0].emitReady();
    host.handles[0].replyOk('done');

    await expect(promise).resolves.toBe('done');
    expect(host.handles[0].transfers[0]).toEqual([buffer]);
    expect(buffer.detached).toBe(true);
    await service.shutdown();
  });

  it('should reject an invalid transfer with RangeError and spawn nothing', async () => {
    const host = new FakeHost(1);
    const service = new WorkerPoolService(
      { host, taskTimeoutMs: 0 },
      createFakeRuntime(new FakeTimers()),
    );

    await expect(
      service.run(SPEC, { n: 1 }, { transfer: invalidTransfer('nope') }),
    ).rejects.toThrow(RangeError);

    // The pool is created lazily before the pool validates the list, so a
    // refused call may leave an EMPTY pool entry behind — but nothing was
    // ever spawned or posted for it.
    expect(host.handles).toHaveLength(0);
    expect(service.stats().every((pool) => pool.workers === 0 && pool.queued === 0)).toBe(true);
    await service.shutdown();
  });

  it('should turn a throwing transfer getter into a rejection, not a synchronous throw', async () => {
    const host = new FakeHost(1);
    const service = new WorkerPoolService(
      { host, taskTimeoutMs: 0 },
      createFakeRuntime(new FakeTimers()),
    );
    const options = {
      get transfer(): ArrayBuffer[] {
        throw new Error('getter exploded');
      },
    };

    await expect(service.run(SPEC, { n: 1 }, options)).rejects.toThrow('getter exploded');
    expect(host.handles).toHaveLength(0);
    await service.shutdown();
  });
});
