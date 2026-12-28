/**
 * The container's options and registrations, read through the shared checks.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { Provider, ProviderOptions } from '@setu-ts/common';

import { DiContainer } from '../../src/container/container.ts';
import type { ContainerConfig, ExternalResolver } from '../../src/container/container.ts';
import { ContainerBuilder, createContainer } from '../../src/container/container-builder.ts';
import { DiPlugin } from '../../src/plugin/di-plugin.ts';
import type { DiPluginOptions } from '../../src/plugin/di-plugin.ts';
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

optionCases<DiPluginOptions>('DiPluginOptions', {
  defaultScope: {
    kind: 'oneOf',
    control: 'transient',
    accept: ['undefined'],
    build: (value) => DiPlugin({ defaultScope: value } as DiPluginOptions),
  },
  autoRegister: {
    kind: 'boolean',
    control: false,
    accept: ['undefined'],
    build: (value) => DiPlugin({ autoRegister: value } as DiPluginOptions),
  },
});

const resolver: ExternalResolver = {
  has: () => false,
  resolve: () => {
    throw new Error('unused');
  },
};
const root = (member: string) => (value: unknown) =>
  new DiContainer({
    defaultScope: 'singleton',
    autoRegister: false,
    [member]: value,
  } as unknown as ContainerConfig);

optionCases<ContainerConfig>('ContainerConfig', {
  defaultScope: { kind: 'oneOf', control: 'scoped', build: root('defaultScope') },
  autoRegister: {
    kind: 'boolean',
    control: true,
    accept: ['undefined'],
    build: root('autoRegister'),
  },
  externalResolver: {
    // An object counts only with `has` and `resolve`.
    kind: 'object',
    control: resolver,
    accept: ['undefined'],
    refuseAlso: ['empty record', 'class instance', 'marked invalid key', 'marked record'],
    build: root('externalResolver'),
  },
  timing: { kind: 'object', control: {}, accept: ['undefined'], build: root('timing') },
  reportDisposeError: {
    kind: 'func',
    control: () => undefined,
    accept: ['undefined'],
    build: root('reportDisposeError'),
  },
});

const register = (provider: unknown, options?: unknown): void =>
  createContainer().register('service', provider as Provider<unknown>, options as ProviderOptions);

optionCases<ProviderOptions>('ProviderOptions', {
  scope: {
    kind: 'oneOf',
    control: 'scoped',
    accept: ['undefined'],
    build: (value) => register({ useFactory: () => 1 }, { scope: value }),
  },
  dispose: {
    kind: 'func',
    control: () => undefined,
    accept: ['undefined'],
    build: (value) => register({ useFactory: () => 1 }, { dispose: value }),
  },
});

optionCases<Record<'useClass' | 'useFactory' | 'inject', unknown>>('Provider', {
  useClass: {
    kind: 'func',
    control: class Service {},
    build: (value) => register({ useClass: value }),
  },
  useFactory: {
    kind: 'func',
    control: () => 1,
    build: (value) => register({ useFactory: value }),
  },
  inject: {
    kind: 'textList',
    control: ['a', class Service {}, { token: 'b', optional: true }],
    accept: ['undefined'],
    build: (value) => register({ useFactory: () => 1, inject: value }),
  },
});

describe('objects the container receives', () => {
  it.each(refusedValues('object', ['undefined']))('refuses $label', (entry) => {
    expect(() => DiPlugin(make(entry) as never)).toThrow("'options'");
    expect(() => createContainer(make(entry) as never)).toThrow("'config'");
    expect(() => register({ useValue: 1 }, make(entry))).toThrow("'options'");
    expect(() => register(make(entry))).toThrow("'provider'");
  });

  it('refuses a missing configuration and provider', () => {
    expect(() => new DiContainer(undefined as never)).toThrow("'config'");
    expect(() => register(undefined)).toThrow("'provider'");
  });

  it('accepts any registered value, undefined included', () => {
    expect(() => register({ useValue: undefined })).not.toThrow();
  });

  it.each([undefined, null, '', ' ', 1, {}, []])('refuses the token %j', (token) => {
    expect(() => createContainer().register(token as never, { useValue: 1 })).toThrow("'token'");
    expect(() => register({ useFactory: () => 1, inject: [token] })).toThrow('provider.inject[0]');
  });

  it('checks each builder setter', () => {
    const builder = new ContainerBuilder();
    expect(() => builder.setDefaultScope(undefined as never)).toThrow('defaultScope');
    expect(() => builder.setAutoRegister('false' as never)).toThrow('autoRegister');
    expect(() => builder.setExternalResolver({} as never)).toThrow('externalResolver.has');
    expect(() => builder.register('a', { useClass: 'A' } as never)).toThrow('provider.useClass');
  });
});

describe('the optional flag of a dependency', () => {
  const inject = (optional: boolean) => ({
    useFactory: (dependency: unknown) => ({ dependency }),
    inject: [{ token: 'absent', optional }],
  });

  it('leaves out a missing dependency marked true', () => {
    const container = createContainer();
    container.register('service', inject(true) as never);
    expect(container.resolve('service')).toEqual({ dependency: undefined });
  });

  it('requires a missing dependency marked false', () => {
    const container = createContainer();
    container.register('service', inject(false) as never);
    expect(() => container.resolve('service')).toThrow('absent');
  });

  it.each([undefined, 'true', 1, null])('refuses the flag %j', (optional) => {
    expect(() => register(inject(optional as never))).toThrow('provider.inject[0].optional');
  });
});
