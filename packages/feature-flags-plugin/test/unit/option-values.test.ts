/**
 * Option values of the feature-flags plugin: what each option refuses, through
 * the plugin and through the class behind it, and how stored definitions and
 * provider answers are read.
 *
 * @module
 */
import { describe, expect, it, vi } from 'vitest';
import type { IFeatureFlags, ILogger, IPluginContext } from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

import { ODD_VALUE_MARKER, refusedValues } from '../../../common/test/fixtures/odd-values.ts';
import { createFlagGuard, FeatureFlagsPlugin } from '../../src/index.ts';
import type {
  StaticProviderOptions,
  CustomProviderOptions,
  DatabaseProviderOptions,
  FeatureFlagsPluginOptions,
  FlagDefinition,
  FlagGuardOptions,
  FlagProvider,
  LaunchDarklyProviderConfig,
  LaunchDarklyProviderOptions,
  MemoryProviderOptions,
} from '../../src/index.ts';
import { StaticProvider } from '../../src/providers/static-provider.ts';
import { DatabaseProvider } from '../../src/providers/database-provider.ts';
import { LaunchDarklyProvider } from '../../src/providers/launchdarkly-provider.ts';
import { MemoryProvider } from '../../src/providers/memory-provider.ts';
import { createFakeContext } from '../fixtures/fake-context.ts';
import { FakeLaunchDarklyClient } from '../fixtures/fake-launchdarkly.ts';
import { FakeRuntimeServices } from '../fixtures/fake-runtime.ts';

type Case =
  | {
      readonly kind: Parameters<typeof refusedValues>[0];
      /** Odd values this option accepts besides the ones its kind accepts. */
      readonly accept?: readonly string[];
      /** Correct values. */
      readonly controls: readonly unknown[];
      /** Further values that are refused. */
      readonly refused?: readonly unknown[];
      /** The name in the message, when it is not the option's own. */
      readonly named?: string;
    }
  | { readonly skip: string };

/** Makes a fixture value; a promise that rejects is observed here. */
function odd(make: () => unknown): unknown {
  const value = make();
  if (value instanceof Promise) void value.catch(() => undefined);
  return value;
}

/** Every way to give one option its value; each must refuse and accept the same values. */
type Build = (option: string, value: unknown) => ReadonlyArray<() => unknown>;

function cases<T>(name: string, table: Record<keyof Required<T>, Case>, build: Build): void {
  describe(name, () => {
    for (const [option, row] of Object.entries<Case>(table)) {
      if ('skip' in row) continue;
      const wrong = refusedValues(row.kind, row.accept);
      const refused = (row.refused ?? []).map((value) => ({
        label: String(value),
        make: () => value,
      }));
      it(`${option} refuses every other kind of value`, async () => {
        for (const { label, make } of [...wrong, ...refused]) {
          const value = odd(make);
          for (const run of build(option, value)) {
            const error: unknown = await Promise.resolve()
              .then(run)
              .then(
                () => undefined,
                (reason: unknown) => reason,
              );
            expect(error, label).toBeInstanceOf(Error);
            expect((error as Error).message, label).toContain(row.named ?? option);
            expect((error as Error).message, label).not.toContain(ODD_VALUE_MARKER);
          }
        }
      });
      it(`${option} accepts its documented values`, async () => {
        for (const value of row.controls) {
          for (const run of build(option, value)) await run();
        }
      });
    }
  });
}

const store = { loadFlags: () => Promise.resolve({}) };
const instance: FlagProvider = {
  type: 'custom',
  isEnabled: () => true,
  start: () => Promise.resolve(),
  stop: () => Promise.resolve(),
};
const client = new FakeLaunchDarklyClient();

/** An SDK module whose client is the fake one, for the options read without a client. */
const sdk = { init: () => client };

/** Complete, valid plugin options per provider. */
const BASE = {
  static: { flags: {} },
  memory: {},
  database: { store },
  launchdarkly: { client },
  custom: { instance },
} as const;

async function register(options: unknown): Promise<void> {
  const { ctx } = createFakeContext();
  await FeatureFlagsPlugin(options as FeatureFlagsPluginOptions).register({
    ...(ctx as IPluginContext),
    // The database provider arms its poll here.
    runtime: new FakeRuntimeServices(),
  });
}

/** One member of `options.options` changed on the valid base. */
const nested =
  (provider: keyof typeof BASE) =>
  (option: string, value: unknown): (() => unknown) =>
  () =>
    register({ provider, options: { ...BASE[provider], [option]: value } });

