/**
 * Option values at both entry points. For each option of each options
 * interface, every value the shared checker refuses for its kind is offered to
 * the plugin factory and to the exported service, and each refuses it, naming
 * the option; the accepted controls construct and reach the validated snapshot.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';

import type { OptionChecks } from '@setu-ts/common';

import { WorkerPoolPlugin, WorkerPoolService } from '../../src/index.ts';
import type { TaskPoolOptions, WorkerPoolPluginOptions } from '../../src/index.ts';
import { readSizingOptions } from '../../src/services/sizing.ts';
import type { SizingSnapshot } from '../../src/services/sizing.ts';
import { createFakeRuntime, FakeHost, FakeTimers } from '../fixtures/fakes.ts';
import {
  ODD_VALUE_MARKER,
  oddValues,
  refusedValues,
} from '../../../common/test/fixtures/odd-values.ts';
import type { OddValue } from '../../../common/test/fixtures/odd-values.ts';

/** One shared check. */
type Kind = keyof OptionChecks<never>;

/**
 * Which check refuses the option.
 *
 * - `shared`: the shared checker. A number is refused with `RangeError`,
 *   anything else with `TypeError`, and no received text reaches the message.
 * - `package`: one of this package's own checks, which refuses with
 *   `RangeError`.
 */
type Check = 'shared' | 'package';

/** An accepted value: a label, what is configured, and where it lands. */
type Accepted = readonly [label: string, value: unknown, lands: unknown];

/**
 * One option's rows.
 *
 * - `kind`: the shared check the option is held to.
 * - `accept`: fixture labels the option takes beyond that check's defaults.
 * - `refusedToo`: fixture labels the kind's table treats as accepted that this
 *   option refuses anyway (a count of workers refuses `zero`).
 * - `accepted`: values that must construct at both entry points.
 * - `read`: where an accepted value lands in the snapshot.
 */
interface Case {
  readonly kind: Kind;
  readonly accept?: readonly string[];
  readonly refusedToo?: readonly string[];
  readonly accepted: readonly Accepted[];
  readonly read: (sizing: SizingSnapshot) => unknown;
  readonly check: Check;
}

/** An option that needs no value check, and why. */
interface Skipped {
  readonly skip: string;
}

type Row = Case | Skipped;

/** Builds options carrying `value` for the option called `option`. */
type Build = (option: string, value: unknown) => WorkerPoolPluginOptions;

const SPEC = 'file:///tasks/resize.ts';

/** The plugin-wide options, nested under nothing. */
const wide: { readonly build: Build; readonly name: (option: string) => string } = {
  build: (option, value) => ({ [option]: value }) as unknown as WorkerPoolPluginOptions,
  name: (option) => option,
};

/** The per-pool options, nested under `pools[<specifier>]`. */
const nested: { readonly build: Build; readonly name: (option: string) => string } = {
  build: (option, value) =>
    ({ pools: { [SPEC]: { [option]: value } } }) as unknown as WorkerPoolPluginOptions,
  name: (option) => `pools["${SPEC}"].${option}`,
};

const ENTRY_POINTS = ['plugin factory', 'service constructor'] as const;
type EntryPoint = (typeof ENTRY_POINTS)[number];

const WORKER_COUNT: readonly Accepted[] = [
  ['an omitted value', undefined, undefined],
  ['one', 1, 1],
  ['the largest safe integer', Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER],
  ['Infinity', Infinity, Infinity],
];

const QUEUE_COUNT: readonly Accepted[] = [
  ['an omitted value', undefined, undefined],
  ['zero', 0, 0],
  ['one', 1, 1],
  ['Infinity', Infinity, Infinity],
];

const TASK_TIMEOUT: readonly Accepted[] = [
  ['an omitted value', undefined, undefined],
  ['zero, which disables the timeout', 0, 0],
  ['one', 1, 1],
  ['the largest timer delay', 2_147_483_647, 2_147_483_647],
];

