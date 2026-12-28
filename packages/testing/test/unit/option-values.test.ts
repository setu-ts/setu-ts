/**
 * The test utilities' options, read through the shared checks.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { IPluginContext } from '@setu-ts/common';

import {
  createMockPlugin,
  createTestApp,
  fakeMailer,
  fakeNotifier,
  fakeQueue,
  overrideCapability,
} from '../../src/index.ts';
import type { MockPluginOptions } from '../../src/index.ts';
import {
  ODD_VALUE_MARKER,
  oddValues,
  refusedValues,
} from '../../../common/test/fixtures/odd-values.ts';

/** How one options member is read, and what it accepts. */
interface Checked {
  readonly kind: Parameters<typeof refusedValues>[0];
  /** An accepted value. */
  readonly control: unknown;
  readonly build: (value: unknown) => unknown;
  /** Labels of odd values accepted beyond the check's own. */
  readonly accept?: readonly string[];
  /** Labels among the check's accepted values that are refused here. */
  readonly refuseAlso?: readonly string[];
  /** The member's name in the message, when it differs. */
  readonly named?: string;
}

/** A member with no check here, and why. */
type Case = Checked | { readonly skip: string };

function make(entry: { make: () => unknown }): unknown {
  const value = entry.make();
  if (value instanceof Promise) void value.catch(() => undefined);
  return value;
}

function messageOf(build: () => unknown): string | undefined {
  try {
    build();
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** One interface's members: each accepts its control and refuses every other odd value. */
function optionCases<T>(title: string, cases: Record<keyof Required<T>, Case>): void {
  describe(title, () => {
    for (const [member, row] of Object.entries<Case>(cases)) {
      if ('skip' in row) continue;
      const refused = [
        ...refusedValues(row.kind, row.accept),
        ...oddValues.filter(({ label }) => row.refuseAlso?.includes(label) === true),
      ];
      it(`${member} accepts a correct value`, () => {
        expect(messageOf(() => row.build(row.control))).toBeUndefined();
      });
      it.each(refused)(`${member} refuses $label`, (entry) => {
        const message = messageOf(() => row.build(make(entry)));
        expect(message).toContain(row.named ?? member);
        expect(message).not.toContain(ODD_VALUE_MARKER);
      });
    }
  });
}

const mock = (member: keyof MockPluginOptions) => (value: unknown) =>
  createMockPlugin({ name: 'mock', service: {}, [member]: value });

optionCases<MockPluginOptions>('MockPluginOptions', {
  name: { kind: 'text', control: 'mock', build: mock('name') },
  service: {
    kind: 'object',
    control: {},
    // A service is whatever the capability's consumers call; only a missing one is refused.
    accept: oddValues
      .map(({ label }) => label)
      .filter((label) => !/^(undefined|null)$/.test(label)),
    build: mock('service'),
  },
  provides: { kind: 'text', control: 'logger', accept: ['undefined'], build: mock('provides') },
  priority: { kind: 'number', control: 10, accept: ['undefined'], build: mock('priority') },
  register: {
    kind: 'func',
    control: (_ctx: IPluginContext) => undefined,
    accept: ['undefined'],
    build: mock('register'),
  },
});

describe('objects the utilities receive', () => {
  it.each(refusedValues('object'))('createMockPlugin refuses $label', (entry) => {
    expect(() => createMockPlugin(make(entry) as never)).toThrow("'options'");
  });

  it.each(refusedValues('object', ['undefined']))('createTestApp refuses $label', async (entry) => {
    await expect(createTestApp(make(entry) as never)).rejects.toThrow("'options'");
    await expect(createTestApp({ app: make(entry) } as never)).rejects.toThrow("'app'");
  });

  it.each(refusedValues('boolean', ['undefined']))('autoStart refuses $label', async (entry) => {
    const options = { plugins: [], autoStart: make(entry) };
    await expect(createTestApp(options as never)).rejects.toThrow("'autoStart'");
  });

  it.each(refusedValues('textList', ['undefined']))('without refuses $label', async (entry) => {
    const app = await createTestApp({ autoStart: false });
    await expect(createTestApp({ app, without: make(entry) } as never)).rejects.toThrow('without');
  });

  it('overrideCapability refuses a missing token or service', () => {
    expect(() => overrideCapability(undefined as never, {})).toThrow("'token'");
    expect(() => overrideCapability('logger', undefined as never)).toThrow("'service'");
  });
});

describe('a recording assertion', () => {
  /** Each fake with one recorded entry, and its two assertions. */
  const fakes: readonly (readonly [
    string,
    () => Promise<{
      some: (predicate: never, times?: never) => void;
      none: (predicate: never) => void;
    }>,
  ])[] = [
    [
      'queue',
      async () => {
        const queue = fakeQueue();
        await queue.add('job', {});
        return {
          some: (p, t) => queue.assertAdded(p, t),
          none: (p) => queue.assertNotAdded(p),
        };
      },
    ],
    [
      'mailer',
      async () => {
        const mailer = fakeMailer();
        await mailer.send({ to: 'a@example.test', subject: 's', text: 't' });
        return {
          some: (p, t) => mailer.assertSent(p, t),
          none: (p) => mailer.assertNotSent(p),
        };
      },
    ],
    [
      'notifier',
      async () => {
        const notifier = fakeNotifier();
        await notifier.send({ channels: ['email'], recipient: {}, body: 'b' } as never);
        return {
          some: (p, t) => notifier.assertSent(p, t),
          none: (p) => notifier.assertNotSent(p),
        };
      },
    ],
  ];

  it.each(fakes)('%s: counts only a boolean answered at once', async (_name, create) => {
    const { some, none } = await create();
    expect(() => some((() => true) as never)).not.toThrow();
    expect(() => none((() => false) as never)).not.toThrow();
    for (const answer of [undefined, null, 1, 'true', {}]) {
      expect(() => some((() => answer) as never)).toThrow('predicate');
      expect(() => none((() => answer) as never)).toThrow('predicate');
    }
    expect(() => some((() => Promise.resolve(false)) as never)).toThrow('synchronously');
    expect(() => none((() => Promise.reject(new Error('late'))) as never)).toThrow('synchronously');
  });

  it.each(fakes)('%s: refuses a wrong predicate or count', async (_name, create) => {
    const { some } = await create();
    expect(() => some('all' as never)).toThrow('predicate');
    for (const times of ['1', 1.5, -1, Number.NaN, null]) {
      expect(() => some((() => true) as never, times as never)).toThrow('times');
    }
    expect(() => some((() => true) as never, 1 as never)).not.toThrow();
  });
});