/** One member of the plugin options changed on the valid base. */
const outer =
  (provider: keyof typeof BASE): Build =>
  (option, value) => [() => register({ provider, options: BASE[provider], [option]: value })];

const provider = (name: keyof typeof BASE): Case => ({ kind: 'oneOf', controls: [name] });
const required: Case = { kind: 'object', controls: [], named: "'options'" };
const optional = ['undefined'];

describe('FeatureFlagsPlugin', () => {
  it('refuses options that are no object', async () => {
    for (const { label, make } of refusedValues('object')) {
      await expect(register(odd(make)), label).rejects.toThrow(
        "'options' must be an options object",
      );
    }
  });
});

cases<StaticProviderOptions>(
  'StaticProviderOptions',
  { provider: provider('static'), options: { ...required, controls: [{ flags: {} }] } },
  outer('static'),
);
cases<MemoryProviderOptions>(
  'MemoryProviderOptions',
  {
    provider: provider('memory'),
    options: { ...required, accept: optional, controls: [{}, undefined] },
  },
  outer('memory'),
);
cases<DatabaseProviderOptions>(
  'DatabaseProviderOptions',
  { provider: provider('database'), options: { ...required, controls: [{ store }] } },
  outer('database'),
);
cases<CustomProviderOptions>(
  'CustomProviderOptions',
  { provider: provider('custom'), options: { ...required, controls: [{ instance }] } },
  outer('custom'),
);
cases<LaunchDarklyProviderOptions>(
  'LaunchDarklyProviderOptions',
  {
    provider: provider('launchdarkly'),
    options: { ...required, controls: [{ client }] },
    maxCachedContexts: {
      kind: 'number',
      accept: optional,
      controls: [1, 10_000, undefined],
      refused: [0, 1.5],
    },
  },
  outer('launchdarkly'),
);

const flags: Case = { kind: 'object', controls: [{}, { beta: { enabled: true } }] };
cases<StaticProviderOptions['options']>('Static options', { flags }, (option, value) => [
  nested('static')(option, value),
  () => new StaticProvider(value as never),
]);
cases<NonNullable<MemoryProviderOptions['options']>>(
  'Memory options',
  { flags: { ...flags, accept: optional } },
  (option, value) => [
    nested('memory')(option, value),
    () => new MemoryProvider(value as never),
    () => (value === undefined ? undefined : new MemoryProvider().replaceFlags(value as never)),
  ],
);
cases<DatabaseProviderOptions['options']>(
  'Database options',
  {
    store: { skip: 'An injected store, used as it is given.' },
    refreshIntervalMs: {
      kind: 'timerMs',
      accept: optional,
      controls: [1, 60_000, 2_147_483_647, undefined],
      refused: [0, 1.5, 2_147_483_648],
    },
    requestTimeoutMs: {
      kind: 'number',
      accept: optional,
      controls: [0, 1.5, 5000, 2_147_483_647, undefined],
      refused: [-1, 2_147_483_648],
    },
  },
  (option, value) => [
    nested('database')(option, value),
    () => new DatabaseProvider({ store, [option]: value }, new FakeRuntimeServices()),
  ],
);
cases<LaunchDarklyProviderConfig>(
  'LaunchDarkly options',
  {
    client: { skip: 'An injected client, used as it is given.' },
    module: { skip: 'An injected module, used as it is given.' },
    sdkKey: { kind: 'text', accept: optional, controls: ['sdk-key-1'] },
    fallbackValue: { kind: 'boolean', accept: optional, controls: [true, false, undefined] },
    initTimeoutSeconds: {
      kind: 'number',
      accept: optional,
      controls: [0.025, 5, 2_147_483, undefined],
      refused: [0, -1, 2_147_484],
    },
    ldOptions: { kind: 'object', accept: optional, controls: [{ stream: false }, undefined] },
  },
  (option, value) => [
    option === 'sdkKey'
      ? () => register({ provider: 'launchdarkly', options: { sdkKey: value, module: sdk } })
      : nested('launchdarkly')(option, value),
    // An injected client leaves the key unread, so the key is given without one.
    () =>
      new LaunchDarklyProvider({
        ...(option === 'sdkKey' ? {} : { client }),
        [option]: value,
      } as never),
  ],
);
it('does not read the SDK key when a client is injected', async () => {
  const options = {
    client,
    get sdkKey(): string {
      throw new Error('the key was read');
    },
  };
  expect(() => new LaunchDarklyProvider(options)).not.toThrow();
  await register({ provider: 'launchdarkly', options });
  expect(() => new LaunchDarklyProvider({ client: null, sdkKey: '' } as never)).toThrow('sdkKey');
});
cases<FlagGuardOptions>(
  'FlagGuardOptions',
  {
    fallback: {
      kind: 'text',
      accept: optional,
      controls: ['/old', 'https://old.example/', undefined],
    },
    statusCode: {
      kind: 'number',
      accept: optional,
      controls: [400, 404, 599, undefined],
      refused: [399, 600, 403.5],
    },
    context: { skip: 'A value for each evaluation, not a setting.' },
  },
  (option, value) => [() => createFlagGuard('beta', { [option]: value } as never)],
);
it('FlagGuardOptions refuses a value that is no object', () => {
  for (const { label, make } of refusedValues('object', optional)) {
    expect(() => createFlagGuard('beta', odd(make) as never), label).toThrow(
      "'options' must be an options object",
    );
  }
});

