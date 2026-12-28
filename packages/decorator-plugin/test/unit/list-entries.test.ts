/**
 * The entries `@UseIngressBehaviors` and `@UsePipelineBehaviors` receive are
 * checked when the decorator is called, with a message naming the decorator
 * and the entry's declared index; a `@UseIngressBehaviors` factory's result is
 * checked in `resolveBehaviors`, right after it is resolved, with the class
 * and method named beside it. An entry that can never work therefore refuses
 * at the declaration itself or stops the start — never the first delivery.
 * Every configuration that works keeps working, driven through a real kernel
 * application.
 *
 * @module
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { QueuePlugin } from '@setu-ts/queue-plugin';
import { CqrsPlugin } from '@setu-ts/cqrs-plugin';
import { CAPABILITIES } from '@setu-ts/common';
import type {
  CqrsRequest,
  ICommandBus,
  IngressContext,
  IPipelineBehavior,
  IQueue,
} from '@setu-ts/common';

import {
  CommandHandler,
  Processor,
  UseIngressBehaviors,
  UsePipelineBehaviors,
} from '../../src/index.ts';
import { DecoratorPlugin } from '../../src/plugin/decorator-plugin.ts';
import { metadataStore } from '../../src/metadata/metadata-store.ts';

/**
 * The wrong declared entries both decorators refuse, with the decorator and
 * index the refusal must name.
 */
const wrongEntries: readonly {
  readonly label: string;
  readonly make: () => unknown;
  readonly ingressNamed: string;
  readonly pipelineNamed: string;
}[] = [
  {
    label: 'a promise',
    make: () => Promise.resolve(),
    ingressNamed: '@UseIngressBehaviors[0]',
    pipelineNamed: '@UsePipelineBehaviors[0]',
  },
  {
    label: '{}',
    make: () => ({}),
    ingressNamed: '@UseIngressBehaviors[0].handle',
    pipelineNamed: '@UsePipelineBehaviors[0].handle',
  },
  {
    label: 'text',
    make: () => 'nope',
    ingressNamed: '@UseIngressBehaviors[0]',
    pipelineNamed: '@UsePipelineBehaviors[0]',
  },
  {
    label: 'a number',
    make: () => 42,
    ingressNamed: '@UseIngressBehaviors[0]',
    pipelineNamed: '@UsePipelineBehaviors[0]',
  },
  {
    label: 'null',
    make: () => null,
    ingressNamed: '@UseIngressBehaviors[0]',
    pipelineNamed: '@UsePipelineBehaviors[0]',
  },
];

/** The wrong factory results `@UseIngressBehaviors` refuses at start(). */
const wrongFactoryResults: readonly { readonly label: string; readonly make: () => unknown }[] = [
  { label: '{}', make: () => ({}) },
  { label: 'null', make: () => null },
  { label: 'a function without handle', make: () => () => undefined },
  { label: 'a promise', make: () => Promise.resolve() },
];

/** Asserts the build refuses with a message naming `expected`. */
function refusedAtBuild(build: () => unknown, expected: string): void {
  expect(build).toThrow(expected);
}

