/**
 * The list entries `CqrsPlugin` receives — `behaviors`, `commandHandlers` and
 * `queryHandlers` — are checked when the plugin is created, before anything is
 * registered, and a factory entry's result is checked right after it is
 * resolved at `onInit`, so an entry that can never work stops the start with a
 * message naming the option and the entry's declared index. Every
 * configuration that works keeps working, driven through a real kernel
 * application and the bus itself.
 *
 * @module
 */
import { describe, expect, it, vi } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { CAPABILITIES } from '@setu-ts/common';
import type {
  CqrsCommand,
  ICommandBus,
  IPipelineBehavior,
  IPlugin,
  TimerHandle,
} from '@setu-ts/common';

import { CqrsPlugin } from '../../src/plugin/cqrs-plugin.ts';
import type { CqrsPluginOptions } from '../../src/interfaces/index.ts';

/** Fake runtime plugin so the kernel's mandatory `runtime` capability is present. */
function fakeRuntimePlugin(): IPlugin {
  return {
    name: 'fake-runtime',
    version: '1.0.0',
    provides: [CAPABILITIES.RUNTIME],
    register(ctx) {
      const runtime = {
        platform: () => 'node' as const,
        version: () => 'test',
        now: () => 0,
        hrtime: () => 0,
        setTimeout: (fn: () => void, ms: number) => {
          const id = globalThis.setTimeout(fn, ms);
          return { id } as TimerHandle;
        },
        clearTimeout: (handle: TimerHandle) =>
          globalThis.clearTimeout((handle as { id: number }).id),
        setInterval: (fn: () => void, ms: number) => {
          const id = globalThis.setInterval(fn, ms);
          return { id } as TimerHandle;
        },
        clearInterval: (handle: TimerHandle) =>
          globalThis.clearInterval((handle as { id: number }).id),
        uuid: () => 'fake-uuid',
        randomBytes: (length: number) => new Uint8Array(length),
        subtle: {} as SubtleCrypto,
        env: {},
        exit: () => {
          throw new Error('exit called');
        },
        hostname: () => 'localhost',
      };
      ctx.services.register(CAPABILITIES.RUNTIME, runtime);
    },
  };
}

/** A promise that rejects 5 ms after it was made. */
function lateRejection(): Promise<never> {
  return new Promise<never>((_, reject) => {
    setTimeout(() => reject(new Error('failed 5 ms later')), 5);
  });
}

/** Wraps one raw entry as the single entry of the named option. */
function asEntry(
  option: 'behaviors' | 'commandHandlers' | 'queryHandlers',
  value: unknown,
): CqrsPluginOptions {
  if (option === 'behaviors') return { behaviors: [value] } as CqrsPluginOptions;
  return {
    ...(option === 'commandHandlers'
      ? { commandHandlers: [{ type: 'x', handler: value }] }
      : { queryHandlers: [{ type: 'x', handler: value }] }),
  } as CqrsPluginOptions;
}

/**
 * One wrong declared entry: what it is, how it is built, and the option and
 * index the refusal must name.
 */
interface EntryCase {
  readonly label: string;
  readonly make: () => unknown;
  readonly named: string;
}

/** The wrong declared entries every list refuses, with the name each names. */
function entryCases(
  option: 'behaviors' | 'commandHandlers' | 'queryHandlers',
): readonly EntryCase[] {
  const entryAt = option === 'behaviors' ? 'behaviors[0].handle' : `${option}[0].handler`;
  const at = option === 'behaviors' ? 'behaviors[0]' : `${option}[0]`;
  return [
    { label: 'a promise that fails 5 ms later', make: lateRejection, named: at },
    { label: '{}', make: () => ({}), named: entryAt },
    { label: 'text', make: () => 'nope', named: at },
    { label: 'a number', make: () => 42, named: at },
    { label: 'null', make: () => null, named: at },
  ];
}

/** One wrong factory result, and the option and index its refusal must name. */
const factoryResults: readonly EntryCase[] = [
  { label: '{}', make: () => ({}), named: 'RESULT.handle' },
  { label: 'null', make: () => null, named: 'RESULT' },
  { label: 'a promise that fails 5 ms later', make: lateRejection, named: 'RESULT' },
];

/**
 * Asserts the build refuses with a message naming `expected`, and that no
 * rejected value among the refused inputs surfaces as an unhandled rejection.
 */
