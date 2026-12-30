import { describe, expect, it } from 'vitest';
import { AuthPlugin, AuthPluginConfigurationError } from '../../src/index.ts';
import type { TrustedIssuer } from '../../src/index.ts';
import { compileIssuers, isAcceptableUrl } from '../../src/issuers/trusted-issuer.ts';

const base: TrustedIssuer = {
  name: 'idp',
  issuer: 'https://idp.test',
  audience: 'api',
  keys: { jwksUri: 'https://idp.test/jwks' },
  toPrincipal: () => null,
};

function refusal(entries: readonly unknown[]): string {
  try {
    AuthPlugin({ issuers: entries as TrustedIssuer[] });
  } catch (error) {
    expect(error).toBeInstanceOf(AuthPluginConfigurationError);
    return (error as Error).message;
  }
  throw new Error('expected a refusal');
}

describe('TrustedIssuer validation at construction', () => {
  it('applies defaults', () => {
    const [compiled] = compileIssuers([base]);
    expect([...compiled.algorithms]).toEqual(['RS256', 'PS256', 'ES256', 'ES384', 'EdDSA']);
    expect(compiled.clockToleranceSec).toBe(30);
    expect(compiled.audiences).toEqual(['api']);
    expect(compiled.requireAccessTokenType).toBe(false);
    expect(compiled.timings).toEqual({
      ttlMs: 600_000,
      minRefreshIntervalMs: 60_000,
      fetchTimeoutMs: 5_000,
      maxStaleMs: 86_400_000,
    });
    expect(compiled.discoveryUrl).toBeNull();
  });

  it('normalizes a single audience and a list to a non-empty list', () => {
    const [single] = compileIssuers([base]);
    expect(single.audiences).toEqual(['api']);
    const [list] = compileIssuers([{ ...base, audience: ['api', 'https://api.test'] }]);
    expect(list.audiences).toEqual(['api', 'https://api.test']);
  });

  it('refuses an empty audience list, an empty entry, a non-string entry and a duplicate', () => {
    const cases: Array<[unknown, string]> = [
      [[], 'audience must not be an empty list'],
      [['api', ''], 'audience entries must be non-empty strings'],
      [['api', 7], 'audience entries must be non-empty strings'],
      [['api', 'api'], "duplicate audience 'api'"],
    ];
    for (const [audience, message] of cases) {
      expect(refusal([{ ...base, audience }])).toContain(message);
    }
  });

  it('reads requireAccessTokenType, refusing a non-boolean', () => {
    expect(
      compileIssuers([{ ...base, requireAccessTokenType: true }])[0].requireAccessTokenType,
    ).toBe(true);
    expect(
      compileIssuers([{ ...base, requireAccessTokenType: false }])[0].requireAccessTokenType,
    ).toBe(false);
    expect(refusal([{ ...base, requireAccessTokenType: 'yes' }])).toContain(
      'requireAccessTokenType must be a boolean',
    );
  });

  it('refuses each weakening configuration by name', () => {
    const cases: Array<[unknown[], string]> = [
      [[{ ...base, name: '' }], 'non-empty name'],
      [[base, { ...base, issuer: 'https://b.test' }], 'duplicates another issuer name'],
      [[base, { ...base, name: 'b' }], "duplicates the issuer 'https://idp.test'"],
      [[{ ...base, issuer: '' }], 'non-empty issuer'],
      [[{ ...base, audience: '' }], 'non-empty audience'],
      [[{ ...base, audience: 7 }], 'non-empty audience'],
      [[{ ...base, toPrincipal: undefined }], 'toPrincipal'],
      [[{ ...base, algorithms: [] }], 'must not be empty'],
      [[{ ...base, algorithms: ['HS256'] }], "algorithm 'HS256' is not supported"],
      [[{ ...base, keys: { jwksUri: 'http://idp.test/jwks' } }], 'keys.jwksUri'],
      [[{ ...base, issuer: 'http://idp.test', keys: { discovery: true } }], 'for discovery'],
      [[{ ...base, keys: {} }], 'keys must be'],
      [[{ ...base, keys: undefined }], 'keys must be'],
      [[{ ...base, keys: null }], 'keys must be'],
      [[{ ...base, keys: 'https://idp.test/jwks' }], 'keys must be'],
      [[{ ...base, keys: { jwksUri: 123 } }], 'keys.jwksUri'],
      [
        [{ ...base, keys: { jwksUri: { toString: () => 'https://idp.test/jwks' } } }],
        'keys.jwksUri',
      ],
      [[{ ...base, algorithms: 'RS256' }], 'algorithms must be an array'],
    ];
    for (const [entries, message] of cases) {
      expect(refusal(entries)).toContain(message);
    }
  });

  it('refuses a clock tolerance of NaN, Infinity, -1 and 301', () => {
    for (const value of [NaN, Infinity, -1, 301]) {
      expect(refusal([{ ...base, clockToleranceSec: value }])).toContain('clockToleranceSec');
    }
    expect(compileIssuers([{ ...base, clockToleranceSec: 0 }])[0].clockToleranceSec).toBe(0);
  });

  it('refuses non-finite or non-positive key-set timings', () => {
    for (const key of ['ttlMs', 'minRefreshIntervalMs', 'fetchTimeoutMs', 'maxStaleMs']) {
      for (const value of [NaN, 0, -5, Infinity]) {
        expect(refusal([{ ...base, keySet: { [key]: value } }])).toContain(`keySet.${key}`);
      }
    }
  });

  it('refuses a fetchTimeoutMs a timer cannot hold, accepting the maximum', () => {
    const message = refusal([{ ...base, keySet: { fetchTimeoutMs: 3_000_000_000 } }]);
    expect(message).toContain('keySet.fetchTimeoutMs must not exceed 2147483647');
    expect(message).not.toContain('3000000000');
    const [compiled] = compileIssuers([
      {
        ...base,
        keySet: { fetchTimeoutMs: 2_147_483_647 },
      },
    ]);
    expect(compiled.timings.fetchTimeoutMs).toBe(2_147_483_647);
  });

  it('refuses a ttlMs above maxStaleMs, accepting them equal', () => {
    expect(refusal([{ ...base, keySet: { ttlMs: 2000, maxStaleMs: 1000 } }])).toContain(
      'keySet.ttlMs must not exceed keySet.maxStaleMs',
    );
    expect(refusal([{ ...base, keySet: { ttlMs: 48 * 3_600_000 } }])).toContain('must not exceed');
    const [compiled] = compileIssuers([
      { ...base, keySet: { ttlMs: 1000, minRefreshIntervalMs: 1000, maxStaleMs: 1000 } },
    ]);
    expect(compiled.timings.ttlMs).toBe(1000);
  });

  it('refuses a minRefreshIntervalMs above maxStaleMs, accepting them equal', () => {
    const keySet = { ttlMs: 30_000, maxStaleMs: 30_000 };
    const rule = 'keySet.minRefreshIntervalMs must not exceed keySet.maxStaleMs';
    // The default interval is 60 s.
    expect(refusal([{ ...base, keySet }])).toContain(rule);
    expect(refusal([{ ...base, keySet: { ...keySet, minRefreshIntervalMs: 30_001 } }])).toContain(
      rule,
    );
    const [compiled] = compileIssuers([
      { ...base, keySet: { ...keySet, minRefreshIntervalMs: 30_000 } },
    ]);
    expect(compiled.timings.minRefreshIntervalMs).toBe(30_000);
  });

  it('refuses http without issuers, since nothing would read it', () => {
    const http = {
      get: () => Promise.resolve({ status: 200, body: '{}' }),
      post: () => Promise.reject(new Error('post is not expected by this fixture')),
    };
    expect(() => AuthPlugin({ apiKey: { validate: () => Promise.resolve(null) }, http })).toThrow(
      AuthPluginConfigurationError,
    );
  });

  it('builds a discovery URL for discovery: true', () => {
    const [compiled] = compileIssuers([{ ...base, keys: { discovery: true } }]);
    expect(compiled.discoveryUrl).toBe('https://idp.test/.well-known/openid-configuration');
    expect(compiled.jwksUri).toBeNull();
  });

  it('accepts https and loopback http only', () => {
    expect(isAcceptableUrl('https://x.test')).toBe(true);
    expect(isAcceptableUrl('http://localhost:1')).toBe(true);
    expect(isAcceptableUrl('http://127.0.0.1')).toBe(true);
    expect(isAcceptableUrl('http://[::1]:8')).toBe(true);
    expect(isAcceptableUrl('http://idp.test')).toBe(false);
    expect(isAcceptableUrl('ftp://x.test')).toBe(false);
    expect(isAcceptableUrl('not a url')).toBe(false);
    // `new URL` strips these silently; the RAW string is what reaches a header
    // (audit N2 round 2, N1).
    for (const raw of [
      'https://x.test/a\nb',
      'https://x.test/\ta',
      'https://x.test/\r',
      ' https://x.test',
      'https://x.test/\u007f',
      // Round 3 R1: `Headers` refuses every code point above U+00FF, and
      // Latin-1 would go out as a bare non-UTF-8 byte.
      'https://x.test/\u65e5\u672c',
      'https://\u65e5\u672c.test/authorize',
      'https://x.test/a\u2028b',
      'https://x.test/caf\u00e9',
      'https://x.test/\u0085',
    ]) {
      expect(new URL(raw).protocol).toBe('https:');
      expect(isAcceptableUrl(raw)).toBe(false);
    }
    // The encoded spellings of the same URLs are accepted.
    expect(isAcceptableUrl(new URL('https://\u65e5\u672c.test/caf\u00e9').href)).toBe(true);
    expect(isAcceptableUrl('https://x.test/a~b?c=d&e=%20#f')).toBe(true);
  });

  it('accepts issuers as the only strategy', () => {
    const plugin = AuthPlugin({ issuers: [base] });
    expect(plugin.provides).not.toContain('jwt');
  });
});

