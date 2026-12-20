/**
 * Unit tests for option resolution and defaults.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';

import { resolveCsrfConfig, resolveSessionConfig } from '../../src/options.ts';

describe('resolveSessionConfig', () => {
  it('applies secure defaults', () => {
    expect(resolveSessionConfig()).toEqual({
      mode: 'encrypt',
      cookieName: 'setu_session',
      cookiePath: '/',
      cookieSameSite: 'lax',
      cookieSecure: true,
      cookieHttpOnly: true,
      maxAgeSeconds: 7200,
      maxAgeMs: 7_200_000,
      longestLifetimeMs: 7_200_000,
      rolling: false,
      maxCookieBytes: 4096,
      tenantBinding: true,
      storeCommit: 'changes',
      restoreRevocationCheck: false,
    });
  });

  it('omits the optional keys rather than setting them undefined', () => {
    const config = resolveSessionConfig();
    // exactOptionalPropertyTypes: an absent option must be an absent key.
    expect('cookieDomain' in config).toBe(false);
    expect('idleTimeoutMs' in config).toBe(false);
  });

  it('includes the optional keys when supplied', () => {
    const config = resolveSessionConfig({
      cookie: { domain: 'example.com' },
      idleTimeoutMs: 900_000,
    });
    expect(config.cookieDomain).toBe('example.com');
    expect(config.idleTimeoutMs).toBe(900_000);
  });

  it('derives maxAgeMs from maxAge', () => {
    expect(resolveSessionConfig({ maxAge: 60 }).maxAgeMs).toBe(60_000);
  });

  it('carries every cookie override through', () => {
    const config = resolveSessionConfig({
      cookie: {
        name: 'sid',
        path: '/app',
        sameSite: 'strict',
        secure: false,
        httpOnly: false,
      },
    });
    expect(config.cookieName).toBe('sid');
    expect(config.cookiePath).toBe('/app');
    expect(config.cookieSameSite).toBe('strict');
    expect(config.cookieSecure).toBe(false);
    expect(config.cookieHttpOnly).toBe(false);
  });

  it('accepts the sign mode', () => {
    expect(resolveSessionConfig({ mode: 'sign' }).mode).toBe('sign');
  });

  it('rejects a non-positive or non-finite maxAge', () => {
    for (const maxAge of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => resolveSessionConfig({ maxAge }), String(maxAge)).toThrow(TypeError);
    }
  });

  it('rejects a non-positive maxCookieBytes', () => {
    expect(() => resolveSessionConfig({ maxCookieBytes: 0 })).toThrow(TypeError);
  });

  it('rejects a non-positive idleTimeoutMs', () => {
    expect(() => resolveSessionConfig({ idleTimeoutMs: -5 })).toThrow(TypeError);
  });

  it('names the offending option in the error', () => {
    expect(() => resolveSessionConfig({ maxAge: 0 })).toThrow("'maxAge'");
  });
});

describe('resolveCsrfConfig', () => {
  it('applies defaults, including the x-csrf-token header', () => {
    const config = resolveCsrfConfig();
    expect(config.fieldName).toBe('_csrf');
    expect(config.headerName).toBe('x-csrf-token');
    expect([...config.ignoreMethods].sort()).toEqual(['GET', 'HEAD', 'OPTIONS']);
  });

  it('upper-cases the ignore list so comparison is case-insensitive', () => {
    const config = resolveCsrfConfig({ ignoreMethods: ['get', 'trace'] });
    expect(config.ignoreMethods.has('GET')).toBe(true);
    expect(config.ignoreMethods.has('TRACE')).toBe(true);
  });

  it('carries the field and header overrides', () => {
    const config = resolveCsrfConfig({
      fieldName: 'authenticity_token',
      headerName: 'x-csrf-token',
    });
    expect(config.fieldName).toBe('authenticity_token');
    expect(config.headerName).toBe('x-csrf-token');
  });

  it('accepts an empty ignore list, making every method verified', () => {
    expect(resolveCsrfConfig({ ignoreMethods: [] }).ignoreMethods.size).toBe(0);
  });
});

describe('store-strategy options', () => {
  it("defaults storeCommit to 'changes' and restoreRevocationCheck to false with a store", () => {
    const config = resolveSessionConfig({ store: 'memory' });
    expect(config.storeCommit).toBe('changes');
    expect(config.restoreRevocationCheck).toBe(false);
  });

  it('carries both through with a store', () => {
    const config = resolveSessionConfig({
      store: 'memory',
      storeCommit: 'snapshot',
      restoreRevocationCheck: true,
    });
    expect(config.storeCommit).toBe('snapshot');
    expect(config.restoreRevocationCheck).toBe(true);
  });

  it.each([
    [{ storeCommit: 'changes' as const }, 'storeCommit'],
    [{ restoreRevocationCheck: false }, 'restoreRevocationCheck'],
  ])('throws a TypeError naming %s when set without a store', (options, name) => {
    expect(() => resolveSessionConfig(options)).toThrow(TypeError);
    expect(() => resolveSessionConfig(options)).toThrow(
      `SessionPlugin option '${name}' applies only to the store strategy; set 'store' as well.`,
    );
  });

  it('refuses values of the wrong shape from an untyped config', () => {
    expect(() => resolveSessionConfig({ store: 'memory', storeCommit: 'merge' as never })).toThrow(
      "SessionPlugin option 'storeCommit' must be 'changes' or 'snapshot'.",
    );
    expect(() =>
      resolveSessionConfig({ store: 'memory', restoreRevocationCheck: 'true' as never }),
    ).toThrow("SessionPlugin option 'restoreRevocationCheck' must be a boolean.");
  });
});