async function refusedAtBuild(build: () => unknown, expected: string): Promise<void> {
  const unhandledRejection = vi.fn();
  process.on('unhandledRejection', unhandledRejection);
  try {
    expect(build).toThrow(expected);
  } finally {
    // A refusal observes every promise it was given; give a 5 ms rejection
    // its turn before the listener goes away.
    await new Promise((resolve) => setTimeout(resolve, 15));
    process.off('unhandledRejection', unhandledRejection);
  }
  expect(unhandledRejection).not.toHaveBeenCalled();
}

/** Builds the plugin and asserts `start()` refuses, naming `expected`. */
async function refusedAtStart(options: CqrsPluginOptions, expected: string): Promise<void> {
  const unhandledRejection = vi.fn();
  process.on('unhandledRejection', unhandledRejection);
  const app = createApplication({ plugins: [fakeRuntimePlugin(), CqrsPlugin(options)] });
  try {
    // The refusal is `start()`'s own, so this application never serves.
    await expect(app.start()).rejects.toThrow(expected);
  } finally {
    await app.stop();
    await new Promise((resolve) => setTimeout(resolve, 15));
    process.off('unhandledRejection', unhandledRejection);
  }
  expect(unhandledRejection).not.toHaveBeenCalled();
}

describe('CqrsPlugin list entries', () => {
  for (const option of ['behaviors', 'commandHandlers', 'queryHandlers'] as const) {
    describe(option, () => {
      const resultAt = option === 'behaviors' ? 'behaviors[0]' : `${option}[0].handler`;

      it.each(entryCases(option))(
        'refuses a declared entry that is $label when the plugin is created, naming $named',
        async ({ make, named }) => {
          await refusedAtBuild(() => CqrsPlugin(asEntry(option, make())), named);
        },
      );

      it.each(factoryResults)(
        'refuses a factory entry whose result is $label at start(), naming the declared entry',
        async ({ make, named }) => {
          // The factory is the declared entry; its result is what never works.
          await refusedAtStart(
            asEntry(option, () => make()),
            named.replace('RESULT', resultAt),
          );
        },
      );
    });
  }
});

describe('CqrsPlugin list options', () => {
  const lists = ['behaviors', 'commandHandlers', 'queryHandlers'] as const;
  const wrong: readonly (readonly [string, () => unknown])[] = [
    ['null', () => null],
    ['{}', () => ({})],
    ['text', () => 'nope'],
    ['a function', () => () => []],
    ['a promise that fails 5 ms later', lateRejection],
  ];

  it.each(lists.flatMap((option) => wrong.map(([label, make]) => ({ option, label, make }))))(
    'refuses $option given $label instead of a list',
    async ({ option, make }) => {
      await refusedAtBuild(
        () => CqrsPlugin({ [option]: make() }),
        `cqrs-plugin: '${option}' must be a list; received `,
      );
    },
  );

  it.each(
    (['commandHandlers', 'queryHandlers'] as const).flatMap((option) =>
      [undefined, null, 5, Symbol('work')].map((type) => ({ option, type })),
    ),
  )('refuses a $option entry whose type is $type', async ({ option, type }) => {
    const handler = { handle: () => undefined };
    await refusedAtBuild(
      () => CqrsPlugin({ [option]: [{ type, handler }] } as never),
      `cqrs-plugin: '${option}[0].type' must be text; received `,
    );
  });

  it('accepts an empty text as a type', () => {
    const handler = { handle: () => undefined };
    expect(() => CqrsPlugin({ commandHandlers: [{ type: '', handler }] })).not.toThrow();
  });
});