const pluginCases = {
  maxWorkers: {
    kind: 'number',
    accept: ['undefined', 'Infinity'],
    refusedToo: ['zero', 'negative', 'fraction'],
    accepted: WORKER_COUNT,
    read: (sizing) => sizing.maxWorkers,
    check: 'package',
  },
  startupTimeoutMs: {
    kind: 'timerMs',
    accept: ['undefined'],
    accepted: [
      ['an omitted value, which is the 10 000 default', undefined, 10_000],
      ['one', 1, 1],
      ['the largest timer delay', 2_147_483_647, 2_147_483_647],
    ],
    read: (sizing) => sizing.startupTimeoutMs,
    check: 'package',
  },
  defaultPoolSize: {
    kind: 'number',
    accept: ['undefined', 'Infinity'],
    refusedToo: ['zero', 'negative', 'fraction'],
    accepted: WORKER_COUNT,
    read: (sizing) => sizing.defaultPoolSize,
    check: 'shared',
  },
  maxQueue: {
    kind: 'number',
    accept: ['undefined', 'Infinity', 'zero'],
    refusedToo: ['negative', 'fraction'],
    accepted: QUEUE_COUNT,
    read: (sizing) => sizing.maxQueue,
    check: 'shared',
  },
  taskTimeoutMs: {
    kind: 'timerMs',
    accept: ['undefined', 'zero'],
    accepted: TASK_TIMEOUT,
    read: (sizing) => sizing.taskTimeoutMs,
    check: 'package',
  },
  maxMemoryMb: {
    kind: 'number',
    accept: ['undefined'],
    refusedToo: ['zero', 'negative', 'fraction'],
    accepted: [
      ['an omitted value', undefined, undefined],
      ['the smallest limit', 16, 16],
      ['a gigabyte', 1024, 1024],
    ],
    read: (sizing) => sizing.maxMemoryMb,
    check: 'shared',
  },
  pools: {
    kind: 'record',
    accept: ['undefined'],
    accepted: [
      ['an omitted value', undefined, 0],
      ['an empty object', {}, 0],
      ['a null-prototype record', Object.assign(Object.create(null), { [SPEC]: { size: 1 } }), 1],
      ['an entry that is null', { [SPEC]: null }, 1],
    ],
    read: (sizing) => sizing.pools.size,
    check: 'shared',
  },
  host: {
    skip: 'an injected worker host; the pool calls its methods and reads nothing else from it',
  },
} satisfies Record<keyof Required<WorkerPoolPluginOptions>, Row>;

const poolCases = {
  size: {
    kind: 'number',
    accept: ['undefined', 'Infinity'],
    refusedToo: ['zero', 'negative', 'fraction'],
    accepted: WORKER_COUNT,
    read: (sizing) => sizing.pools.get(SPEC)?.size,
    check: 'shared',
  },
  maxQueue: {
    kind: 'number',
    accept: ['undefined', 'Infinity', 'zero'],
    refusedToo: ['negative', 'fraction'],
    accepted: QUEUE_COUNT,
    read: (sizing) => sizing.pools.get(SPEC)?.maxQueue,
    check: 'shared',
  },
  taskTimeoutMs: {
    kind: 'timerMs',
    accept: ['undefined', 'zero'],
    accepted: TASK_TIMEOUT,
    read: (sizing) => sizing.pools.get(SPEC)?.taskTimeoutMs,
    check: 'package',
  },
  maxMemoryMb: {
    kind: 'number',
    accept: ['undefined'],
    refusedToo: ['zero', 'negative', 'fraction'],
    accepted: [
      ['an omitted value', undefined, undefined],
      ['the smallest limit', 16, 16],
      ['a gigabyte', 1024, 1024],
    ],
    read: (sizing) => sizing.pools.get(SPEC)?.maxMemoryMb,
    check: 'shared',
  },
  label: {
    kind: 'text',
    accept: ['undefined'],
    accepted: [
      ['an omitted value', undefined, undefined],
      ['a word', 'resize', 'resize'],
      ['64 characters', 'a'.repeat(64), 'a'.repeat(64)],
    ],
    read: (sizing) => sizing.labels.get(SPEC),
    check: 'package',
  },
} satisfies Record<keyof Required<TaskPoolOptions>, Row>;