const ids: Case = {
  kind: 'textList',
  // A blank or padded id is still text; it matches nobody. An empty list is
  // refused: leave the list out or name somebody.
  accept: ['undefined', ...listsOfText()],
  controls: [['acme'], ['', ' padded '], undefined],
  refused: [[]],
};
cases<FlagDefinition>(
  'FlagDefinition',
  {
    enabled: { kind: 'boolean', controls: [true, false] },
    percentage: {
      kind: 'number',
      accept: optional,
      controls: [0, 25, 100, 150, -1, 1.5, undefined],
    },
    users: ids,
    tenants: ids,
  },
  (option, value) => {
    const beta = { enabled: true, [option]: value } as never;
    return [
      () => new StaticProvider({ beta }),
      () => new MemoryProvider({ beta }),
      () => new MemoryProvider().setFlag('beta', beta),
    ];
  },
);

it('refuses a definition with an unknown key through every code entry point', () => {
  const beta = { enabled: true, rollout: 50 } as never;
  for (const run of [
    () => new StaticProvider({ beta }),
    () => new MemoryProvider({ beta }),
    () => new MemoryProvider().setFlag('beta', beta),
  ]) {
    expect(run).toThrow(TypeError);
    expect(run).toThrow(
      `has unknown key 'rollout'; allowed keys are 'enabled', 'percentage', 'users', 'tenants'.`,
    );
  }
  // An unknown key whose value is undefined counts as absent.
  const absent = { enabled: true, rollout: undefined } as never;
  expect(new StaticProvider({ beta: absent }).isEnabled('beta')).toBe(true);
  expect(new MemoryProvider().setFlag('beta', absent)).toBeUndefined();
});

it('refuses an empty users or tenants list through every code entry point', () => {
  for (const list of ['users', 'tenants'] as const) {
    const beta = { enabled: true, [list]: [] } as never;
    for (const run of [
      () => new StaticProvider({ beta }),
      () => new MemoryProvider({ beta }),
      () => new MemoryProvider().setFlag('beta', beta),
    ]) {
      expect(run).toThrow(TypeError);
      expect(run).toThrow('must name at least one id; leave the list out or name somebody.');
    }
  }
});

it('uses the checked definitions of a store when the logger fails', async () => {
  const warn = vi.fn(() => {
    throw new Error('the logger failed');
  });
  const provider = new DatabaseProvider(
    { store: { loadFlags: () => Promise.resolve({ on: { enabled: true }, off: 5 } as never) } },
    new FakeRuntimeServices(),
    { warn } as unknown as ILogger,
  );
  await provider.start();
  expect(warn).toHaveBeenCalledOnce();
  expect(provider.isEnabled('on')).toBe(true);
  expect(provider.isEnabled('off')).toBe(false);
  await provider.stop();
});

/** Labels of the fixture's lists that hold only text. */
function listsOfText(): readonly string[] {
  return refusedValues('textList')
    .filter(({ make }) => {
      const value = odd(make);
      return (
        Array.isArray(value) &&
        value.length > 0 &&
        value.every((entry) => typeof entry === 'string')
      );
    })
    .map(({ label }) => label);
}

function recordingLogger(): ILogger & { readonly warn: ReturnType<typeof vi.fn> } {
  const logger = {
    level: 'info',
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: () => logger,
  };
  return logger as unknown as ILogger & { readonly warn: ReturnType<typeof vi.fn> };
}

