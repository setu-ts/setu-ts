/**
 * Cookie option and CSRF header name validation at startup.
 *
 * The same case tables drive option resolution and direct service
 * configuration so both report their own field names and refuse the same
 * values.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';

import { SessionPlugin } from '../../src/index.ts';
import {
  checkResolvedSessionConfig,
  resolveCsrfConfig,
  resolveSessionConfig,
} from '../../src/options.ts';
import type { ResolvedSessionConfig, SessionPluginOptions } from '../../src/options.ts';

const BASE = resolveSessionConfig();

interface RefusedCase {
  readonly label: string;
  readonly options: SessionPluginOptions;
  readonly resolved: ResolvedSessionConfig;
  readonly resolveField: string;
  readonly resolvedField: string;
  readonly forbidden: readonly string[];
}

function captureError(run: () => unknown): TypeError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(TypeError);
    return error as TypeError;
  }
  throw new Error('expected a TypeError');
}

const REFUSED: readonly RefusedCase[] = [
  {
    label: 'a name with a space',
    options: { cookie: { name: 'my session' } },
    resolved: { ...BASE, cookieName: 'my session' },
    resolveField: 'cookie.name',
    resolvedField: 'cookieName',
    forbidden: ['my session'],
  },
  {
    label: 'a name with a semicolon',
    options: { cookie: { name: 'a;b' } },
    resolved: { ...BASE, cookieName: 'a;b' },
    resolveField: 'cookie.name',
    resolvedField: 'cookieName',
    forbidden: ['a;b'],
  },
  {
    label: 'a name with a non-ASCII character',
    options: { cookie: { name: 'sé' } },
    resolved: { ...BASE, cookieName: 'sé' },
    resolveField: 'cookie.name',
    resolvedField: 'cookieName',
    forbidden: ['sé'],
  },
  {
    label: 'a name with an equals sign',
    options: { cookie: { name: 'a=b' } },
    resolved: { ...BASE, cookieName: 'a=b' },
    resolveField: 'cookie.name',
    resolvedField: 'cookieName',
    forbidden: ['a=b'],
  },
  {
    label: 'a domain with a semicolon',
    options: { cookie: { domain: 'a.test;x' } },
    resolved: { ...BASE, cookieDomain: 'a.test;x' },
    resolveField: 'cookie.domain',
    resolvedField: 'cookieDomain',
    forbidden: ['a.test;x'],
  },
  {
    label: 'a domain with control characters',
    options: { cookie: { domain: 'a.test\r\nx' } },
    resolved: { ...BASE, cookieDomain: 'a.test\r\nx' },
    resolveField: 'cookie.domain',
    resolvedField: 'cookieDomain',
    forbidden: ['a.test\r\nx'],
  },
  {
    label: 'a path with a semicolon',
    options: { cookie: { path: '/a;b' } },
    resolved: { ...BASE, cookiePath: '/a;b' },
    resolveField: 'cookie.path',
    resolvedField: 'cookiePath',
    forbidden: ['/a;b'],
  },
  {
    label: 'a __Host- name with a domain',
    options: { cookie: { name: '__Host-sid', domain: 'a.test' } },
    resolved: { ...BASE, cookieName: '__Host-sid', cookieDomain: 'a.test' },
    resolveField: 'cookie.name',
    resolvedField: 'cookieName',
    forbidden: ['__Host-sid', 'a.test'],
  },
  {
    label: 'a __Host- name with a path other than /',
    options: { cookie: { name: '__Host-sid', path: '/app' } },
    resolved: { ...BASE, cookieName: '__Host-sid', cookiePath: '/app' },
    resolveField: 'cookie.name',
    resolvedField: 'cookieName',
    forbidden: ['__Host-sid', '/app'],
  },
  {
    label: 'a __Host- name with secure false',
    options: { cookie: { name: '__Host-sid', secure: false } },
    resolved: { ...BASE, cookieName: '__Host-sid', cookieSecure: false },
    resolveField: 'cookie.name',
    resolvedField: 'cookieName',
    forbidden: ['__Host-sid', 'false'],
  },
  {
    label: 'a __secure- name with secure false',
    options: { cookie: { name: '__secure-sid', secure: false } },
    resolved: { ...BASE, cookieName: '__secure-sid', cookieSecure: false },
    resolveField: 'cookie.name',
    resolvedField: 'cookieName',
    forbidden: ['__secure-sid', 'false'],
  },
  {
    label: 'maxAge over the millisecond limit',
    options: { maxAge: 1e300 },
    resolved: { ...BASE, maxAgeSeconds: 1e300 },
    resolveField: 'maxAge',
    resolvedField: 'maxAgeSeconds',
    forbidden: ['1e+300'],
  },
  {
    label: 'maxAgeMs over the millisecond limit',
    options: { maxAge: 1e300 },
    resolved: { ...BASE, maxAgeMs: 1e300 },
    resolveField: 'maxAge',
    resolvedField: 'maxAgeMs',
    forbidden: ['1e+300'],
  },
  {
    label: 'rememberMaxAge over the millisecond limit',
    options: { rememberMaxAge: 1e300 },
    resolved: { ...BASE, rememberMaxAgeMs: 1e300 },
    resolveField: 'rememberMaxAge',
    resolvedField: 'rememberMaxAgeMs',
    forbidden: ['1e+300'],
  },
  {
    label: 'longestLifetimeMs over the millisecond limit',
    options: { rememberMaxAge: 1e300 },
    resolved: { ...BASE, longestLifetimeMs: 1e300 },
    resolveField: 'rememberMaxAge',
    resolvedField: 'longestLifetimeMs',
    forbidden: ['1e+300'],
  },
];

interface AcceptedCase {
  readonly label: string;
  readonly options: SessionPluginOptions;
  readonly resolved: ResolvedSessionConfig;
}

const FOUR_HUNDRED_DAYS = 400 * 24 * 60 * 60;
const FRACTIONAL_MAX_AGE = { maxAge: 1.5 } as const;

const ACCEPTED: readonly AcceptedCase[] = [
  {
    label: 'a plain sid name',
    options: { cookie: { name: 'sid' } },
    resolved: { ...BASE, cookieName: 'sid' },
  },
  {
    label: '__Host-sid with defaults',
    options: { cookie: { name: '__Host-sid' } },
    resolved: { ...BASE, cookieName: '__Host-sid' },
  },
  {
    label: '__Host-sid with secure auto',
    options: { cookie: { name: '__Host-sid', secure: 'auto' } },
    resolved: { ...BASE, cookieName: '__Host-sid', cookieSecure: 'auto' },
  },
  {
    label: '__Host-sid with secure false and SameSite=None',
    options: { cookie: { name: '__Host-sid', secure: false, sameSite: 'none' } },
    resolved: { ...BASE, cookieName: '__Host-sid', cookieSecure: false, cookieSameSite: 'none' },
  },
  {
    label: '__Secure-sid with domain a.test',
    options: { cookie: { name: '__Secure-sid', domain: 'a.test' } },
    resolved: { ...BASE, cookieName: '__Secure-sid', cookieDomain: 'a.test' },
  },
  {
    label: 'the domain .a.test',
    options: { cookie: { domain: '.a.test' } },
    resolved: { ...BASE, cookieDomain: '.a.test' },
  },
  {
    label: 'maxAge of 400 days',
    options: { maxAge: FOUR_HUNDRED_DAYS },
    resolved: resolveSessionConfig({ maxAge: FOUR_HUNDRED_DAYS }),
  },
  {
    label: 'a fractional maxAge',
    options: FRACTIONAL_MAX_AGE,
    resolved: resolveSessionConfig(FRACTIONAL_MAX_AGE),
  },
];

describe('cookie option validation', () => {
  it.each(REFUSED)(
    'refuses $label through both resolveSessionConfig and checkResolvedSessionConfig',
    ({ options, resolved, resolveField, resolvedField, forbidden }) => {
      const fromResolve = captureError(() => resolveSessionConfig(options));
      expect(fromResolve.message).toContain(resolveField);
      const fromResolved = captureError(() => checkResolvedSessionConfig(resolved));
      expect(fromResolved.message).toContain(resolvedField);
      for (const value of forbidden) {
        expect(fromResolve.message).not.toContain(value);
        expect(fromResolved.message).not.toContain(value);
      }
    },
  );

  it.each(ACCEPTED)('accepts $label through both functions', ({ options, resolved }) => {
    expect(() => resolveSessionConfig(options)).not.toThrow();
    expect(() => checkResolvedSessionConfig(resolved)).not.toThrow();
  });
});

describe('csrf.headerName validation', () => {
  it.each(['a b', 'a:b', 'a\nb'])(
    'refuses %j through option resolution and plugin creation',
    (headerName) => {
      const fromResolve = captureError(() => resolveCsrfConfig({ headerName }));
      expect(fromResolve.message).toContain('csrf.headerName');
      expect(fromResolve.message).not.toContain(headerName);
      const fromPlugin = captureError(() =>
        SessionPlugin({ secret: 's'.repeat(32), csrf: { headerName } }),
      );
      expect(fromPlugin.message).toBe(fromResolve.message);
    },
  );
});