/** Every value the option refuses: its kind's refused values and the ones it refuses too. */
function refusedRows(row: Case): readonly OddValue[] {
  const again = new Set(row.refusedToo ?? []);
  return [
    ...refusedValues(row.kind, row.accept),
    ...oddValues.filter(({ label }) => again.has(label)),
  ];
}

/** Constructs the plugin or the service from `options`. */
function constructAt(entry: EntryPoint, options: WorkerPoolPluginOptions): void {
  if (entry === 'plugin factory') {
    WorkerPoolPlugin(options);
    return;
  }
  void new WorkerPoolService(options, createFakeRuntime(new FakeTimers()));
}

/** What `run` throws, or `undefined` when it returns. */
function thrownBy(run: () => void): unknown {
  try {
    run();
    return undefined;
  } catch (error) {
    return error;
  }
}

/** One options interface, each of its options at both entry points. */
function suite(
  title: string,
  cases: Readonly<Record<string, Row>>,
  place: { readonly build: Build; readonly name: (option: string) => string },
): void {
  describe(title, () => {
    for (const [option, row] of Object.entries(cases)) {
      describe(option, () => {
        if ('skip' in row) {
          it(`takes no value check: ${row.skip}`, () => {
            expect(() => WorkerPoolPlugin(place.build(option, new FakeHost()))).not.toThrow();
          });
          return;
        }
        // What a refusal names: the option, and for a record also one of its keys.
        const owner =
          row.check === 'shared'
            ? `worker-pool-plugin: '${place.name(option)}`
            : place.name(option);
        const named =
          row.check === 'shared'
            ? [`${owner}'`, ...(row.kind === 'record' ? [`${owner} key'`] : [])]
            : [owner];
        // Only a ranged check refuses a number with `RangeError`.
        const ranged = row.kind === 'number' || row.kind === 'timerMs';

        it.each(refusedRows(row))('refuses $label at both entry points', ({ make }) => {
          const value = make();
          // A refused promise is inspected, never awaited: handle its rejection.
          if (value instanceof Promise) void value.catch(() => undefined);
          for (const entry of ENTRY_POINTS) {
            const construct = (): void => constructAt(entry, place.build(option, value));
            const at = `${entry}: ${owner}'`;
            const numeric = row.check === 'package' || (ranged && typeof value === 'number');
            const error = thrownBy(construct);
            expect(error, at).toBeInstanceOf(numeric ? RangeError : TypeError);
            const text = error instanceof Error ? error.message : String(error);
            expect(
              named.some((fragment) => text.includes(fragment)),
              `${at}: ${text}`,
            ).toBe(true);
            if (row.check === 'shared') expect(text, at).not.toContain(ODD_VALUE_MARKER);
          }
        });

        it.each(row.accepted)('accepts %s at both entry points', (_label, value, lands) => {
          for (const entry of ENTRY_POINTS) {
            expect(
              () => constructAt(entry, place.build(option, value)),
              `${entry}: ${owner}'`,
            ).not.toThrow();
          }
          expect(row.read(readSizingOptions(place.build(option, value)))).toEqual(lands);
        });
      });
    }
  });
}

suite('WorkerPoolPluginOptions', pluginCases, wide);
suite('TaskPoolOptions, as pools[<specifier>]', poolCases, nested);

describe('options objects', () => {
  const objectRefused = refusedValues('object');

  it.each(objectRefused.filter(({ label }) => label !== 'undefined'))(
    'requires an options object at both entry points ($label)',
    ({ make }) => {
      const value = make() as never;
      void Promise.resolve(value).catch(() => {});
      for (const entry of ENTRY_POINTS) {
        expect(() => constructAt(entry, value)).toThrow(/'options' must be/);
      }
    },
  );

  it.each(objectRefused.filter(({ label }) => label !== 'undefined' && label !== 'null'))(
    'requires an object, or null, for a pools entry ($label)',
    ({ make }) => {
      const value = make() as never;
      void Promise.resolve(value).catch(() => {});
      expect(() => WorkerPoolPlugin({ pools: { [SPEC]: value } })).toThrow(
        /^worker-pool-plugin: 'pools\[/,
      );
    },
  );
});