describe('stored definitions', () => {
  it('names the kind of the first unwanted entry of a list', () => {
    const late = Promise.resolve('user-2');
    expect(
      () =>
        new StaticProvider({
          flag: { enabled: true, users: ['user-1', late] },
        } as never),
    ).toThrow(
      `feature-flags-plugin: 'options.flags["flag"].users' must be a list of strings; ` +
        'received a list holding another value; the first one is a promise.',
    );
  });

  it('leave a malformed row off for everyone, logging each problem once per distinct text', async () => {
    const logger = recordingLogger();
    const runtime = new FakeRuntimeServices();
    const rows = {
      bad: { enabled: 'yes', users: ['user-1'] },
      worse: { enabled: true, users: null },
      good: { enabled: true },
    } as unknown as Record<string, FlagDefinition>;
    const flagStore = { loadFlags: () => Promise.resolve(rows) };
    const database = new DatabaseProvider({ store: flagStore }, runtime, logger);
    await database.start();
    expect(logger.warn.mock.calls.map(([line]) => String(line))).toEqual([
      expect.stringContaining(`'store.loadFlags()["bad"].enabled' must be a boolean`),
      expect.stringContaining(`'store.loadFlags()["worse"].users' must be a list of strings`),
    ]);
    const on = (flag: string): boolean => database.isEnabled(flag, { userId: 'user-1' });
    expect([on('bad'), on('worse'), on('good')]).toEqual([false, false, true]);
    // The same problems again are not logged again.
    await runtime.capturedCallback!();
    expect(logger.warn).toHaveBeenCalledTimes(2);
    await database.stop();
  });

  it('refuse a first load that is no object, and keep the last good flags later', async () => {
    let answer: unknown = 'flags';
    const flagStore = { loadFlags: () => Promise.resolve(answer as never) };
    const runtime = new FakeRuntimeServices();
    const database = new DatabaseProvider({ store: flagStore }, runtime);
    for (const { label, make } of refusedValues('object')) {
      answer = odd(make);
      // The store may answer with a promise, so what counts is its value.
      if (answer instanceof Promise) continue;
      await expect(database.start(), label).rejects.toThrow(
        "'store.loadFlags()' must be an options object",
      );
    }
    answer = { beta: { enabled: true } };
    await database.start();
    answer = [];
    await runtime.capturedCallback!();
    expect(database.isEnabled('beta')).toBe(true);
    expect(database.status()).toMatchObject({ healthy: false });
    await database.stop();
  });

  it('keep the documented order for a well-formed row', () => {
    const config = new StaticProvider({
      restricted: { enabled: true, users: ['user-1'], tenants: ['acme'] },
      allowed: { enabled: true, percentage: 0, users: ['user-1'] },
      off: { enabled: false, users: ['user-1'] },
      full: { enabled: true, percentage: 100 },
      none: { enabled: true, percentage: 0 },
    });
    expect(config.isEnabled('restricted', { userId: 'user-1', tenantId: 'globex' })).toBe(false);
    expect(config.isEnabled('restricted', { tenantId: 'acme' })).toBe(true);
    expect(config.isEnabled('allowed', { userId: 'user-1' })).toBe(true);
    expect(config.isEnabled('allowed', { userId: 'user-2' })).toBe(false);
    expect(config.isEnabled('off', { userId: 'user-1' })).toBe(false);
    expect(config.isEnabled('full', { userId: 'user-1' })).toBe(true);
    expect(config.isEnabled('none', { userId: 'user-1' })).toBe(false);
  });

  it('are found only under a name that is defined', async () => {
    const names = ['constructor', 'toString', '__proto__', 'hasOwnProperty'];
    const defined = JSON.parse(
      `{${names.map((name) => `"${name}":{"enabled":true}`).join(',')}}`,
    ) as Record<string, FlagDefinition>;
    for (const [rows, expected] of [
      [{}, false],
      [defined, true],
    ] as const) {
      const database = new DatabaseProvider(
        { store: { loadFlags: () => Promise.resolve(rows) } },
        new FakeRuntimeServices(),
      );
      await database.start();
      for (const source of [new StaticProvider(rows), new MemoryProvider(rows), database]) {
        for (const name of names) expect(source.isEnabled(name), name).toBe(expected);
      }
      await database.stop();
    }
  });
});

