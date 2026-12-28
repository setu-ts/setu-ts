import { describe, expect, it, vi } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { CAPABILITIES } from '@setu-ts/common';
import type { ILogger, IRealtimeBackplane, IServiceRegistry } from '@setu-ts/common';
import { refusedValues } from '../../../common/test/fixtures/odd-values.ts';
import {
  createBackplane,
  MemoryBackplane,
  MessagingBackplane,
  RealtimeBackplanePlugin,
  RedisBackplane,
} from '../../src/index.ts';
import type {
  CustomBackplaneOptions,
  IRedisBackplaneClient,
  MemoryBackplaneOptions,
  MessagingBackplaneOptions,
  RealtimeBackplanePluginOptions,
  RedisBackplaneOptions,
} from '../../src/index.ts';

type Case =
  | { kind: Parameters<typeof refusedValues>[0]; accept: readonly string[]; control: unknown }
  | { skip: string };

const done = (): Promise<void> => Promise.resolve();

const client: IRedisBackplaneClient = {
  publish: () => Promise.resolve(0),
  subscribe: done,
  unsubscribe: done,
  on: () => {},
  off: () => {},
  quit: done,
};

function custom(answer?: () => unknown): IRealtimeBackplane {
  return {
    origin: 'custom',
    connect: done,
    publish: done,
    subscribe: () => Promise.resolve(() => {}),
    close: done,
    ...(answer === undefined ? {} : { isHealthy: answer as () => Promise<boolean> }),
  };
}

const services = {
  has: () => true,
  get: () => ({ subscribe: done, publish: done }),
} as unknown as IServiceRegistry;

/** Gives one option to the plugin and to `createBackplane`, which must agree. */
function cases<T>(
  name: string,
  base: RealtimeBackplanePluginOptions,
  table: Record<keyof Required<T>, Case>,
): void {
  describe(name, () => {
    for (const [key, row] of Object.entries<Case>(table)) {
      if ('skip' in row) continue;
      const builds = (value: unknown): (() => unknown)[] => {
        const options = { ...base, [key]: value } as RealtimeBackplanePluginOptions;
        return [
          () => RealtimeBackplanePlugin(options),
          () => createBackplane(options, services, 'node-a'),
        ];
      };
      it(`${key} accepts its declared values`, () => {
        for (const input of refusedValues(row.kind, row.accept)) {
          for (const build of builds(input.make())) expect(build, input.label).toThrow(key);
        }
        for (const build of builds(row.control)) expect(build).not.toThrow();
      });
    }
  });
}

const optional = ['undefined'];
const transport: Case = { skip: 'See "transports".' };
const diagnostics: Case = { skip: 'realtime-observations.test.ts has its values.' };
const common = {
  onHandlerError: { kind: 'func', accept: optional, control: () => {} },
  localNotice: { kind: 'boolean', accept: optional, control: false },
  topic: { kind: 'text', accept: optional, control: 'shop.realtime' },
  origin: { kind: 'text', accept: optional, control: 'node-b' },
  diagnostics,
  transport,
} as const satisfies Record<string, Case>;
const maxFrameAgeMs: Case = { kind: 'number', accept: optional, control: 0 };

cases<MemoryBackplaneOptions>(
  'memory options',
  { transport: 'memory' },
  { ...common, bus: { kind: 'text', accept: optional, control: 'orders' } },
);

cases<MessagingBackplaneOptions>(
  'messaging options',
  { transport: 'messaging' },
  { ...common, maxFrameAgeMs },
);

cases<RedisBackplaneOptions>(
  'redis options',
  { transport: 'redis', url: 'redis://localhost:6379' },
  {
    ...common,
    maxFrameAgeMs,
    client: { skip: 'See "given clients".' },
    subscriber: { skip: 'See "given clients".' },
    url: { kind: 'text', accept: [], control: 'redis://localhost:6379' },
    module: { kind: 'object', accept: optional, control: { create: () => client } },
    commandTimeoutMs: { kind: 'number', accept: optional, control: 0 },
    connectionErrorReporter: { kind: 'object', accept: optional, control: { report: () => {} } },
  },
);

cases<CustomBackplaneOptions>(
  'custom options',
  { transport: 'custom', instance: custom() },
  { transport, instance: { kind: 'object', accept: [], control: custom(() => true) } },
);

