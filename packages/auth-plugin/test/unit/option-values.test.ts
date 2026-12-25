/**
 * Wrong option values are refused where the option is given, with an error that
 * names it, instead of changing what a guard or a token checks.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import {
  AuthPluginConfigurationError,
  requireAllPermissions,
  requireAnyRole,
  requireAuth,
  requirePermission,
  requireRole,
} from '../../src/index.ts';
import { NOT_A_NAME, NOT_A_NAME_LIST } from '../fixtures/odd-values.ts';

/** Builds with a wrong value and returns the error's text. */
function refusal(build: () => unknown): string {
  try {
    build();
  } catch (error) {
    expect(error).toBeInstanceOf(AuthPluginConfigurationError);
    return (error as Error).message;
  }
  throw new Error('nothing was refused');
}

describe('guard names', () => {
  const single = { requireRole, requirePermission };
  const list = { requireAnyRole, requireAllPermissions };

  for (const [name, guard] of Object.entries(single)) {
    it.each(NOT_A_NAME)(`${name} refuses %s`, (_label, value) => {
      expect(refusal(() => guard(value as string))).toContain(name);
    });
    it(`${name} accepts any other text`, () => {
      for (const value of ['admin', '0', 'caf\u00e9', 'x'.repeat(100_000)]) {
        expect(guard(value)).toBeTypeOf('function');
      }
    });
  }

  for (const [name, guard] of Object.entries(list)) {
    it.each(NOT_A_NAME_LIST)(`${name} refuses %s`, (_label, value) => {
      expect(refusal(() => guard(value as string[]))).toContain(name);
    });
    it(`${name} accepts a list of names`, () => {
      expect(guard(['admin'])).toBeTypeOf('function');
    });
  }
});

describe('requireAuth options', () => {
  it.each(NOT_A_NAME_LIST.filter(([, value]) => value !== undefined))(
    'refuses %s as strategies',
    (_label, strategies) => {
      expect(refusal(() => requireAuth({ strategies: strategies as string[] }))).toContain(
        'strategies',
      );
    },
  );

  it.each([
    ['null', null],
    ['text', 'jwt'],
    ['a list', ['jwt']],
    ['a function', () => {}],
  ])('refuses %s in place of the options', (_label, options) => {
    expect(refusal(() => requireAuth(options as never))).toContain('options object');
  });

  it('refuses an option it does not have, naming it and the ones it has', () => {
    const text = refusal(() => requireAuth({ strategy: ['jwt'] } as never));
    expect(text).toContain("'strategy'");
    expect(text).toContain('strategies');
  });

  it('accepts no options, an empty object and an unset option', () => {
    for (const options of [undefined, {}, { strategies: undefined } as never]) {
      expect(requireAuth(options)).toBeTypeOf('function');
    }
  });
});
