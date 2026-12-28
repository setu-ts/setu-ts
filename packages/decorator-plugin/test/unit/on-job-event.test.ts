/**
 * Plan M149 D3 — the `@OnJobEvent` decorator: what it records, and everything
 * `start()` refuses.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import type { Constructor, IJob, IQueue, JobProgress, ProcessOptions } from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';

import { OnJobEvent, Processor } from '../../src/decorators/ingress.ts';
import { metadataStore } from '../../src/metadata/metadata-store.ts';
import { createFakeContext } from '../fixtures/fake-context.ts';
import { DecoratorPlugin } from '../../src/plugin/decorator-plugin.ts';

function queueDouble(): IQueue & {
  registered: Array<{ name: string; options: ProcessOptions | undefined }>;
} {
  const registered: Array<{ name: string; options: ProcessOptions | undefined }> = [];
  return {
    registered,
    add: () => Promise.resolve('job-id'),
    addRecurring: async () => {},
    removeRecurring: () => Promise.resolve(false),
    listRecurring: () => Promise.resolve([]),
    process(
      name: string,
      _processor: (job: IJob<never>) => unknown,
      options?: ProcessOptions,
    ): void {
      registered.push({ name, options });
    },
    getJob: () => Promise.resolve(null),
  };
}

/** Applies a method-only decorator at CLASS level, the way a JS caller would. */
function applyAtClassLevel(decorator: ReturnType<typeof OnJobEvent>, target: Constructor): void {
  // The standard runtime installs one metadata carrier per class; the
  // decorator's deferred write drains from THAT carrier.
  const carrier = (target as unknown as Record<PropertyKey, unknown>)[
    Symbol.for('Symbol.metadata')
  ] as Record<PropertyKey, unknown>;
  decorator(target, {
    kind: 'class',
    name: target.name,
    metadata: carrier,
    addInitializer: () => {},
  } as never);
}

beforeEach(() => {
  metadataStore.clear();
});

describe('the @OnJobEvent decorator (plan M149 D3)', () => {
  it('records the event, the handler and the optional job name', () => {
    class Emails {
      @Processor('send-email')
      send(): void {}

      @OnJobEvent('completed')
      done(): void {}

      @OnJobEvent('failed', 'send-email')
      failed(): void {}
    }
    void Emails;

    const entries = metadataStore.getIngress(Emails);
    const events = entries.filter((entry) => entry.kind === 'job-event');
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ handler: 'done', event: 'completed', method: true });
    expect('jobName' in events[0]!).toBe(false);
    expect(events[1]).toMatchObject({
      handler: 'failed',
      event: 'failed',
      method: true,
      jobName: 'send-email',
    });
  });

  it('repeated decorators merge every entry, not just the first', () => {
    class Emails {
      @Processor('send-email')
      send(): void {}

      @OnJobEvent('completed')
      first(): void {}

      @OnJobEvent('progress')
      second(): void {}
    }
    void Emails;

    const events = metadataStore.getIngress(Emails).filter((entry) => entry.kind === 'job-event');
    expect(events.map((e) => (e as { handler: string }).handler).sort()).toEqual([
      'first',
      'second',
    ]);
  });

  it('maps the decorator onto the SAME ProcessOptions callback queue.process receives', async () => {
    const calls: string[] = [];
    class Emails {
      @Processor('send-email')
      send(): void {}

      @OnJobEvent('completed')
      done(): void {
        calls.push('completed');
      }
    }
    const queue = queueDouble();
    const { ctx, lifecycleHooks } = createFakeContext();
    ctx.services.register(CAPABILITIES.QUEUE, queue);
    const plugin = DecoratorPlugin({ ingress: [Emails] });
    await plugin.register(ctx);
    const init = lifecycleHooks.find((hook) => hook.phase === 'onInit');
    await init?.fn();

    const registration = queue.registered[0]!;
    expect(registration.name).toBe('send-email');
    expect(registration.options?.onCompleted).toBeTypeOf('function');

    // The mapped callback invokes the decorated method, on the instance the
    // plugin built.
    const job = {
      id: 'j1',
      name: 'send-email',
      data: {},
      attempts: 1,
      signal: new AbortController().signal,
      updateProgress: (_p: JobProgress) => Promise.resolve(),
    } as IJob;
    await registration.options?.onCompleted?.(job, { ok: true });
    expect(calls).toEqual(['completed']);
  });
});

describe('the @OnJobEvent startup refusals', () => {
  async function refuse(plugin: ReturnType<typeof DecoratorPlugin>): Promise<Error> {
    const { ctx, lifecycleHooks } = createFakeContext();
    ctx.services.register(CAPABILITIES.QUEUE, queueDouble());
    await plugin.register(ctx);
    const init = lifecycleHooks.find((hook) => hook.phase === 'onInit');
    try {
      await init?.fn();
    } catch (error) {
      return error as Error;
    }
    throw new Error('expected the registration to refuse');
  }

  it('refuses @OnJobEvent on a class without @Processor', async () => {
    class NotAProcessor {
      @OnJobEvent('completed')
      done(): void {}
    }
    const error = await refuse(DecoratorPlugin({ ingress: [NotAProcessor] }));
    expect(error.message).toContain('NotAProcessor.done');
    expect(error.message).toContain('no @Processor');
  });

  it('refuses two methods for the same event and job name', async () => {
    class Emails {
      @Processor('send-email')
      send(): void {}

      @OnJobEvent('completed')
      first(): void {}

      @OnJobEvent('completed')
      second(): void {}
    }
    const error = await refuse(DecoratorPlugin({ ingress: [Emails] }));
    expect(error.message).toContain('two @OnJobEvent');
    expect(error.message).toContain('first');
    expect(error.message).toContain('second');
  });

  it('refuses an unnamed handler on a class with several processors', async () => {
    class Emails {
      @Processor('a')
      a(): void {}

      @Processor('b')
      b(): void {}

      @OnJobEvent('completed')
      done(): void {}
    }
    const error = await refuse(DecoratorPlugin({ ingress: [Emails] }));
    expect(error.message).toContain('Emails.done');
    expect(error.message).toContain('without a job name');
  });

  it('refuses a handler for a name no processor registers', async () => {
    class Emails {
      @Processor('send-email')
      send(): void {}

      @OnJobEvent('completed', 'other-job')
      done(): void {}
    }
    const error = await refuse(DecoratorPlugin({ ingress: [Emails] }));
    expect(error.message).toContain('Emails.done');
    expect(error.message).toContain('other-job');
    expect(error.message).toContain('no @Processor in the class registers');
  });

  it('refuses a handler beside the explicit option for the same event', async () => {
    class Emails {
      @Processor('send-email', { onCompleted: () => {} })
      send(): void {}

      @OnJobEvent('completed')
      done(): void {}
    }
    const error = await refuse(DecoratorPlugin({ ingress: [Emails] }));
    expect(error.message).toContain('Emails.send');
    expect(error.message).toContain('Emails.done');
    expect(error.message).toContain('Use one of the two');
  });

  it('refuses an @OnJobEvent applied at class level', async () => {
    class Emails {
      @Processor('send-email')
      send(): void {}
    }
    applyAtClassLevel(OnJobEvent('completed'), Emails);
    const error = await refuse(DecoratorPlugin({ ingress: [Emails] }));
    expect(error.message).toContain('Emails.Emails');
    expect(error.message).toContain('class level');
  });
});
