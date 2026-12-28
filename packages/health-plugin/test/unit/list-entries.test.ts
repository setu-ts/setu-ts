/**
 * The entries of `HealthPlugin({ indicators })` — a declared indicator or one
 * its factory returned — must carry a `check` function. The refusal
 * names the option and the entry's declared index, at the factory call for a
 * declared entry and at `start()` for a factory's result. Every configuration
 * that works keeps working, driven through a real kernel application with
 * `inject`.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import type { HealthCheckResult, IHealthIndicator } from '@setu-ts/common';

import { HealthPlugin } from '../../src/plugin/health-plugin.ts';
import type { HealthPluginOptions } from '../../src/interfaces/index.ts';

/** One wrong declared entry, and the option and index the refusal must name. */
const wrongEntries: readonly {
  readonly label: string;
  readonly make: () => unknown;
  readonly named: string;
}[] = [
  { label: 'a promise', make: () => Promise.resolve(), named: 'indicators[0]' },
  { label: '{}', make: () => ({}), named: 'indicators[0].check' },
  { label: 'text', make: () => 'nope', named: 'indicators[0]' },
  { label: 'a number', make: () => 42, named: 'indicators[0]' },
  { label: 'null', make: () => null, named: 'indicators[0]' },
];

/** One wrong factory result, and the name its refusal must carry. */
const wrongFactoryResults: readonly {
  readonly label: string;
  readonly make: () => unknown;
  readonly named: string;
}[] = [
  { label: '{}', make: () => ({}), named: 'indicators[0].check' },
  { label: 'null', make: () => null, named: 'indicators[0]' },
  { label: 'a function without check', make: () => () => undefined, named: 'indicators[0].check' },
  { label: 'a promise', make: () => Promise.resolve(), named: 'indicators[0]' },
];

/** Asserts the build refuses with a message naming `expected`. */
function refusedAtBuild(build: () => unknown, expected: string): void {
  expect(build).toThrow(expected);
}

/** Builds the plugin and asserts `start()` refuses, naming `expected`. */
async function refusedAtStart(indicators: readonly unknown[], expected: string): Promise<void> {
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      HealthPlugin({
        indicators: indicators as NonNullable<HealthPluginOptions['indicators']>,
      }),
    ],
  });
  try {
    // The refusal is `start()`'s own, so this application never serves.
    await expect(app.start()).rejects.toThrow(expected);
  } finally {
    await app.stop();
  }
}

/** The names `/health` reports after the application started. */
async function healthCheckNames(options: {
  readonly indicators?: HealthPluginOptions['indicators'] | undefined;
}): Promise<string[]> {
  const app = createApplication({
    plugins: [RuntimePlugin(), HealthPlugin({ details: true, ...options } as HealthPluginOptions)],
  });
  await app.start();
  try {
    const response = await app.inject({ method: 'GET', url: 'http://localhost/health' });
    const body = response.json() as { checks: Record<string, unknown> };
    return Object.keys(body.checks).sort();
  } finally {
    await app.stop();
  }
}

describe('HealthPlugin indicator entries', () => {
  it.each(wrongEntries)(
    'refuses a declared entry that is $label when the plugin is created, naming $named',
    ({ make, named }) => {
      const value = make();
      refusedAtBuild(
        () =>
          HealthPlugin({ indicators: [value] as NonNullable<HealthPluginOptions['indicators']> }),
        named,
      );
    },
  );

  it.each(wrongFactoryResults)(
    'refuses a factory entry whose result is $label at start(), naming the declared entry',
    async ({ make, named }) => {
      // The factory is the declared entry; its result is what never works.
      await refusedAtStart([() => make()], named);
    },
  );
});

describe('HealthPlugin indicator entries that keep working', () => {
  it('runs a function with a check method that a factory returned', async () => {
    let runs = 0;
    const callable = Object.assign(function callable(): void {}, {
      check: () => {
        runs += 1;
        return Promise.resolve({ status: 'up' as const });
      },
    });
    expect(await healthCheckNames({ indicators: [() => callable] })).toEqual(['callable', 'self']);
    expect(runs).toBeGreaterThan(0);
  });

  it.each([
    { label: 'an empty list', options: { indicators: [] } },
    { label: 'the option left out', options: {} },
    { label: 'the option as undefined', options: { indicators: undefined } },
  ])('reports only the built-in self indicator with $label', async ({ options }) => {
    expect(await healthCheckNames(options)).toEqual(['self']);
  });

  it('runs a mixed list of a class instance using this, a plain object and a factory', async () => {
    class Owned implements IHealthIndicator {
      /** The name the indicator reports, read from `this` by its own check. */
      readonly name: string;
      constructor(name: string) {
        this.name = name;
      }
      check(): Promise<HealthCheckResult> {
        return Promise.resolve({ status: 'up', data: { owner: this.name } });
      }
    }
    const names = await healthCheckNames({
      indicators: [
        new Owned('owned'),
        { name: 'plain', check: () => Promise.resolve({ status: 'up' as const }) },
        () => ({ name: 'built', check: () => Promise.resolve({ status: 'up' as const }) }),
      ],
    });
    expect(names).toEqual(['built', 'owned', 'plain', 'self']);
  });
});
