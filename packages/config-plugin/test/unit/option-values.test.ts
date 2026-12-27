/**
 * The configuration options, read through the shared checks.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { IConfig, IFileSystem } from '@setu-ts/common';

import { ConfigPlugin, defineConfigSection, loadConfig } from '../../src/index.ts';
import type { ConfigPluginOptions } from '../../src/index.ts';
import type { ConfigSection } from '../../src/sections/config-section.ts';
import { createFakeFileSystem, createRuntime } from '../fixtures/fake-runtime.ts';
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

const schema = { parse: (value: unknown) => value };
const plugin = (member: keyof ConfigPluginOptions) => (value: unknown) =>
  ConfigPlugin({ [member]: value });

optionCases<ConfigPluginOptions>('ConfigPluginOptions', {
  envFilePath: {
    kind: 'text',
    control: ['.env', '.env.local'],
    accept: ['undefined', 'empty list', 'marked list'],
    build: plugin('envFilePath'),
  },
  envFileOptional: {
    kind: 'boolean',
    control: true,
    accept: ['undefined'],
    build: plugin('envFileOptional'),
  },
  expandVariables: {
    kind: 'boolean',
    control: false,
    accept: ['undefined'],
    build: plugin('expandVariables'),
  },
  validationSchema: {
    // An object counts only with a `parse` function.
    kind: 'object',
    control: schema,
    accept: ['undefined'],
    refuseAlso: ['empty record', 'class instance', 'marked invalid key', 'marked record'],
    build: plugin('validationSchema'),
  },
  sections: {
    kind: 'functionList',
    control: [defineConfigSection({ prefix: 'DB_', keys: ['HOST'], schema })],
    accept: ['undefined'],
    build: plugin('sections'),
  },
  instance: {
    kind: 'object',
    control: { get: () => undefined },
    accept: ['undefined'],
    build: plugin('instance'),
  },
  diagnostics: { skip: 'its own compiler checks the policy; see the diagnostics tests' },
});

const section = (member: string) => (value: unknown) =>
  defineConfigSection({
    prefix: 'DB_',
    keys: ['HOST'],
    schema,
    [member]: value,
  } as unknown as ConfigSection<unknown>);

optionCases<ConfigSection<unknown>>('ConfigSection', {
  prefix: { kind: 'text', control: '', accept: ['empty text'], build: section('prefix') },
  keys: { kind: 'textList', control: ['HOST'], build: section('keys') },
  schema: {
    kind: 'object',
    control: schema,
    refuseAlso: ['empty record', 'class instance', 'marked invalid key', 'marked record'],
    build: section('schema'),
  },
});

describe('the options object', () => {
  it.each(refusedValues('object', ['undefined']))('refuses $label', async (entry) => {
    expect(() => ConfigPlugin(make(entry) as never)).toThrow("'options'");
    await expect(loadConfig(createRuntime(), make(entry) as never)).rejects.toThrow("'options'");
  });

  it('refuses the same member through both entry points', async () => {
    const options = { envFileOptional: 'false' } as unknown as ConfigPluginOptions;
    expect(() => ConfigPlugin(options)).toThrow('envFileOptional');
    await expect(loadConfig(createRuntime(), options)).rejects.toThrow('envFileOptional');
  });

  it('checks a member an instance makes unused', async () => {
    const options = {
      instance: { get: () => undefined } as unknown as IConfig,
      expandVariables: 1,
    } as unknown as ConfigPluginOptions;
    await expect(loadConfig(createRuntime(), options)).rejects.toThrow('expandVariables');
  });
});

describe('an optional dotenv file', () => {
  /** A file system on which reading fails with the given error. */
  function failing(error: Error): IFileSystem {
    return { ...createFakeFileSystem(), readFile: () => Promise.reject(error) };
  }

  const options = { envFilePath: '.env', envFileOptional: true } as const;

  it.each([
    ['ENOENT', Object.assign(new Error('gone'), { code: 'ENOENT' })],
    ['NotFound', Object.assign(new Error('gone'), { name: 'NotFound' })],
  ])('is skipped when it is not there (%s)', async (_label, error) => {
    const runtime = createRuntime({ fs: failing(error) });
    await expect(loadConfig(runtime, options)).resolves.toBeDefined();
  });

  it('stops the load when it is there and cannot be read', async () => {
    const denied = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    const runtime = createRuntime({ fs: failing(denied) });
    await expect(loadConfig(runtime, options)).rejects.toThrow('.env');
  });
});
