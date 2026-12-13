/**
 * Plan M149 R1 — the processor's resolved value survives the ingress
 * behaviour chain, and a short-circuit yields no result.
 */
import { describe, expect, it, vi } from 'vitest';
import type { IIngressBehavior, IJob, IngressContext, JobProgress } from '@setu-ts/common';

import { withIngressBehaviors } from '../../src/processors/job-processor.ts';
import { MemoryQueue } from '../../src/adapters/memory-queue.ts';
import { QueueService } from '../../src/services/queue-service.ts';
import { FakeRuntimeServices } from '../fixtures/fake-runtime.ts';

/** An IJob literal with the members 0.14.0 made required. */
function makeJob(): IJob<{ n: number }> {
  return {
    id: 'j-1',
    name: 'resize',
    data: { n: 1 },
    attempts: 1,
    signal: new AbortController().signal,
    updateProgress: (_progress: JobProgress) => Promise.resolve(),
  };
}

describe('the result across the behaviour chain (plan M149 R1)', () => {
  it("a result survives a configured behaviour: the terminal's value reaches the caller", async () => {
    const observed: IngressContext[] = [];
    const behavior: IIngressBehavior = {
      handle: (ctx, next) => {
        observed.push(ctx);
        return next();
      },
    };
    const processor = vi.fn(() => Promise.resolve({ width: 640 }));
    const wrapped = withIngressBehaviors(processor, [behavior]);

    await expect(wrapped(makeJob())).resolves.toEqual({ width: 640 });
    expect(observed).toHaveLength(1);
    expect(processor).toHaveBeenCalledTimes(1);
  });

  it('a behaviour that short-circuits yields NO result, even though it returned one', async () => {
    // The behaviour's own return value must never masquerade as the
    // processor's result: the terminal never ran, so there is none.
    const shortCircuit: IIngressBehavior = {
      handle: () => Promise.resolve(undefined),
    };
    const processor = vi.fn(() => Promise.resolve('the processor value'));
    const wrapped = withIngressBehaviors(processor, [shortCircuit]);

    await expect(wrapped(makeJob())).resolves.toBeUndefined();
    expect(processor).not.toHaveBeenCalled();
  });

  it('an empty behaviour list dispatches directly, returning the value', () => {
    const processor = vi.fn(() => 'sync value');
    const wrapped = withIngressBehaviors(processor, []);
    // The zero-configuration dispatch is a direct invocation, so a
    // synchronously returned value comes back synchronously.
    expect(wrapped(makeJob())).toBe('sync value');
  });

  it('the QueueService record keeps the value that crossed a behaviour', async () => {
    const runtime = new FakeRuntimeServices(1_000);
    const adapter = new MemoryQueue({ now: () => runtime.now() });
    const behavior: IIngressBehavior = {
      handle: (_ctx, next) => next(),
    };
    const onCompleted = vi.fn();
    const service = new QueueService(adapter, runtime, { pollIntervalMs: 100 });
    service.process(
      'resize',
      withIngressBehaviors(() => Promise.resolve({ kept: true }), [behavior]),
      { onCompleted },
    );
    await service.connect();
    const id = await service.add('resize', {});
    await runtime.advanceMs(200);

    expect(onCompleted.mock.calls[0]![1]).toEqual({ kept: true });
    expect((await service.getJob('resize', id))?.result).toEqual({ kept: true });
    await service.disconnect();
  });

  it('a short-circuit through the service stores nothing and completes the job', async () => {
    const runtime = new FakeRuntimeServices(1_000);
    const adapter = new MemoryQueue({ now: () => runtime.now() });
    const shortCircuit: IIngressBehavior = { handle: () => Promise.resolve() };
    const onCompleted = vi.fn();
    const service = new QueueService(adapter, runtime, { pollIntervalMs: 100 });
    service.process(
      'resize',
      withIngressBehaviors(() => Promise.resolve('never'), [shortCircuit]),
      { onCompleted },
    );
    await service.connect();
    const id = await service.add('resize', {});
    await runtime.advanceMs(200);

    expect(onCompleted.mock.calls[0]![1]).toBeUndefined();
    const record = await service.getJob('resize', id);
    expect(record?.state).toBe('completed');
    expect(record?.result).toBeUndefined();
    await service.disconnect();
  });
});
