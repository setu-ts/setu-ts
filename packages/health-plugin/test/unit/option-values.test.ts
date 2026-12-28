import { describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { CAPABILITIES } from '@setu-ts/common';
import type {
  HealthIndicatorOptions,
  HealthReport,
  IHealthIndicator,
  IHealthService,
} from '@setu-ts/common';
import { refusedValues } from '../../../common/test/fixtures/odd-values.ts';
import { HealthPlugin, HealthService, createHttpIndicator } from '../../src/index.ts';
import type { HealthPluginOptions, HttpIndicatorOptions } from '../../src/index.ts';
import type { EndpointsOptions } from '../../src/interfaces/index.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

type Case =
  | { kind: Parameters<typeof refusedValues>[0]; accept: readonly string[]; control: unknown }
  | { skip: string };

function cases<T>(
  name: string,
  table: Record<keyof Required<T>, Case>,
  build: (key: string, value: unknown) => unknown,
): void {
  describe(name, () => {
    for (const [key, row] of Object.entries<Case>(table)) {
      if ('skip' in row) continue;
      it(`${key} accepts its declared values`, () => {
        for (const input of refusedValues(row.kind, row.accept)) {
          const value = input.make();
          if (value instanceof Promise) void value.catch(() => undefined);
          expect(() => build(key, value), input.label).toThrow(key);
        }
        expect(() => build(key, row.control)).not.toThrow();
      });
    }
  });
}

const boolean = { kind: 'boolean', accept: ['undefined'], control: false } as const;
const object = { kind: 'object', accept: ['undefined'], control: {} } as const;

cases<HealthPluginOptions>(
  'Health plugin options',
  {
    readiness: { skip: 'Readiness lists are covered by health-plugin-readiness-options.test.ts.' },
    details: boolean,
    endpoints: object,
    indicators: {
      kind: 'functionList',
      accept: ['undefined'],
      control: [{ name: 'example', check: () => Promise.resolve({ status: 'up' as const }) }],
    },
    indicatorTimeoutMs: { kind: 'number', accept: ['undefined'], control: 1 },
    diagnostics: {
      skip: 'The diagnostics policy is covered by health-observation-options.test.ts.',
    },
  },
  (key, value) => HealthPlugin({ [key]: value } as unknown as HealthPluginOptions),
);

cases<EndpointsOptions>(
  'Endpoint options',
  {
    health: { kind: 'path', accept: ['undefined'], control: '/status' },
    live: { kind: 'path', accept: ['undefined'], control: '/status' },
    ready: { kind: 'path', accept: ['undefined'], control: '/status' },
  },
  (key, value) => HealthPlugin({ endpoints: { [key]: value } as unknown as EndpointsOptions }),
);

cases<HttpIndicatorOptions>(
  'HTTP indicator options',
  {
    url: { kind: 'text', accept: [], control: 'https://example.test/health' },
    timeoutMs: { kind: 'timerMs', accept: ['undefined'], control: 1000 },
    fetcher: {
      kind: 'func',
      accept: ['undefined'],
      control: () => Promise.resolve({ status: 200 } as Response),
    },
  },
  (key, value) =>
    createHttpIndicator('example', {
      url: 'https://example.test/health',
      [key]: value,
    } as unknown as HttpIndicatorOptions),
);

cases<NonNullable<ConstructorParameters<typeof HealthService>[1]>>(
  'HealthService options',
  {
    indicatorTimeoutMs: { kind: 'number', accept: ['undefined'], control: 1 },
    readiness: { skip: 'Readiness lists are covered by health-plugin-readiness-options.test.ts.' },
  },
  (key, value) =>
    new HealthService(createFakeRuntime(), {
      [key]: value,
    } as unknown as NonNullable<ConstructorParameters<typeof HealthService>[1]>),
);

cases<HealthIndicatorOptions>(
  'Health indicator registration options',
  {
    readiness: boolean,
  },
  (key, value) => {
    const service = new HealthService(createFakeRuntime());
    service.registerIndicator('example', () => Promise.resolve({ status: 'up' as const }), {
      [key]: value,
    } as unknown as HealthIndicatorOptions);
  },
);

describe('health options objects', () => {
  it.each(refusedValues('object', ['undefined']))(
    'refuses a non-object options value ($label)',
    ({ make }) => {
      const value = make();
      if (value instanceof Promise) void value.catch(() => undefined);
      expect(() => HealthPlugin(value as never)).toThrow('options');
      expect(() => new HealthService(createFakeRuntime(), value as never)).toThrow('options');
      expect(() => createHttpIndicator('example', value as never)).toThrow('options');
    },
  );

  it('accepts omitted options', () => {
    expect(() => HealthPlugin()).not.toThrow();
    expect(() => new HealthService(createFakeRuntime())).not.toThrow();
  });
});

it('refuses an indicatorTimeoutMs above 2147483647', () => {
  expect(() => HealthPlugin({ indicatorTimeoutMs: 2_147_483_648 })).toThrow('indicatorTimeoutMs');
  expect(
    () => new HealthService(createFakeRuntime(), { indicatorTimeoutMs: 2_147_483_648 }),
  ).toThrow('indicatorTimeoutMs');
  expect(() => HealthPlugin({ indicatorTimeoutMs: 2_147_483_647 })).not.toThrow();
});

function indicator(name: string): IHealthIndicator {
  return { name, check: () => Promise.resolve({ status: 'up' as const }) };
}

it('uses a custom health path and keeps the other defaults', async () => {
  const app = createApplication({
    plugins: [RuntimePlugin(), HealthPlugin({ endpoints: { health: '/status' } })],
  });
  await app.start();
  try {
    expect((await app.inject({ method: 'GET', url: '/status' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/live' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/ready' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(404);
  } finally {
    await app.stop();
  }
});

it('registers no route for a present undefined endpoint member', async () => {
  const app = createApplication({
    plugins: [RuntimePlugin(), HealthPlugin({ endpoints: { live: undefined } })],
  });
  await app.start();
  try {
    expect((await app.inject({ method: 'GET', url: '/live' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/ready' })).statusCode).toBe(200);
  } finally {
    await app.stop();
  }
});

it('stores nothing after a refused registerIndicator call', async () => {
  const app = createApplication({ plugins: [RuntimePlugin(), HealthPlugin()] });
  await app.start();
  try {
    const service = app.services.get<IHealthService>(CAPABILITIES.HEALTH);
    expect(() => service.registerIndicator('example', null as never)).toThrow('check');
    expect(() =>
      service.registerIndicator('example', () => Promise.resolve({ status: 'up' as const })),
    ).not.toThrow();
    const response = await app.inject({ method: 'GET', url: '/health' });
    expect(response.statusCode).toBe(200);
    expect(response.json<HealthReport>().checks).toHaveProperty('example');
  } finally {
    await app.stop();
  }
});

it('calls a supplied fetcher without a receiver', async () => {
  function fetcher(this: unknown): Promise<Response> {
    return Promise.resolve({ status: this === undefined ? 200 : 500 } as Response);
  }
  const indicator = createHttpIndicator('example', {
    url: 'https://example.test/health',
    fetcher: fetcher as unknown as typeof fetch,
  });
  const app = createApplication({
    plugins: [RuntimePlugin(), HealthPlugin({ indicators: [indicator] })],
  });
  await app.start();
  try {
    expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
  } finally {
    await app.stop();
  }
});

it('names the declared index when a factory fails', async () => {
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      HealthPlugin({
        indicators: [
          indicator('first'),
          indicator('second'),
          () => {
            throw new Error('factory failed');
          },
        ],
      }),
    ],
  });
  try {
    await expect(app.start()).rejects.toThrow('HealthPlugin({ indicators })[2]');
  } finally {
    await app.stop();
  }
});
