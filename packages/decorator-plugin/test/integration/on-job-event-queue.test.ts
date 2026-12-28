/**
 * Plan M149 D3 — the decorator and the function form reach ONE
 * implementation: `queue.process(...)` receives the same `ProcessOptions`
 * shape and the callbacks observe the same calls, whichever form declared
 * them.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IJob, IQueue, JobProcessor, JobProgress, ProcessOptions } from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';

import { OnJobEvent, Processor, UseIngressBehaviors } from '../../src/decorators/ingress.ts';
import { metadataStore } from '../../src/metadata/metadata-store.ts';
import { DecoratorPlugin } from '../../src/plugin/decorator-plugin.ts';
import { createFakeContext } from '../fixtures/fake-context.ts';

/** A recording queue: it stores each registration and can replay a delivery. */
function recordingQueue(): IQueue & {
  readonly registrations: Array<{
    name: string;
    processor: (job: IJob) => unknown;
    options: ProcessOptions | undefined;
  }>;
  deliver(name: string, job: IJob): Promise<unknown>;
} {
  const registrations: Array<{
    name: string;
    processor: (job: IJob) => unknown;
    options: ProcessOptions | undefined;
  }> = [];
  const queue: IQueue = {
    add: () => Promise.resolve('job-id'),
    addRecurring: async () => {},
    removeRecurring: () => Promise.resolve(false),
    listRecurring: () => Promise.resolve([]),
    getJob: () => Promise.resolve(null),
    process(name: string, processor: JobProcessor<never>, options?: ProcessOptions): void {
      registrations.push({
        name,
        processor: processor as (job: IJob) => unknown,
        options,
      });
    },
  };
  return {
    ...queue,
    registrations,
    async deliver(name: string, job: IJob) {
      const registration = registrations.find((r) => r.name === name)!;
      return await registration.processor(job);
    },
  };
}

/** An IJob double with the members 0.14.0 made required. */
function jobDouble(): IJob<{ n: number }> {
  return {
    id: 'j-9',
    name: 'resize',
    data: { n: 1 },
    attempts: 2,
    signal: new AbortController().signal,
    updateProgress: (_progress: JobProgress) => Promise.resolve(),
  };
}

beforeEach(() => {
  metadataStore.clear();
});

