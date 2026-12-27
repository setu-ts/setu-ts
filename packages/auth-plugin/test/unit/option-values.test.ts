/**
 * Wrong option values are refused where the option is given, with an error that
 * names it, instead of changing what a guard or a token checks.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import {
  AuthPlugin,
  AuthPluginConfigurationError,
  MemoryRefreshTokenStore,
  RefreshTokenService,
  requireAllPermissions,
  requireAnyRole,
  requireAuth,
  requirePermission,
  requireRole,
} from '../../src/index.ts';
import type { AuthPluginOptions, RefreshTokenOptions } from '../../src/index.ts';
import { JwtService } from '../../src/services/jwt-service.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';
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

const SECRET = 's'.repeat(48);
const validate = () => Promise.resolve(null);
/** `undefined` is an option that was left out. */
const PRESENT = NOT_A_NAME.filter(([, value]) => value !== undefined);

describe('plugin options', () => {
  const texts: Readonly<Record<string, (value: string) => AuthPluginOptions>> = {
    'jwt.audience': (audience) => ({ jwt: { secret: SECRET, audience } }),
    'jwt.issuer': (issuer) => ({ jwt: { secret: SECRET, issuer } }),
    'jwt.header': (header) => ({ jwt: { secret: SECRET, header } }),
    'jwt.scheme': (scheme) => ({ jwt: { secret: SECRET, scheme } }),
    'jwt.tenantClaim': (tenantClaim) => ({ jwt: { secret: SECRET, tenantClaim } }),
    'apiKey.header': (header) => ({ apiKey: { validate, header } }),
  };

  for (const [name, build] of Object.entries(texts)) {
    it.each(PRESENT)(`${name} refuses %s when the plugin is built`, (_label, value) => {
      expect(refusal(() => AuthPlugin(build(value as string)))).toContain(name);
    });
    it(`${name} accepts text, and being left out`, () => {
      expect(AuthPlugin(build('x-name')).name).toBe('auth-plugin');
      expect(AuthPlugin(build(undefined as never)).name).toBe('auth-plugin');
    });
  }

  it.each(['Bearer ', 'my key', 'a:b'])('refuses %j as a header name or a scheme', (value) => {
    for (const name of ['jwt.header', 'jwt.scheme', 'apiKey.header']) {
      expect(refusal(() => AuthPlugin(texts[name]!(value)))).toContain('no spaces');
    }
  });

  it.each(['none', 'hs256', '', null])('refuses %j as jwt.algorithm', (algorithm) => {
    const jwt = { secret: SECRET, algorithm: algorithm as 'HS256' };
    expect(refusal(() => AuthPlugin({ jwt }))).toContain('jwt.algorithm');
  });

  it.each<[string, unknown]>([
    ['apiKey.validate', { apiKey: {} }],
    ['session.toPrincipal', { session: {} }],
    ['local.verify', { jwt: { secret: SECRET }, local: {} }],
    ['strategies', { strategies: { name: 'a' } }],
    ['strategies[0]', { strategies: [null] }],
    ['strategies[0]', { strategies: [{ name: '', authenticate: validate }] }],
    ['strategies[1]', { strategies: [{ name: 'a', authenticate: validate }, { name: 'b' }] }],
  ])('refuses a missing callback: %s', (name, options) => {
    expect(refusal(() => AuthPlugin(options as AuthPluginOptions))).toContain(name);
  });
});

describe('RefreshTokenService options', () => {
  function build(options: Partial<RefreshTokenOptions>): RefreshTokenService {
    const runtime = createFakeRuntime();
    return new RefreshTokenService({
      jwt: new JwtService(runtime, { algorithm: 'HS256', secret: SECRET }),
      store: new MemoryRefreshTokenStore(runtime),
      runtime,
      resolvePrincipal: (stored) => stored,
      ...options,
    });
  }

  for (const name of ['audience', 'issuer'] as const) {
    it.each(PRESENT)(`accessToken.${name} refuses %s`, (_label, value) => {
      expect(refusal(() => build({ accessToken: { [name]: value } }))).toContain(
        `accessToken.${name}`,
      );
    });
  }

  const lifetimes: Readonly<Record<string, (value: string) => Partial<RefreshTokenOptions>>> = {
    'accessToken.expiresIn': (expiresIn) => ({ accessToken: { expiresIn } }),
    refreshTokenExpiresIn: (refreshTokenExpiresIn) => ({ refreshTokenExpiresIn }),
    refreshTokenFamilyMaxAge: (refreshTokenFamilyMaxAge) => ({ refreshTokenFamilyMaxAge }),
  };
  for (const [name, options] of Object.entries(lifetimes)) {
    it.each(['', '0', '-5', '0.5s', 'soon', 'never', '9'.repeat(400), Number.NaN, {}, null])(
      `${name} refuses %j`,
      (value) => {
        expect(() => build(options(value as string))).toThrow(TypeError);
        expect(() => build(options(value as string))).toThrow(name);
      },
    );
    it(`${name} accepts one second`, () => {
      expect(build(options('1s'))).toBeInstanceOf(RefreshTokenService);
    });
  }
});
