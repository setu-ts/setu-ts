/**
 * Every exported class that keeps the runtime refuses a missing or incomplete
 * one when it is built, instead of failing at its first use.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { IRuntimeServices } from '@setu-ts/common';
import * as auth from '../../src/index.ts';

const noop = (): undefined => undefined;
const redis = { eval: noop, quit: noop } as never;
// Method-shaped stand-ins: the constructors refuse an object without the
// methods they call, and these tests exercise the RUNTIME checks, so the
// collaborators must pass those checks.
const jwtDummy = { sign: noop, verify: noop } as never;
const storeDummy = { save: noop, get: noop, rotate: noop, revokeFamily: noop } as never;

interface Case {
  readonly build: (runtime: IRuntimeServices) => unknown;
  /** What the class calls on the runtime, and nothing more. */
  readonly methods: readonly string[];
}

const now = ['now'];
const CASES: Readonly<Record<string, Case>> = {
  MemoryAccessTokenRevocationStore: {
    build: (runtime) => new auth.MemoryAccessTokenRevocationStore(runtime),
    methods: now,
  },
  MemoryQuotaStore: { build: (runtime) => new auth.MemoryQuotaStore(runtime), methods: now },
  MemoryRateLimitStore: {
    build: (runtime) => new auth.MemoryRateLimitStore(runtime),
    methods: now,
  },
  MemoryRefreshTokenStore: {
    build: (runtime) => new auth.MemoryRefreshTokenStore(runtime),
    methods: now,
  },
  PasswordHasher: {
    build: (runtime) => new auth.PasswordHasher(runtime),
    methods: ['randomBytes'],
  },
  RedisRateLimitStore: {
    build: (runtime) => new auth.RedisRateLimitStore({ runtime }),
    methods: now,
  },
  RedisRefreshTokenStore: {
    build: (runtime) => new auth.RedisRefreshTokenStore({ client: redis, namespace: 'n', runtime }),
    methods: now,
  },
  RefreshTokenService: {
    build: (runtime) =>
      new auth.RefreshTokenService({
        jwt: jwtDummy,
        store: storeDummy,
        runtime,
        resolvePrincipal: (stored) => stored,
      }),
    methods: ['now', 'uuid', 'randomBytes'],
  },
  TotpService: {
    build: (runtime) =>
      new auth.TotpService({ store: new auth.MemoryTotpStore(), runtime, issuer: 'Shop' }),
    methods: ['now', 'randomBytes'],
  },
};

/** Exported classes that keep no runtime. */
const WITHOUT_RUNTIME = [
  'MemoryPasskeyStore',
  'MemorySamlRequestStore',
  'MemoryTotpStore',
  'RedisQuotaStore',
];

function runtimeWith(methods: readonly string[]): Record<string, unknown> {
  return {
    ...Object.fromEntries(methods.map((method) => [method, noop])),
    subtle: { importKey: noop, deriveBits: noop, sign: noop, digest: noop },
  };
}

describe('the runtime an exported auth class keeps', () => {
  it('covers every exported class', () => {
    const classes = Object.entries(auth)
      .filter(([, value]) => typeof value === 'function' && /^class\b/.test(String(value)))
      .map(([name]) => name)
      .filter((name) => !name.endsWith('Error'));
    expect(classes.sort()).toEqual([...Object.keys(CASES), ...WITHOUT_RUNTIME].sort());
  });

  for (const [name, { build, methods }] of Object.entries(CASES)) {
    it(`${name} refuses a missing runtime by name`, () => {
      for (const missing of [undefined, null]) {
        expect(() => build(missing as never)).toThrow(`${name}: 'runtime' must be an object`);
      }
    });

    it(`${name} needs exactly the methods it calls`, () => {
      expect(() => build(runtimeWith(methods) as never)).not.toThrow();
      for (const method of methods) {
        const partial = runtimeWith(methods.filter((other) => other !== method));
        expect(() => build(partial as never)).toThrow(`runtime.${method}`);
      }
    });
  }

  it('RefreshTokenService needs subtle.digest only with a session stamp', () => {
    const build = (sessionStamp?: () => string) => () =>
      new auth.RefreshTokenService({
        jwt: jwtDummy,
        store: storeDummy,
        runtime: { now: noop, uuid: noop, randomBytes: noop } as never,
        resolvePrincipal: (stored) => stored,
        ...(sessionStamp === undefined ? {} : { sessionStamp }),
      });
    expect(build()).not.toThrow();
    expect(build(() => 'stamp')).toThrow("RefreshTokenService: 'runtime.subtle'");
  });

  it.each([
    ['PasswordHasher', ['importKey', 'deriveBits']],
    ['TotpService', ['importKey', 'sign', 'digest']],
  ] as const)('%s names a missing subtle and each missing method of it', (name, needed) => {
    const { build, methods } = CASES[name]!;
    const withSubtle = (subtle: unknown) => ({ ...runtimeWith(methods), subtle }) as never;
    expect(() => build(withSubtle(undefined))).toThrow("'runtime.subtle'");
    for (const method of needed) {
      const subtle = Object.fromEntries(
        needed.filter((other) => other !== method).map((other) => [other, noop]),
      );
      expect(() => build(withSubtle(subtle))).toThrow(`runtime.subtle.${method}`);
    }
  });
});
