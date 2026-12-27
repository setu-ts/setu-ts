/**
 * The event bus options, read through the shared checks by the plugin, the bus
 * and the handler helper.
 *
 * @module
 */
import { describe, expect, it, vi } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { IDomainEvent, IEventBus, ILogger, IPlugin } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

import { EventsPlugin, InMemoryEventBus, subscribeHandler } from '../../src/index.ts';
import type { EventHandlerRegistration, EventsPluginOptions } from '../../src/index.ts';
import type { EventDispatchOptions } from '../../src/interfaces/index.ts';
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

const event: IDomainEvent = {
  type: 'user.created',
  id: 'event-1',
  occurredOn: new Date(0),
  data: null,
};
const plugin = (member: string) => (value: unknown) =>
  EventsPlugin({ [member]: value } as EventsPluginOptions);
const entry = (member: string) => (value: unknown) =>
  EventsPlugin({
    handlers: [{ type: 'user.created', handler: { handle() {} }, [member]: value }],
  } as unknown as EventsPluginOptions);
const bus = (member: string) => (value: unknown) =>
  new InMemoryEventBus({ async: false, errorHandler: () => {}, [member]: value });

optionCases<EventsPluginOptions>('EventsPlugin options', {
  async: { kind: 'boolean', control: true, build: plugin('async'), accept: ['undefined'] },
  errorHandler: {
    kind: 'func',
    control: () => {},
    build: plugin('errorHandler'),
    accept: ['undefined'],
  },
  handlers: {
    kind: 'functionList',
    control: [],
    build: plugin('handlers'),
    accept: ['undefined'],
  },
  diagnostics: { skip: 'covered in event-observations.test.ts' },
});

optionCases<EventHandlerRegistration>('EventsPlugin handler registrations', {
  type: { kind: 'text', control: 'user.created', build: entry('type') },
  handler: { kind: 'func', control: { handle() {} }, build: entry('handler') },
});

optionCases<EventDispatchOptions>('InMemoryEventBus options', {
  async: { kind: 'boolean', control: false, build: bus('async'), accept: ['undefined'] },
  errorHandler: {
    kind: 'func',
    control: () => {},
    build: bus('errorHandler'),
    accept: ['undefined'],
  },
});

describe('direct subscriptions', () => {
  const subscribe = (type: unknown, handler: unknown) =>
    bus('async')(false).subscribe(type as string, handler as () => void);

  it.each(refusedValues('text'))('refuses the event type $label', (odd) => {
    expect(messageOf(() => subscribe(make(odd), () => {}))).toContain("'type'");
  });

  it.each(refusedValues('func'))('refuses the handler $label', (odd) => {
    expect(messageOf(() => subscribe('user.created', make(odd)))).toContain("'handler'");
  });

  it('refuses an instance without a handle method', () => {
    expect(() =>
      subscribeHandler(bus('async')(false), 'user.created', {} as { handle(): void }),
    ).toThrow("'handler.handle'");
  });

  it('looks the handle method up for each event', async () => {
    const target = bus('async')(false);
    const first = vi.fn();
    const second = vi.fn();
    const handler = { handle: first };
    subscribeHandler(target, 'user.created', handler);
    await target.publish(event);
    handler.handle = second;
    await target.publish(event);
    expect([first.mock.calls.length, second.mock.calls.length]).toEqual([1, 1]);
  });
});

describe('an errorHandler that fails', () => {
  function recordingLogger(): { plugin: IPlugin; lines: string[] } {
    const lines: string[] = [];
    const quiet = (): void => {};
    const logger = {
      trace: quiet,
      debug: quiet,
      info: quiet,
      warn: quiet,
      error: (message: string) => void lines.push(message),
      fatal: quiet,
    } as unknown as ILogger;
    return {
      lines,
      plugin: {
        name: 'recording-logger',
        version: '1.0.0',
        provides: [CAPABILITIES.LOGGER],
        register: (ctx) => ctx.services.register(CAPABILITIES.LOGGER, logger),
      },
    };
  }

  it.each([
    [
      'throws',
      () => {
        throw new Error('failed');
      },
    ],
    ['rejects', () => Promise.reject(new Error('failed'))],
  ])('is logged when it %s, and the other handlers still run', async (_how, errorHandler) => {
    const { plugin: logger, lines } = recordingLogger();
    const app = createApplication({
      plugins: [RuntimePlugin(), logger, EventsPlugin({ errorHandler })],
    });
    await app.start();
    const target = app.services.get<IEventBus>(CAPABILITIES.EVENTS);
    const later = vi.fn();
    target.subscribe('user.created', () => {
      throw new Error('handler');
    });
    target.subscribe('user.created', later);

    await expect(target.publish(event)).resolves.toBeUndefined();
    await vi.waitFor(() => expect(lines).toContain('Event errorHandler failed'));
    expect(later).toHaveBeenCalledOnce();
    await app.stop();
  });

  it('is called on the options object that holds it', async () => {
    const seen: unknown[] = [];
    const options = {
      async: false,
      errorHandler(this: unknown) {
        seen.push(this);
      },
    };
    const target = new InMemoryEventBus(options);
    target.subscribe('user.created', () => {
      throw new Error('handler');
    });
    await target.publish(event);
    expect(seen).toEqual([options]);
  });
});