describe('unknown option keys per provider', () => {
  const rows: ReadonlyArray<{
    readonly name: string;
    readonly allowed: readonly string[];
    readonly run: (value: unknown) => unknown;
  }> = [
    {
      name: 'static options',
      allowed: ['flags'],
      run: (value) => register({ provider: 'static', options: { flags: {}, bogus: value } }),
    },
    {
      name: 'static top level',
      allowed: ['provider', 'options'],
      run: (value) => register({ provider: 'static', options: { flags: {} }, bogus: value }),
    },
    {
      name: 'memory options',
      allowed: ['flags'],
      run: (value) => register({ provider: 'memory', options: { flags: {}, bogus: value } }),
    },
    {
      name: 'memory top level',
      allowed: ['provider', 'options'],
      run: (value) => register({ provider: 'memory', options: {}, bogus: value }),
    },
    {
      name: 'database options through the plugin',
      allowed: ['store', 'refreshIntervalMs', 'requestTimeoutMs'],
      run: (value) => register({ provider: 'database', options: { store, bogus: value } }),
    },
    {
      name: 'database options through the class',
      allowed: ['store', 'refreshIntervalMs', 'requestTimeoutMs'],
      run: (value) =>
        new DatabaseProvider({ store, bogus: value } as never, new FakeRuntimeServices()),
    },
    {
      name: 'database top level',
      allowed: ['provider', 'options'],
      run: (value) => register({ provider: 'database', options: { store }, bogus: value }),
    },
    {
      name: 'launchdarkly options through the plugin',
      allowed: ['sdkKey', 'client', 'module', 'fallbackValue', 'initTimeoutSeconds', 'ldOptions'],
      run: (value) => register({ provider: 'launchdarkly', options: { client, bogus: value } }),
    },
    {
      name: 'launchdarkly options through the class',
      allowed: ['sdkKey', 'client', 'module', 'fallbackValue', 'initTimeoutSeconds', 'ldOptions'],
      run: (value) => new LaunchDarklyProvider({ client, bogus: value } as never),
    },
    {
      name: 'launchdarkly top level',
      allowed: ['provider', 'options', 'maxCachedContexts'],
      run: (value) => register({ provider: 'launchdarkly', options: { client }, bogus: value }),
    },
    {
      name: 'custom options',
      allowed: ['instance'],
      run: (value) => register({ provider: 'custom', options: { instance, bogus: value } }),
    },
    {
      name: 'custom top level',
      allowed: ['provider', 'options'],
      run: (value) => register({ provider: 'custom', options: { instance }, bogus: value }),
    },
  ];

  for (const row of rows) {
    it(`refuses an unknown key in ${row.name}, naming the key and the allowed ones`, async () => {
      const error: unknown = await Promise.resolve()
        .then(() => row.run(1))
        .then(
          () => undefined,
          (reason: unknown) => reason,
        );
      expect(error).toBeInstanceOf(TypeError);
      expect((error as Error).message).toBe(
        `feature-flags-plugin: '${row.name.endsWith('top level') ? 'plugin options' : 'options'}' ` +
          `has unknown key 'bogus'; ` +
          `allowed keys are ${row.allowed.map((name) => `'${name}'`).join(', ')}.`,
      );
    });

    it(`treats an unknown key whose value is undefined as absent in ${row.name}`, async () => {
      await Promise.resolve().then(() => row.run(undefined));
    });
  }
});

describe('provider answers', () => {
  /** An application with one guarded route, over a provider that gives `answer`. */
  async function application(answer: () => unknown, method: 'isEnabled' | 'isEnabledAsync') {
    const custom = { ...instance, isEnabled: () => false, [method]: answer } as FlagProvider;
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        FeatureFlagsPlugin({ provider: 'custom', options: { instance: custom } }),
      ],
    });
    app.router.get('/beta', {
      middleware: [createFlagGuard('beta')],
      handler: (ctx) => ctx.response.json({ ok: true }),
    });
    await app.start();
    const response = await app.inject({ method: 'GET', url: 'http://localhost/beta' });
    const service = app.services.get<IFeatureFlags>(CAPABILITIES.FEATURE_FLAGS);
    return { status: response.statusCode, service, stop: () => app.stop() };
  }

  const answers: ReadonlyArray<readonly [string, () => unknown, boolean]> = [
    ['true', () => true, true],
    ['a promise of true', () => Promise.resolve(true), true],
    ['false', () => false, false],
    ['a promise of false', () => Promise.resolve(false), false],
    ["the text 'false'", () => 'false', false],
    ['the number 1', () => 1, false],
    ['an object', () => ({}), false],
    ['undefined', () => undefined, false],
  ];
  for (const method of ['isEnabled', 'isEnabledAsync'] as const) {
    for (const [label, answer, on] of answers) {
      it(`${method} answering ${label} ${on ? 'opens' : 'refuses'} a guarded route`, async () => {
        const app = await application(answer, method);
        expect(app.status).toBe(on ? 200 : 404);
        expect(await app.service.isEnabledAsync!('beta')).toBe(on);
        await app.stop();
      });
    }
  }

  it('reads a promise as off for a synchronous question, and as its value when awaited', async () => {
    const app = await application(() => Promise.resolve(true), 'isEnabled');
    expect(app.service.isEnabled('beta')).toBe(false);
    expect(await app.service.isEnabledAsync!('beta')).toBe(true);
    await app.stop();
  });
});