/** Waits until `predicate` holds, so an async delivery is observed, not raced. */
async function until(predicate: () => boolean, description: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${description}.`);
}

describe('@UseIngressBehaviors and @UsePipelineBehaviors entries', () => {
  beforeEach(() => {
    metadataStore.clear();
  });

  it.each(wrongEntries)(
    'refuses a @UseIngressBehaviors entry that is $label when the decorator is applied, naming $ingressNamed',
    ({ make, ingressNamed }) => {
      refusedAtBuild(() => {
        const value = make();
        class Holder {
          @UseIngressBehaviors(value as never)
          run(): void {}
        }
        return Holder;
      }, ingressNamed);
    },
  );

  it.each(wrongEntries)(
    'refuses a @UsePipelineBehaviors entry that is $label when the decorator is applied, naming $pipelineNamed',
    ({ make, pipelineNamed }) => {
      refusedAtBuild(() => {
        const value = make();
        class Holder {
          @UsePipelineBehaviors(value as never)
          run(): void {}
        }
        return Holder;
      }, pipelineNamed);
    },
  );

  it('refuses a @UsePipelineBehaviors entry that is a function without a handle method, which could never run', () => {
    refusedAtBuild(() => {
      class Holder {
        @UsePipelineBehaviors(((): unknown => undefined) as never)
        run(): void {}
      }
      return Holder;
    }, '@UsePipelineBehaviors[0].handle');
  });

  it.each(wrongFactoryResults)(
    'refuses a @UseIngressBehaviors factory whose result is $label at start(), naming the class, method and entry',
    async ({ make }) => {
      const result = make();
      class Jobs {
        @Processor('entry-job')
        @UseIngressBehaviors(() => result as never)
        process(): void {}
      }
      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          QueuePlugin({ adapter: 'memory', pollIntervalMs: 5 }),
          DecoratorPlugin({ ingress: [Jobs] }),
        ],
      });
      try {
        // The refusal is `start()`'s own, so this application never serves.
        await expect(app.start()).rejects.toThrow('Jobs.process (@UseIngressBehaviors[0])');
      } finally {
        await app.stop();
      }
    },
  );
});

describe('decorator entries that keep working', () => {
  beforeEach(() => {
    metadataStore.clear();
  });

  it('runs a function with a handle method that a @UseIngressBehaviors factory returned', async () => {
    const order: string[] = [];
    const callable = Object.assign((): void => {}, {
      handle: (_ctx: IngressContext, next: () => Promise<void>): Promise<void> => {
        order.push('callable');
        return next();
      },
    });
    class Jobs {
      @Processor('callable-job')
      @UseIngressBehaviors(() => callable)
      process(): void {
        order.push('job');
      }
    }
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        QueuePlugin({ adapter: 'memory', pollIntervalMs: 5 }),
        DecoratorPlugin({ ingress: [Jobs] }),
      ],
    });
    await app.start();
    try {
      await app.services.get<IQueue>(CAPABILITIES.QUEUE).add('callable-job', {});
      await until(() => order.length === 2, 'the job');
      expect(order).toEqual(['callable', 'job']);
    } finally {
      await app.stop();
    }
  });

  it('runs a @UsePipelineBehaviors list of a class instance using this and a function that carries handle, in declared order', async () => {
    const order: string[] = [];
    class Stamped implements IPipelineBehavior {
      readonly #stamp: string;
      constructor(stamp: string) {
        this.#stamp = stamp;
      }
      handle(_request: CqrsRequest, next: () => Promise<unknown>): unknown {
        order.push(this.#stamp);
        return next();
      }
    }
    // A function that itself carries a `handle` method is used as it is.
    const callable = Object.assign((): void => {}, {
      handle: (_request: CqrsRequest, next: () => Promise<unknown>): unknown => {
        order.push('callable');
        return next();
      },
    });

    class Requests {
      @CommandHandler('work')
      @UsePipelineBehaviors(new Stamped('instance'), callable)
      command(): string {
        order.push('command');
        return 'done';
      }
    }

    const app = createApplication({
      plugins: [RuntimePlugin(), CqrsPlugin(), DecoratorPlugin({ ingress: [Requests] })],
    });
    await app.start();
    try {
      const commands = app.services.get<ICommandBus>(CAPABILITIES.COMMAND_BUS);
      await expect(commands.execute({ type: 'work', data: {} })).resolves.toBe('done');
      expect(order).toEqual(['instance', 'callable', 'command']);
    } finally {
      await app.stop();
    }
  });

  it('runs a @UseIngressBehaviors list of a factory and a plain object in declared order, and an empty one changes nothing', async () => {
    const order: string[] = [];
    class Jobs {
      @Processor('ingress-job')
      @UseIngressBehaviors(
        // The factory entry, declared first.
        () => ({
          handle: (_ctx: unknown, next: () => Promise<void>): Promise<void> => {
            order.push('factory');
            return next();
          },
        }),
        // The plain object entry, declared second.
        {
          handle: (_ctx: unknown, next: () => Promise<void>): Promise<void> => {
            order.push('plain');
            return next();
          },
        },
      )
      process(): void {
        order.push('handler');
      }

      @Processor('bare-job')
      @UseIngressBehaviors()
      bare(): void {
        order.push('bare-handler');
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        QueuePlugin({ adapter: 'memory', pollIntervalMs: 5 }),
        DecoratorPlugin({ ingress: [Jobs] }),
      ],
    });
    await app.start();
    try {
      const queue = app.services.get<IQueue>(CAPABILITIES.QUEUE);
      await queue.add('ingress-job', {});
      await until(() => order.includes('handler'), 'the decorated processor');
      expect(order).toEqual(['factory', 'plain', 'handler']);
      await queue.add('bare-job', {});
      await until(() => order.includes('bare-handler'), 'the bare processor');
      expect(order).toEqual(['factory', 'plain', 'handler', 'bare-handler']);
    } finally {
      await app.stop();
    }
  });
});