describe('CqrsPlugin list entries that keep working', () => {
  it('runs a plain object behavior and handler through the bus', async () => {
    const app = createApplication({
      plugins: [
        fakeRuntimePlugin(),
        CqrsPlugin({
          behaviors: [
            {
              handle: (request: CqrsCommand, next: () => Promise<unknown>) => {
                (request.data as { readonly seen: string[] }).seen.push('behavior');
                return next();
              },
            },
          ],
          commandHandlers: [{ type: 'work', handler: { handle: (command) => command.data } }],
        }),
      ],
    });
    await app.start();
    try {
      const bus = app.services.get<ICommandBus>(CAPABILITIES.COMMAND_BUS);
      const seen: string[] = [];
      await expect(bus.execute({ type: 'work', data: { seen } })).resolves.toEqual({
        seen: ['behavior'],
      });
    } finally {
      await app.stop();
    }
  });

  it('runs a behavior and a handler whose classes extend Map, through the bus', async () => {
    class Counting extends Map<string, number> {
      handle(request: CqrsCommand, next: () => Promise<unknown>): Promise<unknown> {
        this.set(request.type, (this.get(request.type) ?? 0) + 1);
        return next();
      }
    }
    class Prices extends Map<string, number> {
      handle(command: CqrsCommand): number | undefined {
        return this.get(command.data as string);
      }
    }
    const counting = new Counting();
    const app = createApplication({
      plugins: [
        fakeRuntimePlugin(),
        CqrsPlugin({
          behaviors: [counting as IPipelineBehavior],
          commandHandlers: [{ type: 'price', handler: new Prices([['tea', 3]]) }],
        }),
      ],
    });
    await app.start();
    try {
      const bus = app.services.get<ICommandBus>(CAPABILITIES.COMMAND_BUS);
      await expect(bus.execute({ type: 'price', data: 'tea' })).resolves.toBe(3);
      expect(counting.get('price')).toBe(1);
    } finally {
      await app.stop();
    }
  });

  it('runs a class instance whose handle method uses this, through the bus', async () => {
    class Stamped {
      readonly stamp: string;
      constructor(stamp: string) {
        this.stamp = stamp;
      }
      handle(command: CqrsCommand, next: () => Promise<unknown>): unknown {
        (command.data as { readonly seen: string[] }).seen.push(this.stamp);
        return next();
      }
    }
    class Echo {
      readonly suffix: string;
      constructor(suffix: string) {
        this.suffix = suffix;
      }
      handle(command: CqrsCommand): string[] {
        const seen = (command.data as { readonly seen: string[] }).seen;
        seen.push(`handled:${this.suffix}`);
        return seen;
      }
    }
    const app = createApplication({
      plugins: [
        fakeRuntimePlugin(),
        CqrsPlugin({
          behaviors: [new Stamped('stamped')],
          commandHandlers: [{ type: 'work', handler: new Echo('by-this') }],
        }),
      ],
    });
    await app.start();
    try {
      const bus = app.services.get<ICommandBus>(CAPABILITIES.COMMAND_BUS);
      await expect(bus.execute({ type: 'work', data: { seen: [] as string[] } })).resolves.toEqual([
        'stamped',
        'handled:by-this',
      ]);
    } finally {
      await app.stop();
    }
  });

  it('runs factory entries and a mixed list in declared order, through the bus', async () => {
    const order: string[] = [];
    const recording = (name: string) => ({
      handle: (_request: CqrsCommand, next: () => Promise<unknown>) => {
        order.push(name);
        return next();
      },
    });
    const app = createApplication({
      plugins: [
        fakeRuntimePlugin(),
        CqrsPlugin({
          behaviors: [recording('first'), () => recording('second'), recording('third')],
          commandHandlers: [{ type: 'work', handler: () => ({ handle: () => 'done' }) }],
          queryHandlers: [{ type: 'lookup', handler: () => ({ handle: () => 'found' }) }],
        }),
      ],
    });
    await app.start();
    try {
      const commands = app.services.get<ICommandBus>(CAPABILITIES.COMMAND_BUS);
      await expect(commands.execute({ type: 'work', data: {} })).resolves.toBe('done');
      // Declared order — not instances first, factories last.
      expect(order).toEqual(['first', 'second', 'third']);
    } finally {
      await app.stop();
    }
  });

  it('keeps an empty list, a left-out option and an option given as undefined working', async () => {
    const app = createApplication({
      plugins: [
        fakeRuntimePlugin(),
        CqrsPlugin({
          behaviors: [],
          commandHandlers: undefined,
          queryHandlers: undefined,
        } as unknown as CqrsPluginOptions),
      ],
    });
    await app.start();
    try {
      // With no declared handler, an imperative one keeps working.
      const bus = app.services.get<ICommandBus>(CAPABILITIES.COMMAND_BUS);
      bus.register('ping', { handle: () => 'pong' });
      await expect(bus.execute({ type: 'ping', data: {} })).resolves.toBe('pong');
    } finally {
      await app.stop();
    }
  });
});
