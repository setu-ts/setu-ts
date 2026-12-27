/**
 * The entries of `HealthPlugin({ indicators })` — a declared indicator or one
 * its factory returned — must carry a `check` function. Today an object
 * without one stops the start with an unreadable failure; the refusal now
 * names the option and the entry's declared index, at the factory call for a
 * declared entry and at `start()` for a factory's result. Every configuration
 * that works keeps working, driven through a real kernel application with
 * `inject`.
 *
 * @module
 */
import { describe, expect, it, vi } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import type { HealthCheckResult, IHealthIndicator } from '@setu-ts/common';

import { HealthPlugin } from '../../src/plugin/health-plugin.ts';
import type { HealthPluginOptions } from '../../src/interfaces/index.ts';

/** A promise that rejects 5 ms after it was made. */
function lateRejection(): Promise<never> {
  return new Promise<never>((_, reject) => {
    setTimeout(() => reject(new Error('failed 5 ms later')), 5);
  });
}

/** One wrong declared entry, and the option and index the refusal must name. */
const wrongEntries: readonly {
  readonly label: string;
  readonly make: () => unknown;
  readonly named: string;
}[] = [
  { label: 'a promise that fails 5 ms later', make: lateRejection, named: 'indicators[0]' },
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
  { label: 'a promise that fails 5 ms later', make: lateRejection, named: 'indicators[0]' },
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
async function refusedAtStart(indicators: readonly unknown[], expected: string): Promise<void> {
  const unhandledRejection = vi.fn();
  process.on('unhandledRejection', unhandledRejection);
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
    await new Promise((resolve) => setTimeout(resolve, 15));
    process.off('unhandledRejection', unhandledRejection);
  }
  expect(unhandledRejection).not.toHaveBeenCalled();
}

/** The names `/health` reports after the application started. */
async function healthCheckNames(indicators: HealthPluginOptions['indicators']): Promise<string[]> {
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      HealthPlugin({ details: true, ...(indicators === undefined ? {} : { indicators }) }),
    ],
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
    async ({ make, named }) => {
      const value = make();
      await refusedAtBuild(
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
  it.each([
    { label: 'an empty list', indicators: [] as HealthPluginOptions['indicators'] },
    { label: 'the option left out', indicators: undefined },
    { label: 'the option as undefined', indicators: undefined },
  ])('reports only the built-in self indicator with $label', async ({ indicators }) => {
    expect(await healthCheckNames(indicators)).toEqual(['self']);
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
    const names = await healthCheckNames([
      new Owned('owned'),
      { name: 'plain', check: () => Promise.resolve({ status: 'up' as const }) },
      () => ({ name: 'built', check: () => Promise.resolve({ status: 'up' as const }) }),
    ]);
    expect(names).toEqual(['built', 'owned', 'plain', 'self']);
  });
});