describe('transports', () => {
  it('takes one of the four words, or none', () => {
    for (const input of refusedValues('oneOf', optional)) {
      const options = { transport: input.make() } as never;
      expect(() => RealtimeBackplanePlugin(options), input.label).toThrow("'transport'");
      expect(() => createBackplane(options, services, 'a'), input.label).toThrow("'transport'");
    }
    expect(() => RealtimeBackplanePlugin()).not.toThrow();
    expect(() => RealtimeBackplanePlugin({})).not.toThrow();
  });

  it('refuses options that are no object', () => {
    for (const input of refusedValues('object', optional)) {
      const options = input.make() as never;
      expect(() => RealtimeBackplanePlugin(options), input.label).toThrow("'options'");
      expect(() => createBackplane(options, services, 'a'), input.label).toThrow("'options'");
      expect(() => new RedisBackplane(options, 'a', 't'), input.label).toThrow("'options'");
    }
  });

  it('refuses a blank identity, topic or bus in the exported classes', () => {
    const broker = { subscribe: done, publish: done } as never;
    const url = 'redis://localhost:6379';
    for (const value of ['', ' ', undefined, 5] as string[]) {
      const builds: [string, () => unknown][] = [
        ["'origin'", () => new MemoryBackplane(value)],
        ["'origin'", () => new MessagingBackplane(broker, value, 'topic')],
        ["'topic'", () => new MessagingBackplane(broker, 'a', value)],
        ["'origin'", () => new RedisBackplane({ transport: 'redis', url }, value, 'topic')],
        ["'topic'", () => new RedisBackplane({ transport: 'redis', url }, 'a', value)],
      ];
      for (const [message, build] of builds) expect(build, String(value)).toThrow(message);
    }
    expect(() => new MemoryBackplane('a', ' ')).toThrow("'bus'");
    expect(() => new MemoryBackplane('a')).not.toThrow();
  });
});

describe('given clients', () => {
  it('names the method a Redis client lacks', () => {
    for (const method of Object.keys(client)) {
      const partial = { ...client, [method]: undefined } as never;
      for (const pair of [
        { client: partial, subscriber: client },
        { client, subscriber: partial },
      ]) {
        const key = pair.client === partial ? 'client' : 'subscriber';
        expect(() => RealtimeBackplanePlugin({ transport: 'redis', ...pair })).toThrow(
          `'${key}.${method}'`,
        );
      }
    }
    expect(() =>
      RealtimeBackplanePlugin({ transport: 'redis', client, subscriber: client }),
    ).not.toThrow();
  });

  it('takes a custom transport that is a function carrying the methods', async () => {
    const instance = Object.assign((): void => {}, {
      connect: vi.fn(() => Promise.resolve()),
      publish: () => Promise.resolve(),
      subscribe: () => (): void => {},
      close: () => Promise.resolve(),
    }) as unknown as IRealtimeBackplane;
    const plugin = RealtimeBackplanePlugin({ transport: 'custom', instance });
    const app = createApplication({ plugins: [RuntimePlugin(), plugin] });
    await app.start();
    await app.stop();
    expect(instance.connect).toHaveBeenCalled();
    expect(() =>
      RealtimeBackplanePlugin({ transport: 'custom', instance: (() => {}) as never }),
    ).toThrow("'instance.connect'");
  });

  it('names the method a module or a custom transport lacks', () => {
    expect(() =>
      RealtimeBackplanePlugin({ transport: 'redis', url: 'redis://x', module: {} as never }),
    ).toThrow("'module.create'");
    for (const method of ['connect', 'publish', 'subscribe', 'close', 'isHealthy']) {
      const instance = { ...custom(), [method]: 1 } as never;
      expect(() => RealtimeBackplanePlugin({ transport: 'custom', instance })).toThrow(
        `'instance.${method}'`,
      );
    }
  });
});

describe('the health answer of a custom transport', () => {
  const answers: [string, (() => unknown) | undefined, boolean | 'unknown'][] = [
    ['true', () => Promise.resolve(true), true],
    ['true without a promise', () => true, true],
    ['false', () => Promise.resolve(false), false],
    ['no answer', () => Promise.resolve(undefined), 'unknown'],
    ['no method', undefined, 'unknown'],
    ['a word', () => Promise.resolve('up'), false],
    ['an object', () => ({ status: 'up' }), false],
    ['null', () => null, false],
  ];
  it.each(answers)('reads %s', async (label, answer, reachable) => {
    const warn = vi.fn();
    const logger = { info: vi.fn(), debug: vi.fn(), error: vi.fn(), warn } as unknown as ILogger;
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        {
          name: 'test-logger',
          version: '1.0.0',
          provides: [CAPABILITIES.LOGGER],
          register: (ctx) => ctx.services.register(CAPABILITIES.LOGGER, logger),
        },
        RealtimeBackplanePlugin({ transport: 'custom', instance: custom(answer) }),
      ],
    });
    await app.start();
    try {
      const [indicator] = app.services.getAll<{ check(): Promise<{ data?: unknown }> }>(
        CAPABILITIES.HEALTH_INDICATOR,
      );
      expect(await indicator.check()).toMatchObject({ status: 'up', data: { reachable } });
      const unusable = ['a word', 'an object', 'null'].includes(label);
      expect(warn).toHaveBeenCalledTimes(unusable ? 1 : 0);
    } finally {
      await app.stop();
    }
  });
});