describe('M139a issuer options and URL classification', () => {
  it.each(['', 42, null])('refuses tenantClaim %j', (tenantClaim) => {
    expect(() => compileIssuers([{ ...base, tenantClaim } as unknown as TrustedIssuer])).toThrow(
      AuthPluginConfigurationError,
    );
  });
  it('retains a validated tenantClaim', () => {
    expect(compileIssuers([{ ...base, tenantClaim: 'tid' }])[0].tenantClaim).toBe('tid');
  });
  it.each(['http://acme.localhost/keys', 'http://a.b.localhost/keys'])(
    'refuses server-fetched %s',
    (url) => {
      expect(() => compileIssuers([{ ...base, keys: { jwksUri: url } }])).toThrow(
        'http on localhost, 127.0.0.1 or [::1]',
      );
      expect(() => compileIssuers([{ ...base, issuer: url, keys: { discovery: true } }])).toThrow(
        'http on localhost, 127.0.0.1 or [::1]',
      );
    },
  );
  it('uses the name rule for browser URLs with printable ASCII', () => {
    expect(isAcceptableUrl('http://acme.localhost/path')).toBe(true);
    for (const url of [
      'http://localhost.evil.test',
      'http://evil-localhost',
      'http://127.0.0.2',
      'https://idp.test/\n',
      'https://idp.test/é',
    ])
      expect(isAcceptableUrl(url)).toBe(false);
  });
});