describe('the decorator and queue.process reach one implementation (plan M149 D3)', () => {
  it('the decorator form and the function form register identical ProcessOptions shapes and observe identical calls', async () => {
    // The NON-DEFAULT options both forms share (plan D3: "the same non-default
    // options").
    const shared: ProcessOptions = { concurrency: 3, timeoutMs: 1_000 };

    // Form 1: the decorator.
    const decoratorCalls: string[] = [];
    class Decorated {
      @Processor('resize', shared)
      run(job: IJob<{ n: number }>): { doubled: number } {
        return { doubled: job.data.n * 2 };
      }

      @OnJobEvent('completed')
      done(): void {
        decoratorCalls.push('completed');
      }

      @OnJobEvent('progress')
      step(): void {
        decoratorCalls.push('progress');
      }

      @OnJobEvent('failed')
      dead(): void {
        decoratorCalls.push('failed');
      }
    }
    const decoratorQueue = recordingQueue();
    {
      const { ctx, lifecycleHooks } = createFakeContext();
      ctx.services.register(CAPABILITIES.QUEUE, decoratorQueue);
      const plugin = DecoratorPlugin({ ingress: [Decorated] });
      await plugin.register(ctx);
      await lifecycleHooks.find((hook) => hook.phase === 'onInit')?.fn();
    }

    // Form 2: the same shape through queue.process with explicit callbacks.
    const functionCalls: string[] = [];
    const functionQueue = recordingQueue();
    functionQueue.process('resize', (job: IJob<{ n: number }>) => ({ doubled: job.data.n * 2 }), {
      ...shared,
      onCompleted: () => {
        functionCalls.push('completed');
      },
      onProgress: () => {
        functionCalls.push('progress');
      },
      onFailed: () => {
        functionCalls.push('failed');
      },
    });

    // The registrations carry the same declared options.
    const fromDecorator = decoratorQueue.registrations[0]!;
    const fromFunction = functionQueue.registrations[0]!;
    expect(fromDecorator.name).toBe(fromFunction.name);
    expect(fromDecorator.options?.concurrency).toBe(fromFunction.options?.concurrency);
    expect(fromDecorator.options?.timeoutMs).toBe(fromFunction.options?.timeoutMs);
    expect(Object.keys(fromDecorator.options ?? {}).sort()).toEqual(
      Object.keys(fromFunction.options ?? {}).sort(),
    );

    // Driven the same way, the callbacks observe identical calls, and the
    // processor's result crosses both paths identically.
    const job = jobDouble();
    const decoratorResult = await decoratorQueue.deliver('resize', job);
    const functionResult = await functionQueue.deliver('resize', job);
    expect(decoratorResult).toEqual({ doubled: 2 });
    expect(functionResult).toEqual(decoratorResult);

    const options = fromDecorator.options!;
    await options.onCompleted?.(job, decoratorResult);
    await options.onProgress?.(job, 50);
    await options.onFailed?.(job, new Error('boom'));
    expect(decoratorCalls).toEqual(['completed', 'progress', 'failed']);

    const functionOptions = fromFunction.options!;
    await functionOptions.onCompleted?.(job, decoratorResult);
    await functionOptions.onProgress?.(job, 50);
    await functionOptions.onFailed?.(job, new Error('boom'));
    expect(functionCalls).toEqual(decoratorCalls);
  });

  it("the decorated processor's resolved value is the result the queue receives", async () => {
    class Decorated {
      @Processor('resize')
      run(job: IJob<{ n: number }>): { doubled: number } {
        return { doubled: job.data.n * 2 };
      }
    }
    const queue = recordingQueue();
    const { ctx, lifecycleHooks } = createFakeContext();
    ctx.services.register(CAPABILITIES.QUEUE, queue);
    const plugin = DecoratorPlugin({ ingress: [Decorated] });
    await plugin.register(ctx);
    await lifecycleHooks.find((hook) => hook.phase === 'onInit')?.fn();

    // The wrapper returns the method's value (plan M149 R1).
    await expect(queue.deliver('resize', jobDouble())).resolves.toEqual({ doubled: 2 });
  });
});

describe('a processor method that also observes its own job event', () => {
  it('keeps its ingress behaviours whichever decorator is written first', async () => {
    const phases: string[] = [];
    class Decorated {
      // Decorators apply bottom-up, so the job-event entry is recorded
      // before the queue entry: the processor must still be the primary.
      @UseIngressBehaviors({
        handle: async (_ctx, next) => {
          phases.push('behavior');
          await next();
        },
      })
      @Processor('resize')
      @OnJobEvent('completed')
      run(): void {
        phases.push('handler');
      }
    }
    const queue = recordingQueue();
    const { ctx, lifecycleHooks } = createFakeContext();
    ctx.services.register(CAPABILITIES.QUEUE, queue);
    const plugin = DecoratorPlugin({ ingress: [Decorated] });
    await plugin.register(ctx);
    await lifecycleHooks.find((hook) => hook.phase === 'onInit')?.fn();

    await queue.deliver('resize', jobDouble());
    expect(phases).toEqual(['behavior', 'handler']);
  });
});

describe('a throwing handler is swallowed by the queue, not the decorator', () => {
  it('the mapped callback leaves the throw to the ProcessOptions contract', async () => {
    const onCompleted = vi.fn();
    class Decorated {
      @Processor('resize')
      run(): void {}

      @OnJobEvent('completed')
      boom(): void {
        throw new Error('handler canary');
      }
    }
    const queue = recordingQueue();
    const { ctx, lifecycleHooks } = createFakeContext();
    ctx.services.register(CAPABILITIES.QUEUE, queue);
    const plugin = DecoratorPlugin({ ingress: [Decorated] });
    await plugin.register(ctx);
    await lifecycleHooks.find((hook) => hook.phase === 'onInit')?.fn();

    const options = queue.registrations[0]!.options!;
    // The decorator maps the handler verbatim; the queue's own guard is what
    // swallows the throw (covered in queue-plugin's lifecycle-handlers).
    await expect(options.onCompleted?.(jobDouble(), 'r')).rejects.toThrow('handler canary');
    expect(onCompleted).not.toHaveBeenCalled();
  });
});
